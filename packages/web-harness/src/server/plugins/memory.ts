import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import {
	formatRecalledMemory,
	isMemoryKind,
	isMemoryScope,
	MEMORY_ID_PATTERN,
	MEMORY_MAX_BODY_CHARS,
	MEMORY_MAX_PATHS,
	MEMORY_MAX_TITLE_CHARS,
	MEMORY_RECALL_DEFAULT_LIMIT,
	MEMORY_RECALL_MAX_CHARS,
	MEMORY_RECALL_MAX_LIMIT,
	type MemoryConfig,
	type MemoryKind,
	type MemoryScope,
	memoryConfigSchema,
	memoryCreateSchema,
	memoryKindSchema,
	memoryScopeSchema,
	memoryUpdateSchema,
} from "../../shared/memory.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { MemoryStore } from "../memory-store.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { CORE_SERVICES } from "./core-services.ts";
import type { PluginContext } from "./kernel.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const MEMORY_META = {
	label: "長期記憶（Memory）",
	description: "ワークスペース・ユーザー横断の永続メモリを保存・検索・注入します。",
	category: "sessions",
} as const;

const REQUEST_MAX_BYTES = 128 * 1024;

const recallToolParams = Type.Object(
	{
		query: Type.String({ description: "Search query (supports English keywords and Japanese/CJK substrings)." }),
		kind: Type.Optional(memoryKindSchema),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MEMORY_RECALL_MAX_LIMIT })),
	},
	{ additionalProperties: false },
);

const retainToolParams = Type.Object(
	{
		title: Type.String({ minLength: 1, maxLength: MEMORY_MAX_TITLE_CHARS, description: "Short summary title." }),
		body: Type.String({ minLength: 1, maxLength: MEMORY_MAX_BODY_CHARS, description: "Concise fact or guideline." }),
		kind: memoryKindSchema,
		scope: Type.Optional(memoryScopeSchema),
		paths: Type.Optional(
			Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
				maxItems: MEMORY_MAX_PATHS,
				description: "Optional related file or directory paths.",
			}),
		),
	},
	{ additionalProperties: false },
);

const forgetToolParams = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 96, description: "Memory ID to delete." }),
	},
	{ additionalProperties: false },
);

function decodeMemoryId(raw: string): string {
	let decoded: string;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		throw new HttpError(400, "無効な URL エンコーディングです。");
	}
	if (!MEMORY_ID_PATTERN.test(decoded)) {
		throw new HttpError(400, `無効なメモリ ID です: "${decoded}"`);
	}
	return decoded;
}

function resolveWorkspacePath(
	ctx: PluginContext,
	explicitPath: string | null | undefined,
	workspaceId: string | null | undefined,
	fallbackToCoreCwd: boolean,
): string | undefined {
	if (explicitPath?.trim()) return explicitPath.trim();
	if (workspaceId?.trim()) {
		const files = ctx.getService(CORE_SERVICES.files);
		if (files) return files.getWorkspaceRoot(workspaceId.trim());
		const registry = ctx.getService(CORE_SERVICES.registry);
		if (registry) return registry.getWorkspaceRoot(workspaceId.trim());
	}
	return fallbackToCoreCwd ? ctx.getService(CORE_SERVICES.cwd) : undefined;
}

export function memoryPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: MEMORY_META,
		hotReloadable: true,
		activate(ctx) {
			const store = new MemoryStore(ctx.agentDir);
			ctx.scope.onDispose(() => {
				store.dispose();
			});

			ctx.registerConfigHandler({
				validate(next, existing) {
					if (!Check(memoryConfigSchema, next)) {
						throw new PluginConfigValidationError("メモリ設定の形式が正しくありません。");
					}
					const autoRecall =
						next.autoRecall !== undefined
							? Boolean(next.autoRecall)
							: typeof existing?.autoRecall === "boolean"
								? existing.autoRecall
								: true;
					return { autoRecall };
				},
				transformGet(stored) {
					return {
						autoRecall: typeof stored?.autoRecall === "boolean" ? stored.autoRecall : true,
					};
				},
			});

			ctx.registerContext((session) => {
				const config = ctx.config.getSync<Partial<MemoryConfig>>();
				if (config?.autoRecall === false) return [];
				const recalled = store.recall("", {
					workspacePath: session.cwd,
					limit: MEMORY_RECALL_DEFAULT_LIMIT,
				});
				const formatted = formatRecalledMemory(recalled, MEMORY_RECALL_MAX_CHARS);
				return formatted ? [formatted] : [];
			});

			ctx.registerTools((session) => {
				const recallTool: ToolDefinition<typeof recallToolParams> = {
					name: "memory_recall",
					label: "Memory Recall",
					description:
						"Search cross-session long-term memories (preferences, architecture decisions, pitfalls, workflows) scoped to the current workspace and global store.",
					promptSnippet:
						"Use memory_recall to look up durable preferences, architecture notes, known pitfalls, or workflows from past sessions.",
					executionMode: "parallel",
					parameters: recallToolParams,
					execute: async (_callId, params: Static<typeof recallToolParams>) => {
						const memories = store.recall(params.query, {
							workspacePath: session.cwd,
							kind: params.kind,
							limit: params.limit ?? MEMORY_RECALL_DEFAULT_LIMIT,
						});
						const text =
							memories.length === 0
								? "No matching memories found."
								: formatRecalledMemory(memories, MEMORY_RECALL_MAX_CHARS) || JSON.stringify(memories, null, 2);
						return {
							content: [{ type: "text", text }],
							details: { memories },
						};
					},
				};

				const retainTool: ToolDefinition<typeof retainToolParams> = {
					name: "memory_retain",
					label: "Memory Retain",
					description:
						"Save a durable fact to cross-session Markdown memory. Use workspace scope for repo-specific facts and global scope for user preferences.",
					promptSnippet:
						"Use memory_retain only for durable preferences, architecture decisions, non-obvious pitfalls, or recurring workflows.",
					executionMode: "sequential",
					parameters: retainToolParams,
					execute: async (_callId, params: Static<typeof retainToolParams>) => {
						const scope: MemoryScope = params.scope ?? "workspace";
						const memory = store.retain({
							kind: params.kind,
							scope,
							workspacePath: scope === "workspace" ? session.cwd : undefined,
							title: params.title,
							body: params.body,
							paths: params.paths,
						});
						return {
							content: [
								{
									type: "text",
									text: `Saved memory ${memory.id} (${memory.scope}/${memory.kind}): ${memory.title}`,
								},
							],
							details: { memory },
						};
					},
				};

				const forgetTool: ToolDefinition<typeof forgetToolParams> = {
					name: "memory_forget",
					label: "Memory Forget",
					description: "Delete a saved long-term memory by its ID.",
					executionMode: "sequential",
					parameters: forgetToolParams,
					execute: async (_callId, params: Static<typeof forgetToolParams>) => {
						const id = params.id.trim();
						if (!MEMORY_ID_PATTERN.test(id)) {
							throw new Error(`Invalid memory id: "${id}"`);
						}
						const deleted = store.forget(id);
						return {
							content: [
								{
									type: "text",
									text: deleted ? `Deleted memory ${id}.` : `Memory ${id} was not found.`,
								},
							],
							details: { deleted, id },
						};
					},
				};

				return [
					recallTool as unknown as ToolDefinition,
					retainTool as unknown as ToolDefinition,
					forgetTool as unknown as ToolDefinition,
				];
			});

			ctx.registerApi(async (request, response, url, parts) => {
				if (parts[0] !== "api" || parts[1] !== "memories") return false;

				// /api/memories
				if (parts.length === 2) {
					if (request.method === "GET") {
						const query = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim();
						const rawScope = url.searchParams.get("scope");
						const rawKind = url.searchParams.get("kind");
						const rawLimit = url.searchParams.get("limit");

						let scope: MemoryScope | undefined;
						if (rawScope && rawScope !== "all") {
							if (!isMemoryScope(rawScope)) throw new HttpError(400, `無効なスコープです: "${rawScope}"`);
							scope = rawScope;
						}
						let kind: MemoryKind | undefined;
						if (rawKind && rawKind !== "all") {
							if (!isMemoryKind(rawKind)) throw new HttpError(400, `無効な種別です: "${rawKind}"`);
							kind = rawKind;
						}
						let limit: number | undefined;
						if (rawLimit !== null && rawLimit.trim() !== "") {
							const parsed = Number.parseInt(rawLimit, 10);
							if (!Number.isFinite(parsed) || parsed < 1)
								throw new HttpError(400, "limit は 1 以上の整数を指定してください。");
							limit = parsed;
						}

						const workspacePath = resolveWorkspacePath(
							ctx,
							url.searchParams.get("workspacePath"),
							url.searchParams.get("workspaceId"),
							false,
						);

						const memories = query
							? store
									.recall(query, {
										workspacePath: workspacePath ?? ctx.getService(CORE_SERVICES.cwd),
										kind,
										limit: limit ?? 50,
									})
									.filter((entry) => !scope || entry.scope === scope)
							: store.list({ scope, workspacePath, kind, limit });

						sendJson(response, 200, { memories });
						return true;
					}

					if (request.method === "POST") {
						const body = await readJson(request, memoryCreateSchema, REQUEST_MAX_BYTES);
						const workspacePath =
							body.scope === "workspace"
								? resolveWorkspacePath(ctx, body.workspacePath, body.workspaceId, true)
								: undefined;
						if (body.scope === "workspace" && !workspacePath) {
							throw new HttpError(400, "ワークスペーススコープのメモリには workspacePath が必要です。");
						}
						const memory = store.retain({
							kind: body.kind,
							scope: body.scope,
							workspacePath,
							title: body.title,
							body: body.body,
							paths: body.paths,
						});
						sendJson(response, 201, { memory });
						return true;
					}

					throw new HttpError(405, "Method is not allowed");
				}

				// /api/memories/:id
				if (parts.length === 3 && parts[2]) {
					const id = decodeMemoryId(parts[2]);

					if (request.method === "PATCH") {
						const body = await readJson(request, memoryUpdateSchema, REQUEST_MAX_BYTES);
						const updated = store.update(id, body);
						if (!updated) throw new HttpError(404, "指定されたメモリが見つかりません。");
						sendJson(response, 200, { memory: updated });
						return true;
					}

					if (request.method === "DELETE") {
						const deleted = store.forget(id);
						if (!deleted) throw new HttpError(404, "指定されたメモリが見つかりません。");
						sendJson(response, 200, { deleted: true, id });
						return true;
					}

					throw new HttpError(405, "Method is not allowed");
				}

				return false;
			});
		},
	});
}
