import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceTokenStore } from "../src/server/device-tokens.ts";
import { createHttpHost, getRequestAuthScope } from "../src/server/http-host.ts";
import { normalizeAndValidateMcpApiPath } from "../src/server/mcp-server/api-bridge.ts";
import { parseMcpCliArgs } from "../src/server/mcp-server/cli.ts";
import {
	detectTailscaleEnvironment,
	type TailscaleCliAdapter,
	type TailscaleCommandResult,
	TailscaleMcpListener,
} from "../src/server/mcp-server/tailscale.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import { mcpServerPlugin } from "../src/server/plugins/mcp-server.ts";
import { loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { SurfaceManager } from "../src/server/surface-manager.ts";
import type { McpRemoteTokenResponse, McpServerStatusResponse } from "../src/shared/mcp-server.ts";
import { MCP_SERVER_ID } from "../src/shared/plugin-profile.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function reserveFreePort(): Promise<number> {
	return await new Promise<number>((resolvePort, rejectError) => {
		const srv = createNetServer();
		srv.once("error", rejectError);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			if (!addr || typeof addr === "string") {
				srv.close(() => rejectError(new Error("Failed to allocate ephemeral port")));
				return;
			}
			const { port } = addr;
			srv.close(() => resolvePort(port));
		});
	});
}

async function rawHttpRequest(options: {
	readonly port: number;
	readonly method: string;
	readonly path: string;
	readonly headers?: Record<string, string>;
	readonly body?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
	return await new Promise((resolveRes, rejectRes) => {
		const req = httpRequest(
			{
				hostname: "127.0.0.1",
				port: options.port,
				method: options.method,
				path: options.path,
				headers: options.headers,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					resolveRes({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
			},
		);
		req.on("error", rejectRes);
		if (options.body !== undefined) req.write(options.body);
		req.end();
	});
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

interface MockTailscaleOptions {
	readonly interfaceIps?: string[];
	readonly backendState?: string;
	readonly dnsName?: string;
	readonly statusIps?: string[];
	readonly cliMissing?: boolean;
	readonly funnelHosts?: Record<string, boolean>;
	readonly servePermissionDenied?: boolean;
	readonly allowLoopbackPeerForTest?: boolean;
}

function createMockTailscaleAdapter(opts: MockTailscaleOptions = {}) {
	const invocations: string[][] = [];
	const dnsName = opts.dnsName ?? "desktop.tailce7734.ts.net.";
	const interfaceIps = opts.interfaceIps ?? ["100.64.0.42"];
	const statusIps = opts.statusIps ?? ["100.64.0.42", "fd7a:115c:a1e0::1"];

	const adapter: TailscaleCliAdapter = {
		getInterfaceIps: () => [...interfaceIps],
		bindHostOverride: "127.0.0.1",
		allowLoopbackPeerForTest: opts.allowLoopbackPeerForTest ?? true,
		async runTailscale(args): Promise<TailscaleCommandResult> {
			invocations.push([...args]);
			if (opts.cliMissing) {
				return { ok: false, stdout: "", stderr: "tailscale command not found", notFound: true };
			}
			if (args[0] === "status" && args[1] === "--json") {
				return {
					ok: true,
					stdout: JSON.stringify({
						BackendState: opts.backendState ?? "Running",
						Self: {
							DNSName: dnsName,
							TailscaleIPs: statusIps,
						},
					}),
					stderr: "",
				};
			}
			if (args[0] === "serve" && args[1] === "status" && args[2] === "--json") {
				return {
					ok: true,
					stdout: JSON.stringify({
						TCP: { "443": { HTTPS: true } },
						Web: {
							"desktop.tailce7734.ts.net:443": {
								Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } },
							},
						},
						AllowFunnel: opts.funnelHosts ?? { "desktop.tailce7734.ts.net:443": true },
					}),
					stderr: "",
				};
			}
			if (args[0] === "serve") {
				if (opts.servePermissionDenied) {
					return {
						ok: false,
						stdout: "",
						stderr: "Access denied: serve config denied. Run `sudo tailscale set --operator=$USER`.",
					};
				}
				return { ok: true, stdout: "", stderr: "" };
			}
			return { ok: false, stdout: "", stderr: `Unexpected command: ${args.join(" ")}` };
		},
	};

	return { adapter, invocations };
}

async function createTestTailscaleHost(mockOpts: MockTailscaleOptions = {}) {
	const root = await makeTempDir("hcode-mcp-ts-");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	await mkdir(agentDir, { recursive: true });
	await mkdir(homeDir, { recursive: true });

	const deviceTokens = new DeviceTokenStore(agentDir);
	const surfaces = new SurfaceManager({
		getManager: () => undefined,
		getRunId: () => undefined,
		onChanged: () => undefined,
	});
	const workspaces = [{ id: "ws-ts", name: "tailnet-demo", path: root }];
	let origin = "";
	let launchUrl = "";

	const mockTs = createMockTailscaleAdapter(mockOpts);

	const hostRuntime = {
		getOrigin: () => origin || undefined,
		getLanOrigins: () => [],
		getLaunchUrl: () => launchUrl || undefined,
		getDeviceTokens: () => deviceTokens,
		getRequestScope: (req: IncomingMessage) => getRequestAuthScope(req),
		getPluginProfile: () => ({
			activeIds: [MCP_SERVER_ID],
			panels: [],
			clientModules: [],
			themes: [],
			plugins: [],
			persistentSessions: true,
			application: { kind: "built-in" as const },
		}),
		onPluginProfileChanged: () => () => {},
	};

	const fakeRegistry = {
		listWorkspaces: () => workspaces,
		list: () => [],
		subscribe: () => () => {},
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
								env: { HOME: homeDir },
								hasBinary: () => false,
								stdioOverride: {
									command: "hsc",
									args: ["mcp"],
									displayCommand: "hsc mcp",
									usesPathBinary: true,
								},
							},
							tailscaleAdapter: mockTs.adapter,
						}),
				},
			],
		]),
		{
			initialServices(services) {
				services.provide(CORE_SERVICES.hostRuntime, hostRuntime);
				services.provide(CORE_SERVICES.surfaces, surfaces);
				services.provide(CORE_SERVICES.registry, fakeRegistry as never);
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
			return profile.handleApi(request, response, url, parts);
		},
	});

	const listening = await host.listen();
	origin = listening.origin;
	launchUrl = listening.launchUrl;

	return {
		origin,
		deviceTokens,
		invocations: mockTs.invocations,
		async close() {
			await host.close();
			await profile.close();
		},
	};
}

describe("mcp-server Tailscale exposure", () => {
	it("detects Tailscale MagicDNS, IPv4, Funnel ports, and falls back to interface detection when CLI is missing", async () => {
		const runningMock = createMockTailscaleAdapter({
			interfaceIps: ["100.64.0.42"],
			dnsName: "Desktop.TailCE7734.ts.net.",
			funnelHosts: { "desktop.tailce7734.ts.net:443": true },
		});
		const env = await detectTailscaleEnvironment(runningMock.adapter, { includeServeStatus: true });
		expect(env.cliInstalled).toBe(true);
		expect(env.detected).toBe(true);
		expect(env.running).toBe(true);
		expect(env.dnsName).toBe("desktop.tailce7734.ts.net");
		expect(env.ips).toEqual(["100.64.0.42"]);
		expect(env.funnelPorts.has(443)).toBe(true);
		expect(env.funnelPorts.has(8443)).toBe(false);

		const stoppedMock = createMockTailscaleAdapter({
			interfaceIps: [],
			statusIps: [],
			backendState: "Stopped",
		});
		const stopped = await detectTailscaleEnvironment(stoppedMock.adapter);
		expect(stopped.cliInstalled).toBe(true);
		expect(stopped.running).toBe(false);
		expect(stopped.detected).toBe(false);

		const noCliMock = createMockTailscaleAdapter({
			cliMissing: true,
			interfaceIps: ["100.100.1.5"],
		});
		const noCli = await detectTailscaleEnvironment(noCliMock.adapter);
		expect(noCli.cliInstalled).toBe(false);
		expect(noCli.detected).toBe(true);
		expect(noCli.running).toBe(true);
		expect(noCli.ips).toEqual(["100.100.1.5"]);
	});

	it("toggles direct Tailscale MCP listener live, enforces Bearer/Host/Origin/path/scope checks, and prioritizes Tailscale snippets", async () => {
		const env = await createTestTailscaleHost();
		try {
			const fullToken = (await env.deviceTokens.issue("ts-full", "full")).token;
			const roToken = (await env.deviceTokens.issue("ts-ro", "read-only")).token;
			const tsPort = await reserveFreePort();

			// Initially disabled
			const initialRes = await fetch(`${env.origin}/api/mcp-server/status`, {
				headers: { Authorization: `Bearer ${fullToken}` },
			});
			const initialStatus = (await initialRes.json()) as McpServerStatusResponse;
			expect(initialStatus.tailscale.detected).toBe(true);
			expect(initialStatus.tailscale.enabled).toBe(false);
			expect(initialStatus.tailscale.listening).toBe(false);
			expect(initialStatus.tailscale.urls).toEqual([]);

			// Enable Tailscale live without restarting host
			const enableRes = await fetch(`${env.origin}/api/mcp-server/tailscale`, {
				method: "POST",
				headers: { Authorization: `Bearer ${fullToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: true, port: tsPort }),
			});
			expect(enableRes.status).toBe(200);
			const enabledBody = (await enableRes.json()) as { status: McpServerStatusResponse };
			expect(enabledBody.status.tailscale.enabled).toBe(true);
			expect(enabledBody.status.tailscale.listening).toBe(true);
			expect(enabledBody.status.tailscale.port).toBe(tsPort);
			expect(enabledBody.status.tailscale.urls.map((u) => u.url)).toEqual([
				`http://desktop.tailce7734.ts.net:${tsPort}/api/mcp`,
				`http://100.64.0.42:${tsPort}/api/mcp`,
			]);

			// 1. Missing Bearer token -> 401 + WWW-Authenticate
			const unauth = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/api/mcp",
				headers: {
					Host: `100.64.0.42:${tsPort}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
			});
			expect(unauth.status).toBe(401);
			expect(unauth.headers["www-authenticate"]).toContain("Bearer");

			// 2. Unknown Host header (DNS rebinding guard) -> 403
			const badHost = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/api/mcp",
				headers: {
					Host: `evil.example:${tsPort}`,
					Authorization: `Bearer ${fullToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
			});
			expect(badHost.status).toBe(403);

			// 3. Unauthorized cross-origin Origin header -> 403
			const badOrigin = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/api/mcp",
				headers: {
					Host: `desktop.tailce7734.ts.net:${tsPort}`,
					Origin: "https://evil.example",
					Authorization: `Bearer ${fullToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
			});
			expect(badOrigin.status).toBe(403);

			// 4. Non-/api/mcp paths -> 404 (surface area is strictly MCP-only)
			const wrongPath = await rawHttpRequest({
				port: tsPort,
				method: "GET",
				path: "/api/workspaces",
				headers: {
					Host: `100.64.0.42:${tsPort}`,
					Authorization: `Bearer ${fullToken}`,
				},
			});
			expect(wrongPath.status).toBe(404);

			// 5. Valid MagicDNS full + short hostnames & read-only scope enforcement
			const roList = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/api/mcp",
				headers: {
					Host: `desktop:${tsPort}`,
					Authorization: `Bearer ${roToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "hcode_workspace", arguments: { action: "list" } },
				}),
			});
			expect(roList.status).toBe(200);
			expect(roList.body).toContain("ws-ts");

			const roMutate = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/api/mcp",
				headers: {
					Host: `desktop.tailce7734.ts.net:${tsPort}`,
					Authorization: `Bearer ${roToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 3,
					method: "tools/call",
					params: { name: "hcode_session", arguments: { action: "create", workspaceId: "ws-ts" } },
				}),
			});
			expect(roMutate.status).toBe(200);
			const roMutateJson = JSON.parse(roMutate.body) as { result: { isError?: boolean } };
			expect(roMutateJson.result.isError).toBe(true);

			// 6. Remote token endpoint prioritizes Tailscale URLs & includes stdioBridgeCommand
			const tokenRes = await fetch(`${env.origin}/api/mcp-server/remote-token`, {
				method: "POST",
				headers: { Authorization: `Bearer ${fullToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ name: "Remote Laptop", scope: "full" }),
			});
			expect(tokenRes.status).toBe(201);
			const remoteBody = (await tokenRes.json()) as McpRemoteTokenResponse;
			expect(remoteBody.snippets[0]?.url).toBe(`http://desktop.tailce7734.ts.net:${tsPort}/api/mcp`);
			expect(remoteBody.snippets[0]?.stdioBridgeCommand).toContain("hsc mcp --url");
			expect(remoteBody.snippets[0]?.stdioBridgeCommand).toContain(remoteBody.token);

			// 7. Disable closes listener immediately
			const disableRes = await fetch(`${env.origin}/api/mcp-server/tailscale`, {
				method: "POST",
				headers: { Authorization: `Bearer ${fullToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: false }),
			});
			expect(disableRes.status).toBe(200);
			const disabledBody = (await disableRes.json()) as { status: McpServerStatusResponse };
			expect(disabledBody.status.tailscale.listening).toBe(false);
			expect(disabledBody.status.tailscale.urls).toEqual([]);
		} finally {
			await env.close();
		}
	});

	it("rejects non-Tailscale peer IPs on the direct listener when test loopback bypass is off", async () => {
		const root = await makeTempDir("hcode-mcp-ts-peer-");
		const tokens = new DeviceTokenStore(root);
		const token = (await tokens.issue("peer-check", "full")).token;
		const tsPort = await reserveFreePort();
		const mock = createMockTailscaleAdapter({ allowLoopbackPeerForTest: false });
		const listener = new TailscaleMcpListener({
			getDeviceTokens: () => tokens,
			handleMcpHttp: async (_req, res) => {
				res.writeHead(200);
				res.end("ok");
			},
			adapter: mock.adapter,
		});
		try {
			await listener.applyConfig({
				httpEnabled: true,
				oauthEnabled: false,
				oauthAllowDynamicRegistration: true,
				tailscaleEnabled: true,
				tailscalePort: tsPort,
				tailscaleServeHttps: false,
				tailscaleFunnel: false,
				tailscaleHttpsPort: 8443,
			});
			const res = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/api/mcp",
				headers: {
					Host: `100.64.0.42:${tsPort}`,
					Authorization: `Bearer ${token}`,
				},
			});
			expect(res.status).toBe(403);
			expect(res.body).toContain("100.64.0.0/10");
		} finally {
			await listener.dispose();
		}
	});

	it("configures Tailscale Serve HTTPS safely, blocks Funnel-enabled ports, and runs targeted teardown (never reset)", async () => {
		const root = await makeTempDir("hcode-mcp-ts-serve-");
		const tokens = new DeviceTokenStore(root);
		const fullToken = (await tokens.issue("serve-test", "full")).token;
		const tsPort = await reserveFreePort();
		const mock = createMockTailscaleAdapter({
			funnelHosts: { "desktop.tailce7734.ts.net:443": true },
		});
		const listener = new TailscaleMcpListener({
			getDeviceTokens: () => tokens,
			handleMcpHttp: async (_req, res) => {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
			},
			adapter: mock.adapter,
		});

		try {
			// 1. Attempting HTTPS Serve on Funnel-enabled port 443 MUST be blocked without calling `tailscale serve --bg`
			await listener.applyConfig({
				httpEnabled: true,
				oauthEnabled: false,
				oauthAllowDynamicRegistration: true,
				tailscaleEnabled: true,
				tailscalePort: tsPort,
				tailscaleServeHttps: true,
				tailscaleFunnel: false,
				tailscaleHttpsPort: 443,
			});
			const blockedStatus = await listener.getStatus();
			expect(blockedStatus.listening).toBe(true);
			expect(blockedStatus.serveActive).toBe(false);
			expect(blockedStatus.error).toContain("Funnel");
			expect(mock.invocations.some((args) => args[0] === "serve" && args.includes("--bg"))).toBe(false);

			// 2. Enabling HTTPS Serve on safe port 8443 starts loopback backend and registers targeted --set-path=/api/mcp
			await listener.applyConfig({
				httpEnabled: true,
				oauthEnabled: false,
				oauthAllowDynamicRegistration: true,
				tailscaleEnabled: true,
				tailscalePort: tsPort,
				tailscaleServeHttps: true,
				tailscaleFunnel: false,
				tailscaleHttpsPort: 8443,
			});
			const activeStatus = await listener.getStatus();
			expect(activeStatus.serveActive).toBe(true);
			expect(activeStatus.error).toBeUndefined();
			expect(activeStatus.urls[0]).toEqual({
				label: "Tailscale HTTPS (MagicDNS)",
				url: "https://desktop.tailce7734.ts.net:8443/api/mcp",
				protocol: "https",
			});

			const loopback = listener.getServeLoopbackTarget();
			expect(loopback).toBeDefined();
			const serveEnableCmd = mock.invocations.find((args) => args[0] === "serve" && args.includes("--bg"));
			expect(serveEnableCmd).toEqual([
				"serve",
				"--bg",
				"--yes",
				"--https=8443",
				"--set-path=/api/mcp",
				`http://127.0.0.1:${loopback!.port}/api/mcp`,
			]);

			// Verify loopback backend itself enforces mandatory Bearer auth & allows MagicDNS Host
			const unauthServe = await rawHttpRequest({
				port: loopback!.port,
				method: "POST",
				path: "/api/mcp",
				headers: { Host: "desktop.tailce7734.ts.net:8443" },
			});
			expect(unauthServe.status).toBe(401);

			const authServe = await rawHttpRequest({
				port: loopback!.port,
				method: "POST",
				path: "/api/mcp",
				headers: {
					Host: "desktop.tailce7734.ts.net:8443",
					Authorization: `Bearer ${fullToken}`,
				},
			});
			expect(authServe.status).toBe(200);

			// 3. Disposing runs ONLY targeted `--https=8443 --set-path=/api/mcp off` — NEVER `tailscale serve reset`!
			await listener.dispose();
			expect(
				mock.invocations.some(
					(args) =>
						args[0] === "serve" &&
						args[1] === "--https=8443" &&
						args[2] === "--set-path=/api/mcp" &&
						args[3] === "off",
				),
			).toBe(true);
			expect(mock.invocations.some((args) => args.includes("reset"))).toBe(false);
		} finally {
			await listener.dispose();
		}
	});

	it("surfaces operator permission guidance when tailscale serve fails while keeping direct HTTP active", async () => {
		const env = await createTestTailscaleHost({ servePermissionDenied: true });
		try {
			const fullToken = (await env.deviceTokens.issue("op-err", "full")).token;
			const tsPort = await reserveFreePort();
			const res = await fetch(`${env.origin}/api/mcp-server/tailscale`, {
				method: "POST",
				headers: { Authorization: `Bearer ${fullToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: true, port: tsPort, serveHttps: true, httpsPort: 8443 }),
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { status: McpServerStatusResponse };
			expect(body.status.tailscale.listening).toBe(true);
			expect(body.status.tailscale.serveActive).toBe(false);
			expect(body.status.tailscale.error).toContain("tailscale set --operator=$USER");
		} finally {
			await env.close();
		}
	});

	it("blocks /api/mcp-server/tailscale from MCP hcode_api and parses hsc mcp tailscale CLI arguments", () => {
		expect(() => normalizeAndValidateMcpApiPath("/api/mcp-server/tailscale", "POST", "full")).toThrow(
			/操作できません/,
		);

		expect(parseMcpCliArgs(["tailscale"])).toMatchObject({
			action: "tailscale",
			tailscaleSubAction: "status",
		});
		expect(
			parseMcpCliArgs(["tailscale", "enable", "--port", "3090", "--https", "--funnel", "--https-port", "443"]),
		).toMatchObject({
			action: "tailscale",
			tailscaleSubAction: "enable",
			tailscalePort: 3090,
			tailscaleServeHttps: true,
			tailscaleFunnel: true,
			tailscaleHttpsPort: 443,
		});
		expect(parseMcpCliArgs(["tailscale", "disable"])).toMatchObject({
			action: "tailscale",
			tailscaleSubAction: "disable",
		});
		expect(() => parseMcpCliArgs(["tailscale", "enable", "--https-port", "8080"])).toThrow(/443, 8443, 10000/);
		expect(() => parseMcpCliArgs(["tailscale", "bogus"])).toThrow(/Unknown tailscale subcommand/);
	});
});
