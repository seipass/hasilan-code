import { Type } from "typebox";
import { Check } from "typebox/value";
import { type LspPluginConfig, lspPluginConfigSchema } from "../../shared/lsp.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { applyTextEdits } from "../lsp/client.ts";
import { formatDiagnostics, LspManager } from "../lsp/manager.ts";
import { createLspTool } from "../lsp/tool.ts";
import { extractToolTargetPaths } from "../project-policy.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { CORE_SERVICES } from "./core-services.ts";
import type { PluginContext } from "./kernel.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const LSP_TOOLS_META = {
	label: "LSP コード知能",
	description: "Language Server Protocol 経由で診断・定義ジャンプ・型情報・リネーム・フォーマットを提供します。",
	category: "tools",
} as const;

const DIAGNOSTIC_TRIGGER_TOOLS = new Set(["edit", "write", "hashline_edit", "ast_edit"]);

const positionBodySchema = Type.Object(
	{
		workspaceId: Type.String({ minLength: 1, maxLength: 256 }),
		path: Type.String({ minLength: 1, maxLength: 4096 }),
		line: Type.Integer({ minimum: 1 }),
		column: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: false },
);

function resolveWorkspaceRoot(
	ctx: PluginContext,
	workspaceId: string,
): { rootDir: string; relativePath: (raw: string) => string } {
	const files = ctx.getService(CORE_SERVICES.files);
	if (!files) throw new HttpError(503, "Workspace files service is unavailable");
	const rootDir = files.getWorkspaceRoot(workspaceId);
	return {
		rootDir,
		relativePath: (raw: string) => {
			try {
				return files.normalizePath(raw);
			} catch (error) {
				throw new HttpError(400, error instanceof Error ? error.message : "Invalid workspace-relative path");
			}
		},
	};
}

export function lspPlugin(options?: { requestTimeoutMs?: number; idleTimeoutMs?: number }): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: LSP_TOOLS_META,
		hotReloadable: true,
		activate(ctx) {
			const manager = new LspManager({
				agentDir: ctx.agentDir,
				...(options?.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
				...(options?.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
			});
			ctx.provideService(CORE_SERVICES.lspManager, manager);
			ctx.scope.onDispose(() => manager.dispose());

			ctx.registerConfigHandler({
				validate(next) {
					if (!Check(lspPluginConfigSchema, next)) {
						throw new PluginConfigValidationError("LSP プラグインの設定形式が正しくありません。");
					}
					return next;
				},
				transformGet(stored) {
					return {
						autoDiagnostics: typeof stored?.autoDiagnostics === "boolean" ? stored.autoDiagnostics : true,
						formatOnEdit: typeof stored?.formatOnEdit === "boolean" ? stored.formatOnEdit : false,
					} satisfies LspPluginConfig;
				},
			});

			ctx.registerTools(({ isolated, sessionId, workspaceId, cwd }) => {
				const files = ctx.requireService(CORE_SERVICES.files);
				const isolatedFiles = ctx.requireService(CORE_SERVICES.isolatedFiles);
				const targetFiles = isolated ? isolatedFiles : files;
				const targetWorkspaceId = isolated ? sessionId : workspaceId;
				return [createLspTool(manager, targetFiles, targetWorkspaceId, cwd)];
			});

			ctx.registerHooks({
				async afterToolCall({ session, toolName, args, isError }) {
					if (isError || !DIAGNOSTIC_TRIGGER_TOOLS.has(toolName)) return;
					const cfg = ctx.config.getSync<LspPluginConfig>();
					const runFormat = cfg?.formatOnEdit === true;
					const runDiagnostics = cfg?.autoDiagnostics !== false;
					if (!runFormat && !runDiagnostics) return;
					const targets = extractToolTargetPaths(toolName, args);
					if (targets.length === 0) return;

					const collected = [];
					for (const target of targets) {
						let formattedText: string | undefined;
						if (runFormat) {
							try {
								const files = session.isolated
									? ctx.getService(CORE_SERVICES.isolatedFiles)
									: ctx.getService(CORE_SERVICES.files);
								const targetWsId = session.isolated ? session.sessionId : session.workspaceId;
								if (files) {
									const rel = files.normalizePath(target);
									const edits = await manager.format(session.cwd, rel);
									if (edits.length > 0) {
										const snapshot = await files.read(targetWsId, rel);
										const afterText = applyTextEdits(snapshot.bytes.toString("utf8"), edits);
										const afterBytes = Buffer.from(afterText, "utf8");
										if (!afterBytes.equals(snapshot.bytes)) {
											await files.commit(targetWsId, [
												{
													path: snapshot.path,
													expectedRevision: snapshot.revision,
													beforeBytes: snapshot.bytes,
													afterBytes,
													operation: "update",
												},
											]);
											formattedText = afterText;
										}
									}
								}
							} catch {
								// Format-on-edit must never fail the underlying tool result.
							}
						}
						if (runDiagnostics) {
							try {
								const diags = await manager.notifyFileChangedAndCollectDiagnostics(
									session.cwd,
									target,
									formattedText,
									1500,
								);
								collected.push(...diags);
							} catch {
								// Auto-diagnostics must never fail the underlying tool result.
							}
						}
					}
					if (!runDiagnostics) return;
					const hasError = collected.some((d) => d.severity === "error");
					if (!hasError) return;
					return {
						appendText: `\n\n[LSP Diagnostics]\n${formatDiagnostics(collected)}`,
					};
				},
			});

			ctx.registerApi(async (request, response, url, parts) => {
				if (parts[1] !== "lsp") return false;

				if (parts.length === 3 && parts[2] === "diagnostics" && request.method === "GET") {
					const workspaceId = url.searchParams.get("workspaceId")?.trim();
					const rawPath = url.searchParams.get("path")?.trim();
					if (!workspaceId) throw new HttpError(400, "workspaceId is required");
					const ws = resolveWorkspaceRoot(ctx, workspaceId);
					const relPath = rawPath ? ws.relativePath(rawPath) : undefined;
					const diagnostics = await manager.getDiagnostics(ws.rootDir, relPath, 1000);
					sendJson(response, 200, { path: relPath ?? "", diagnostics });
					return true;
				}

				if (parts.length === 3 && parts[2] === "hover" && request.method === "POST") {
					const body = await readJson(request, positionBodySchema, 16 * 1024);
					const ws = resolveWorkspaceRoot(ctx, body.workspaceId);
					const relPath = ws.relativePath(body.path);
					const hover = await manager.hover(ws.rootDir, relPath, body.line, body.column);
					sendJson(response, 200, { hover: hover ?? null });
					return true;
				}

				if (parts.length === 3 && parts[2] === "definition" && request.method === "POST") {
					const body = await readJson(request, positionBodySchema, 16 * 1024);
					const ws = resolveWorkspaceRoot(ctx, body.workspaceId);
					const relPath = ws.relativePath(body.path);
					const locations = await manager.locations(ws.rootDir, relPath, body.line, body.column, "definition");
					sendJson(response, 200, { locations });
					return true;
				}

				throw new HttpError(404, "Not found");
			});
		},
	});
}
