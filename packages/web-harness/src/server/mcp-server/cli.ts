import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
	isMcpClientId,
	isValidTailscaleHttpsPort,
	type McpClientId,
	type McpServerStatusResponse,
	type McpTailscaleStatus,
} from "../../shared/mcp-server.ts";
import { getHarnessAgentDir } from "../config.ts";
import { readDaemonEndpoint } from "../daemon-endpoint.ts";
import {
	buildGenericStdioJson,
	type ClientInstallerEnv,
	installMcpClient,
	listMcpClientStatuses,
	resolveHcodeMcpLaunchCommand,
	uninstallMcpClient,
} from "./client-installer.ts";
import { MCP_LATEST_VERSION } from "./protocol.ts";

export type McpCliAction = "serve" | "install" | "uninstall" | "status" | "doctor" | "tailscale" | "oauth" | "help";
export type McpTailscaleSubAction = "status" | "enable" | "disable";
export type McpOAuthSubAction = "list" | "approve" | "deny";

export interface McpCliOptions {
	readonly action: McpCliAction;
	readonly clientId?: McpClientId;
	readonly all: boolean;
	readonly url?: string;
	readonly token?: string;
	readonly cwd: string;
	readonly port: number;
	readonly autoStart: boolean;
	readonly tailscaleSubAction?: McpTailscaleSubAction;
	readonly tailscalePort?: number;
	readonly tailscaleServeHttps?: boolean;
	readonly tailscaleFunnel?: boolean;
	readonly tailscaleHttpsPort?: 443 | 8443 | 10000;
	readonly oauthSubAction?: McpOAuthSubAction;
	readonly oauthTarget?: string;
	readonly oauthScope?: "read-only" | "approve-only" | "full";
}

export const MCP_CLI_HELP = `hCode MCP server & AI client setup

Usage:
  hsc mcp [--url <url>] [--token <token>] [--cwd <dir>] [--port <port>] [--no-auto-start]
  hsc mcp install [<client> | --all]
  hsc mcp uninstall [<client> | --all]
  hsc mcp status
  hsc mcp doctor
  hsc mcp tailscale [status | enable | disable] [--port <port>] [--https | --no-https] [--funnel | --no-funnel] [--https-port <443|8443|10000>]
  hsc mcp oauth [list | approve <code-or-id> [--scope full|read-only|approve-only] | deny <code-or-id>]

Subcommands:
  (default)   Run MCP stdio bridge connected to the local hCode daemon (auto-starts daemon if stopped)
  install     Auto-detect installed AI clients (Claude Code, Codex, Antigravity, Cursor, Gemini CLI,
              Claude Desktop, Windsurf, VS Code) and register hCode in one command
  uninstall   Remove hCode MCP registration from AI client config(s)
  status      Show running daemon status, Tailscale exposure, OAuth state, and detected AI clients
  doctor      Run an end-to-end MCP initialize + tools/list connectivity check
  tailscale   Enable, disable, or inspect Tailscale / Funnel MCP exposure (live, no restart required)
  oauth       List, approve, or deny pending MCP OAuth 2.1 authorization requests

Options:
  --url            Connect to an explicit hCode URL (e.g. http://100.x.y.z:3081/api/mcp)
  --token          Bearer device token (or set HCODE_MCP_TOKEN) for scoped/remote access
  --cwd            Initial workspace directory if auto-starting daemon (default current directory)
  --port           Port for auto-started daemon (default 3080) or Tailscale MCP listener (default 3081)
  --https          Also expose /api/mcp over Tailscale Serve HTTPS (tailnet-only, blocks Funnel ports)
  --no-https       Disable Tailscale Serve HTTPS while keeping direct Tailscale HTTP active
  --funnel         Expose MCP + OAuth publicly over Tailscale Funnel HTTPS (for ChatGPT / Gemini Web)
  --no-funnel      Disable public Funnel exposure (return to tailnet-only Serve)
  --https-port     HTTPS port for Tailscale Serve/Funnel: 8443 (default), 10000, or 443
  --scope          Override granted scope when running 'hsc mcp oauth approve' (full|read-only|approve-only)
  --no-auto-start  Fail instead of auto-starting a background daemon when none is running
  --all            Target all known clients (for install / uninstall)
  --help           Show this help
`;

export function parseMcpCliArgs(
	argv: readonly string[],
	defaultCwd = process.env.INIT_CWD ?? process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
): McpCliOptions {
	let action: McpCliAction = "serve";
	let index = 0;
	const first = argv[0];
	if (first === "--help" || first === "-h" || first === "help") {
		return { action: "help", all: false, cwd: defaultCwd, port: 3080, autoStart: true };
	}
	if (
		first === "install" ||
		first === "uninstall" ||
		first === "status" ||
		first === "doctor" ||
		first === "tailscale" ||
		first === "oauth"
	) {
		action = first;
		index = 1;
	}

	let clientId: McpClientId | undefined;
	let all = false;
	let url: string | undefined = env.HCODE_MCP_URL?.trim() || undefined;
	let token: string | undefined = env.HCODE_MCP_TOKEN?.trim() || undefined;
	let cwd = defaultCwd;
	let port = 3080;
	let autoStart = true;
	let tailscaleSubAction: McpTailscaleSubAction | undefined = action === "tailscale" ? "status" : undefined;
	let tailscaleSubActionExplicit = false;
	let tailscalePort: number | undefined;
	let tailscaleServeHttps: boolean | undefined;
	let tailscaleFunnel: boolean | undefined;
	let tailscaleHttpsPort: 443 | 8443 | 10000 | undefined;
	let oauthSubAction: McpOAuthSubAction | undefined = action === "oauth" ? "list" : undefined;
	let oauthSubActionExplicit = false;
	let oauthTarget: string | undefined;
	let oauthScope: "read-only" | "approve-only" | "full" | undefined;

	for (; index < argv.length; index++) {
		const arg = argv[index]!;
		if (arg === "--help" || arg === "-h") {
			return { action: "help", all: false, cwd, port, autoStart };
		}
		if (arg === "--all") {
			all = true;
			continue;
		}
		if (arg === "--no-auto-start") {
			autoStart = false;
			continue;
		}
		if (arg === "--https") {
			tailscaleServeHttps = true;
			continue;
		}
		if (arg === "--no-https") {
			tailscaleServeHttps = false;
			continue;
		}
		if (arg === "--funnel") {
			tailscaleFunnel = true;
			tailscaleServeHttps = true;
			continue;
		}
		if (arg === "--no-funnel") {
			tailscaleFunnel = false;
			continue;
		}
		if (!arg.startsWith("-")) {
			if ((action === "install" || action === "uninstall") && !clientId) {
				if (!isMcpClientId(arg)) {
					throw new Error(
						`Unknown AI client "${arg}". Supported: claude-code, codex, cursor, antigravity, gemini-cli, claude-desktop, windsurf, vscode`,
					);
				}
				clientId = arg;
				continue;
			}
			if (action === "tailscale" && !tailscaleSubActionExplicit) {
				if (arg !== "status" && arg !== "enable" && arg !== "disable") {
					throw new Error(`Unknown tailscale subcommand "${arg}". Supported: status, enable, disable`);
				}
				tailscaleSubAction = arg;
				tailscaleSubActionExplicit = true;
				continue;
			}
			if (action === "oauth") {
				if (!oauthSubActionExplicit) {
					if (arg !== "list" && arg !== "approve" && arg !== "deny") {
						throw new Error(`Unknown oauth subcommand "${arg}". Supported: list, approve, deny`);
					}
					oauthSubAction = arg;
					oauthSubActionExplicit = true;
					continue;
				}
				if ((oauthSubAction === "approve" || oauthSubAction === "deny") && !oauthTarget) {
					oauthTarget = arg;
					continue;
				}
			}
			throw new Error(`Unexpected argument: ${arg}`);
		}
		const eq = arg.indexOf("=");
		const name = eq === -1 ? arg : arg.slice(0, eq);
		const value = eq === -1 ? argv[++index] : arg.slice(eq + 1);
		if (!value || value.startsWith("--")) {
			throw new Error(`${name} requires a value`);
		}
		if (name === "--url") {
			url = value;
		} else if (name === "--token") {
			token = value;
		} else if (name === "--cwd") {
			cwd = value;
		} else if (name === "--port") {
			if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
				throw new Error("--port must be an integer from 1 to 65535");
			}
			const parsedPort = Number(value);
			if (action === "tailscale") {
				tailscalePort = parsedPort;
			} else {
				port = parsedPort;
			}
		} else if (name === "--https-port") {
			const parsedHttpsPort = /^\d+$/.test(value) ? Number(value) : Number.NaN;
			if (!isValidTailscaleHttpsPort(parsedHttpsPort)) {
				throw new Error("--https-port must be one of 443, 8443, 10000");
			}
			tailscaleHttpsPort = parsedHttpsPort;
		} else if (name === "--scope") {
			if (value !== "full" && value !== "read-only" && value !== "approve-only") {
				throw new Error("--scope must be one of full, read-only, approve-only");
			}
			oauthScope = value;
		} else {
			throw new Error(`Unknown mcp option: ${name}`);
		}
	}

	if (action === "oauth" && (oauthSubAction === "approve" || oauthSubAction === "deny") && !oauthTarget) {
		throw new Error(`hsc mcp oauth ${oauthSubAction} requires a request code or ID`);
	}

	return {
		action,
		clientId,
		all,
		url,
		token,
		cwd,
		port,
		autoStart,
		...(tailscaleSubAction ? { tailscaleSubAction } : {}),
		...(tailscalePort !== undefined ? { tailscalePort } : {}),
		...(tailscaleServeHttps !== undefined ? { tailscaleServeHttps } : {}),
		...(tailscaleFunnel !== undefined ? { tailscaleFunnel } : {}),
		...(tailscaleHttpsPort !== undefined ? { tailscaleHttpsPort } : {}),
		...(oauthSubAction ? { oauthSubAction } : {}),
		...(oauthTarget ? { oauthTarget } : {}),
		...(oauthScope ? { oauthScope } : {}),
	};
}

export interface ResolvedMcpConnection {
	readonly endpointUrl: string;
	readonly origin: string;
	readonly headers: Record<string, string>;
	readonly autoStarted: boolean;
}

function normalizeEndpointUrl(raw: string): { endpointUrl: string; origin: string } {
	const parsed = new URL(raw);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("MCP URL must use http or https");
	}
	const pathname = parsed.pathname === "/" || parsed.pathname === "" ? "/api/mcp" : parsed.pathname;
	return {
		endpointUrl: `${parsed.origin}${pathname}${parsed.search}`,
		origin: parsed.origin,
	};
}

async function probeLocalDaemon(
	agentDir: string,
	explicitToken?: string,
): Promise<{ endpointUrl: string; origin: string; headers: Record<string, string> } | undefined> {
	const record = await readDaemonEndpoint(agentDir);
	if (!record) return undefined;
	try {
		const origin = new URL(record.url).origin;
		if (explicitToken) {
			const res = await fetch(`${origin}/api/plugin-profile`, {
				headers: { Authorization: `Bearer ${explicitToken}` },
				signal: AbortSignal.timeout(2_000),
			});
			if (!res.ok) return undefined;
			return {
				endpointUrl: `${origin}/api/mcp`,
				origin,
				headers: {
					Authorization: `Bearer ${explicitToken}`,
					"X-Hcode-Mcp-Transport": "stdio",
				},
			};
		}
		const probe = await fetch(record.launchUrl, {
			method: "GET",
			redirect: "manual",
			signal: AbortSignal.timeout(2_000),
		});
		if (probe.status !== 303 && probe.status !== 200) return undefined;
		const setCookie = probe.headers.get("set-cookie");
		const cookiePair = setCookie?.split(";")[0]?.trim();
		return {
			endpointUrl: `${origin}/api/mcp`,
			origin,
			headers: {
				Origin: origin,
				"X-Hcode-Mcp-Transport": "stdio",
				...(cookiePair ? { Cookie: cookiePair } : {}),
			},
		};
	} catch {
		return undefined;
	}
}

export async function connectOrStartDaemon(options: {
	readonly packageRoot: string;
	readonly agentDir?: string;
	readonly url?: string;
	readonly token?: string;
	readonly cwd: string;
	readonly port: number;
	readonly autoStart: boolean;
	readonly startTimeoutMs?: number;
}): Promise<ResolvedMcpConnection> {
	if (options.url) {
		const { endpointUrl, origin } = normalizeEndpointUrl(options.url);
		return {
			endpointUrl,
			origin,
			headers: {
				...(options.token ? { Authorization: `Bearer ${options.token}` } : { Origin: origin }),
			},
			autoStarted: false,
		};
	}

	const agentDir = options.agentDir ?? getHarnessAgentDir();
	const existing = await probeLocalDaemon(agentDir, options.token);
	if (existing) {
		return { ...existing, autoStarted: false };
	}

	if (!options.autoStart) {
		throw new Error(
			"Running hCode daemon not found. Start hCode (or `hsc service install`) or remove --no-auto-start.",
		);
	}

	// Spawn persistent detached background daemon reused by subsequent MCP clients and desktop app.
	const entryScript = join(options.packageRoot, "dist", "server", "main.js");
	const child = spawn(
		process.execPath,
		[entryScript, "--no-open", "--port", String(options.port), "--cwd", resolve(options.cwd)],
		{
			detached: true,
			stdio: "ignore",
			windowsHide: true,
		},
	);
	child.unref();

	const deadline = Date.now() + (options.startTimeoutMs ?? 20_000);
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 250));
		const ready = await probeLocalDaemon(agentDir, options.token);
		if (ready) {
			return { ...ready, autoStarted: true };
		}
	}
	throw new Error("Timed out waiting for auto-started hCode daemon to become ready.");
}

async function consumeSseStream(
	body: ReadableStream<Uint8Array>,
	onMessage: (jsonLine: string) => void,
	signal?: AbortSignal,
): Promise<void> {
	const reader = body.getReader();
	const decoder = new TextDecoder("utf-8");
	let buffer = "";
	const onAbort = () => {
		void reader.cancel().catch(() => undefined);
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let idx = buffer.indexOf("\n\n");
			while (idx !== -1) {
				const frame = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 2);
				const dataLines: string[] = [];
				for (const line of frame.split(/\r?\n/)) {
					if (line.startsWith("data:")) {
						dataLines.push(line.slice(5).trimStart());
					}
				}
				if (dataLines.length > 0) {
					const joined = dataLines.join("\n").trim();
					if (joined) onMessage(joined);
				}
				idx = buffer.indexOf("\n\n");
			}
		}
	} catch {
		// Stream closed or aborted
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

export async function runStdioMcpBridge(
	connection: ResolvedMcpConnection,
	io: {
		readonly input?: NodeJS.ReadableStream;
		readonly output?: NodeJS.WritableStream;
		readonly stderr?: NodeJS.WritableStream;
	} = {},
): Promise<void> {
	const input = io.input ?? process.stdin;
	const output = io.output ?? process.stdout;
	const stderr = io.stderr ?? process.stderr;

	let sessionId: string | undefined;
	let sseAbort: AbortController | undefined;
	let closed = false;

	const writeStdout = (line: string) => {
		if (!closed) {
			output.write(`${line.replace(/\r?\n/g, "")}\n`);
		}
	};

	const startBackgroundSse = (sid: string) => {
		if (sseAbort || closed) return;
		sseAbort = new AbortController();
		const headers: Record<string, string> = {
			...connection.headers,
			Accept: "text/event-stream",
			"MCP-Session-Id": sid,
		};
		void fetch(connection.endpointUrl, {
			method: "GET",
			headers,
			signal: sseAbort.signal,
		})
			.then((res) => {
				if (res.ok && res.body) {
					return consumeSseStream(res.body, writeStdout, sseAbort?.signal);
				}
				return undefined;
			})
			.catch(() => undefined);
	};

	const inFlight = new Set<Promise<void>>();

	const forwardLine = async (rawLine: string) => {
		const trimmed = rawLine.trim();
		if (!trimmed) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed) as unknown;
		} catch {
			writeStdout(
				JSON.stringify({
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "Parse error" },
				}),
			);
			return;
		}

		const headers: Record<string, string> = {
			...connection.headers,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...(sessionId ? { "MCP-Session-Id": sessionId } : {}),
		};

		try {
			const res = await fetch(connection.endpointUrl, {
				method: "POST",
				headers,
				body: trimmed,
			});
			const nextSid = res.headers.get("mcp-session-id");
			if (nextSid && nextSid !== sessionId) {
				sessionId = nextSid;
				startBackgroundSse(nextSid);
			}
			if (res.status === 202 || res.status === 204) return;
			const contentType = res.headers.get("content-type") ?? "";
			if (!res.ok) {
				const errText = await res.text().catch(() => `HTTP ${res.status}`);
				if (
					parsed &&
					typeof parsed === "object" &&
					"id" in parsed &&
					(parsed as { id?: unknown }).id !== undefined
				) {
					writeStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: (parsed as { id: string | number }).id,
							error: { code: -32000, message: errText },
						}),
					);
				} else {
					stderr.write(`[hcode-mcp] ${errText}\n`);
				}
				return;
			}
			if (contentType.includes("text/event-stream") && res.body) {
				await consumeSseStream(res.body, writeStdout);
				return;
			}
			const text = (await res.text()).trim();
			if (text) writeStdout(text);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (parsed && typeof parsed === "object" && "id" in parsed && (parsed as { id?: unknown }).id !== undefined) {
				writeStdout(
					JSON.stringify({
						jsonrpc: "2.0",
						id: (parsed as { id: string | number }).id,
						error: { code: -32000, message: `hCode daemon unreachable: ${message}` },
					}),
				);
			} else {
				stderr.write(`[hcode-mcp] daemon request failed: ${message}\n`);
			}
		}
	};

	const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
	await new Promise<void>((resolveDone) => {
		rl.on("line", (line) => {
			const task = forwardLine(line).finally(() => {
				inFlight.delete(task);
			});
			inFlight.add(task);
		});
		rl.once("close", () => resolveDone());
	});

	await Promise.allSettled([...inFlight]);
	closed = true;
	sseAbort?.abort();
	if (sessionId) {
		await fetch(connection.endpointUrl, {
			method: "DELETE",
			headers: { ...connection.headers, "MCP-Session-Id": sessionId },
			signal: AbortSignal.timeout(1_500),
		}).catch(() => undefined);
	}
}

export async function runMcpDoctor(connection: ResolvedMcpConnection): Promise<{
	ok: boolean;
	endpointUrl: string;
	protocolVersion?: string;
	toolCount?: number;
	resourceCount?: number;
	latencyMs: number;
	error?: string;
}> {
	const started = performance.now();
	try {
		const initRes = await fetch(connection.endpointUrl, {
			method: "POST",
			headers: {
				...connection.headers,
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: MCP_LATEST_VERSION,
					capabilities: {},
					clientInfo: { name: "hsc-mcp-doctor", version: "0.6.0" },
				},
			}),
			signal: AbortSignal.timeout(5_000),
		});
		if (!initRes.ok) {
			return {
				ok: false,
				endpointUrl: connection.endpointUrl,
				latencyMs: Math.round(performance.now() - started),
				error: `HTTP ${initRes.status}: ${await initRes.text().catch(() => "")}`.trim(),
			};
		}
		const sid = initRes.headers.get("mcp-session-id") ?? undefined;
		const initBody = (await initRes.json()) as {
			result?: { protocolVersion?: string };
			error?: { message?: string };
		};
		if (initBody.error) {
			return {
				ok: false,
				endpointUrl: connection.endpointUrl,
				latencyMs: Math.round(performance.now() - started),
				error: initBody.error.message ?? "initialize returned error",
			};
		}
		const reqHeaders: Record<string, string> = {
			...connection.headers,
			"Content-Type": "application/json",
			Accept: "application/json",
			...(sid ? { "MCP-Session-Id": sid } : {}),
		};
		const [toolsRes, resourcesRes] = await Promise.all([
			fetch(connection.endpointUrl, {
				method: "POST",
				headers: reqHeaders,
				body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
				signal: AbortSignal.timeout(5_000),
			}),
			fetch(connection.endpointUrl, {
				method: "POST",
				headers: reqHeaders,
				body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/list", params: {} }),
				signal: AbortSignal.timeout(5_000),
			}),
		]);
		const toolsBody = (await toolsRes.json()) as { result?: { tools?: unknown[] } };
		const resourcesBody = (await resourcesRes.json()) as { result?: { resources?: unknown[] } };
		if (sid) {
			await fetch(connection.endpointUrl, {
				method: "DELETE",
				headers: { ...connection.headers, "MCP-Session-Id": sid },
				signal: AbortSignal.timeout(1_500),
			}).catch(() => undefined);
		}
		return {
			ok: true,
			endpointUrl: connection.endpointUrl,
			protocolVersion: initBody.result?.protocolVersion ?? MCP_LATEST_VERSION,
			toolCount: Array.isArray(toolsBody.result?.tools) ? toolsBody.result.tools.length : 0,
			resourceCount: Array.isArray(resourcesBody.result?.resources) ? resourcesBody.result.resources.length : 0,
			latencyMs: Math.max(1, Math.round(performance.now() - started)),
		};
	} catch (error) {
		return {
			ok: false,
			endpointUrl: connection.endpointUrl,
			latencyMs: Math.round(performance.now() - started),
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

function printTailscaleStatus(ts: McpTailscaleStatus): void {
	const state = ts.funnelActive
		? "active (Funnel Public HTTPS + Tailnet HTTP)"
		: ts.serveActive
			? "active (Tailnet HTTPS + HTTP)"
			: ts.listening
				? "active (Tailnet HTTP)"
				: ts.enabled
					? "enabled (not listening)"
					: "disabled";
	console.log(`  Tailscale: ${state}`);
	if (ts.dnsName) console.log(`  MagicDNS:  ${ts.dnsName}`);
	if (ts.ips.length > 0) console.log(`  IPv4:      ${ts.ips.join(", ")}`);
	if (ts.serveMountPaths.length > 0) console.log(`  Mounts:    ${ts.serveMountPaths.join(", ")}`);
	if (ts.urls.length > 0) {
		console.log("  URLs:");
		for (const entry of ts.urls) {
			console.log(`    - [${entry.label}] ${entry.url}`);
		}
	}
	if (ts.error) {
		console.log(`  Warning:   ${ts.error}`);
	}
}

async function fetchDaemonMcpStatus(connection: {
	readonly origin: string;
	readonly headers: Record<string, string>;
}): Promise<McpServerStatusResponse | undefined> {
	try {
		const res = await fetch(`${connection.origin}/api/mcp-server/status`, {
			headers: connection.headers,
			signal: AbortSignal.timeout(5_000),
		});
		if (!res.ok) return undefined;
		return (await res.json()) as McpServerStatusResponse;
	} catch {
		return undefined;
	}
}

export async function runMcpCommand(options: {
	readonly packageRoot: string;
	readonly args: readonly string[];
	readonly agentDir?: string;
	readonly installerEnv?: ClientInstallerEnv;
}): Promise<void> {
	const parsed = parseMcpCliArgs(options.args);
	const installerEnv: ClientInstallerEnv = {
		packageRoot: options.packageRoot,
		...options.installerEnv,
	};

	if (parsed.action === "help") {
		console.log(MCP_CLI_HELP);
		return;
	}

	if (parsed.action === "status") {
		const agentDir = options.agentDir ?? getHarnessAgentDir();
		const running = await probeLocalDaemon(agentDir, parsed.token);
		const daemonStatus = running ? await fetchDaemonMcpStatus(running) : undefined;
		const stdio = resolveHcodeMcpLaunchCommand(installerEnv);
		const clients = await listMcpClientStatuses(installerEnv);
		console.log("hCode MCP Server Status");
		console.log(
			`  Daemon:  ${running ? `running (${running.endpointUrl})` : "not running (will auto-start on connect)"}`,
		);
		console.log(`  Command: ${stdio.displayCommand}`);
		if (daemonStatus) {
			printTailscaleStatus(daemonStatus.tailscale);
			const oauth = daemonStatus.oauth;
			console.log(
				`  OAuth 2.1: ${oauth.enabled ? "enabled" : "disabled"} (${oauth.activeGrantCount} active grants, ${oauth.pendingRequests.length} pending)`,
			);
		}
		console.log("  Clients:");
		for (const client of clients) {
			const state = client.installed ? "connected" : client.detected ? "detected (not connected)" : "not detected";
			console.log(`    - ${client.id.padEnd(15)} ${state.padEnd(25)} ${client.configPath}`);
		}
		return;
	}

	if (parsed.action === "tailscale") {
		const sub = parsed.tailscaleSubAction ?? "status";
		const connection = await connectOrStartDaemon({
			packageRoot: options.packageRoot,
			agentDir: options.agentDir,
			url: parsed.url,
			token: parsed.token,
			cwd: parsed.cwd,
			port: parsed.port,
			autoStart: parsed.autoStart,
		});
		if (sub === "status") {
			const res = await fetch(`${connection.origin}/api/mcp-server/status`, {
				headers: connection.headers,
				signal: AbortSignal.timeout(8_000),
			});
			if (!res.ok) {
				throw new Error(`Failed to fetch MCP Tailscale status: HTTP ${res.status}`);
			}
			const status = (await res.json()) as McpServerStatusResponse;
			console.log("hCode MCP Tailscale Exposure");
			printTailscaleStatus(status.tailscale);
			return;
		}
		const payload: Record<string, unknown> = { enabled: sub === "enable" };
		if (parsed.tailscalePort !== undefined) payload.port = parsed.tailscalePort;
		if (parsed.tailscaleServeHttps !== undefined) payload.serveHttps = parsed.tailscaleServeHttps;
		if (parsed.tailscaleFunnel !== undefined) payload.funnel = parsed.tailscaleFunnel;
		if (parsed.tailscaleHttpsPort !== undefined) payload.httpsPort = parsed.tailscaleHttpsPort;
		const res = await fetch(`${connection.origin}/api/mcp-server/tailscale`, {
			method: "POST",
			headers: { ...connection.headers, "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(15_000),
		});
		if (!res.ok) {
			const errText = await res.text().catch(() => `HTTP ${res.status}`);
			throw new Error(`Failed to update MCP Tailscale exposure: ${errText}`);
		}
		const body = (await res.json()) as { status: McpServerStatusResponse };
		const ts = body.status.tailscale;
		console.log(sub === "enable" ? "hCode MCP Tailscale exposure updated" : "hCode MCP Tailscale exposure disabled");
		printTailscaleStatus(ts);
		if (sub === "enable" && !ts.listening && !ts.serveActive && ts.error) {
			throw new Error(ts.error);
		}
		return;
	}

	if (parsed.action === "oauth") {
		const sub = parsed.oauthSubAction ?? "list";
		const connection = await connectOrStartDaemon({
			packageRoot: options.packageRoot,
			agentDir: options.agentDir,
			url: parsed.url,
			token: parsed.token,
			cwd: parsed.cwd,
			port: parsed.port,
			autoStart: parsed.autoStart,
		});
		if (sub === "list") {
			const res = await fetch(`${connection.origin}/api/mcp-server/status`, {
				headers: connection.headers,
				signal: AbortSignal.timeout(8_000),
			});
			if (!res.ok) {
				throw new Error(`Failed to fetch MCP OAuth status: HTTP ${res.status}`);
			}
			const status = (await res.json()) as McpServerStatusResponse;
			const oauth = status.oauth;
			console.log(`hCode MCP OAuth 2.1 (${oauth.enabled ? "enabled" : "disabled"})`);
			console.log(`  Registered clients: ${oauth.clientCount}`);
			console.log(`  Active grants:      ${oauth.activeGrantCount}`);
			if (oauth.pendingRequests.length === 0) {
				console.log("  Pending requests:   none");
				return;
			}
			console.log("  Pending requests:");
			for (const req of oauth.pendingRequests) {
				console.log(`    - [${req.userCode}] ${req.clientName} (${req.requestedScope}) -> ${req.redirectUri}`);
			}
			return;
		}
		const target = parsed.oauthTarget!;
		const res = await fetch(
			`${connection.origin}/api/mcp-server/oauth/pending/${encodeURIComponent(target)}/decision`,
			{
				method: "POST",
				headers: { ...connection.headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					decision: sub === "approve" ? "approve" : "deny",
					...(parsed.oauthScope ? { scope: parsed.oauthScope } : {}),
				}),
				signal: AbortSignal.timeout(8_000),
			},
		);
		if (!res.ok) {
			const errText = await res.text().catch(() => `HTTP ${res.status}`);
			throw new Error(`Failed to ${sub} OAuth request "${target}": ${errText}`);
		}
		console.log(
			sub === "approve"
				? `Approved OAuth request ${target}${parsed.oauthScope ? ` (scope: ${parsed.oauthScope})` : ""}.`
				: `Denied OAuth request ${target}.`,
		);
		return;
	}

	if (parsed.action === "install") {
		const clients = await listMcpClientStatuses(installerEnv);
		const targets = parsed.clientId
			? [parsed.clientId]
			: parsed.all
				? clients.map((c) => c.id)
				: clients.filter((c) => c.detected).map((c) => c.id);
		if (targets.length === 0) {
			const stdio = resolveHcodeMcpLaunchCommand(installerEnv);
			console.log("No supported AI clients were auto-detected. Use this generic MCP configuration:\n");
			console.log(buildGenericStdioJson(stdio));
			return;
		}
		for (const id of targets) {
			const updated = await installMcpClient(id, installerEnv);
			console.log(`Connected ${updated.label} (${updated.configPath})`);
		}
		console.log("\nDone. Restart your AI client if it was already open to pick up hCode MCP tools.");
		return;
	}

	if (parsed.action === "uninstall") {
		const clients = await listMcpClientStatuses(installerEnv);
		const targets = parsed.clientId
			? [parsed.clientId]
			: parsed.all
				? clients.map((c) => c.id)
				: clients.filter((c) => c.installed).map((c) => c.id);
		if (targets.length === 0) {
			console.log("No installed hCode MCP client registrations found.");
			return;
		}
		for (const id of targets) {
			const updated = await uninstallMcpClient(id, installerEnv);
			console.log(`Disconnected ${updated.label} (${updated.configPath})`);
		}
		return;
	}

	if (parsed.action === "doctor") {
		const connection = await connectOrStartDaemon({
			packageRoot: options.packageRoot,
			agentDir: options.agentDir,
			url: parsed.url,
			token: parsed.token,
			cwd: parsed.cwd,
			port: parsed.port,
			autoStart: parsed.autoStart,
		});
		const report = await runMcpDoctor(connection);
		if (!report.ok) {
			throw new Error(`MCP doctor failed (${report.endpointUrl}): ${report.error ?? "unknown error"}`);
		}
		console.log(`MCP OK (${report.latencyMs}ms)`);
		console.log(`  Endpoint:  ${report.endpointUrl}`);
		console.log(`  Protocol:  ${report.protocolVersion}`);
		console.log(`  Tools:     ${report.toolCount}`);
		console.log(`  Resources: ${report.resourceCount}`);
		return;
	}

	// Default action: stdio MCP bridge.
	const connection = await connectOrStartDaemon({
		packageRoot: options.packageRoot,
		agentDir: options.agentDir,
		url: parsed.url,
		token: parsed.token,
		cwd: parsed.cwd,
		port: parsed.port,
		autoStart: parsed.autoStart,
	});
	await runStdioMcpBridge(connection);
}
