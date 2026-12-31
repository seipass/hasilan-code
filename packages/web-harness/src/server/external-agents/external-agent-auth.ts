import { randomUUID } from "node:crypto";
import type { CodexAuthLoginState } from "../../shared/external-agents.ts";
import { buildAcpClientCapabilities, isAntigravityAgent } from "./antigravity-acp.ts";
import { buildCodexAppServerArgs } from "./codex-compat.ts";
import { JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";

const DEVICE_CODE_DISABLED = /device code login is not enabled|device code request failed with status 40[34]/i;
const DEVICE_CODE_DISABLED_DETAIL =
	"ChatGPT 側でデバイスコードサインインが無効になっています。ChatGPT のセキュリティ設定で Codex のデバイスコードサインインを有効にするか、API キーでログインしてください。";

const DEFAULT_PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export type CodexAuthLoginResult = CodexAuthLoginState;

export interface CodexAuthLogoutResult {
	ok: boolean;
	error?: string;
}

export interface AcpAuthenticateResult {
	ok: boolean;
	methodId: string;
	authUrl?: string;
	error?: string;
}

interface ActiveCodexLogin {
	readonly loginId: string;
	readonly transport: JsonRpcStdioTransport;
	state: CodexAuthLoginState;
	readonly expiresAt: number;
	readonly expiryTimer: ReturnType<typeof setTimeout>;
	pollInFlight?: Promise<CodexAuthLoginState>;
}

/**
 * Manages interactive `codex app-server` login sessions so browser OAuth / device-code
 * callback servers remain alive until authentication completes, is cancelled, or expires.
 */
export class CodexAuthLoginManager {
	private readonly sessions = new Map<string, ActiveCodexLogin>();
	private readonly ttlMs: number;
	private readonly onAuthenticated?: (accountEmail?: string) => void;

	constructor(options?: { ttlMs?: number; onAuthenticated?: (accountEmail?: string) => void }) {
		this.ttlMs = options?.ttlMs ?? DEFAULT_PENDING_LOGIN_TTL_MS;
		this.onAuthenticated = options?.onAuthenticated;
	}

	async startLogin(options: {
		command: string;
		args?: readonly string[];
		cwd?: string;
		env?: Record<string, string>;
		method: "chatgpt" | "apiKey";
		apiKey?: string;
		timeoutMs?: number;
	}): Promise<CodexAuthLoginState> {
		// Cancel any stale pending browser logins before starting a new one so localhost ports don't collide.
		for (const id of [...this.sessions.keys()]) {
			const existing = this.sessions.get(id);
			if (existing && existing.state.status === "pending_browser") {
				this.cleanupSession(id, "cancelled");
			}
		}

		const timeoutMs = options.timeoutMs ?? 25_000;
		const transport = new JsonRpcStdioTransport({
			command: options.command,
			args: buildCodexAppServerArgs(options.args ?? []),
			cwd: options.cwd ?? process.cwd(),
			env: options.env,
			omitJsonrpcHeader: true,
			defaultTimeoutMs: timeoutMs,
		});

		let keepAlive = false;
		const loginId = randomUUID();

		try {
			await transport.request("initialize", {
				clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
				capabilities: { experimentalApi: true },
			});
			transport.notify("initialized", {});

			const loginParams =
				options.method === "apiKey" ? { type: "apiKey", apiKey: options.apiKey ?? "" } : { type: "chatgpt" };

			const started = asRecord(await transport.request("account/login/start", loginParams, { timeoutMs }));
			const authUrl =
				(typeof started?.authUrl === "string" && started.authUrl.trim()) ||
				(typeof started?.url === "string" && started.url.trim()) ||
				(typeof started?.verificationUri === "string" && started.verificationUri.trim()) ||
				undefined;
			const userCode =
				(typeof started?.userCode === "string" && started.userCode.trim()) ||
				(typeof started?.code === "string" && started.code.trim()) ||
				undefined;

			if (options.method === "apiKey") {
				const read = asRecord(await transport.request("account/read", { refreshToken: false }, { timeoutMs }));
				const account = asRecord(read?.account);
				const accountEmail =
					(typeof account?.email === "string" && account.email.trim()) ||
					(typeof account?.type === "string" && account.type.trim()) ||
					undefined;
				if (account) {
					this.onAuthenticated?.(accountEmail);
				}
				return {
					ok: Boolean(account),
					loginId,
					status: account ? "authenticated" : "failed",
					...(accountEmail ? { accountEmail } : {}),
					...(!account ? { error: "API キーでのログインを確認できませんでした。" } : {}),
				};
			}

			if (authUrl) {
				keepAlive = true;
				const initialState: CodexAuthLoginState = {
					ok: true,
					loginId,
					status: "pending_browser",
					authUrl,
					...(userCode ? { userCode } : {}),
				};
				const expiryTimer = setTimeout(() => {
					this.cleanupSession(loginId, "failed", "ログインの有効期限が切れました。再度サインインしてください。");
				}, this.ttlMs);
				expiryTimer.unref();

				const active: ActiveCodexLogin = {
					loginId,
					transport,
					state: initialState,
					expiresAt: Date.now() + this.ttlMs,
					expiryTimer,
				};
				this.sessions.set(loginId, active);

				transport.onNotification((method, params) => {
					if (method !== "account/login/completed" && method !== "account/updated") return;
					const rec = asRecord(params);
					const success = rec?.success !== false && !rec?.error;
					if (method === "account/login/completed" && !success) {
						const errMsg =
							(typeof rec?.error === "string" && rec.error.trim()) ||
							(typeof asRecord(rec?.error)?.message === "string" &&
								(asRecord(rec?.error)?.message as string).trim()) ||
							"Codex のサインインに失敗しました。";
						this.cleanupSession(loginId, "failed", errMsg);
						return;
					}
					const account = asRecord(rec?.account);
					const email =
						(typeof account?.email === "string" && account.email.trim()) ||
						(typeof rec?.email === "string" && rec.email.trim()) ||
						undefined;
					if (method === "account/login/completed" || account) {
						active.state = {
							ok: true,
							loginId,
							status: "authenticated",
							...(email ? { accountEmail: email } : {}),
						};
						this.onAuthenticated?.(email);
						clearTimeout(active.expiryTimer);
						transport.dispose();
					}
				});

				transport.onClose(({ code, signal, error }) => {
					const entry = this.sessions.get(loginId);
					if (!entry || entry.state.status !== "pending_browser") return;
					const errDetail =
						error?.message ??
						(signal
							? `Codex ログインプロセスが終了しました (${signal})`
							: code && code !== 0
								? `Codex ログインプロセスがコード ${code} で終了しました。`
								: "Codex ログインプロセスが終了しました。");
					this.cleanupSession(loginId, "failed", errDetail);
				});

				return { ...initialState };
			}

			const read = asRecord(await transport.request("account/read", { refreshToken: false }, { timeoutMs }));
			const account = asRecord(read?.account);
			const accountEmail =
				(typeof account?.email === "string" && account.email.trim()) ||
				(typeof account?.type === "string" && account.type.trim()) ||
				undefined;
			if (account) {
				this.onAuthenticated?.(accountEmail);
			}
			return {
				ok: Boolean(account),
				loginId,
				status: account ? "authenticated" : "failed",
				...(accountEmail ? { accountEmail } : {}),
				...(!account ? { error: "Codex のサインイン URL または認証完了を確認できませんでした。" } : {}),
			};
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			return {
				ok: false,
				loginId,
				status: "failed",
				error: DEVICE_CODE_DISABLED.test(msg) ? DEVICE_CODE_DISABLED_DETAIL : msg,
			};
		} finally {
			if (!keepAlive) {
				transport.dispose();
			}
		}
	}

	async getLatestPendingStatus(): Promise<CodexAuthLoginState | undefined> {
		for (const [id, active] of this.sessions) {
			if (active.state.status === "pending_browser") {
				return this.getStatus(id);
			}
		}
		return undefined;
	}

	async getStatus(loginId: string): Promise<CodexAuthLoginState> {
		const active = this.sessions.get(loginId);
		if (!active) {
			return {
				ok: false,
				loginId,
				status: "failed",
				error: "ログインセッションが見つかりません。再度サインインしてください。",
			};
		}
		if (active.state.status !== "pending_browser") {
			return { ...active.state };
		}
		if (Date.now() >= active.expiresAt) {
			this.cleanupSession(loginId, "failed", "ログインの有効期限が切れました。再度サインインしてください。");
			return { ...active.state };
		}
		if (active.pollInFlight) return active.pollInFlight;
		active.pollInFlight = (async (): Promise<CodexAuthLoginState> => {
			try {
				if (active.transport.isClosed) return { ...active.state };
				const read = asRecord(
					await active.transport.request("account/read", { refreshToken: false }, { timeoutMs: 4_000 }),
				);
				const account = asRecord(read?.account);
				if (account) {
					const accountEmail =
						(typeof account.email === "string" && account.email.trim()) ||
						(typeof account.type === "string" && account.type.trim()) ||
						undefined;
					active.state = {
						ok: true,
						loginId,
						status: "authenticated",
						...(accountEmail ? { accountEmail } : {}),
					};
					clearTimeout(active.expiryTimer);
					active.transport.dispose();
					this.onAuthenticated?.(accountEmail);
				}
			} catch {
				// Ignore transient polling errors while OAuth is still in progress.
			}
			return { ...active.state };
		})().finally(() => {
			active.pollInFlight = undefined;
		});
		return active.pollInFlight;
	}

	cancelLogin(loginId?: string): CodexAuthLoginState {
		if (loginId) {
			this.cleanupSession(loginId, "cancelled");
			return { ok: true, loginId, status: "cancelled" };
		}
		for (const id of [...this.sessions.keys()]) {
			this.cleanupSession(id, "cancelled");
		}
		return { ok: true, status: "cancelled" };
	}

	private cleanupSession(loginId: string, status: "failed" | "cancelled", error?: string): void {
		const active = this.sessions.get(loginId);
		if (!active) return;
		clearTimeout(active.expiryTimer);
		if (active.state.status === "pending_browser") {
			active.state = {
				ok: status === "cancelled",
				loginId,
				status,
				...(error ? { error } : {}),
			};
		}
		active.transport.dispose();
		// Keep terminal state briefly so polling clients can observe it, then prune.
		const pruneTimer = setTimeout(() => {
			if (this.sessions.get(loginId) === active) {
				this.sessions.delete(loginId);
			}
		}, 60_000);
		pruneTimer.unref();
	}

	dispose(): void {
		for (const [id, active] of this.sessions) {
			clearTimeout(active.expiryTimer);
			active.transport.dispose();
			this.sessions.delete(id);
		}
	}
}

/**
 * One-shot helper for tests and simple callers. For interactive ChatGPT browser sign-in,
 * use `CodexAuthLoginManager` so the localhost OAuth callback server remains alive.
 */
export async function runCodexCliLogin(options: {
	command: string;
	args?: readonly string[];
	cwd?: string;
	env?: Record<string, string>;
	method: "chatgpt" | "apiKey";
	apiKey?: string;
	timeoutMs?: number;
}): Promise<CodexAuthLoginResult> {
	const manager = new CodexAuthLoginManager();
	try {
		return await manager.startLogin(options);
	} finally {
		manager.dispose();
	}
}

export async function runCodexCliLogout(options: {
	command: string;
	args?: readonly string[];
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
}): Promise<CodexAuthLogoutResult> {
	const timeoutMs = options.timeoutMs ?? 15_000;
	const transport = new JsonRpcStdioTransport({
		command: options.command,
		args: buildCodexAppServerArgs(options.args ?? []),
		cwd: options.cwd ?? process.cwd(),
		env: options.env,
		omitJsonrpcHeader: true,
		defaultTimeoutMs: timeoutMs,
	});
	try {
		await transport.request("initialize", {
			clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
			capabilities: { experimentalApi: true },
		});
		transport.notify("initialized", {});
		await transport.request("account/logout", {}, { timeoutMs });
		return { ok: true };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		transport.dispose();
	}
}

/**
 * Drives the ACP `authenticate` RPC against an ACP agent (e.g. Antigravity OAuth).
 */
export async function runAcpAuthenticate(options: {
	agentId: string;
	agentName?: string;
	command: string;
	args?: readonly string[];
	env?: Record<string, string>;
	cwd?: string;
	methodId: string;
	timeoutMs?: number;
}): Promise<AcpAuthenticateResult> {
	const timeoutMs = options.timeoutMs ?? 60_000;
	const isAgy = isAntigravityAgent(options.agentId, options.agentName ?? options.command);
	const transport = new JsonRpcStdioTransport({
		command: options.command,
		args: [...(options.args ?? [])],
		cwd: options.cwd ?? process.cwd(),
		env: options.env,
		omitJsonrpcHeader: false,
		defaultTimeoutMs: timeoutMs,
	});

	try {
		await transport.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: buildAcpClientCapabilities(isAgy),
			clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
		});
		const res = asRecord(await transport.request("authenticate", { methodId: options.methodId }, { timeoutMs }));
		const authUrl =
			(typeof res?.authUrl === "string" && res.authUrl.trim()) ||
			(typeof res?.url === "string" && res.url.trim()) ||
			undefined;
		return {
			ok: true,
			methodId: options.methodId,
			...(authUrl ? { authUrl } : {}),
		};
	} catch (error) {
		return {
			ok: false,
			methodId: options.methodId,
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		transport.dispose();
	}
}
