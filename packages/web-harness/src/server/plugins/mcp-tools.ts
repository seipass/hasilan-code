import { join } from "node:path";
import {
	addMcpServerConfig,
	createMcpExtension,
	loadMcpConfig,
	type McpExposure,
	type McpServerConfig,
	type McpServerEntry,
	removeMcpServerConfig,
	updateMcpServerConfig,
	validateMcpServerConfig,
} from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { CORE_SERVICES } from "./core-services.ts";
import type { PluginContext } from "./kernel.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const MCP_TOOLS_META = {
	label: "MCP サーバー連携",
	description: "mcp.json で設定された MCP サーバーへ接続し、ツール・リソースをエージェントへ提供します。",
	category: "tools",
} as const;

/** Project MCP config directories in descending priority order. */
export const PROJECT_MCP_CONFIG_DIRS = [".hasilan-code", ".pi"] as const;

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

const exposureSchema = Type.Union([
	Type.Literal("codemode"),
	Type.Literal("deferred"),
	Type.Literal("direct"),
	Type.Literal("hidden"),
]);

const scopeSchema = Type.Union([Type.Literal("global"), Type.Literal("project")]);

const upsertServerBodySchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 128 }),
		scope: Type.Optional(scopeSchema),
		workspaceId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
		transport: Type.Union([Type.Literal("stdio"), Type.Literal("http")]),
		command: Type.Optional(Type.String({ maxLength: 4096 })),
		args: Type.Optional(Type.Array(Type.String({ maxLength: 4096 }), { maxItems: 128 })),
		env: Type.Optional(Type.Record(Type.String(), Type.String())),
		cwd: Type.Optional(Type.String({ maxLength: 4096 })),
		url: Type.Optional(Type.String({ maxLength: 4096 })),
		headers: Type.Optional(Type.Record(Type.String(), Type.String())),
		enabled: Type.Optional(Type.Boolean()),
		exposure: Type.Optional(exposureSchema),
		description: Type.Optional(Type.String({ maxLength: 1024 })),
		timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 3600 })),
	},
	{ additionalProperties: false },
);

const patchServerBodySchema = Type.Object(
	{
		enabled: Type.Optional(Type.Boolean()),
		exposure: Type.Optional(exposureSchema),
		scope: Type.Optional(scopeSchema),
		workspaceId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	},
	{ additionalProperties: false },
);

export interface McpServerSummary {
	name: string;
	scope: "global" | "project";
	source: string;
	override?: string;
	enabled: boolean;
	exposure: McpExposure;
	transport: "stdio" | "http";
	target: string;
	description?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	headers?: Record<string, string>;
	timeout?: number;
}

export interface McpServersResponse {
	servers: McpServerSummary[];
	errors: string[];
	globalConfigPath: string;
	projectConfigPath: string;
	projectConfigPaths: string[];
}

function mcpNamespace(server: string): string {
	return `mcp__${server.replace(/-/g, "_")}`;
}

function isHttpConfig(config: McpServerConfig): config is Extract<McpServerConfig, { url: string }> {
	// Frozen mcp.json wire format (no kind tag).
	return "url" in config && typeof config.url === "string";
}

function summarizeEntry(entry: McpServerEntry): McpServerSummary {
	const { config } = entry;
	const http = isHttpConfig(config);
	const target = http ? config.url : [config.command, ...(config.args ?? [])].join(" ");
	return {
		name: entry.name,
		scope: entry.scope === "project" ? "project" : "global",
		source: entry.source,
		...(entry.override ? { override: entry.override } : {}),
		enabled: config.enabled !== false,
		exposure: config.exposure ?? "codemode",
		transport: http ? "http" : "stdio",
		target,
		...(config.description ? { description: config.description } : {}),
		...(!http && config.args?.length ? { args: [...config.args] } : {}),
		...(!http && config.env ? { env: { ...config.env } } : {}),
		...(!http && config.cwd ? { cwd: config.cwd } : {}),
		...(http && config.headers ? { headers: { ...config.headers } } : {}),
		...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
	};
}

function buildResponse(agentDir: string, cwd: string): McpServersResponse {
	const loaded = loadMcpConfig({
		agentDir,
		cwd,
		projectTrusted: true,
		projectConfigDirNames: PROJECT_MCP_CONFIG_DIRS,
	});
	const projectConfigPaths = PROJECT_MCP_CONFIG_DIRS.map((dir) => join(cwd, dir, "mcp.json"));
	return {
		servers: loaded.servers.map(summarizeEntry),
		errors: loaded.errors,
		globalConfigPath: join(agentDir, "mcp.json"),
		projectConfigPath: loaded.projectConfig ?? projectConfigPaths[0],
		projectConfigPaths,
	};
}

function resolveCwd(ctx: PluginContext, workspaceId: string | null | undefined): string {
	if (workspaceId) {
		const files = ctx.getService(CORE_SERVICES.files);
		if (files) return files.getWorkspaceRoot(workspaceId);
	}
	return ctx.getService(CORE_SERVICES.cwd) ?? process.cwd();
}

function decodeServerName(raw: string): string {
	try {
		const decoded = decodeURIComponent(raw);
		if (!SERVER_NAME_PATTERN.test(decoded)) {
			throw new HttpError(400, `無効な MCP サーバー名です: "${decoded}"`);
		}
		return decoded;
	} catch (error) {
		if (error instanceof HttpError) throw error;
		throw new HttpError(400, "無効な URL エンコーディングです。");
	}
}

export function mcpToolsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: MCP_TOOLS_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerPiExtension(() =>
				createMcpExtension({
					loadConfig: (extCtx) =>
						loadMcpConfig({
							agentDir: ctx.agentDir,
							cwd: extCtx.cwd,
							projectTrusted: extCtx.isProjectTrusted(),
							projectConfigDirNames: PROJECT_MCP_CONFIG_DIRS,
						}),
					logPath: join(ctx.agentDir, "mcp.log"),
					updateConfig: (entry, patch) => {
						updateMcpServerConfig(entry.override ?? entry.source, entry.name, patch, {
							override: entry.override !== undefined,
						});
					},
				}),
			);

			ctx.registerApi(async (request, response, url, parts) => {
				if (parts[1] !== "mcp" || parts[2] !== "servers") return false;

				if (parts.length === 3 && request.method === "GET") {
					const cwd = resolveCwd(ctx, url.searchParams.get("workspaceId"));
					sendJson(response, 200, buildResponse(ctx.agentDir, cwd));
					return true;
				}

				if (parts.length === 3 && request.method === "POST") {
					const body = await readJson(request, upsertServerBodySchema, 64 * 1024);
					const cwd = resolveCwd(ctx, body.workspaceId ?? url.searchParams.get("workspaceId"));
					const rawConfig: Record<string, unknown> =
						body.transport === "http"
							? {
									url: body.url ?? "",
									...(body.headers && Object.keys(body.headers).length > 0 ? { headers: body.headers } : {}),
								}
							: {
									command: (body.command ?? "").trim(),
									...(body.args && body.args.length > 0 ? { args: body.args } : {}),
									...(body.env && Object.keys(body.env).length > 0 ? { env: body.env } : {}),
									...(body.cwd?.trim() ? { cwd: body.cwd.trim() } : {}),
								};
					if (body.transport === "stdio" && !(rawConfig.command as string)) {
						throw new HttpError(400, `server "${body.name}" needs a non-empty "command"`);
					}
					if (body.enabled === false) rawConfig.enabled = false;
					if (body.exposure && body.exposure !== "codemode") rawConfig.exposure = body.exposure;
					if (body.description?.trim()) rawConfig.description = body.description.trim();
					if (body.timeout !== undefined) rawConfig.timeout = body.timeout;

					const validated = validateMcpServerConfig(body.name, rawConfig);
					if (typeof validated === "string") throw new HttpError(400, validated);

					const targetScope = body.scope ?? "global";
					const existing = loadMcpConfig({
						agentDir: ctx.agentDir,
						cwd,
						projectTrusted: true,
						projectConfigDirNames: PROJECT_MCP_CONFIG_DIRS,
					}).servers;
					const clash = existing.find(
						(entry) => entry.name !== body.name && mcpNamespace(entry.name) === mcpNamespace(body.name),
					);
					if (clash) {
						throw new HttpError(409, `サーバー名 "${body.name}" は "${clash.name}" と名前空間が衝突します。`);
					}

					const targetPath =
						targetScope === "project"
							? join(cwd, PROJECT_MCP_CONFIG_DIRS[0], "mcp.json")
							: join(ctx.agentDir, "mcp.json");
					const replaced = addMcpServerConfig(targetPath, body.name, validated);
					const next = buildResponse(ctx.agentDir, cwd);
					const server = next.servers.find((entry) => entry.name === body.name);
					sendJson(response, replaced ? 200 : 201, { server, replaced, ...next });
					return true;
				}

				if (parts.length === 4 && request.method === "PATCH") {
					const name = decodeServerName(parts[3]);
					const body = await readJson(request, patchServerBodySchema, 16 * 1024);
					if (body.enabled === undefined && body.exposure === undefined) {
						throw new HttpError(400, "更新する項目（enabled または exposure）を指定してください。");
					}
					const cwd = resolveCwd(ctx, body.workspaceId ?? url.searchParams.get("workspaceId"));
					const loaded = loadMcpConfig({
						agentDir: ctx.agentDir,
						cwd,
						projectTrusted: true,
						projectConfigDirNames: PROJECT_MCP_CONFIG_DIRS,
					});
					const entry = loaded.servers.find((item) => item.name === name);
					if (!entry) throw new HttpError(404, `MCP サーバー "${name}" が見つかりません。`);

					const patch = {
						...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
						...(body.exposure !== undefined ? { exposure: body.exposure } : {}),
					};
					const writeProjectOverride = body.scope === "project" && entry.scope === "global";
					const targetPath = writeProjectOverride
						? (entry.override ?? join(cwd, PROJECT_MCP_CONFIG_DIRS[0], "mcp.json"))
						: (entry.override ?? entry.source);
					updateMcpServerConfig(targetPath, name, patch, {
						override: writeProjectOverride || entry.override !== undefined,
					});
					const next = buildResponse(ctx.agentDir, cwd);
					const server = next.servers.find((item) => item.name === name);
					sendJson(response, 200, { server, ...next });
					return true;
				}

				if (parts.length === 4 && request.method === "DELETE") {
					const name = decodeServerName(parts[3]);
					const cwd = resolveCwd(ctx, url.searchParams.get("workspaceId"));
					const scopeParam = url.searchParams.get("scope");
					const loaded = loadMcpConfig({
						agentDir: ctx.agentDir,
						cwd,
						projectTrusted: true,
						projectConfigDirNames: PROJECT_MCP_CONFIG_DIRS,
					});
					const entry = loaded.servers.find((item) => item.name === name);
					if (!entry) throw new HttpError(404, `MCP サーバー "${name}" が見つかりません。`);

					const targetPath = scopeParam === "project" && entry.override ? entry.override : entry.source;
					const removed = removeMcpServerConfig(targetPath, name);
					if (!removed) throw new HttpError(404, `MCP サーバー "${name}" が設定ファイルに見つかりません。`);
					const next = buildResponse(ctx.agentDir, cwd);
					sendJson(response, 200, { removed: true, ...next });
					return true;
				}

				throw new HttpError(405, "Method is not allowed");
			});
		},
	});
}
