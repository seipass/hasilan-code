import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type ExtensionAPI, type ExtensionContext, loadMcpConfig } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BUILTIN_CLIENT_PLUGINS,
	resolveActiveSettingsTabContributions,
	resolveActiveToolRenderer,
} from "../src/client/plugins/registry.tsx";
import { createBuiltinPluginCatalog } from "../src/server/plugins/builtin-catalog.ts";
import { codemodeToolsPlugin, toolSearchPlugin } from "../src/server/plugins/codemode-tools.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import {
	createEffectScope,
	createPluginServiceRegistry,
	type PluginApi,
	type PluginContext,
} from "../src/server/plugins/kernel.ts";
import { type McpServersResponse, mcpToolsPlugin, PROJECT_MCP_CONFIG_DIRS } from "../src/server/plugins/mcp-tools.ts";
import type { PiExtensionFactory, ToolSession } from "../src/server/plugins/session.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import {
	CODEMODE_TOOLS_ID,
	MCP_TOOLS_ID,
	type PluginProfile,
	TOOL_SEARCH_ID,
	WORKSPACE_UI_ID,
} from "../src/shared/plugin-profile.ts";

interface MockResponse {
	statusCode: number;
	headers: Record<string, string | number>;
	body: unknown;
}

async function invokeApi(
	handlers: PluginApi[],
	method: string,
	urlPath: string,
	body?: unknown,
): Promise<{ handled: boolean; response: MockResponse }> {
	const reqStream = new PassThrough();
	const rawBody = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
	const request = Object.assign(reqStream, {
		method,
		url: urlPath,
		headers:
			rawBody === undefined
				? {}
				: {
						"content-type": "application/json",
						"content-length": String(rawBody.length),
					},
	}) as unknown as IncomingMessage;
	if (rawBody !== undefined) {
		queueMicrotask(() => reqStream.end(rawBody));
	} else {
		queueMicrotask(() => reqStream.end());
	}

	const chunks: Buffer[] = [];
	const mock: MockResponse = { statusCode: 200, headers: {}, body: undefined };
	const response = {
		writeHead(status: number, headers?: Record<string, string | number>) {
			mock.statusCode = status;
			if (headers) mock.headers = headers;
			return response;
		},
		end(data?: Buffer | string) {
			if (data !== undefined) chunks.push(typeof data === "string" ? Buffer.from(data, "utf8") : data);
			const text = Buffer.concat(chunks).toString("utf8");
			mock.body = text ? (JSON.parse(text) as unknown) : undefined;
			return response;
		},
	} as unknown as ServerResponse;

	const url = new URL(`http://127.0.0.1:3080${urlPath}`);
	const parts = url.pathname.split("/").filter(Boolean);
	for (const handler of handlers) {
		const handled = await handler(request, response, url, parts);
		if (handled) return { handled: true, response: mock };
	}
	return { handled: false, response: mock };
}

function createTestContext(agentDir: string, cwd: string, files?: WorkspaceFiles) {
	const scope = createEffectScope();
	const services = createPluginServiceRegistry();
	services.provide(CORE_SERVICES.agentDir, agentDir);
	services.provide(CORE_SERVICES.cwd, cwd);
	if (files) services.provide(CORE_SERVICES.files, files);

	const apiHandlers: PluginApi[] = [];
	const piExtensionCount = { value: 0 };
	const activePiExtensions = new Set<PiExtensionFactory>();

	const ctx: PluginContext = {
		pluginId: "test-plugin",
		agentDir,
		scope,
		registerTools: () => () => {},
		registerPiExtension: (factory) => {
			piExtensionCount.value++;
			activePiExtensions.add(factory);
			const dispose = () => {
				activePiExtensions.delete(factory);
			};
			scope.onDispose(dispose);
			return dispose;
		},
		registerContext: () => () => {},
		registerProviders: () => () => {},
		registerApi: (handler) => {
			apiHandlers.push(handler);
			const dispose = () => {
				const index = apiHandlers.indexOf(handler);
				if (index >= 0) apiHandlers.splice(index, 1);
			};
			scope.onDispose(dispose);
			return dispose;
		},
		registerWebSocket: () => () => {},
		registerPanel: () => () => {},
		registerClientModule: () => () => {},
		registerTheme: () => () => {},
		registerSessionStorage: async () => () => {},
		registerHooks: () => () => {},
		registerActivityReporter: () => () => {},
		registerConfigHandler: () => () => {},
		registerHarnessMode: () => () => {},
		config: {
			get: async () => undefined,
			getSync: () => undefined,
			set: async () => {
				throw new Error("not used");
			},
			patch: async () => {
				throw new Error("not used");
			},
			delete: async () => false,
		},
		secrets: {
			get: async () => undefined,
			set: async () => {},
			delete: async () => false,
			has: async () => false,
			keys: async () => [],
		},
		provideService: (key, value) => services.provide(key, value),
		getService: (key) => services.get(key),
		requireService: (key) => services.require(key),
		onServiceAvailable: () => () => {},
		onSessionClose: () => () => {},
	};

	return { ctx, scope, apiHandlers, piExtensionCount, activePiExtensions };
}

describe("MCP / CodeMode / ToolSearch plugins", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function createTempWorkspace() {
		const root = mkdtempSync(join(tmpdir(), "hcode-mcp-plugin-"));
		dirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "workspace");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		return { agentDir, cwd };
	}

	it("registers all three plugins lazily in builtin-catalog.ts with hotReloadable metadata", () => {
		const catalog = createBuiltinPluginCatalog("/tmp/agent", () => {
			throw new Error("should not evaluate runtime");
		});
		for (const id of [MCP_TOOLS_ID, CODEMODE_TOOLS_ID, TOOL_SEARCH_ID]) {
			const spec = catalog.get(id);
			expect(spec).toBeDefined();
			expect(spec?.hotReloadable).toBe(true);
			expect(spec?.meta?.category).toBe("tools");
			expect(spec?.meta?.label.length).toBeGreaterThan(0);
		}
	});

	it("activates and disposes mcp-tools, codemode-tools, and tool-search cleanly via EffectScope", async () => {
		const { agentDir, cwd } = createTempWorkspace();
		const test = createTestContext(agentDir, cwd);

		await mcpToolsPlugin().activate(test.ctx);
		await codemodeToolsPlugin().activate(test.ctx);
		await toolSearchPlugin().activate(test.ctx);

		expect(test.piExtensionCount.value).toBe(3);
		expect(test.activePiExtensions.size).toBe(3);
		expect(test.apiHandlers).toHaveLength(1);

		await test.scope.dispose();
		expect(test.activePiExtensions.size).toBe(0);
		expect(test.apiHandlers).toHaveLength(0);
	});

	it("gives .hasilan-code/mcp.json precedence over .pi/mcp.json via shared loadMcpConfig", () => {
		const { agentDir, cwd } = createTempWorkspace();
		mkdirSync(join(cwd, ".hasilan-code"), { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { globalOne: { command: "g-bin" }, shared: { command: "g-shared" } } }),
		);
		writeFileSync(
			join(cwd, ".pi", "mcp.json"),
			JSON.stringify({ mcpServers: { piOne: { command: "pi-bin" }, shared: { command: "pi-shared" } } }),
		);
		writeFileSync(
			join(cwd, ".hasilan-code", "mcp.json"),
			JSON.stringify({ mcpServers: { shared: { command: "hcode-shared", exposure: "direct" } } }),
		);

		const loaded = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			projectConfigDirNames: PROJECT_MCP_CONFIG_DIRS,
		});
		expect(loaded.errors).toEqual([]);
		expect(loaded.projectConfig).toBe(join(cwd, ".hasilan-code", "mcp.json"));
		const byName = new Map(loaded.servers.map((entry) => [entry.name, entry]));
		expect(byName.get("globalOne")?.scope).toBe("global");
		expect(byName.get("piOne")?.source).toBe(join(cwd, ".pi", "mcp.json"));
		expect(byName.get("shared")?.config).toEqual({ command: "hcode-shared", exposure: "direct" });
		expect(byName.get("shared")?.source).toBe(join(cwd, ".hasilan-code", "mcp.json"));
	});

	it("respects extCtx.isProjectTrusted() when loading MCP servers in createMcpExtension", async () => {
		const { agentDir, cwd } = createTempWorkspace();
		mkdirSync(join(cwd, ".hasilan-code"), { recursive: true });
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { globalSrv: { command: "g-cmd" } } }));
		writeFileSync(
			join(cwd, ".hasilan-code", "mcp.json"),
			JSON.stringify({ mcpServers: { projectSrv: { command: "p-cmd" } } }),
		);

		const test = createTestContext(agentDir, cwd);
		await mcpToolsPlugin().activate(test.ctx);
		const [factory] = [...test.activePiExtensions];
		expect(factory).toBeDefined();
		const ext = factory?.({} as ToolSession);
		expect(ext).toBeDefined();

		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		const mockApi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
				handlers.set(event, handler);
			},
			registerTool: vi.fn(),
			registerToolRenderer: vi.fn(),
			registerCommand: vi.fn(),
			getMcpServers: () => [],
			getAllTools: () => [],
			getActiveTools: () => [],
			setActiveTools: vi.fn(),
		} as unknown as ExtensionAPI;

		await ext?.(mockApi);
		const onSessionStart = handlers.get("session_start");
		expect(onSessionStart).toBeDefined();

		const notify = vi.fn();
		const untrustedIsTrusted = vi.fn(() => false);
		const untrustedCtx = {
			cwd,
			isProjectTrusted: untrustedIsTrusted,
			ui: { notify },
		} as unknown as ExtensionContext;
		await onSessionStart?.({ type: "session_start" }, untrustedCtx);
		expect(untrustedIsTrusted).toHaveBeenCalled();

		const beforeAgentStart = handlers.get("before_agent_start");
		expect(beforeAgentStart).toBeDefined();
		const untrustedSections: Record<string, string> = {};
		await beforeAgentStart?.({ systemPromptOptions: { sections: untrustedSections } }, untrustedCtx);
		expect(untrustedSections.mcp_servers).toContain("mcp__globalSrv");
		expect(untrustedSections.mcp_servers).not.toContain("mcp__projectSrv");

		await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, untrustedCtx);

		// Trusted: both globalSrv and projectSrv appear.
		const trustedIsTrusted = vi.fn(() => true);
		const trustedCtx = {
			cwd,
			isProjectTrusted: trustedIsTrusted,
			ui: { notify },
		} as unknown as ExtensionContext;
		await onSessionStart?.({ type: "session_start" }, trustedCtx);
		expect(trustedIsTrusted).toHaveBeenCalled();

		const trustedSections: Record<string, string> = {};
		await beforeAgentStart?.({ systemPromptOptions: { sections: trustedSections } }, trustedCtx);
		expect(trustedSections.mcp_servers).toContain("mcp__globalSrv");
		expect(trustedSections.mcp_servers).toContain("mcp__projectSrv");

		await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, trustedCtx);
		await test.scope.dispose();
	});

	it("handles GET, POST, PATCH, and DELETE /api/mcp/servers across global and project scopes", async () => {
		const { agentDir, cwd } = createTempWorkspace();
		const files = new WorkspaceFiles();
		const ws = await files.register(cwd, "ws-1");
		const test = createTestContext(agentDir, cwd, files);
		await mcpToolsPlugin().activate(test.ctx);

		// Empty GET
		const initial = await invokeApi(test.apiHandlers, "GET", `/api/mcp/servers?workspaceId=${ws.id}`);
		expect(initial.handled).toBe(true);
		expect(initial.response.statusCode).toBe(200);
		expect((initial.response.body as McpServersResponse).servers).toEqual([]);

		// POST global stdio server
		const createdGlobal = await invokeApi(test.apiHandlers, "POST", "/api/mcp/servers", {
			name: "fs",
			scope: "global",
			transport: "stdio",
			command: "npx",
			args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
			description: "Local FS",
		});
		expect(createdGlobal.response.statusCode).toBe(201);
		expect(existsSync(join(agentDir, "mcp.json"))).toBe(true);

		// POST project HTTP server (writes to .hasilan-code/mcp.json)
		const createdProject = await invokeApi(test.apiHandlers, "POST", "/api/mcp/servers", {
			name: "docs",
			scope: "project",
			workspaceId: ws.id,
			transport: "http",
			url: "https://example.com/mcp",
			exposure: "deferred",
		});
		expect(createdProject.response.statusCode).toBe(201);
		const projectJsonPath = join(cwd, ".hasilan-code", "mcp.json");
		expect(existsSync(projectJsonPath)).toBe(true);
		const projectParsed = JSON.parse(readFileSync(projectJsonPath, "utf8")) as {
			mcpServers: Record<string, { url?: string; exposure?: string }>;
		};
		expect(projectParsed.mcpServers.docs).toEqual({
			url: "https://example.com/mcp",
			exposure: "deferred",
		});

		// PATCH enabled and exposure
		const patched = await invokeApi(test.apiHandlers, "PATCH", `/api/mcp/servers/docs?workspaceId=${ws.id}`, {
			enabled: false,
			exposure: "direct",
		});
		expect(patched.response.statusCode).toBe(200);
		const patchedServer = (patched.response.body as { server: { enabled: boolean; exposure: string } }).server;
		expect(patchedServer.enabled).toBe(false);
		expect(patchedServer.exposure).toBe("direct");

		// GET returns both
		const listed = await invokeApi(test.apiHandlers, "GET", `/api/mcp/servers?workspaceId=${ws.id}`);
		expect((listed.response.body as McpServersResponse).servers.map((s) => s.name)).toEqual(["fs", "docs"]);

		// DELETE project server
		const deleted = await invokeApi(test.apiHandlers, "DELETE", `/api/mcp/servers/docs?workspaceId=${ws.id}`);
		expect(deleted.response.statusCode).toBe(200);
		expect((deleted.response.body as McpServersResponse).servers.map((s) => s.name)).toEqual(["fs"]);

		await test.scope.dispose();
	});

	it("exposes client MCP settings tab and CodeMode tool renderer only when plugins are active", () => {
		const activeProfile: PluginProfile = {
			activeIds: [WORKSPACE_UI_ID, MCP_TOOLS_ID, CODEMODE_TOOLS_ID],
			panels: [],
			clientModules: [],
			themes: [],
			plugins: [],
			persistentSessions: true,
			application: { kind: "built-in" },
		};
		const inactiveProfile: PluginProfile = { ...activeProfile, activeIds: [WORKSPACE_UI_ID] };

		expect(resolveActiveSettingsTabContributions(activeProfile, BUILTIN_CLIENT_PLUGINS).map((t) => t.id)).toContain(
			"mcp",
		);
		expect(
			resolveActiveSettingsTabContributions(inactiveProfile, BUILTIN_CLIENT_PLUGINS).map((t) => t.id),
		).not.toContain("mcp");

		const renderer = resolveActiveToolRenderer("codemode", activeProfile.activeIds, BUILTIN_CLIENT_PLUGINS);
		expect(renderer?.label).toBe("CodeMode");
		expect(renderer?.summarize?.({ code: "const x = await tools.read({ path: 'a.ts' });\nreturn x;" })).toContain(
			"tools.read",
		);
		expect(
			renderer?.resultNote?.(undefined, {
				calls: [{ id: "1/1", name: "read", args: "{}", status: "ok" }],
			}),
		).toBe("1 call");
		expect(resolveActiveToolRenderer("codemode", inactiveProfile.activeIds, BUILTIN_CLIENT_PLUGINS)).toBeUndefined();
	});
});
