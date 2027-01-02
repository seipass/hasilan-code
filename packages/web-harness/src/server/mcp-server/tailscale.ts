import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { promisify } from "node:util";
import {
	DEFAULT_MCP_TAILSCALE_HTTPS_PORT,
	DEFAULT_MCP_TAILSCALE_PORT,
	type McpServerConfig,
	type McpTailscaleEndpoint,
	type McpTailscaleStatus,
} from "../../shared/mcp-server.ts";
import type { DeviceTokenScope, DeviceTokenStore } from "../device-tokens.ts";
import { HttpError, sendJson } from "../http-host.ts";
import { getTailscaleAddresses, isTailscaleAddress } from "../network.ts";
import {
	buildMcpCorsHeaders,
	extractClientRateKey,
	isAllowedCorsOrigin,
	isMcpOAuthPath,
	type McpOAuthServer,
	SlidingWindowLimiter,
} from "./oauth.ts";

const execFileAsync = promisify(execFile);

const TAILSCALE_COMMAND_TIMEOUT_MS = 8_000;
const MCP_PATH = "/api/mcp";
const OAUTH_COEXIST_SUBPATH_MOUNTS = [
	"/api/mcp",
	"/oauth",
	"/.well-known/oauth-protected-resource",
	"/.well-known/oauth-authorization-server",
	"/.well-known/openid-configuration",
] as const;

export interface TailscaleCommandResult {
	readonly ok: boolean;
	readonly stdout: string;
	readonly stderr: string;
	readonly notFound?: boolean;
}

export interface TailscaleCliAdapter {
	getInterfaceIps(): string[];
	runTailscale(args: readonly string[], timeoutMs?: number): Promise<TailscaleCommandResult>;
	/** Test-only override: bind the direct listener on this host (e.g. "127.0.0.1") instead of the Tailscale IPv4. */
	readonly bindHostOverride?: string;
	/** Test-only override: allow loopback peer addresses on the direct listener. */
	readonly allowLoopbackPeerForTest?: boolean;
}

export interface TailscaleEnvironment {
	readonly cliInstalled: boolean;
	readonly detected: boolean;
	readonly running: boolean;
	readonly interfaceIps: readonly string[];
	readonly ips: readonly string[];
	readonly dnsName?: string;
	readonly funnelPorts: ReadonlySet<number>;
	readonly rootOccupiedPorts: ReadonlySet<number>;
	readonly serveStatusError?: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRemoteIp(address: string | undefined): string {
	if (!address) return "";
	return address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
}

function isLoopbackIp(address: string): boolean {
	return address === "127.0.0.1" || address === "::1";
}

function extractBearerToken(request: IncomingMessage): string | undefined {
	const header = request.headers.authorization;
	if (!header) return undefined;
	const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
	return match?.[1];
}

function normalizeDnsName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim().replace(/\.+$/, "").toLowerCase();
	return trimmed || undefined;
}

function formatPortHost(host: string, port: number, defaultPort: number): string {
	return port === defaultPort ? host : `${host}:${port}`;
}

function formatServePermissionError(stderr: string): string {
	const lower = stderr.toLowerCase();
	if (lower.includes("access denied") || lower.includes("operator") || lower.includes("permission")) {
		return "Tailscale HTTPS 公開（tailscale serve）の権限がありません。端末で `sudo tailscale set --operator=$USER` を一度実行してから再度有効にしてください。直接 HTTP 接続は引き続き利用できます。";
	}
	if (lower.includes("https") && (lower.includes("not enabled") || lower.includes("enable"))) {
		return "Tailscale 管理コンソールで MagicDNS と HTTPS 証明書を有効にしてから再度お試しください。直接 HTTP 接続は引き続き利用できます。";
	}
	const detail = stderr.trim();
	return detail
		? `Tailscale HTTPS 公開（tailscale serve）の設定に失敗しました: ${detail}`
		: "Tailscale HTTPS 公開（tailscale serve）の設定に失敗しました。";
}

function formatListenError(error: unknown, host: string, port: number): string {
	const code =
		error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
			? (error as { code: string }).code
			: undefined;
	if (code === "EADDRINUSE") {
		return `ポート ${port} はすでに別のプロセスで使用中です。別のポート番号に変更してください。`;
	}
	if (code === "EACCES") {
		return `ポート ${port} の待受権限がありません。1024 以上のポート番号を指定してください。`;
	}
	if (code === "EADDRNOTAVAIL") {
		return `Tailscale IP (${host}) での待受に失敗しました。Tailscale の接続状態を確認してください。`;
	}
	return `Tailscale MCP リスナーの起動に失敗しました: ${error instanceof Error ? error.message : String(error)}`;
}

async function runDefaultTailscaleCommand(
	args: readonly string[],
	timeoutMs = TAILSCALE_COMMAND_TIMEOUT_MS,
): Promise<TailscaleCommandResult> {
	try {
		const result = await execFileAsync("tailscale", [...args], {
			timeout: timeoutMs,
			maxBuffer: 2 * 1024 * 1024,
			windowsHide: true,
		});
		return {
			ok: true,
			stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout ?? ""),
			stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr ?? ""),
		};
	} catch (error: unknown) {
		const errObj = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
		const code = typeof errObj?.code === "string" ? errObj.code : undefined;
		if (code === "ENOENT") {
			return { ok: false, stdout: "", stderr: "tailscale command not found", notFound: true };
		}
		const stdout = typeof errObj?.stdout === "string" ? errObj.stdout : "";
		const stderr =
			typeof errObj?.stderr === "string" && errObj.stderr.trim()
				? errObj.stderr
				: error instanceof Error
					? error.message
					: String(error);
		return { ok: false, stdout, stderr };
	}
}

export function createDefaultTailscaleAdapter(): TailscaleCliAdapter {
	return {
		getInterfaceIps: () => getTailscaleAddresses(),
		runTailscale: (args, timeoutMs) => runDefaultTailscaleCommand(args, timeoutMs),
	};
}

function parseServeStatus(stdout: string): {
	funnelPorts: Set<number>;
	rootOccupiedPorts: Set<number>;
} {
	const funnelPorts = new Set<number>();
	const rootOccupiedPorts = new Set<number>();
	if (!stdout.trim()) return { funnelPorts, rootOccupiedPorts };
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout) as unknown;
	} catch {
		return { funnelPorts, rootOccupiedPorts };
	}
	if (!isObjectRecord(parsed)) return { funnelPorts, rootOccupiedPorts };
	if (isObjectRecord(parsed.AllowFunnel)) {
		for (const [hostPort, allowed] of Object.entries(parsed.AllowFunnel)) {
			if (allowed !== true) continue;
			const colonIdx = hostPort.lastIndexOf(":");
			if (colonIdx === -1) continue;
			const portNum = Number(hostPort.slice(colonIdx + 1));
			if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
				funnelPorts.add(portNum);
			}
		}
	}
	if (isObjectRecord(parsed.Web)) {
		for (const [hostPort, entry] of Object.entries(parsed.Web)) {
			if (!isObjectRecord(entry) || !isObjectRecord(entry.Handlers)) continue;
			if (!("/" in entry.Handlers)) continue;
			const colonIdx = hostPort.lastIndexOf(":");
			if (colonIdx === -1) continue;
			const portNum = Number(hostPort.slice(colonIdx + 1));
			if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
				rootOccupiedPorts.add(portNum);
			}
		}
	}
	return { funnelPorts, rootOccupiedPorts };
}

export async function detectTailscaleEnvironment(
	adapter: TailscaleCliAdapter = createDefaultTailscaleAdapter(),
	options?: { readonly includeServeStatus?: boolean },
): Promise<TailscaleEnvironment> {
	const interfaceIps = [...new Set(adapter.getInterfaceIps().filter((ip) => isTailscaleAddress(ip)))];
	const statusRes = await adapter.runTailscale(["status", "--json"]);
	const cliInstalled = !statusRes.notFound;

	let backendState: string | undefined;
	let dnsName: string | undefined;
	const statusIps: string[] = [];

	if (statusRes.ok && statusRes.stdout.trim()) {
		try {
			const parsed = JSON.parse(statusRes.stdout) as unknown;
			if (isObjectRecord(parsed)) {
				if (typeof parsed.BackendState === "string") {
					backendState = parsed.BackendState;
				}
				if (isObjectRecord(parsed.Self)) {
					dnsName = normalizeDnsName(parsed.Self.DNSName);
					if (Array.isArray(parsed.Self.TailscaleIPs)) {
						for (const ip of parsed.Self.TailscaleIPs) {
							if (typeof ip === "string" && isTailscaleAddress(ip)) {
								statusIps.push(ip);
							}
						}
					}
				}
			}
		} catch {
			// Fall back to interface detection
		}
	}

	const ips = [...new Set([...interfaceIps, ...statusIps])];
	const running = backendState !== undefined ? backendState === "Running" : interfaceIps.length > 0;
	const detected = ips.length > 0 || (cliInstalled && running);

	let funnelPorts = new Set<number>();
	let rootOccupiedPorts = new Set<number>();
	let serveStatusError: string | undefined;

	if (options?.includeServeStatus && cliInstalled && running) {
		const serveStatusRes = await adapter.runTailscale(["serve", "status", "--json"]);
		if (serveStatusRes.ok) {
			const parsedServe = parseServeStatus(serveStatusRes.stdout);
			funnelPorts = parsedServe.funnelPorts;
			rootOccupiedPorts = parsedServe.rootOccupiedPorts;
		} else {
			serveStatusError = formatServePermissionError(serveStatusRes.stderr);
		}
	}

	return {
		cliInstalled,
		detected,
		running,
		interfaceIps,
		ips,
		...(dnsName ? { dnsName } : {}),
		funnelPorts,
		rootOccupiedPorts,
		...(serveStatusError ? { serveStatusError } : {}),
	};
}

function listenServer(server: Server, host: string, port: number): Promise<number> {
	return new Promise<number>((resolvePort, rejectError) => {
		const onError = (error: Error) => {
			server.off("listening", onListening);
			rejectError(error);
		};
		const onListening = () => {
			server.off("error", onError);
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				rejectError(new Error("Listener did not bind a TCP port"));
				return;
			}
			resolvePort(addr.port);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen({ host, port });
	});
}

function closeServer(server: Server): Promise<void> {
	return new Promise<void>((resolveClosed) => {
		if (!server.listening) {
			resolveClosed();
			return;
		}
		server.close(() => resolveClosed());
		server.closeAllConnections();
	});
}

export interface TailscaleMcpListenerOptions {
	readonly getDeviceTokens: () => DeviceTokenStore | undefined;
	readonly handleMcpHttp: (
		request: IncomingMessage,
		response: ServerResponse,
		scope: DeviceTokenScope,
	) => Promise<void>;
	readonly oauth?: McpOAuthServer;
	readonly adapter?: TailscaleCliAdapter;
}

export class TailscaleMcpListener {
	private readonly getDeviceTokens: () => DeviceTokenStore | undefined;
	private readonly handleMcpHttp: (
		request: IncomingMessage,
		response: ServerResponse,
		scope: DeviceTokenScope,
	) => Promise<void>;
	private readonly oauth?: McpOAuthServer;
	private readonly adapter: TailscaleCliAdapter;

	private applyChain: Promise<void> = Promise.resolve();
	private disposed = false;

	private currentConfig: McpServerConfig = {
		httpEnabled: true,
		oauthEnabled: true,
		oauthAllowDynamicRegistration: true,
		tailscaleEnabled: false,
		tailscalePort: DEFAULT_MCP_TAILSCALE_PORT,
		tailscaleServeHttps: false,
		tailscaleFunnel: false,
		tailscaleHttpsPort: DEFAULT_MCP_TAILSCALE_HTTPS_PORT,
	};

	private directServer?: Server;
	private directBindHost?: string;
	private directAdvertisedIp?: string;
	private directPort?: number;
	private directAllowedHosts = new Set<string>();
	private directAllowedOrigins = new Set<string>();
	private directError?: string;

	private serveLoopbackServer?: Server;
	private serveLoopbackPort?: number;
	private registeredServePort?: 443 | 8443 | 10000;
	private registeredServeMode?: "serve" | "funnel";
	private registeredServeMountPaths: string[] = [];
	private serveDnsName?: string;
	private serveAllowedHosts = new Set<string>();
	private serveAllowedOrigins = new Set<string>();
	private serveError?: string;

	private readonly invalidTokenLimiter = new SlidingWindowLimiter(15 * 60_000, 20);
	private readonly unauthProbeLimiter = new SlidingWindowLimiter(5 * 60_000, 60);

	constructor(options: TailscaleMcpListenerOptions) {
		this.getDeviceTokens = options.getDeviceTokens;
		this.handleMcpHttp = options.handleMcpHttp;
		this.oauth = options.oauth;
		this.adapter = options.adapter ?? createDefaultTailscaleAdapter();
	}

	getDirectListenTarget(): { readonly host: string; readonly port: number } | undefined {
		if (!this.directServer?.listening || !this.directBindHost || !this.directPort) return undefined;
		return { host: this.directBindHost, port: this.directPort };
	}

	getServeLoopbackTarget(): { readonly host: string; readonly port: number } | undefined {
		if (!this.serveLoopbackServer?.listening || !this.serveLoopbackPort) return undefined;
		return { host: "127.0.0.1", port: this.serveLoopbackPort };
	}

	applyConfig(config: McpServerConfig): Promise<void> {
		const next = { ...config };
		const task = this.applyChain.then(() => this.applyConfigLocked(next));
		this.applyChain = task.catch(() => undefined);
		return task;
	}

	private updateDirectAllowLists(env: TailscaleEnvironment, port: number, bindHost: string): void {
		const hosts = new Set<string>();
		const origins = new Set<string>();
		const addHost = (host: string) => {
			const lower = host.toLowerCase();
			hosts.add(`${lower}:${port}`);
			origins.add(`http://${lower}:${port}`);
			if (port === 80) {
				hosts.add(lower);
				origins.add(`http://${lower}`);
			}
		};
		for (const ip of env.ips) addHost(ip);
		addHost(bindHost);
		if (env.dnsName) {
			addHost(env.dnsName);
			const shortName = env.dnsName.split(".")[0];
			if (shortName) addHost(shortName);
		}
		this.directAllowedHosts = hosts;
		this.directAllowedOrigins = origins;
	}

	private updateServeAllowLists(dnsName: string, httpsPort: number, loopbackPort: number): void {
		const hosts = new Set<string>([
			`127.0.0.1:${loopbackPort}`,
			`localhost:${loopbackPort}`,
			`${dnsName}:${httpsPort}`,
			dnsName,
		]);
		const origins = new Set<string>([
			`http://127.0.0.1:${loopbackPort}`,
			`https://${formatPortHost(dnsName, httpsPort, 443)}`,
		]);
		const shortName = dnsName.split(".")[0];
		if (shortName) {
			hosts.add(shortName);
			hosts.add(`${shortName}:${httpsPort}`);
			origins.add(`https://${formatPortHost(shortName, httpsPort, 443)}`);
		}
		this.serveAllowedHosts = hosts;
		this.serveAllowedOrigins = origins;
	}

	private createMcpOnlyServer(mode: "direct" | "serve"): Server {
		const server = createServer((request, response) => {
			void this.handleIncomingRequest(mode, request, response).catch((error: unknown) => {
				if (response.headersSent) {
					response.destroy();
					return;
				}
				const status = error instanceof HttpError ? error.status : 500;
				const message = error instanceof HttpError ? error.message : "Internal server error";
				sendJson(response, status, { error: message });
			});
		});
		// Keep SSE streams and wait=true tool calls alive indefinitely while protecting header read timeout.
		server.requestTimeout = 0;
		server.headersTimeout = 10_000;
		return server;
	}

	private async handleIncomingRequest(
		mode: "direct" | "serve",
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> {
		const peerIp = normalizeRemoteIp(request.socket.remoteAddress);
		if (mode === "direct") {
			const peerAllowed =
				isTailscaleAddress(peerIp) || (this.adapter.allowLoopbackPeerForTest === true && isLoopbackIp(peerIp));
			if (!peerAllowed) {
				throw new HttpError(403, "Tailscale ネットワーク（100.64.0.0/10）以外からの接続は拒否されました。");
			}
		} else if (!isLoopbackIp(peerIp)) {
			throw new HttpError(403, "Tailscale Serve バックエンドはローカルプロキシ経由のみ許可されています。");
		}

		const rawHost = request.headers.host?.trim().toLowerCase();
		const allowedHosts = mode === "direct" ? this.directAllowedHosts : this.serveAllowedHosts;
		if (!rawHost || !allowedHosts.has(rawHost)) {
			throw new HttpError(403, "許可されていない Host ヘッダーです。");
		}

		const publicOrigin =
			mode === "serve" && this.serveDnsName && this.registeredServePort !== undefined
				? `https://${formatPortHost(this.serveDnsName, this.registeredServePort, 443)}`
				: `http://${rawHost}`;

		let parsedUrl: URL;
		try {
			parsedUrl = new URL(request.url ?? "/", publicOrigin);
		} catch {
			throw new HttpError(400, "不正なリクエスト URL です。");
		}

		if (this.oauth && isMcpOAuthPath(parsedUrl.pathname)) {
			const handled = await this.oauth.handleRequest(request, response, parsedUrl, {
				publicOrigin,
				getAuthenticatedScope: () => undefined,
				isHttps: mode === "serve",
			});
			if (handled) return;
		}

		const pathname = parsedUrl.pathname.length > 1 ? parsedUrl.pathname.replace(/\/+$/, "") : parsedUrl.pathname;
		const pathAllowed =
			mode === "direct"
				? pathname === MCP_PATH
				: pathname === MCP_PATH ||
					(this.registeredServeMountPaths.length === 1 &&
						this.registeredServeMountPaths[0] === MCP_PATH &&
						pathname === "/");
		if (!pathAllowed) {
			throw new HttpError(404, "Not found");
		}

		const mcpCors = buildMcpCorsHeaders(request, publicOrigin);
		const rawOrigin = request.headers.origin?.trim().toLowerCase();
		if (rawOrigin) {
			const allowedOrigins = mode === "direct" ? this.directAllowedOrigins : this.serveAllowedOrigins;
			const corsAllowed = Boolean(isAllowedCorsOrigin(request.headers.origin, publicOrigin));
			if (!allowedOrigins.has(rawOrigin) && !corsAllowed) {
				throw new HttpError(403, "許可されていない Origin ヘッダーです。");
			}
		}

		if ((request.method ?? "GET").toUpperCase() === "OPTIONS") {
			response.writeHead(204, mcpCors);
			response.end();
			return;
		}

		for (const [headerName, headerValue] of Object.entries(mcpCors)) {
			response.setHeader(headerName, headerValue);
		}

		const token = extractBearerToken(request);
		const store = this.getDeviceTokens();
		const record = token && store ? store.verify(token) : undefined;
		if (!record) {
			const rateKey = extractClientRateKey(request);
			const limit = token ? this.invalidTokenLimiter.check(rateKey) : this.unauthProbeLimiter.check(rateKey);
			if (!limit.allowed) {
				response.setHeader("Retry-After", String(limit.retryAfterSec));
				throw new HttpError(429, "認証エラー回数が上限を超えました。しばらく待ってから再度お試しください。");
			}
			const challenge = this.oauth ? this.oauth.getWwwAuthenticateHeader(publicOrigin) : 'Bearer realm="hCode MCP"';
			response.setHeader("WWW-Authenticate", challenge);
			throw new HttpError(401, "有効なデバイストークン（Authorization: Bearer hct_...）が必要です。");
		}

		response.setHeader("X-Content-Type-Options", "nosniff");
		response.setHeader("Referrer-Policy", "no-referrer");
		request.setTimeout(0);
		response.setTimeout(0);

		await this.handleMcpHttp(request, response, record.scope);
	}

	private async stopDirectServer(): Promise<void> {
		const server = this.directServer;
		this.directServer = undefined;
		this.directBindHost = undefined;
		this.directAdvertisedIp = undefined;
		this.directPort = undefined;
		this.directAllowedHosts.clear();
		this.directAllowedOrigins.clear();
		if (server) {
			await closeServer(server);
		}
	}

	private async stopServeProxy(): Promise<void> {
		const registeredPort = this.registeredServePort;
		const registeredMode = this.registeredServeMode ?? "serve";
		const mountPaths = [...this.registeredServeMountPaths];
		this.registeredServePort = undefined;
		this.registeredServeMode = undefined;
		this.registeredServeMountPaths = [];
		this.serveDnsName = undefined;
		this.serveAllowedHosts.clear();
		this.serveAllowedOrigins.clear();

		if (registeredPort !== undefined && mountPaths.length > 0) {
			// Targeted teardown of ONLY our registered paths — never `tailscale serve/funnel reset`.
			// When we mounted `/` via funnel, `tailscale funnel --https=<port> --set-path=/ off` disables Funnel on that port.
			// When we mounted subpaths on a shared port (e.g. :443 alongside an existing `/`), `tailscale serve ... off`
			// removes ONLY our subpaths without disabling Funnel on the pre-existing `/` service.
			const ownsRoot = mountPaths.length === 1 && mountPaths[0] === "/";
			const teardownCmd = ownsRoot && registeredMode === "funnel" ? "funnel" : "serve";
			for (const mountPath of mountPaths) {
				await this.adapter
					.runTailscale([teardownCmd, `--https=${registeredPort}`, `--set-path=${mountPath}`, "off"])
					.catch(() => undefined);
			}
		}

		const loopback = this.serveLoopbackServer;
		this.serveLoopbackServer = undefined;
		this.serveLoopbackPort = undefined;
		if (loopback) {
			await closeServer(loopback);
		}
	}

	private async applyConfigLocked(next: McpServerConfig): Promise<void> {
		this.currentConfig = next;
		if (this.disposed || !next.tailscaleEnabled) {
			this.directError = undefined;
			this.serveError = undefined;
			await this.stopServeProxy();
			await this.stopDirectServer();
			return;
		}

		const wantHttps = next.tailscaleServeHttps || next.tailscaleFunnel;
		const env = await detectTailscaleEnvironment(this.adapter, {
			includeServeStatus: wantHttps,
		});

		// 1. Direct Tailscale IPv4 MCP-only HTTP listener
		const primaryIp = env.interfaceIps[0] ?? env.ips[0];
		const bindHost = this.adapter.bindHostOverride ?? primaryIp;
		if (!bindHost) {
			await this.stopDirectServer();
			this.directError =
				"Tailscale IPv4 (100.64.0.0/10) が検出されません。Tailscale に接続（tailscale up）してから再度お試しください。";
		} else if (
			this.directServer?.listening &&
			this.directBindHost === bindHost &&
			this.directPort === next.tailscalePort
		) {
			this.directAdvertisedIp = primaryIp ?? bindHost;
			this.updateDirectAllowLists(env, this.directPort, bindHost);
			this.directError = undefined;
		} else {
			await this.stopDirectServer();
			const server = this.createMcpOnlyServer("direct");
			try {
				const actualPort = await listenServer(server, bindHost, next.tailscalePort);
				this.directServer = server;
				this.directBindHost = bindHost;
				this.directAdvertisedIp = primaryIp ?? bindHost;
				this.directPort = actualPort;
				this.updateDirectAllowLists(env, actualPort, bindHost);
				this.directError = undefined;
			} catch (error) {
				await closeServer(server).catch(() => undefined);
				this.directError = formatListenError(error, bindHost, next.tailscalePort);
			}
		}

		// 2. Optional Tailscale Serve HTTPS (tailnet-only) or Tailscale Funnel HTTPS (explicit public internet opt-in)
		if (!wantHttps) {
			this.serveError = undefined;
			await this.stopServeProxy();
			return;
		}

		const desiredMode: "serve" | "funnel" = next.tailscaleFunnel ? "funnel" : "serve";

		if (!env.cliInstalled) {
			await this.stopServeProxy();
			this.serveError = `tailscale CLI が見つからないため HTTPS 公開（tailscale ${desiredMode}）を利用できません。`;
			return;
		}
		if (!env.running || !env.dnsName) {
			await this.stopServeProxy();
			this.serveError =
				"Tailscale MagicDNS ホスト名が検出されません。Tailscale を起動し、MagicDNS と HTTPS 証明書を有効にしてください。";
			return;
		}
		if (env.serveStatusError) {
			await this.stopServeProxy();
			this.serveError = env.serveStatusError;
			return;
		}
		if (desiredMode === "serve" && env.funnelPorts.has(next.tailscaleHttpsPort)) {
			await this.stopServeProxy();
			this.serveError = `ポート ${next.tailscaleHttpsPort} では Tailscale Funnel（インターネット公開）が有効なため、Tailnet 限定モードのセキュリティ保護によりブロックしました。インターネット公開を許可する場合は「Tailscale Funnel」を有効にするか、ポート 8443 または 10000 を選択してください。`;
			return;
		}

		const rootOccupiedByOther =
			env.rootOccupiedPorts.has(next.tailscaleHttpsPort) &&
			!(
				this.registeredServePort === next.tailscaleHttpsPort &&
				this.registeredServeMountPaths.length === 1 &&
				this.registeredServeMountPaths[0] === "/"
			);

		const desiredMountPaths: string[] = !next.oauthEnabled
			? [MCP_PATH]
			: !rootOccupiedByOther
				? ["/"]
				: desiredMode === "funnel"
					? [...OAUTH_COEXIST_SUBPATH_MOUNTS]
					: [MCP_PATH];

		const sameMounts =
			this.registeredServePort === next.tailscaleHttpsPort &&
			this.registeredServeMode === desiredMode &&
			this.registeredServeMountPaths.length === desiredMountPaths.length &&
			this.registeredServeMountPaths.every((p, idx) => p === desiredMountPaths[idx]);

		if (
			sameMounts &&
			this.serveLoopbackServer?.listening &&
			this.serveLoopbackPort !== undefined &&
			this.serveDnsName === env.dnsName
		) {
			this.updateServeAllowLists(env.dnsName, next.tailscaleHttpsPort, this.serveLoopbackPort);
			this.serveError = undefined;
			return;
		}

		await this.stopServeProxy();
		const loopback = this.createMcpOnlyServer("serve");
		let loopbackPort: number;
		try {
			loopbackPort = await listenServer(loopback, "127.0.0.1", 0);
		} catch (error) {
			await closeServer(loopback).catch(() => undefined);
			this.serveError = `Tailscale ${desiredMode === "funnel" ? "Funnel" : "Serve"} 用ローカル待受の起動に失敗しました: ${error instanceof Error ? error.message : String(error)}`;
			return;
		}

		this.serveLoopbackServer = loopback;
		this.serveLoopbackPort = loopbackPort;
		this.serveDnsName = env.dnsName;
		this.registeredServePort = next.tailscaleHttpsPort;
		this.registeredServeMode = desiredMode;
		this.registeredServeMountPaths = [...desiredMountPaths];
		this.updateServeAllowLists(env.dnsName, next.tailscaleHttpsPort, loopbackPort);

		const mountedSoFar: string[] = [];
		for (const mountPath of desiredMountPaths) {
			const targetUrl =
				mountPath === "/" ? `http://127.0.0.1:${loopbackPort}` : `http://127.0.0.1:${loopbackPort}${mountPath}`;
			const res = await this.adapter.runTailscale([
				desiredMode,
				"--bg",
				"--yes",
				`--https=${next.tailscaleHttpsPort}`,
				`--set-path=${mountPath}`,
				targetUrl,
			]);
			if (!res.ok) {
				// Roll back any paths we just mounted in this attempt without touching unrelated paths.
				const rollbackCmd = mountPath === "/" && desiredMode === "funnel" ? "funnel" : "serve";
				for (const prev of mountedSoFar) {
					await this.adapter
						.runTailscale([rollbackCmd, `--https=${next.tailscaleHttpsPort}`, `--set-path=${prev}`, "off"])
						.catch(() => undefined);
				}
				this.serveLoopbackServer = undefined;
				this.serveLoopbackPort = undefined;
				this.serveDnsName = undefined;
				this.registeredServePort = undefined;
				this.registeredServeMode = undefined;
				this.registeredServeMountPaths = [];
				this.serveAllowedHosts.clear();
				this.serveAllowedOrigins.clear();
				await closeServer(loopback).catch(() => undefined);
				this.serveError =
					desiredMode === "funnel" && res.stderr.toLowerCase().includes("funnel")
						? `Tailscale Funnel の有効化に失敗しました: ${res.stderr.trim()}（Tailscale 管理コンソールの ACL で Funnel を許可してください）`
						: formatServePermissionError(res.stderr);
				return;
			}
			mountedSoFar.push(mountPath);
		}

		this.serveError = undefined;
	}

	async getStatus(): Promise<McpTailscaleStatus> {
		// Wait for any in-flight config apply before reporting status.
		await this.applyChain;
		const env = await detectTailscaleEnvironment(this.adapter);
		const urls: McpTailscaleEndpoint[] = [];

		const serveActive = this.registeredServePort !== undefined && Boolean(this.serveLoopbackServer?.listening);
		const funnelActive = serveActive && this.registeredServeMode === "funnel";
		const hasOAuthMounts =
			this.registeredServeMountPaths.includes("/") ||
			(this.registeredServeMountPaths.includes("/oauth") &&
				this.registeredServeMountPaths.includes("/.well-known/oauth-protected-resource") &&
				this.registeredServeMountPaths.includes("/.well-known/oauth-authorization-server"));
		const serveOAuthReady = serveActive && this.currentConfig.oauthEnabled && hasOAuthMounts;
		const serveDns = this.serveDnsName ?? env.dnsName;
		if (serveActive && serveDns && this.registeredServePort !== undefined) {
			urls.push({
				label: funnelActive ? "Tailscale Funnel HTTPS（インターネット公開）" : "Tailscale HTTPS (MagicDNS)",
				url: `https://${formatPortHost(serveDns, this.registeredServePort, 443)}${MCP_PATH}`,
				protocol: "https",
			});
		}

		const listening = Boolean(this.directServer?.listening && this.directPort);
		if (listening && this.directPort) {
			if (env.dnsName) {
				urls.push({
					label: "Tailscale HTTP (MagicDNS)",
					url: `http://${formatPortHost(env.dnsName, this.directPort, 80)}${MCP_PATH}`,
					protocol: "http",
				});
			}
			const ip = this.directAdvertisedIp ?? env.ips[0];
			if (ip) {
				urls.push({
					label: "Tailscale HTTP (IPv4)",
					url: `http://${formatPortHost(ip, this.directPort, 80)}${MCP_PATH}`,
					protocol: "http",
				});
			}
		}

		const error = this.directError ?? this.serveError;

		return {
			cliInstalled: env.cliInstalled,
			detected: env.detected,
			running: env.running,
			ips: env.ips,
			...(env.dnsName ? { dnsName: env.dnsName } : {}),
			enabled: this.currentConfig.tailscaleEnabled,
			listening,
			port: this.directPort ?? this.currentConfig.tailscalePort,
			serveHttps: this.currentConfig.tailscaleServeHttps || this.currentConfig.tailscaleFunnel,
			funnel: this.currentConfig.tailscaleFunnel,
			httpsPort: this.currentConfig.tailscaleHttpsPort,
			serveActive,
			funnelActive,
			serveOAuthReady,
			serveMountPaths: [...this.registeredServeMountPaths],
			urls,
			...(error ? { error } : {}),
		};
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.invalidTokenLimiter.clear();
		this.unauthProbeLimiter.clear();
		const task = this.applyChain.then(async () => {
			await this.stopServeProxy();
			await this.stopDirectServer();
		});
		this.applyChain = task.catch(() => undefined);
		await task;
	}
}
