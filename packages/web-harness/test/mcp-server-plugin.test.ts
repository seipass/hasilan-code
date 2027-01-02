import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceTokenStore } from "../src/server/device-tokens.ts";
import { createHttpHost, getRequestAuthScope } from "../src/server/http-host.ts";
import { normalizeAndValidateMcpApiPath } from "../src/server/mcp-server/api-bridge.ts";
import { parseMcpCliArgs, runMcpDoctor, runStdioMcpBridge } from "../src/server/mcp-server/cli.ts";
import {
	installMcpClient,
	listMcpClientStatuses,
	removeCodexMcpSection,
	uninstallMcpClient,
	upsertCodexMcpSection,
} from "../src/server/mcp-server/client-installer.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import { mcpServerPlugin } from "../src/server/plugins/mcp-server.ts";
import { loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { SurfaceManager } from "../src/server/surface-manager.ts";
import { CANVAS_ID, MCP_SERVER_ID, SUDO_ASKPASS_ID, TERMINAL_ID } from "../src/shared/plugin-profile.ts";
import { SUDO_AUTH_SURFACE_TYPE } from "../src/shared/sudo-askpass.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

async function createTestMcpHost() {
	const root = await makeTempDir("hcode-mcp-host-");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	await mkdir(agentDir, { recursive: true });
	await mkdir(homeDir, { recursive: true });
	await mkdir(join(homeDir, ".cursor"), { recursive: true });
	await mkdir(join(homeDir, ".codex"), { recursive: true });

	const deviceTokens = new DeviceTokenStore(agentDir);
	const surfaces = new SurfaceManager({
		getManager: () => undefined,
		getRunId: () => undefined,
		onChanged: () => undefined,
	});

	const workspaces = [{ id: "ws-1", name: "demo", path: root }];
	const sessions = new Map<string, { sessionId: string; workspaceId: string; title: string; messages: unknown[] }>();
	const sudoOrigins = new Map<string, "gui" | "mcp">();
	let activeIds = [MCP_SERVER_ID, CANVAS_ID, TERMINAL_ID, SUDO_ASKPASS_ID];
	const profileListeners = new Set<() => void>();

	let origin = "";
	let launchUrl = "";

	const hostRuntime = {
		getOrigin: () => origin || undefined,
		getLanOrigins: () => ["http://100.64.0.10:3080"],
		getLaunchUrl: () => launchUrl || undefined,
		getDeviceTokens: () => deviceTokens,
		getRequestScope: (req: import("node:http").IncomingMessage) => getRequestAuthScope(req),
		getPluginProfile: () => ({
			activeIds,
			panels: [],
			clientModules: [],
			themes: [],
			plugins: [],
			persistentSessions: true,
			application: { kind: "built-in" as const },
		}),
		onPluginProfileChanged: (listener: () => void) => {
			profileListeners.add(listener);
			return () => profileListeners.delete(listener);
		},
	};

	const fakeRegistry = {
		listWorkspaces: () => workspaces,
		list: (workspaceId?: string) =>
			[...sessions.values()].filter((s) => !workspaceId || s.workspaceId === workspaceId),
		page: (sessionId: string) => {
			const s = sessions.get(sessionId);
			if (!s) throw new Error("Session not found");
			return { ...s, surfaces: surfaces.list(sessionId), currentRun: null, latestRun: null };
		},
		subscribe: () => () => {},
	};

	const prompted: { sessionId: string; text: string; mode?: string }[] = [];
	const fakeTeams = {
		prompt: async (sessionId: string, opts: { text: string; mode?: string }) => {
			prompted.push({ sessionId, text: opts.text, mode: opts.mode });
			return { runId: "run-mcp-1", disposition: "started" };
		},
	};

	const fakeSudoAskpass = {
		prepareSessionEnv: async () => undefined,
		setSessionOrigin: (sessionId: string, value: "gui" | "mcp") => {
			sudoOrigins.set(sessionId, value);
		},
		getSessionOrigin: (sessionId: string) => sudoOrigins.get(sessionId) ?? "gui",
		clearCachedPassword: () => undefined,
	};

	const profile = await loadServerProfile(
		agentDir,
		new Map([
			[
				MCP_SERVER_ID,
				{
					id: MCP_SERVER_ID,
					hotReloadable: true,
					load: () =>
						mcpServerPlugin({
							installerEnv: {
								platform: "linux",
								homeDir,
								env: { HOME: homeDir, CODEX_HOME: join(homeDir, ".codex") },
								hasBinary: () => false,
								stdioOverride: {
									command: "hsc",
									args: ["mcp"],
									displayCommand: "hsc mcp",
									usesPathBinary: true,
								},
							},
							tailscaleAdapter: {
								getInterfaceIps: () => [],
								runTailscale: async () => ({
									ok: false,
									stdout: "",
									stderr: "tailscale command not found",
									notFound: true,
								}),
							},
						}),
				},
			],
		]),
		{
			initialServices(services) {
				services.provide(CORE_SERVICES.hostRuntime, hostRuntime);
				services.provide(CORE_SERVICES.surfaces, surfaces);
				services.provide(CORE_SERVICES.registry, fakeRegistry as never);
				services.provide(CORE_SERVICES.teams, fakeTeams as never);
				services.provide(CORE_SERVICES.sudoAskpass, fakeSudoAskpass);
			},
		},
	);

	const host = createHttpHost({
		port: 0,
		deviceTokens,
		handleApi: async (request, response, url) => {
			const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
			if (url.pathname === "/api/workspaces" && request.method === "GET") {
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(JSON.stringify(workspaces));
				return true;
			}
			if (url.pathname === "/api/sessions" && request.method === "POST") {
				const created = { sessionId: "sess-1", workspaceId: "ws-1", title: "Created via MCP", messages: [] };
				sessions.set(created.sessionId, created);
				response.writeHead(201, { "Content-Type": "application/json" });
				response.end(JSON.stringify(created));
				return true;
			}
			if (url.pathname === "/api/plugin-config/mcp-server" && request.method === "PATCH") {
				const chunks: Buffer[] = [];
				for await (const chunk of request) chunks.push(Buffer.from(chunk));
				const patch = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
				const saved = await profile.configStore.patch(MCP_SERVER_ID, patch);
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(JSON.stringify(saved));
				return true;
			}
			return profile.handleApi(request, response, url, parts);
		},
	});

	const listening = await host.listen();
	origin = listening.origin;
	launchUrl = listening.launchUrl;

	return {
		root,
		agentDir,
		homeDir,
		origin,
		launchUrl,
		deviceTokens,
		surfaces,
		sessions,
		prompted,
		sudoOrigins,
		setActiveIds(next: string[]) {
			activeIds = next;
			for (const listener of profileListeners) listener();
		},
		async close() {
			await host.close();
			await profile.close();
		},
	};
}

describe("mcp-server plugin, client installer & stdio bridge", () => {
	it("auto-detects AI clients and safely merges/removes JSON and Codex TOML without clobbering sibling servers", async () => {
		const home = await makeTempDir("hcode-mcp-installer-");
		await mkdir(join(home, ".cursor"), { recursive: true });
		await mkdir(join(home, ".codex"), { recursive: true });
		await mkdir(join(home, ".gemini", "antigravity"), { recursive: true });

		// Existing sibling config in Cursor and Codex
		const cursorPath = join(home, ".cursor", "mcp.json");
		await writeFile(
			cursorPath,
			JSON.stringify({ mcpServers: { existing: { command: "npx", args: ["-y", "foo"] } }, theme: "dark" }, null, 2),
			"utf8",
		);
		const codexPath = join(home, ".codex", "config.toml");
		await writeFile(
			codexPath,
			'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-cmd"\nargs = ["--flag"]\n',
			"utf8",
		);

		const envOpt = {
			platform: "linux" as const,
			homeDir: home,
			env: { HOME: home, CODEX_HOME: join(home, ".codex") },
			hasBinary: () => false,
			stdioOverride: {
				command: "hsc",
				args: ["mcp"],
				displayCommand: "hsc mcp",
				usesPathBinary: true,
			},
		};

		const initial = await listMcpClientStatuses(envOpt);
		expect(initial.find((c) => c.id === "cursor")?.detected).toBe(true);
		expect(initial.find((c) => c.id === "codex")?.detected).toBe(true);
		expect(initial.find((c) => c.id === "antigravity")?.detected).toBe(true);
		expect(initial.find((c) => c.id === "windsurf")?.detected).toBe(false);

		// Install Cursor & preserve sibling server + unrelated keys
		const cursorInstalled = await installMcpClient("cursor", envOpt);
		expect(cursorInstalled.installed).toBe(true);
		const cursorDoc = JSON.parse(await readFile(cursorPath, "utf8")) as {
			theme: string;
			mcpServers: Record<string, unknown>;
		};
		expect(cursorDoc.theme).toBe("dark");
		expect(cursorDoc.mcpServers.existing).toEqual({ command: "npx", args: ["-y", "foo"] });
		expect(cursorDoc.mcpServers["hasilan-code"]).toEqual({ command: "hsc", args: ["mcp"] });

		// Install Codex TOML & preserve sibling section
		const codexInstalled = await installMcpClient("codex", envOpt);
		expect(codexInstalled.installed).toBe(true);
		const codexText = await readFile(codexPath, "utf8");
		expect(codexText).toContain('model = "gpt-5"');
		expect(codexText).toContain("[mcp_servers.other]");
		expect(codexText).toContain("[mcp_servers.hasilan-code]");
		expect(codexText).toContain('command = "hsc"');

		// Uninstall cleanly restores without touching sibling servers
		const cursorRemoved = await uninstallMcpClient("cursor", envOpt);
		expect(cursorRemoved.installed).toBe(false);
		const cursorAfter = JSON.parse(await readFile(cursorPath, "utf8")) as {
			mcpServers: Record<string, unknown>;
		};
		expect(cursorAfter.mcpServers.existing).toBeDefined();
		expect(cursorAfter.mcpServers["hasilan-code"]).toBeUndefined();

		const codexRemoved = await uninstallMcpClient("codex", envOpt);
		expect(codexRemoved.installed).toBe(false);
		const codexAfter = await readFile(codexPath, "utf8");
		expect(codexAfter).toContain("[mcp_servers.other]");
		expect(codexAfter).not.toContain("[mcp_servers.hasilan-code]");

		// Direct TOML helper idempotency
		const once = upsertCodexMcpSection("a = 1\n", envOpt.stdioOverride);
		const twice = upsertCodexMcpSection(once, envOpt.stdioOverride);
		expect(twice).toBe(once);
		expect(removeCodexMcpSection(twice).content.trim()).toBe("a = 1");
	});

	it("enforces strict security blocklist and scopes on MCP API paths", () => {
		const surfaces = new SurfaceManager({
			getManager: () => undefined,
			getRunId: () => undefined,
			onChanged: () => undefined,
		});
		surfaces.upsert(
			"s1",
			{
				kind: "plugin_custom",
				surfaceId: "sudo-1",
				sessionId: "s1",
				pluginId: SUDO_ASKPASS_ID,
				surfaceType: SUDO_AUTH_SURFACE_TYPE,
				title: "sudo パスワード入力",
				status: "pending",
				payload: { command: "sudo ls", cwd: "/tmp", attempt: 1, cacheTtlSeconds: 300, timeoutSeconds: 120 },
				createdAt: "",
				updatedAt: "",
			},
			false,
		);

		expect(() => normalizeAndValidateMcpApiPath("/api/device-tokens", "POST", "full", surfaces)).toThrow(
			/操作できません/,
		);
		expect(() => normalizeAndValidateMcpApiPath("/api/credentials/llm/openai", "GET", "full", surfaces)).toThrow(
			/操作できません/,
		);
		expect(() => normalizeAndValidateMcpApiPath("/api/mcp-server/remote-token", "POST", "full", surfaces)).toThrow(
			/操作できません/,
		);
		expect(() =>
			normalizeAndValidateMcpApiPath("/api/sessions/s1/surfaces/sudo-1/action", "POST", "full", surfaces),
		).toThrow(/sudo/);

		expect(() => normalizeAndValidateMcpApiPath("/api/sessions", "POST", "read-only", surfaces)).toThrow(/read-only/);
		expect(normalizeAndValidateMcpApiPath("/api/sessions", "GET", "read-only", surfaces)).toBe("/api/sessions");
		expect(() => normalizeAndValidateMcpApiPath("/api/sessions", "POST", "approve-only", surfaces)).toThrow(
			/approve-only/,
		);
		expect(normalizeAndValidateMcpApiPath("/api/sessions/s1/abort", "POST", "approve-only", surfaces)).toBe(
			"/api/sessions/s1/abort",
		);
	});

	it("handles Streamable HTTP initialize, tools/list, scoped tool calls, MCP sudo origin tagging, and live plugin filtering", async () => {
		const env = await createTestMcpHost();
		try {
			const fullToken = (await env.deviceTokens.issue("full-ai", "full")).token;
			const roToken = (await env.deviceTokens.issue("ro-ai", "read-only")).token;

			// Doctor connectivity test works end-to-end
			const doctor = await runMcpDoctor({
				endpointUrl: `${env.origin}/api/mcp`,
				origin: env.origin,
				headers: { Authorization: `Bearer ${fullToken}` },
				autoStarted: false,
			});
			expect(doctor.ok).toBe(true);
			expect(doctor.toolCount ?? 0).toBeGreaterThanOrEqual(8);
			expect(doctor.resourceCount).toBe(5);

			// Read-only token can list workspaces via MCP, but cannot create sessions
			const roListRes = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${roToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "hcode_workspace", arguments: { action: "list" } },
				}),
			});
			expect(roListRes.status).toBe(200);
			const roListJson = (await roListRes.json()) as { result: { isError?: boolean; content: { text: string }[] } };
			expect(roListJson.result.isError).toBeUndefined();
			expect(roListJson.result.content[0]?.text).toContain("ws-1");

			const roMutateRes = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${roToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "hcode_session", arguments: { action: "create", workspaceId: "ws-1" } },
				}),
			});
			const roMutateJson = (await roMutateRes.json()) as {
				result: { isError?: boolean; content: { text: string }[] };
			};
			expect(roMutateJson.result.isError).toBe(true);
			expect(roMutateJson.result.content[0]?.text).toContain("full");

			// Full token creates a session and sends a prompt -> marks session origin as "mcp" for sudo-askpass!
			const createRes = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${fullToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 3,
					method: "tools/call",
					params: { name: "hcode_session", arguments: { action: "create", workspaceId: "ws-1" } },
				}),
			});
			expect(createRes.status).toBe(200);

			const promptRes = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${fullToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 4,
					method: "tools/call",
					params: { name: "hcode_chat", arguments: { action: "prompt", sessionId: "sess-1", text: "hello" } },
				}),
			});
			expect(promptRes.status).toBe(200);
			expect(env.prompted).toHaveLength(1);
			expect(env.sudoOrigins.get("sess-1")).toBe("mcp");

			// Disabling canvas plugin removes hcode_canvas from tools/list dynamically
			env.setActiveIds([MCP_SERVER_ID, TERMINAL_ID]);
			const toolsAfterRes = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${fullToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }),
			});
			const toolsAfter = (await toolsAfterRes.json()) as { result: { tools: { name: string }[] } };
			expect(toolsAfter.result.tools.some((t) => t.name === "hcode_canvas")).toBe(false);
			expect(toolsAfter.result.tools.some((t) => t.name === "hcode_terminal")).toBe(true);

			// Disabling HTTP exposure blocks external HTTP requests, while loopback stdio bridge still works!
			await fetch(`${env.origin}/api/plugin-config/mcp-server`, {
				method: "PATCH",
				headers: {
					Authorization: `Bearer ${fullToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ httpEnabled: false }),
			});
			const blockedHttp = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${fullToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping", params: {} }),
			});
			expect(blockedHttp.status).toBe(403);

			const allowedStdio = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${fullToken}`,
					"X-Hcode-Mcp-Transport": "stdio",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping", params: {} }),
			});
			expect(allowedStdio.status).toBe(200);
		} finally {
			await env.close();
		}
	});

	it("bridges newline-delimited stdio JSON-RPC to the running daemon", async () => {
		const env = await createTestMcpHost();
		try {
			const fullToken = (await env.deviceTokens.issue("stdio-test", "full")).token;
			const input = new PassThrough();
			const output = new PassThrough();
			const stderr = new PassThrough();
			const lines: string[] = [];
			output.on("data", (chunk: Buffer) => {
				for (const line of chunk.toString("utf8").split("\n")) {
					if (line.trim()) lines.push(line.trim());
				}
			});

			const bridgePromise = runStdioMcpBridge(
				{
					endpointUrl: `${env.origin}/api/mcp`,
					origin: env.origin,
					headers: {
						Authorization: `Bearer ${fullToken}`,
						"X-Hcode-Mcp-Transport": "stdio",
					},
					autoStarted: false,
				},
				{ input, output, stderr },
			);

			input.write(
				`${JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-11-25",
						capabilities: {},
						clientInfo: { name: "test", version: "1.0" },
					},
				})}\n`,
			);
			input.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "hcode://workspaces" } })}\n`,
			);
			input.end();
			await bridgePromise;

			const parsed = lines.map((line) => JSON.parse(line) as { id: number; result?: unknown });
			const initMsg = parsed.find((m) => m.id === 1);
			const resMsg = parsed.find((m) => m.id === 2);
			expect(initMsg?.result).toBeDefined();
			expect(JSON.stringify(resMsg?.result)).toContain("ws-1");
		} finally {
			await env.close();
		}
	});

	it("exposes 1-click onboarding status, self-test, client install, and remote token snippet endpoints", async () => {
		const env = await createTestMcpHost();
		try {
			const fullToken = (await env.deviceTokens.issue("gui-full", "full")).token;

			const statusRes = await fetch(`${env.origin}/api/mcp-server/status`, {
				headers: { Authorization: `Bearer ${fullToken}` },
			});
			expect(statusRes.status).toBe(200);
			const status = (await statusRes.json()) as {
				toolCount: number;
				genericStdioJson: string;
				clients: { id: string; detected: boolean; installed: boolean }[];
			};
			expect(status.toolCount).toBeGreaterThanOrEqual(8);
			expect(status.genericStdioJson).toContain('"hasilan-code"');
			expect(status.clients.find((c) => c.id === "cursor")?.detected).toBe(true);

			const installRes = await fetch(`${env.origin}/api/mcp-server/clients/cursor/install`, {
				method: "POST",
				headers: { Authorization: `Bearer ${fullToken}` },
			});
			expect(installRes.status).toBe(200);
			const installBody = (await installRes.json()) as { client: { installed: boolean } };
			expect(installBody.client.installed).toBe(true);

			const testRes = await fetch(`${env.origin}/api/mcp-server/test`, {
				method: "POST",
				headers: { Authorization: `Bearer ${fullToken}` },
			});
			expect(testRes.status).toBe(200);
			const testBody = (await testRes.json()) as { ok: boolean; toolCount: number };
			expect(testBody.ok).toBe(true);
			expect(testBody.toolCount).toBeGreaterThanOrEqual(8);

			const remoteRes = await fetch(`${env.origin}/api/mcp-server/remote-token`, {
				method: "POST",
				headers: { Authorization: `Bearer ${fullToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ name: "Tailscale AI", scope: "read-only" }),
			});
			expect(remoteRes.status).toBe(201);
			const remoteBody = (await remoteRes.json()) as {
				token: string;
				snippets: { url: string; genericHttpJson: string; claudeCodeCommand: string; codexToml: string }[];
			};
			expect(remoteBody.token.startsWith("hct_")).toBe(true);
			expect(remoteBody.snippets.length).toBeGreaterThanOrEqual(2);
			expect(remoteBody.snippets[0]?.genericHttpJson).toContain(remoteBody.token);
			expect(remoteBody.snippets[0]?.claudeCodeCommand).toContain("--transport http");
			expect(remoteBody.snippets[0]?.codexToml).toContain("[mcp_servers.hasilan-code]");
		} finally {
			await env.close();
		}
	});

	it("parses hsc mcp CLI arguments cleanly", () => {
		expect(parseMcpCliArgs([])).toMatchObject({ action: "serve", autoStart: true, port: 3080 });
		expect(parseMcpCliArgs(["install", "claude-code"])).toMatchObject({ action: "install", clientId: "claude-code" });
		expect(parseMcpCliArgs(["uninstall", "--all"])).toMatchObject({ action: "uninstall", all: true });
		expect(parseMcpCliArgs(["doctor", "--no-auto-start", "--port", "4040"])).toMatchObject({
			action: "doctor",
			autoStart: false,
			port: 4040,
		});
		expect(() => parseMcpCliArgs(["install", "unknown-client"])).toThrow(/Unknown AI client/);
	});
});
