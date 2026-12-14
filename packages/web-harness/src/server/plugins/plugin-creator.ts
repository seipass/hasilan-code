import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type Static, Type } from "typebox";
import { PLUGIN_CREATOR_ID, type PluginChoice } from "../../shared/plugin-profile.ts";
import type { PluginCustomSurface } from "../../shared/surfaces.ts";
import { HttpError, sendJson } from "../http-host.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { readPluginChoices } from "./profile-config.ts";
import {
	defineServerPlugin,
	type loadServerProfile,
	resolveExternalPluginEntry,
	type ServerPlugin,
} from "./server-profile.ts";

type FullRuntime = Awaited<ReturnType<typeof loadServerProfile>>;
type CreatorRuntime = Pick<FullRuntime, "profile" | "choices" | "builtinIds"> &
	Partial<Pick<FullRuntime, "addPlugin" | "removePlugin" | "togglePlugin">>;

export const PLUGIN_CREATOR_META = {
	label: "プラグイン作成（Creator Mode）",
	description: "エージェントが自作プラグインの雛形生成・検証・承認付きライブ導入・ロールバックを行えます。",
	category: "tools",
} as const;

const SAFE_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const APPROVAL_SURFACE_TYPE = "plugin_install_approval";
const BACKUP_FILE = "plugins.json.creator-backup";

type PluginInstallDecision = { approved: true } | { approved: false; reason?: string };

interface CreatorBackup {
	existed: boolean;
	raw?: string;
	installedIds: string[];
	createdAt: string;
}

function assertValidPluginId(id: string): string {
	const trimmed = id.trim();
	if (!SAFE_PLUGIN_ID.test(trimmed)) {
		throw new Error(`Invalid plugin id "${id}". Use lowercase letters, digits, ".", "_" or "-".`);
	}
	return trimmed;
}

function pluginTemplateServerCode(
	id: string,
	title: string,
	description: string,
	template: "tool" | "fullstack" | "theme" | "application",
): string {
	if (template === "theme") {
		return [
			`export const apiVersion = 2;`,
			`export const hotReloadable = true;`,
			`export const meta = {`,
			`\tlabel: ${JSON.stringify(title)},`,
			`\tdescription: ${JSON.stringify(description)},`,
			`\tcategory: "core",`,
			`};`,
			``,
			`export function activate(ctx) {`,
			`\tctx.registerTheme({`,
			`\t\ttitle: ${JSON.stringify(title)},`,
			`\t\tdark: { background: "#141824", foreground: "#edf2ff", accent: "#6ea8fe", contrast: 55 },`,
			`\t\tlight: { background: "#f8f9fc", foreground: "#1b2234", accent: "#2b6cb0", contrast: 50 },`,
			`\t});`,
			`}`,
			``,
		].join("\n");
	}
	if (template === "application") {
		return [
			`export const apiVersion = 2;`,
			`export const hotReloadable = true;`,
			`export const meta = {`,
			`\tlabel: ${JSON.stringify(title)},`,
			`\tdescription: ${JSON.stringify(description)},`,
			`\tcategory: "workspace",`,
			`};`,
			``,
			`export function activate(ctx) {`,
			`\tctx.registerPanel({`,
			`\t\ttitle: ${JSON.stringify(title)},`,
			`\t\tscript: "app.js",`,
			`\t\tscope: "application",`,
			`\t});`,
			`}`,
			``,
		].join("\n");
	}
	const toolName = id.replace(/[^a-z0-9_]/g, "_");
	if (template === "fullstack") {
		return [
			`export const apiVersion = 2;`,
			`export const hotReloadable = true;`,
			`export const meta = {`,
			`\tlabel: ${JSON.stringify(title)},`,
			`\tdescription: ${JSON.stringify(description)},`,
			`\tcategory: "tools",`,
			`};`,
			``,
			`export function activate(ctx) {`,
			`\tctx.registerClientModule("client.mjs");`,
			`\tctx.registerApi(async (request, response, url) => {`,
			`\t\tif (url.pathname === "/api/plugins/${id}/ping" && request.method === "GET") {`,
			`\t\t\tresponse.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });`,
			`\t\t\tresponse.end(JSON.stringify({ ok: true, plugin: ${JSON.stringify(id)} }));`,
			`\t\t\treturn true;`,
			`\t\t}`,
			`\t\treturn false;`,
			`\t});`,
			`\tctx.registerTools((session) => [`,
			`\t\t{`,
			`\t\t\tname: ${JSON.stringify(toolName)},`,
			`\t\t\tlabel: ${JSON.stringify(title)},`,
			`\t\t\tdescription: ${JSON.stringify(description)},`,
			`\t\t\tparameters: { type: "object", properties: { input: { type: "string" } }, additionalProperties: false },`,
			`\t\t\tasync execute(_toolCallId, params) {`,
			`\t\t\t\tconst text = typeof params?.input === "string" && params.input ? params.input : session.workspaceId;`,
			`\t\t\t\treturn { content: [{ type: "text", text: \`[${id}] \${text}\` }], details: { plugin: ${JSON.stringify(id)}, text } };`,
			`\t\t\t},`,
			`\t\t},`,
			`\t]);`,
			`}`,
			``,
		].join("\n");
	}
	return [
		`export const apiVersion = 2;`,
		`export const hotReloadable = true;`,
		`export const meta = {`,
		`\tlabel: ${JSON.stringify(title)},`,
		`\tdescription: ${JSON.stringify(description)},`,
		`\tcategory: "tools",`,
		`};`,
		``,
		`export function activate(ctx) {`,
		`\tctx.registerTools((session) => [`,
		`\t\t{`,
		`\t\t\tname: ${JSON.stringify(toolName)},`,
		`\t\t\tlabel: ${JSON.stringify(title)},`,
		`\t\t\tdescription: ${JSON.stringify(description)},`,
		`\t\t\tparameters: { type: "object", properties: { message: { type: "string" } }, additionalProperties: false },`,
		`\t\t\tasync execute(_toolCallId, params) {`,
		`\t\t\t\tconst msg = typeof params?.message === "string" ? params.message : "ok";`,
		`\t\t\t\treturn { content: [{ type: "text", text: \`[${id}] \${msg} (workspace=\${session.workspaceId})\` }], details: { message: msg } };`,
		`\t\t\t},`,
		`\t\t},`,
		`\t]);`,
		`}`,
		``,
	].join("\n");
}

function pluginTemplateClientCode(id: string, title: string, template: "fullstack" | "application"): string {
	if (template === "application") {
		return [
			`document.currentScript.dispatchEvent(new CustomEvent("hasilan:panel", {`,
			`\tdetail(root) {`,
			`\t\tconst section = document.createElement("section");`,
			`\t\tsection.style.cssText = "padding: 24px; font-family: system-ui, sans-serif;";`,
			`\t\tconst heading = document.createElement("h1");`,
			`\t\theading.textContent = ${JSON.stringify(title)};`,
			`\t\tsection.append(heading);`,
			`\t\troot.append(section);`,
			`\t\treturn () => section.remove();`,
			`\t},`,
			`}));`,
			``,
		].join("\n");
	}
	return [
		`export default function activateClient(host) {`,
		`\treturn host.registerClientPlugin({`,
		`\t\tid: ${JSON.stringify(id)},`,
		`\t\tslashCommands: [`,
		`\t\t\t{`,
		`\t\t\t\tcommand: "/${id.replace(/[^a-z0-9-]/g, "-")}",`,
		`\t\t\t\tdescription: ${JSON.stringify(title)},`,
		`\t\t\t\tasync execute(args) {`,
		`\t\t\t\t\tconst data = await host.api("/api/plugins/${id}/ping");`,
		`\t\t\t\t\treturn { notice: \`${title}: \${args || JSON.stringify(data)}\` };`,
		`\t\t\t\t},`,
		`\t\t\t},`,
		`\t\t],`,
		`\t});`,
		`}`,
		``,
	].join("\n");
}

async function validatePluginModule(
	agentDir: string,
	modulePath: string,
): Promise<{
	valid: boolean;
	resolvedPath?: string;
	apiVersion?: unknown;
	requires?: readonly string[];
	errors: string[];
}> {
	const errors: string[] = [];
	let resolvedPath: string;
	try {
		resolvedPath = resolveExternalPluginEntry(agentDir, modulePath);
	} catch (error) {
		return {
			valid: false,
			errors: [error instanceof Error ? error.message : "Failed to resolve plugin module path"],
		};
	}
	let loaded: Record<string, unknown>;
	try {
		const ext = extname(resolvedPath).toLowerCase();
		if (ext === ".cjs") {
			const req = createRequire(import.meta.url);
			delete req.cache[resolvedPath];
			const mod = req(resolvedPath) as unknown;
			loaded = mod && typeof mod === "object" ? (mod as Record<string, unknown>) : {};
		} else {
			const href = `${pathToFileURL(resolvedPath).href}?validate=${Date.now()}-${randomUUID()}`;
			const mod = (await import(href)) as Record<string, unknown>;
			loaded =
				mod.default && typeof mod.default === "object" && !("activate" in mod)
					? (mod.default as Record<string, unknown>)
					: mod;
		}
	} catch (error) {
		return {
			valid: false,
			resolvedPath,
			errors: [`Module load failed: ${error instanceof Error ? error.message : String(error)}`],
		};
	}
	if (loaded.apiVersion !== 2) {
		errors.push(`Expected apiVersion === 2, got ${String(loaded.apiVersion)}`);
	}
	if (typeof loaded.activate !== "function") {
		errors.push("Expected exported activate(ctx) function");
	}
	if (loaded.requires !== undefined) {
		if (!Array.isArray(loaded.requires) || !loaded.requires.every((item) => typeof item === "string")) {
			errors.push("Expected requires to be an array of plugin ID strings");
		}
	}
	return {
		valid: errors.length === 0,
		resolvedPath,
		apiVersion: loaded.apiVersion,
		requires: Array.isArray(loaded.requires) ? (loaded.requires as string[]) : undefined,
		errors,
	};
}

async function writePluginsJsonAtomic(path: string, config: Map<string, PluginChoice>): Promise<void> {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, `${JSON.stringify(Object.fromEntries(config), null, 2)}\n`, {
			flag: "wx",
			mode: 0o600,
		});
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

const PLUGIN_CREATOR_GUIDELINES = [
	"When the user asks to create, edit, or install an hCode plugin, DO NOT inspect or search the hCode / hasilan-code repository source code to learn the plugin API. Call plugin_creator(action: 'spec') once to read the official apiVersion 2 specification.",
	"Workflow: plugin_creator(action: 'spec') -> plugin_creator(action: 'scaffold') -> edit generated files under <agentDir>/plugins/<id>/ -> plugin_creator(action: 'validate') -> plugin_creator(action: 'install') (shows user approval card and hot-reloads immediately).",
].join(" ");

const PLUGIN_CREATOR_SPEC = `# hCode Plugin Specification (apiVersion: 2)

Do NOT read the hCode source repository to write plugins. Everything needed is specified here.

## 1. Workflow
1. plugin_creator({ action: "scaffold", id: "my-plugin", title: "表示名", description: "説明", template: "tool" | "fullstack" | "theme" | "application" })
   - Creates files under <agentDir>/plugins/<id>/ (entry: plugin.mjs, optional client.mjs or app.js).
2. Edit the generated files directly (pure ESM JavaScript; no TypeScript/JSX build step).
3. plugin_creator({ action: "validate", id: "my-plugin" })
4. plugin_creator({ action: "install", id: "my-plugin" })
   - Shows a user approval card; upon approval, registers in plugins.json and live-mounts without restart.
5. After later edits, run plugin_creator({ action: "reload", id: "my-plugin" }). To revert, run plugin_creator({ action: "rollback" }).

## 2. Server Entry (plugin.mjs)
export const apiVersion = 2;
export const hotReloadable = true;
export const meta = {
  label: "日本語の表示名",
  description: "プラグインの説明",
  category: "tools", // "tools" | "workspace" | "sessions" | "core"
};

export function activate(ctx) {
  // 1) Agent tools
  ctx.registerTools((session) => [
    {
      name: "my_tool",
      label: "My Tool",
      description: "What the tool does",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
      async execute(_toolCallId, params) {
        return { content: [{ type: "text", text: "result" }], details: {} };
      },
    },
  ]);

  // 2) HTTP API routes
  ctx.registerApi(async (req, res, url, parts) => {
    if (url.pathname === "/api/plugins/my-plugin/data" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return true;
    }
    return false;
  });

  // 3) Scoped config & secrets
  // await ctx.config.get() / ctx.config.set(obj) / ctx.config.patch(partial)
  // await ctx.secrets.get(key) / ctx.secrets.set(key, val) / ctx.secrets.delete(key)

  // 4) Agent lifecycle hooks
  // ctx.registerHooks({ beforePrompt, afterPrompt, beforeToolCall, afterToolCall, onCompaction, systemPromptGuidelines })

  // 5) Theme (optional)
  // ctx.registerTheme({ title: "My Theme", dark: { background, foreground, accent, contrast }, light: { ... } })

  // 6) Client UI module (optional, plain browser ESM, no JSX)
  ctx.registerClientModule("client.mjs");

  // 7) Full workspace panel or application replacement (optional, plain DOM script)
  // ctx.registerPanel({ title: "My Panel", script: "panel.js" }) // or scope: "application"
}

## 3. Client Module (client.mjs, plain ESM, NO JSX)
activateClient(host) receives:
- host.registerClientPlugin(plugin) -> returns cleanup function (return it from activateClient)
- host.React -> { createElement, Fragment, useState, useEffect, useCallback, useMemo, useRef }
- host.api(path) (GET JSON), host.command(path, body, method) (POST/PATCH/PUT/DELETE JSON)
- host.events -> { on(event, fn), emit(event, payload) }

Supported ClientPlugin fields:
- id: must match server plugin ID
- order: optional number
- slots: functions (ctx) => ReactNode for:
  - homeWidgets (home screen cards)
  - cornerActions (top-right icon buttons)
  - composerDock (bar above composer)
  - composerHeader, composerControls, sidebarActions, conversationHeader, overlays
- settingsTabs: [{ id, label, icon, order, render(ctx) }]
- detailTabs: [{ tabType, label, icon, create(workspaceId), render(props) }]
- detailViews: [{ id, label, icon, order, render(ctx) }]
- slashCommands: [{ command: "/my-cmd", description, execute(args, ctx) }]
- keybindings: [{ id, label, defaultKeys, run(ctx) }]
- toolRenderers, surfaceRenderers

Example client.mjs widget using host.React.createElement:
export default function activateClient(host) {
  const { createElement: h, useState } = host.React;
  function MyWidget() {
    const [count, setCount] = useState(0);
    return h("section", { style: { padding: "12px", borderRadius: "10px", border: "1px solid var(--border)" } },
      h("strong", null, "Counter: " + count),
      h("button", { type: "button", onClick: () => setCount((c) => c + 1), style: { marginLeft: "8px" } }, "+1"),
    );
  }
  return host.registerClientPlugin({
    id: "my-plugin",
    slots: { homeWidgets: () => h(MyWidget) },
  });
}
`;

export function pluginCreatorPlugin(agentDir: string, getRuntime: () => CreatorRuntime): ServerPlugin {
	const pluginsDir = resolve(agentDir, "plugins");
	const configPath = join(agentDir, "plugins.json");
	const backupPath = join(agentDir, BACKUP_FILE);

	async function saveBackup(installedId: string): Promise<void> {
		const existed = existsSync(configPath);
		const raw = existed ? await readFile(configPath, "utf8") : undefined;
		const backup: CreatorBackup = {
			existed,
			raw,
			installedIds: [installedId],
			createdAt: new Date().toISOString(),
		};
		await writeFile(backupPath, `${JSON.stringify(backup, null, 2)}\n`, { mode: 0o600 });
	}

	async function performRollback(): Promise<{ rolledBack: boolean; removedIds: string[]; message: string }> {
		if (!existsSync(backupPath)) {
			return { rolledBack: false, removedIds: [], message: "ロールバック用のバックアップがありません。" };
		}
		const backup = JSON.parse(await readFile(backupPath, "utf8")) as CreatorBackup;
		const runtime = getRuntime();
		const previousIds = new Set<string>(backup.installedIds);
		if (backup.existed && typeof backup.raw === "string") {
			const temp = `${configPath}.${randomUUID()}.tmp`;
			try {
				await writeFile(temp, backup.raw, { flag: "wx", mode: 0o600 });
				await rename(temp, configPath);
			} finally {
				await rm(temp, { force: true });
			}
		} else {
			await rm(configPath, { force: true });
		}
		const removedIds: string[] = [];
		for (const id of previousIds) {
			if (runtime.removePlugin) {
				await runtime.removePlugin(id);
				removedIds.push(id);
			}
		}
		await rm(backupPath, { force: true });
		return {
			rolledBack: true,
			removedIds,
			message: `plugins.json をロールバックしました（解除: ${removedIds.join(", ") || "なし"}）。`,
		};
	}

	async function listCreatedPlugins() {
		const runtime = getRuntime();
		const statusById = new Map(runtime.profile.plugins.map((entry) => [entry.id, entry]));
		const items: Array<{ id: string; modulePath: string; status: string; files: string[] }> = [];
		if (existsSync(pluginsDir)) {
			const dirs = await readdir(pluginsDir, { withFileTypes: true });
			for (const dirent of dirs) {
				if (!dirent.isDirectory() || !SAFE_PLUGIN_ID.test(dirent.name)) continue;
				const dir = join(pluginsDir, dirent.name);
				const files = (await readdir(dir)).sort();
				const entry = files.find((name) => name === "plugin.mjs" || name === "plugin.js" || name === "plugin.cjs");
				if (!entry) continue;
				const modulePath = `./${relative(agentDir, join(dir, entry)).replaceAll("\\", "/")}`;
				items.push({
					id: dirent.name,
					modulePath,
					status: statusById.get(dirent.name)?.status ?? "unregistered",
					files,
				});
			}
		}
		return {
			pluginsDir,
			hasBackup: existsSync(backupPath),
			items,
		};
	}

	const toolParameters = Type.Object(
		{
			action: Type.Union([
				Type.Literal("spec"),
				Type.Literal("scaffold"),
				Type.Literal("validate"),
				Type.Literal("install"),
				Type.Literal("reload"),
				Type.Literal("rollback"),
				Type.Literal("list"),
			]),
			id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
			title: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
			description: Type.Optional(Type.String({ maxLength: 500 })),
			template: Type.Optional(
				Type.Union([
					Type.Literal("tool"),
					Type.Literal("fullstack"),
					Type.Literal("theme"),
					Type.Literal("application"),
				]),
			),
			modulePath: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
			serverCode: Type.Optional(Type.String({ maxLength: 200_000 })),
			clientCode: Type.Optional(Type.String({ maxLength: 200_000 })),
			clientFilename: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
		},
		{ additionalProperties: false },
	);

	return defineServerPlugin({
		apiVersion: 2,
		hotReloadable: true,
		meta: PLUGIN_CREATOR_META,
		activate(ctx) {
			ctx.registerHooks({
				systemPromptGuidelines: () => [PLUGIN_CREATOR_GUIDELINES],
			});
			ctx.onServiceAvailable(CORE_SERVICES.surfaces, (surfaces) =>
				surfaces.registerHandler<PluginCustomSurface>(`${PLUGIN_CREATOR_ID}:${APPROVAL_SURFACE_TYPE}`, {
					handleAction({ sessionId, surface, action }) {
						if (action.type !== "plugin_action") {
							throw new Error("Unsupported action for plugin install approval surface");
						}
						if (action.action !== "approve" && action.action !== "reject") {
							throw new Error(`Unsupported plugin install action: ${action.action}`);
						}
						const approved = action.action === "approve";
						const updated: PluginCustomSurface = {
							...surface,
							status: approved ? "approved" : "rejected",
							updatedAt: new Date().toISOString(),
						};
						surfaces.upsert(sessionId, updated, true);
						surfaces.resolveDecision<PluginInstallDecision>(
							sessionId,
							surface.surfaceId,
							approved
								? { approved: true }
								: { approved: false, reason: "ユーザーがインストールを却下しました。" },
						);
						return updated;
					},
				}),
			);

			ctx.registerApi(async (request, response, url) => {
				if (url.pathname === `/api/plugins/${PLUGIN_CREATOR_ID}/list`) {
					if (request.method !== "GET") throw new HttpError(405, "Method is not allowed");
					sendJson(response, 200, await listCreatedPlugins());
					return true;
				}
				if (url.pathname === `/api/plugins/${PLUGIN_CREATOR_ID}/rollback`) {
					if (request.method !== "POST") throw new HttpError(405, "Method is not allowed");
					sendJson(response, 200, await performRollback());
					return true;
				}
				return false;
			});

			ctx.registerTools((session) => [
				{
					name: "plugin_creator",
					label: "Plugin Creator",
					description:
						"Create, validate, live-install (with user approval), reload, list, or roll back local hCode apiVersion 2 plugins.",
					parameters: toolParameters,
					async execute(_toolCallId, rawParams, signal) {
						const params = rawParams as Static<typeof toolParameters>;
						const action = params.action;
						if (action === "spec") {
							return {
								content: [{ type: "text", text: PLUGIN_CREATOR_SPEC }],
								details: { apiVersion: 2 },
							};
						}
						if (action === "list") {
							const listed = await listCreatedPlugins();
							return {
								content: [{ type: "text", text: JSON.stringify(listed, null, 2) }],
								details: listed,
							};
						}
						if (action === "rollback") {
							const result = await performRollback();
							return {
								content: [{ type: "text", text: result.message }],
								details: result,
							};
						}
						if (action === "scaffold") {
							const id = assertValidPluginId(params.id ?? "");
							const title = params.title?.trim() || id;
							const description = params.description?.trim() || `${title} custom plugin`;
							const template = params.template ?? "tool";
							const targetDir = resolve(pluginsDir, id);
							const rel = relative(pluginsDir, targetDir);
							if (rel.startsWith("..") || isAbsolute(rel)) {
								throw new Error("Invalid plugin directory path");
							}
							await mkdir(targetDir, { recursive: true });
							const serverPath = join(targetDir, "plugin.mjs");
							const serverContent =
								params.serverCode ?? pluginTemplateServerCode(id, title, description, template);
							await writeFile(serverPath, serverContent, "utf8");
							const writtenFiles = ["plugin.mjs"];
							if (params.clientCode !== undefined || template === "fullstack" || template === "application") {
								const clientName =
									params.clientFilename ?? (template === "application" ? "app.js" : "client.mjs");
								if (clientName.includes("/") || clientName.includes("\\") || clientName.includes("..")) {
									throw new Error("Invalid clientFilename");
								}
								const clientContent =
									params.clientCode ??
									pluginTemplateClientCode(
										id,
										title,
										template === "application" ? "application" : "fullstack",
									);
								await writeFile(join(targetDir, clientName), clientContent, "utf8");
								writtenFiles.push(clientName);
							}
							const modulePath = `./plugins/${id}/plugin.mjs`;
							const details = { id, directory: targetDir, modulePath, files: writtenFiles };
							return {
								content: [
									{
										type: "text",
										text: `Scaffolded plugin "${id}" at ${modulePath} (${writtenFiles.join(", ")}).`,
									},
								],
								details,
							};
						}
						if (action === "validate") {
							const modulePath =
								params.modulePath ??
								(params.id ? `./plugins/${assertValidPluginId(params.id)}/plugin.mjs` : "");
							if (!modulePath) throw new Error("modulePath or id is required for validate");
							const result = await validatePluginModule(agentDir, modulePath);
							return {
								content: [
									{
										type: "text",
										text: result.valid
											? `Validation passed for ${modulePath} (apiVersion: ${result.apiVersion}).`
											: `Validation failed for ${modulePath}:\n- ${result.errors.join("\n- ")}`,
									},
								],
								details: result,
							};
						}
						if (action === "reload") {
							const id = assertValidPluginId(params.id ?? "");
							const runtime = getRuntime();
							const config = readPluginChoices(configPath);
							const modulePath = params.modulePath ?? config.get(id)?.module;
							if (!modulePath) throw new Error(`Plugin "${id}" has no registered module path.`);
							const validation = await validatePluginModule(agentDir, modulePath);
							if (!validation.valid) {
								throw new Error(`Validation failed before reload: ${validation.errors.join("; ")}`);
							}
							if (!runtime.addPlugin) throw new Error("Live plugin reload is unavailable in this host.");
							await runtime.addPlugin(id, modulePath);
							const status = runtime.profile.plugins.find((entry) => entry.id === id);
							return {
								content: [
									{ type: "text", text: `Reloaded plugin "${id}" (status: ${status?.status ?? "unknown"}).` },
								],
								details: { id, modulePath, status },
							};
						}
						// action === "install"
						const id = assertValidPluginId(params.id ?? "");
						const modulePath = params.modulePath ?? `./plugins/${id}/plugin.mjs`;
						const validation = await validatePluginModule(agentDir, modulePath);
						if (!validation.valid) {
							throw new Error(`Validation failed before install: ${validation.errors.join("; ")}`);
						}
						const surfaces = ctx.getService(CORE_SERVICES.surfaces);
						if (!surfaces) {
							throw new Error("Surface service is unavailable for user approval.");
						}
						const surfaceId = `plugin-install-${randomUUID()}`;
						const now = new Date().toISOString();
						const approvalSurface: PluginCustomSurface = {
							kind: "plugin_custom",
							surfaceId,
							sessionId: session.sessionId,
							pluginId: PLUGIN_CREATOR_ID,
							surfaceType: APPROVAL_SURFACE_TYPE,
							title: `プラグインをインストール: ${id}`,
							status: "pending",
							payload: {
								id,
								modulePath,
								description: `ローカルプラグイン "${id}" (${modulePath}) を plugins.json に登録してライブ読み込みします。`,
								actions: [
									{ action: "approve", label: "承認してインストール", primary: true },
									{ action: "reject", label: "却下" },
								],
							},
							createdAt: now,
							updatedAt: now,
						};
						surfaces.upsert(session.sessionId, approvalSurface, true);
						const decision = await surfaces.waitForDecision<PluginInstallDecision>(session.sessionId, surfaceId, {
							signal,
							onCancel: (reason) => ({
								approved: false,
								reason: reason ?? "インストール承認がキャンセルされました。",
							}),
						});
						if (!decision.approved) {
							return {
								content: [
									{
										type: "text",
										text: decision.reason ?? `プラグイン "${id}" のインストールが却下されました。`,
									},
								],
								details: { installed: false, rejected: true, id, modulePath },
							};
						}
						const runtime = getRuntime();
						if (!runtime.addPlugin) throw new Error("Live plugin installation is unavailable in this host.");
						await saveBackup(id);
						const config = readPluginChoices(configPath);
						config.set(id, { module: modulePath, enabled: true });
						await writePluginsJsonAtomic(configPath, config);
						try {
							await runtime.addPlugin(id, modulePath);
						} catch (error) {
							await performRollback();
							throw error;
						}
						const status = runtime.profile.plugins.find((entry) => entry.id === id);
						if (!status || status.status !== "enabled") {
							const reason = status?.reason ?? status?.lastError ?? "Plugin did not activate";
							await performRollback();
							return {
								content: [
									{
										type: "text",
										text: `プラグイン "${id}" の起動に失敗したためロールバックしました: ${reason}`,
									},
								],
								details: { installed: false, rolledBack: true, id, modulePath, reason },
							};
						}
						return {
							content: [
								{ type: "text", text: `プラグイン "${id}" を承認付きでインストールし、ライブ有効化しました。` },
							],
							details: { installed: true, id, modulePath, status },
						};
					},
				},
			]);
		},
	});
}
