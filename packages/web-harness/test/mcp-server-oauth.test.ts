import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceTokenStore } from "../src/server/device-tokens.ts";
import { createHttpHost, getRequestAuthScope } from "../src/server/http-host.ts";
import { parseMcpCliArgs } from "../src/server/mcp-server/cli.ts";
import { isAllowedOAuthRedirectUri, McpOAuthServer } from "../src/server/mcp-server/oauth.ts";
import { type TailscaleCliAdapter, TailscaleMcpListener } from "../src/server/mcp-server/tailscale.ts";
import { CORE_SERVICES, createPublicHttpRegistry } from "../src/server/plugins/core-services.ts";
import { mcpServerPlugin } from "../src/server/plugins/mcp-server.ts";
import { loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { SurfaceManager } from "../src/server/surface-manager.ts";
import type { McpServerStatusResponse } from "../src/shared/mcp-server.ts";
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
				srv.close(() => rejectError(new Error("Failed to allocate port")));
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

function makePkcePair(): { verifier: string; challenge: string } {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
	return { verifier, challenge };
}

function extractSetCookiePair(setCookie: string | string[] | undefined, name: string): string | undefined {
	const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
	for (const raw of list) {
		const pair = raw.split(";")[0]?.trim();
		if (pair?.startsWith(`${name}=`)) return pair;
	}
	return undefined;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

async function createOAuthTestHost() {
	const root = await makeTempDir("hcode-mcp-oauth-");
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
	const publicHttp = createPublicHttpRegistry();
	const workspaces = [{ id: "ws-oauth", name: "oauth-demo", path: root }];

	const tsInvocations: string[][] = [];
	const tailscaleAdapter: TailscaleCliAdapter = {
		getInterfaceIps: () => ["100.64.0.77"],
		bindHostOverride: "127.0.0.1",
		allowLoopbackPeerForTest: true,
		async runTailscale(args) {
			tsInvocations.push([...args]);
			if (args[0] === "status" && args[1] === "--json") {
				return {
					ok: true,
					stdout: JSON.stringify({
						BackendState: "Running",
						Self: { DNSName: "devbox.tailce7734.ts.net.", TailscaleIPs: ["100.64.0.77"] },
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
							"devbox.tailce7734.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
						},
						AllowFunnel: { "devbox.tailce7734.ts.net:443": true },
					}),
					stderr: "",
				};
			}
			return { ok: true, stdout: "", stderr: "" };
		},
	};

	let origin = "";
	let launchUrl = "";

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
							tailscaleAdapter,
						}),
				},
			],
		]),
		{
			initialServices(services) {
				services.provide(CORE_SERVICES.hostRuntime, hostRuntime);
				services.provide(CORE_SERVICES.surfaces, surfaces);
				services.provide(CORE_SERVICES.publicHttp, publicHttp);
				services.provide(CORE_SERVICES.registry, fakeRegistry as never);
			},
		},
	);

	const host = createHttpHost({
		port: 0,
		deviceTokens,
		handlePublicRequest: (req, res, url, getScope) => publicHttp.handleRequest(req, res, url, getScope),
		getUnauthorizedChallenge: (req, url) => publicHttp.getUnauthorizedChallenge(req, url),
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
	const localPort = Number(new URL(origin).port);

	return {
		agentDir,
		origin,
		localPort,
		launchUrl,
		deviceTokens,
		tsInvocations,
		async close() {
			await host.close();
			await profile.close();
		},
	};
}

describe("mcp-server OAuth 2.1 + PKCE", () => {
	it("validates redirect URIs strictly per OAuth 2.1 & MCP native/web conventions", () => {
		expect(isAllowedOAuthRedirectUri("http://127.0.0.1:54321/callback")).toBe(true);
		expect(isAllowedOAuthRedirectUri("http://localhost:8910/oauth/callback")).toBe(true);
		expect(isAllowedOAuthRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
		expect(isAllowedOAuthRedirectUri("cursor://anysphere.cursor-mcp/oauth/callback")).toBe(true);
		expect(isAllowedOAuthRedirectUri("http://100.64.0.10:8080/cb")).toBe(true);
		expect(isAllowedOAuthRedirectUri("http://laptop.tailce7734.ts.net:8080/cb")).toBe(true);

		expect(isAllowedOAuthRedirectUri("http://evil.example/cb")).toBe(false);
		expect(isAllowedOAuthRedirectUri("javascript:alert(1)")).toBe(false);
		expect(isAllowedOAuthRedirectUri("data:text/html,hi")).toBe(false);
		expect(isAllowedOAuthRedirectUri("file:///etc/passwd")).toBe(false);
		expect(isAllowedOAuthRedirectUri("https://example.com/cb#frag")).toBe(false);
	});

	it("completes full RFC 9728 / RFC 8414 / RFC 7591 / OAuth 2.1 PKCE + refresh + replay + revoke flow on local HttpHost", async () => {
		const env = await createOAuthTestHost();
		try {
			// 1. Unauthenticated /api/mcp returns 401 with RFC 9728 resource_metadata challenge
			const unauth = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
			});
			expect(unauth.status).toBe(401);
			const wwwAuth = unauth.headers.get("www-authenticate") ?? "";
			expect(wwwAuth).toContain(`resource_metadata="${env.origin}/.well-known/oauth-protected-resource/api/mcp"`);

			// 2. Discover Protected Resource & Authorization Server Metadata
			const prmRes = await fetch(`${env.origin}/.well-known/oauth-protected-resource/api/mcp`);
			expect(prmRes.status).toBe(200);
			const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
			expect(prm.resource).toBe(`${env.origin}/api/mcp`);
			expect(prm.authorization_servers).toEqual([env.origin]);

			const asmRes = await fetch(`${env.origin}/.well-known/oauth-authorization-server`);
			expect(asmRes.status).toBe(200);
			const asm = (await asmRes.json()) as {
				issuer: string;
				authorization_endpoint: string;
				token_endpoint: string;
				registration_endpoint: string;
				revocation_endpoint: string;
				code_challenge_methods_supported: string[];
			};
			expect(asm.issuer).toBe(env.origin);
			expect(asm.code_challenge_methods_supported).toEqual(["S256"]);

			// 3. Dynamic Client Registration (RFC 7591)
			const regRes = await fetch(asm.registration_endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					client_name: "Cursor Test",
					redirect_uris: ["http://127.0.0.1:49152/callback"],
					token_endpoint_auth_method: "none",
				}),
			});
			expect(regRes.status).toBe(201);
			const reg = (await regRes.json()) as { client_id: string };
			expect(reg.client_id.startsWith("hcc_")).toBe(true);

			// Acquire owner hCode session cookie via launchUrl
			const launchProbe = await fetch(env.launchUrl, { redirect: "manual" });
			const ownerCookie = launchProbe.headers.get("set-cookie")?.split(";")[0]?.trim() ?? "";
			expect(ownerCookie).toContain("pi_web_harness_");

			// 4. Start Authorization Request (PKCE S256)
			const pkce = makePkcePair();
			const authUrl = new URL(asm.authorization_endpoint);
			authUrl.searchParams.set("response_type", "code");
			authUrl.searchParams.set("client_id", reg.client_id);
			authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:49152/callback");
			authUrl.searchParams.set("code_challenge", pkce.challenge);
			authUrl.searchParams.set("code_challenge_method", "S256");
			authUrl.searchParams.set("scope", "mcp:read-only");
			authUrl.searchParams.set("state", "st-123");
			authUrl.searchParams.set("resource", `${env.origin}/api/mcp`);

			const authInit = await rawHttpRequest({
				port: env.localPort,
				method: "GET",
				path: `${authUrl.pathname}${authUrl.search}`,
				headers: { Host: `127.0.0.1:${env.localPort}`, Cookie: ownerCookie },
			});
			expect(authInit.status).toBe(303);
			const pendingPath = String(authInit.headers.location ?? "");
			const pendingCookie = extractSetCookiePair(authInit.headers["set-cookie"], "hcode_oauth_pending") ?? "";
			expect(pendingPath).toContain("/oauth/authorize/pending?id=");
			expect(pendingCookie).toContain("hcode_oauth_pending=");

			// Load consent HTML page (owner cookie -> no token input required!)
			const consentPage = await rawHttpRequest({
				port: env.localPort,
				method: "GET",
				path: pendingPath,
				headers: {
					Host: `127.0.0.1:${env.localPort}`,
					Cookie: `${ownerCookie}; ${pendingCookie}`,
				},
			});
			expect(consentPage.status).toBe(200);
			expect(consentPage.body).toContain("Cursor Test");
			const pendingId = /name="pending_id" value="([^"]+)"/.exec(consentPage.body)?.[1] ?? "";
			const csrfNonce = /name="csrf_nonce" value="([^"]+)"/.exec(consentPage.body)?.[1] ?? "";
			expect(pendingId).toBeTruthy();
			expect(csrfNonce).toBeTruthy();

			// Submit 1-click consent approval
			const approveRes = await rawHttpRequest({
				port: env.localPort,
				method: "POST",
				path: "/oauth/authorize",
				headers: {
					Host: `127.0.0.1:${env.localPort}`,
					Origin: env.origin,
					Cookie: `${ownerCookie}; ${pendingCookie}`,
					"Content-Type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					pending_id: pendingId,
					csrf_nonce: csrfNonce,
					decision: "approve",
					scope: "read-only",
				}).toString(),
			});
			expect(approveRes.status).toBe(303);
			const callbackUrl = new URL(String(approveRes.headers.location ?? ""));
			expect(callbackUrl.origin).toBe("http://127.0.0.1:49152");
			expect(callbackUrl.searchParams.get("state")).toBe("st-123");
			const authCode = callbackUrl.searchParams.get("code") ?? "";
			expect(authCode.startsWith("hca_")).toBe(true);

			// 5. Wrong PKCE verifier MUST fail
			const wrongPkce = await fetch(asm.token_endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: reg.client_id,
					code: authCode,
					redirect_uri: "http://127.0.0.1:49152/callback",
					code_verifier: "wrong-verifier-value-that-is-at-least-43-characters-long",
				}),
			});
			expect(wrongPkce.status).toBe(400);

			// 6. Correct PKCE verifier exchanges code for access_token + refresh_token
			const tokenRes = await fetch(asm.token_endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: reg.client_id,
					code: authCode,
					redirect_uri: "http://127.0.0.1:49152/callback",
					code_verifier: pkce.verifier,
					resource: `${env.origin}/api/mcp`,
				}),
			});
			expect(tokenRes.status).toBe(200);
			const tokenBody = (await tokenRes.json()) as {
				access_token: string;
				refresh_token: string;
				token_type: string;
				scope: string;
				expires_in: number;
			};
			expect(tokenBody.token_type).toBe("Bearer");
			expect(tokenBody.scope).toBe("mcp:read-only");
			expect(tokenBody.access_token.startsWith("hct_")).toBe(true);
			expect(tokenBody.refresh_token.startsWith("hcr_")).toBe(true);

			// 7. OAuth access_token works on /api/mcp with read-only scope enforced!
			const mcpOk = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${tokenBody.access_token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 10,
					method: "tools/call",
					params: { name: "hcode_workspace", arguments: { action: "list" } },
				}),
			});
			expect(mcpOk.status).toBe(200);
			expect(await mcpOk.text()).toContain("ws-oauth");

			// 8. Refresh token rotates access_token and invalidates the old access_token
			const refreshRes = await fetch(asm.token_endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					client_id: reg.client_id,
					refresh_token: tokenBody.refresh_token,
				}),
			});
			expect(refreshRes.status).toBe(200);
			const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string };
			expect(rotated.access_token).not.toBe(tokenBody.access_token);
			expect(rotated.refresh_token).not.toBe(tokenBody.refresh_token);

			const oldAccessDenied = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: { Authorization: `Bearer ${tokenBody.access_token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }),
			});
			expect(oldAccessDenied.status).toBe(401);

			// 9. RFC 7009 Revocation revokes both access and refresh token
			const revokeRes = await fetch(asm.revocation_endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ token: rotated.refresh_token }),
			});
			expect(revokeRes.status).toBe(200);

			const revokedAccess = await fetch(`${env.origin}/api/mcp`, {
				method: "POST",
				headers: { Authorization: `Bearer ${rotated.access_token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" }),
			});
			expect(revokedAccess.status).toBe(401);
		} finally {
			await env.close();
		}
	});

	it("supports remote Tailscale OAuth 2.1 with 1-click GUI/CLI approval, blocks unauthenticated self-approval, and mounts Tailscale Serve on / for OAuth", async () => {
		const env = await createOAuthTestHost();
		try {
			const ownerToken = (await env.deviceTokens.issue("owner", "full")).token;
			const tsPort = await reserveFreePort();

			// Enable Tailscale Direct HTTP + Serve HTTPS (port 8443 is free -> mounts --set-path=/)
			const enableRes = await fetch(`${env.origin}/api/mcp-server/tailscale`, {
				method: "POST",
				headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: true, port: tsPort, serveHttps: true, httpsPort: 8443 }),
			});
			expect(enableRes.status).toBe(200);
			const enabled = (await enableRes.json()) as { status: McpServerStatusResponse };
			expect(enabled.status.tailscale.serveActive).toBe(true);
			expect(enabled.status.tailscale.serveOAuthReady).toBe(true);
			expect(
				env.tsInvocations.some(
					(args) => args[0] === "serve" && args.includes("--https=8443") && args.includes("--set-path=/"),
				),
			).toBe(true);

			const tsHost = `devbox.tailce7734.ts.net:${tsPort}`;
			const tsOrigin = `http://${tsHost}`;

			// 1. Unauthenticated /api/mcp on Tailscale listener advertises Tailscale resource_metadata
			const unauth = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/api/mcp",
				headers: { Host: tsHost, "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
			});
			expect(unauth.status).toBe(401);
			expect(String(unauth.headers["www-authenticate"] ?? "")).toContain(
				`resource_metadata="${tsOrigin}/.well-known/oauth-protected-resource/api/mcp"`,
			);

			// 2. Register remote OAuth client over Tailscale
			const regRes = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/oauth/register",
				headers: { Host: tsHost, "Content-Type": "application/json" },
				body: JSON.stringify({
					client_name: "Remote Claude Code",
					redirect_uris: ["http://127.0.0.1:51234/cb"],
				}),
			});
			expect(regRes.status).toBe(201);
			const reg = JSON.parse(regRes.body) as { client_id: string };

			// 3. Initiate authorize over Tailscale (no hCode cookie)
			const pkce = makePkcePair();
			const qs = new URLSearchParams({
				response_type: "code",
				client_id: reg.client_id,
				redirect_uri: "http://127.0.0.1:51234/cb",
				code_challenge: pkce.challenge,
				code_challenge_method: "S256",
				scope: "mcp:full",
				state: "ts-state",
			}).toString();

			const authInit = await rawHttpRequest({
				port: tsPort,
				method: "GET",
				path: `/oauth/authorize?${qs}`,
				headers: { Host: tsHost },
			});
			expect(authInit.status).toBe(303);
			const pendingPath = String(authInit.headers.location ?? "");
			const pendingCookie = extractSetCookiePair(authInit.headers["set-cookie"], "hcode_oauth_pending") ?? "";

			const consentHtml = await rawHttpRequest({
				port: tsPort,
				method: "GET",
				path: pendingPath,
				headers: { Host: tsHost, Cookie: pendingCookie },
			});
			expect(consentHtml.status).toBe(200);
			const pendingId = /name="pending_id" value="([^"]+)"/.exec(consentHtml.body)?.[1] ?? "";
			const csrfNonce = /name="csrf_nonce" value="([^"]+)"/.exec(consentHtml.body)?.[1] ?? "";

			// 4. Attempting to self-approve without owner_token MUST fail with 403!
			const rogueApprove = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/oauth/authorize",
				headers: {
					Host: tsHost,
					Origin: tsOrigin,
					Cookie: pendingCookie,
					"Content-Type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					pending_id: pendingId,
					csrf_nonce: csrfNonce,
					decision: "approve",
					scope: "full",
				}).toString(),
			});
			expect(rogueApprove.status).toBe(403);

			// 5. Pending request shows up in hCode's /api/mcp-server/status with 6-digit userCode
			const statusRes = await fetch(`${env.origin}/api/mcp-server/status`, {
				headers: { Authorization: `Bearer ${ownerToken}` },
			});
			const status = (await statusRes.json()) as McpServerStatusResponse;
			expect(status.oauth.pendingRequests).toHaveLength(1);
			const userCode = status.oauth.pendingRequests[0]!.userCode;
			expect(userCode).toMatch(/^\d{3}-\d{3}$/);

			// 6. Approve via hCode GUI/CLI API using userCode (downgrading scope to read-only!)
			const decideRes = await fetch(
				`${env.origin}/api/mcp-server/oauth/pending/${encodeURIComponent(userCode)}/decision`,
				{
					method: "POST",
					headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
					body: JSON.stringify({ decision: "approve", scope: "read-only" }),
				},
			);
			expect(decideRes.status).toBe(200);

			// 7. Consent page poll endpoint returns redirectTarget with authorization code!
			const pollRes = await rawHttpRequest({
				port: tsPort,
				method: "GET",
				path: `/oauth/authorize/status?id=${encodeURIComponent(pendingId)}`,
				headers: { Host: tsHost, Cookie: pendingCookie },
			});
			expect(pollRes.status).toBe(200);
			const pollJson = JSON.parse(pollRes.body) as { status: string; redirectTarget: string };
			expect(pollJson.status).toBe("approved");
			const cbUrl = new URL(pollJson.redirectTarget);
			expect(cbUrl.searchParams.get("state")).toBe("ts-state");
			const code = cbUrl.searchParams.get("code") ?? "";

			// 8. Exchange code at Tailscale /oauth/token -> call /api/mcp over Tailscale!
			const tokenRes = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/oauth/token",
				headers: { Host: tsHost, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: reg.client_id,
					code,
					redirect_uri: "http://127.0.0.1:51234/cb",
					code_verifier: pkce.verifier,
				}).toString(),
			});
			expect(tokenRes.status).toBe(200);
			const tokenJson = JSON.parse(tokenRes.body) as { access_token: string; scope: string };
			expect(tokenJson.scope).toBe("mcp:read-only");

			const mcpRes = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/api/mcp",
				headers: {
					Host: tsHost,
					Authorization: `Bearer ${tokenJson.access_token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "hcode_workspace", arguments: { action: "list" } },
				}),
			});
			expect(mcpRes.status).toBe(200);
			expect(mcpRes.body).toContain("ws-oauth");

			// 9. Authorization code replay MUST revoke the previously issued token!
			const replay = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/oauth/token",
				headers: { Host: tsHost, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: reg.client_id,
					code,
					redirect_uri: "http://127.0.0.1:51234/cb",
					code_verifier: pkce.verifier,
				}).toString(),
			});
			expect(replay.status).toBe(400);

			const afterReplay = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/api/mcp",
				headers: {
					Host: tsHost,
					Authorization: `Bearer ${tokenJson.access_token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
			});
			expect(afterReplay.status).toBe(401);
		} finally {
			await env.close();
		}
		// Targeted teardown of `--set-path=/` on port 8443 — never `reset`!
		expect(
			env.tsInvocations.some(
				(args) =>
					args[0] === "serve" && args[1] === "--https=8443" && args[2] === "--set-path=/" && args[3] === "off",
			),
		).toBe(true);
		expect(env.tsInvocations.some((args) => args.includes("reset"))).toBe(false);
	});

	it("falls back to --set-path=/api/mcp when another service already occupies / on the chosen non-Funnel port", async () => {
		const root = await makeTempDir("hcode-mcp-oauth-root-busy-");
		const tokens = new DeviceTokenStore(root);
		const oauth = new McpOAuthServer({
			agentDir: root,
			getDeviceTokens: () => tokens,
			isEnabled: () => true,
		});
		const invocations: string[][] = [];
		const adapter: TailscaleCliAdapter = {
			getInterfaceIps: () => ["100.64.0.88"],
			bindHostOverride: "127.0.0.1",
			allowLoopbackPeerForTest: true,
			async runTailscale(args) {
				invocations.push([...args]);
				if (args[0] === "status") {
					return {
						ok: true,
						stdout: JSON.stringify({
							BackendState: "Running",
							Self: { DNSName: "box.tailce7734.ts.net.", TailscaleIPs: ["100.64.0.88"] },
						}),
						stderr: "",
					};
				}
				if (args[0] === "serve" && args[1] === "status") {
					return {
						ok: true,
						stdout: JSON.stringify({
							Web: {
								"box.tailce7734.ts.net:10000": { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } },
							},
						}),
						stderr: "",
					};
				}
				return { ok: true, stdout: "", stderr: "" };
			},
		};
		const listener = new TailscaleMcpListener({
			getDeviceTokens: () => tokens,
			handleMcpHttp: async (_req, res) => {
				res.writeHead(200);
				res.end("ok");
			},
			oauth,
			adapter,
		});
		try {
			const tsPort = await reserveFreePort();
			await listener.applyConfig({
				httpEnabled: true,
				oauthEnabled: true,
				oauthAllowDynamicRegistration: true,
				tailscaleEnabled: true,
				tailscalePort: tsPort,
				tailscaleServeHttps: true,
				tailscaleFunnel: false,
				tailscaleHttpsPort: 10000,
			});
			const status = await listener.getStatus();
			expect(status.serveActive).toBe(true);
			expect(status.serveOAuthReady).toBe(false);
			expect(
				invocations.some(
					(args) => args[0] === "serve" && args.includes("--https=10000") && args.includes("--set-path=/api/mcp"),
				),
			).toBe(true);
		} finally {
			await listener.dispose();
			oauth.dispose();
		}
	});

	it("supports Tailscale Funnel on port 443 without clobbering existing /, handles ChatGPT/Gemini CORS, static confidential clients, and brute-force rate limiting", async () => {
		const env = await createOAuthTestHost();
		try {
			const ownerToken = (await env.deviceTokens.issue("owner-funnel", "full")).token;
			const tsPort = await reserveFreePort();

			// 1. Enable Funnel on port 443 (where / is occupied by 127.0.0.1:3000)
			const enableRes = await fetch(`${env.origin}/api/mcp-server/tailscale`, {
				method: "POST",
				headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: true, port: tsPort, funnel: true, httpsPort: 443 }),
			});
			expect(enableRes.status).toBe(200);
			const enabled = (await enableRes.json()) as { status: McpServerStatusResponse };
			expect(enabled.status.tailscale.funnelActive).toBe(true);
			expect(enabled.status.tailscale.serveOAuthReady).toBe(true);
			expect(enabled.status.tailscale.urls[0]?.url).toBe("https://devbox.tailce7734.ts.net/api/mcp");
			expect(enabled.status.tailscale.serveMountPaths).toEqual([
				"/api/mcp",
				"/oauth",
				"/.well-known/oauth-protected-resource",
				"/.well-known/oauth-authorization-server",
				"/.well-known/openid-configuration",
			]);
			// MUST NEVER mount `--set-path=/` on port 443 when another service owns `/`!
			expect(env.tsInvocations.some((args) => args[0] === "funnel" && args.includes("--set-path=/"))).toBe(false);

			// 2. ChatGPT & Gemini CORS preflight + OIDC discovery alias + trailing slash normalization
			const tsHost = `devbox.tailce7734.ts.net:${tsPort}`;
			const preflight = await rawHttpRequest({
				port: tsPort,
				method: "OPTIONS",
				path: "/api/mcp/",
				headers: { Host: tsHost, Origin: "https://chatgpt.com" },
			});
			expect(preflight.status).toBe(204);
			expect(preflight.headers["access-control-allow-origin"]).toBe("https://chatgpt.com");
			expect(String(preflight.headers["access-control-expose-headers"] ?? "")).toContain("WWW-Authenticate");

			const oidc = await rawHttpRequest({
				port: tsPort,
				method: "GET",
				path: "/.well-known/openid-configuration",
				headers: { Host: tsHost, Origin: "https://gemini.google.com" },
			});
			expect(oidc.status).toBe(200);
			expect(oidc.headers["access-control-allow-origin"]).toBe("https://gemini.google.com");

			// 3. Create static Confidential OAuth Client for Gemini preset (works without PKCE when client_secret is verified)
			const createClientRes = await fetch(`${env.origin}/api/mcp-server/oauth/clients`, {
				method: "POST",
				headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ name: "Gemini Web", preset: "gemini" }),
			});
			expect(createClientRes.status).toBe(201);
			const created = (await createClientRes.json()) as {
				clientId: string;
				clientSecret: string;
				mcpUrl: string;
				authorizationUrl: string;
				tokenUrl: string;
				redirectUris: string[];
			};
			expect(created.mcpUrl).toBe("https://devbox.tailce7734.ts.net/api/mcp");
			expect(created.redirectUris).toContain("https://vertexaisearch.cloud.google.com/oauth-redirect");

			// Confidential client authorize WITHOUT PKCE -> owner approves -> token exchange with client_secret succeeds
			const authInit = await rawHttpRequest({
				port: tsPort,
				method: "GET",
				path: `/oauth/authorize?${new URLSearchParams({
					response_type: "code",
					client_id: created.clientId,
					redirect_uri: "https://vertexaisearch.cloud.google.com/oauth-redirect",
					scope: "mcp:read-only",
					state: "gem-1",
				}).toString()}`,
				headers: { Host: tsHost },
			});
			expect(authInit.status).toBe(303);
			const pendingCookie = extractSetCookiePair(authInit.headers["set-cookie"], "hcode_oauth_pending") ?? "";
			const pendingId = new URL(String(authInit.headers.location), "http://127.0.0.1").searchParams.get("id")!;

			const statusBefore = (await (
				await fetch(`${env.origin}/api/mcp-server/status`, {
					headers: { Authorization: `Bearer ${ownerToken}` },
				})
			).json()) as McpServerStatusResponse;
			expect(statusBefore.oauth.pendingRequests[0]?.trustedRedirect).toBe(true);

			await fetch(`${env.origin}/api/mcp-server/oauth/pending/${encodeURIComponent(pendingId)}/decision`, {
				method: "POST",
				headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ decision: "approve", scope: "read-only" }),
			});
			const poll = await rawHttpRequest({
				port: tsPort,
				method: "GET",
				path: `/oauth/authorize/status?id=${encodeURIComponent(pendingId)}`,
				headers: { Host: tsHost, Cookie: pendingCookie },
			});
			const code = new URL((JSON.parse(poll.body) as { redirectTarget: string }).redirectTarget).searchParams.get(
				"code",
			)!;

			// Wrong client_secret rejected
			const badSecret = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/oauth/token",
				headers: { Host: tsHost, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: created.clientId,
					client_secret: "hcs_wrong",
					code,
					redirect_uri: "https://vertexaisearch.cloud.google.com/oauth-redirect",
				}).toString(),
			});
			expect(badSecret.status).toBe(401);

			// Valid client_secret succeeds
			const goodSecret = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/oauth/token",
				headers: { Host: tsHost, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: created.clientId,
					client_secret: created.clientSecret,
					code,
					redirect_uri: "https://vertexaisearch.cloud.google.com/oauth-redirect",
				}).toString(),
			});
			expect(goodSecret.status).toBe(200);
			const issuedToken = (JSON.parse(goodSecret.body) as { access_token: string }).access_token;

			// 4. Deleting client immediately revokes its issued access token!
			const delRes = await fetch(
				`${env.origin}/api/mcp-server/oauth/clients/${encodeURIComponent(created.clientId)}`,
				{
					method: "DELETE",
					headers: { Authorization: `Bearer ${ownerToken}` },
				},
			);
			expect(delRes.status).toBe(200);

			const revokedCheck = await rawHttpRequest({
				port: tsPort,
				method: "POST",
				path: "/api/mcp",
				headers: {
					Host: tsHost,
					Authorization: `Bearer ${issuedToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
			});
			expect(revokedCheck.status).toBe(401);

			// 5. Brute-force invalid Bearer tokens trigger 429 Too Many Requests with Retry-After!
			let saw429 = false;
			for (let i = 0; i < 25; i++) {
				const probe = await rawHttpRequest({
					port: tsPort,
					method: "POST",
					path: "/api/mcp",
					headers: {
						Host: tsHost,
						"X-Forwarded-For": "203.0.113.99",
						Authorization: "Bearer hct_invalid_bruteforce_attempt_000000",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping" }),
				});
				if (probe.status === 429) {
					saw429 = true;
					expect(probe.headers["retry-after"]).toBeDefined();
					break;
				}
			}
			expect(saw429).toBe(true);
		} finally {
			await env.close();
		}

		// Targeted subpath teardown via `tailscale serve --https=443 --set-path=... off` (preserves `/` Funnel on 443!)
		expect(
			env.tsInvocations.some(
				(args) =>
					args[0] === "serve" &&
					args[1] === "--https=443" &&
					args[2] === "--set-path=/api/mcp" &&
					args[3] === "off",
			),
		).toBe(true);
		expect(
			env.tsInvocations.some(
				(args) =>
					args[0] === "serve" && args[1] === "--https=443" && args[2] === "--set-path=/oauth" && args[3] === "off",
			),
		).toBe(true);
		expect(env.tsInvocations.some((args) => args.includes("reset"))).toBe(false);
	});

	it("parses hsc mcp oauth CLI subcommands cleanly", () => {
		expect(parseMcpCliArgs(["oauth"])).toMatchObject({ action: "oauth", oauthSubAction: "list" });
		expect(parseMcpCliArgs(["oauth", "approve", "482-915", "--scope", "read-only"])).toMatchObject({
			action: "oauth",
			oauthSubAction: "approve",
			oauthTarget: "482-915",
			oauthScope: "read-only",
		});
		expect(parseMcpCliArgs(["oauth", "deny", "482-915"])).toMatchObject({
			action: "oauth",
			oauthSubAction: "deny",
			oauthTarget: "482-915",
		});
		expect(() => parseMcpCliArgs(["oauth", "approve"])).toThrow(/requires a request code/);
		expect(() => parseMcpCliArgs(["oauth", "approve", "123", "--scope", "admin"])).toThrow(
			/full, read-only, approve-only/,
		);
	});
});
