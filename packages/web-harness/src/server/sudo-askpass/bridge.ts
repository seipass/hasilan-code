import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { chmod, lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { SUDO_ASKPASS_ID } from "../../shared/plugin-profile.ts";
import {
	normalizeSudoAskpassConfig,
	parseSudoAuthPayload,
	SUDO_AUTH_SURFACE_TYPE,
	type SudoAskpassConfig,
	type SudoAuthSurfacePayload,
} from "../../shared/sudo-askpass.ts";
import type { PluginCustomSurface } from "../../shared/surfaces.ts";
import type { SessionRunOrigin, SudoAskpassService } from "../plugins/core-services.ts";
import { evaluateProjectPolicy, loadProjectPolicy } from "../project-policy.ts";
import { HarnessError } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import {
	renderInvocationAskpassScript,
	renderSudoWrapperScript,
	SUDO_ASKPASS_SCRIPT_SOURCE,
	SUDO_SHIM_SCRIPT_SOURCE,
} from "./scripts.ts";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_ASKPASS_ATTEMPTS = 5;

export interface SudoAskpassBridgeOptions {
	readonly agentDir: string;
	readonly getSurfaces: () => SurfaceManager | undefined;
	readonly getConfig: () => SudoAskpassConfig;
	readonly platform?: NodeJS.Platform;
	readonly realSudoPath?: string;
	readonly nodePath?: string;
}

interface ActiveInvocation {
	readonly token: string;
	readonly sessionId: string;
	readonly command: string;
	readonly cwd: string;
	readonly askpassPath: string;
	attempt: number;
	readonly abortControllers: Set<AbortController>;
}

interface CachedPassword {
	readonly secret: Buffer;
	readonly expiresAt: number;
	readonly timer: ReturnType<typeof setTimeout>;
}

type SudoDecisionOutcome =
	| { readonly status: "submitted"; readonly password: string; readonly remember: boolean }
	| { readonly status: "cancelled"; readonly reason: string };

function isErrnoCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function isWithin(base: string, target: string): boolean {
	const rel = relative(base, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function assertNotSymlink(targetPath: string, label: string): Promise<void> {
	try {
		const info = await lstat(targetPath);
		if (info.isSymbolicLink()) {
			throw new Error(`sudo-askpass ${label} must not be a symlink: ${targetPath}`);
		}
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) return;
		throw error;
	}
}

function equalSecret(actual: string, expected: string): boolean {
	const a = Buffer.from(actual, "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

function extractBearerToken(header: string | undefined): string | undefined {
	if (!header) return undefined;
	const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
	return match?.[1];
}

function sendJsonResponse(response: ServerResponse, status: number, payload: unknown): void {
	if (response.writableEnded || response.destroyed) return;
	const body = JSON.stringify(payload);
	response.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
		"cache-control": "no-store",
	});
	response.end(body);
}

function sendTextResponse(response: ServerResponse, status: number, text: string): void {
	if (response.writableEnded || response.destroyed) return;
	const body = Buffer.from(text, "utf8");
	response.writeHead(status, {
		"content-type": "text/plain; charset=utf-8",
		"content-length": body.length,
		"cache-control": "no-store",
	});
	response.end(body);
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of request) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_BODY_BYTES) {
			throw new HarnessError("Request body exceeds 64 KiB limit", 413);
		}
		chunks.push(buf);
	}
	if (total === 0) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
	} catch {
		throw new HarnessError("Malformed JSON request body", 400);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new HarnessError("Request body must be a JSON object", 400);
	}
	return parsed as Record<string, unknown>;
}

export function detectRealSudoBinary(
	platform: NodeJS.Platform = process.platform,
	skipDir?: string,
	envPath: string = process.env.PATH ?? "",
): string | undefined {
	if (platform === "win32") return undefined;
	const dirs = envPath.split(delimiter).filter(Boolean);
	for (const dir of dirs) {
		if (skipDir && resolve(dir) === resolve(skipDir)) continue;
		const candidate = join(dir, "sudo");
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// continue searching PATH
		}
	}
	try {
		const res = spawnSync("which", ["sudo"], { encoding: "utf8", timeout: 1000 });
		const found = res.status === 0 ? res.stdout.trim().split(/\r?\n/, 1)[0] : undefined;
		if (found && (!skipDir || !isWithin(resolve(skipDir), resolve(found)))) {
			return found;
		}
	} catch {
		// ignore
	}
	return undefined;
}

export function sudoSurfaceHandlerKey(): string {
	return `${SUDO_ASKPASS_ID}:${SUDO_AUTH_SURFACE_TYPE}`;
}

export class SudoAskpassBridge implements SudoAskpassService {
	private readonly options: SudoAskpassBridgeOptions;
	private readonly platform: NodeJS.Platform;
	private readonly nodePath: string;
	private readonly agentDir: string;
	private readonly baseDir: string;
	private readonly binDir: string;
	private readonly invocationsDir: string;
	private readonly sudoWrapperPath: string;
	private readonly shimScriptPath: string;
	private readonly askpassScriptPath: string;

	private readonly sessionTokens = new Map<string, string>();
	private readonly sessionOrigins = new Map<string, SessionRunOrigin>();
	private readonly passwordCache = new Map<string, CachedPassword>();
	private readonly invocations = new Map<string, ActiveInvocation>();

	private server?: Server;
	private url?: string;
	private startPromise?: Promise<void>;
	private resolvedRealSudo?: string | null;
	private disposed = false;

	constructor(options: SudoAskpassBridgeOptions) {
		this.options = options;
		this.platform = options.platform ?? process.platform;
		this.nodePath = options.nodePath ?? process.execPath;
		this.agentDir = resolve(options.agentDir);
		this.baseDir = join(this.agentDir, "sudo-askpass");
		this.binDir = join(this.baseDir, "bin");
		this.invocationsDir = join(this.baseDir, "invocations");
		this.sudoWrapperPath = join(this.binDir, "sudo");
		this.shimScriptPath = join(this.baseDir, "sudo-shim.mjs");
		this.askpassScriptPath = join(this.baseDir, "askpass.mjs");
	}

	isSupported(): boolean {
		return Boolean(this.resolveRealSudo());
	}

	resolveRealSudo(): string | undefined {
		if (this.options.realSudoPath) return this.options.realSudoPath;
		if (this.resolvedRealSudo !== undefined) {
			return this.resolvedRealSudo ?? undefined;
		}
		const found = detectRealSudoBinary(this.platform, this.binDir);
		this.resolvedRealSudo = found ?? null;
		return found;
	}

	getBinDir(): string {
		return this.binDir;
	}

	getUrl(): string | undefined {
		return this.url;
	}

	setSessionOrigin(sessionId: string, origin: SessionRunOrigin): void {
		this.sessionOrigins.set(sessionId, origin);
	}

	getSessionOrigin(sessionId: string): SessionRunOrigin {
		return this.sessionOrigins.get(sessionId) ?? "gui";
	}

	clearCachedPassword(sessionId: string): void {
		const cached = this.passwordCache.get(sessionId);
		if (!cached) return;
		clearTimeout(cached.timer);
		cached.secret.fill(0);
		this.passwordCache.delete(sessionId);
	}

	private cachePassword(sessionId: string, password: string, ttlSeconds: number): void {
		this.clearCachedPassword(sessionId);
		const ttlMs = Math.max(1_000, ttlSeconds * 1000);
		const secret = Buffer.from(password, "utf8");
		const timer = setTimeout(() => {
			this.clearCachedPassword(sessionId);
		}, ttlMs);
		timer.unref();
		this.passwordCache.set(sessionId, {
			secret,
			expiresAt: Date.now() + ttlMs,
			timer,
		});
	}

	private readCachedPassword(sessionId: string): string | undefined {
		const cached = this.passwordCache.get(sessionId);
		if (!cached) return undefined;
		if (Date.now() >= cached.expiresAt) {
			this.clearCachedPassword(sessionId);
			return undefined;
		}
		return cached.secret.toString("utf8");
	}

	hasCachedPassword(sessionId: string): boolean {
		const cached = this.passwordCache.get(sessionId);
		if (!cached) return false;
		if (Date.now() >= cached.expiresAt) {
			this.clearCachedPassword(sessionId);
			return false;
		}
		return true;
	}

	async ensureStarted(): Promise<void> {
		if (this.disposed) throw new Error("sudo-askpass bridge is disposed");
		if (this.url) return;
		if (!this.startPromise) {
			this.startPromise = this.start().catch((error) => {
				this.startPromise = undefined;
				throw error;
			});
		}
		await this.startPromise;
	}

	private async start(): Promise<void> {
		await assertNotSymlink(this.baseDir, "directory");
		await assertNotSymlink(this.binDir, "bin directory");
		await assertNotSymlink(this.invocationsDir, "invocations directory");
		await mkdir(this.binDir, { recursive: true, mode: 0o700 });
		await mkdir(this.invocationsDir, { recursive: true, mode: 0o700 });
		await chmod(this.baseDir, 0o700);
		await chmod(this.binDir, 0o700);
		await chmod(this.invocationsDir, 0o700);

		const canonicalAgent = await realpath(this.agentDir);
		const canonicalBase = await realpath(this.baseDir);
		if (!isWithin(canonicalAgent, canonicalBase)) {
			throw new Error("sudo-askpass directory escaped agentDir");
		}

		// Clean stale ephemeral invocation scripts from any prior crashed host.
		const stale = await readdir(this.invocationsDir).catch(() => [] as string[]);
		await Promise.all(
			stale.map((name) => rm(join(this.invocationsDir, name), { force: true }).catch(() => undefined)),
		);

		await assertNotSymlink(this.shimScriptPath, "shim script");
		await assertNotSymlink(this.askpassScriptPath, "askpass script");
		await assertNotSymlink(this.sudoWrapperPath, "sudo wrapper");

		await writeFile(this.shimScriptPath, SUDO_SHIM_SCRIPT_SOURCE, { encoding: "utf8", mode: 0o700 });
		await chmod(this.shimScriptPath, 0o700);
		await writeFile(this.askpassScriptPath, SUDO_ASKPASS_SCRIPT_SOURCE, { encoding: "utf8", mode: 0o700 });
		await chmod(this.askpassScriptPath, 0o700);
		await writeFile(this.sudoWrapperPath, renderSudoWrapperScript(this.nodePath, this.shimScriptPath), {
			encoding: "utf8",
			mode: 0o700,
		});
		await chmod(this.sudoWrapperPath, 0o700);

		const server = createServer((req, res) => {
			void this.handleRequest(req, res);
		});
		await new Promise<void>((resolveListen, rejectListen) => {
			server.once("error", rejectListen);
			server.listen(0, "127.0.0.1", () => {
				server.removeListener("error", rejectListen);
				resolveListen();
			});
		});
		server.unref();
		const addr = server.address();
		if (!addr || typeof addr === "string") {
			server.close();
			throw new Error("Failed to bind sudo-askpass IPC bridge on 127.0.0.1");
		}
		this.server = server;
		this.url = `http://127.0.0.1:${addr.port}`;
	}

	async prepareSessionEnv(
		sessionId: string,
		cwd: string,
		baseEnv?: NodeJS.ProcessEnv,
	): Promise<Record<string, string> | undefined> {
		if (this.disposed) return undefined;
		const realSudo = this.resolveRealSudo();
		if (!realSudo) return undefined;
		await this.ensureStarted();
		let token = this.sessionTokens.get(sessionId);
		if (!token) {
			token = randomBytes(32).toString("hex");
			this.sessionTokens.set(sessionId, token);
		}
		const currentPath = baseEnv?.PATH ?? process.env.PATH ?? "";
		const pathParts = currentPath.split(delimiter).filter(Boolean);
		const nextPath = pathParts[0] === this.binDir ? currentPath : [this.binDir, ...pathParts].join(delimiter);
		return {
			PATH: nextPath,
			HCODE_SUDO_URL: this.url!,
			HCODE_SUDO_TOKEN: token,
			HCODE_REAL_SUDO: realSudo,
			HCODE_SUDO_BIN_DIR: this.binDir,
			HCODE_SUDO_CWD: cwd,
		};
	}

	registerSurfaceHandler(surfaces: SurfaceManager): () => void {
		return surfaces.registerHandler<PluginCustomSurface>(sudoSurfaceHandlerKey(), {
			onRestore(surface) {
				if (surface.status === "pending") {
					surface.status = "cancelled";
					surface.payload = {
						...surface.payload,
						cancelReason: "ホスト再起動により中断されました。",
					};
				}
				return surface;
			},
			onAbort: (sessionId, surface, store) => {
				this.clearCachedPassword(sessionId);
				if (surface.status === "pending") {
					surface.status = "cancelled";
					surface.payload = {
						...surface.payload,
						cancelReason: "実行が中断されました。",
						completedAt: new Date().toISOString(),
					};
					store.upsert(sessionId, surface, true);
				}
			},
			handleAction: ({ sessionId, surface, action, store }) => {
				if (surface.status !== "pending") {
					throw new HarnessError("このパスワード確認はすでに処理されています。", 409);
				}
				if (action.type !== "plugin_action") {
					throw new HarnessError("この操作には対応していません。", 400);
				}
				const payload = action.payload ?? {};
				if (action.action === "submit") {
					const rawPassword = typeof payload.password === "string" ? payload.password : "";
					if (!rawPassword) {
						throw new HarnessError("パスワードを入力してください。", 400);
					}
					const remember = payload.remember === true;
					const existing = parseSudoAuthPayload(surface.payload);
					const nextPayload: SudoAuthSurfacePayload = {
						command: existing.command,
						cwd: existing.cwd,
						attempt: existing.attempt,
						...(existing.prompt ? { prompt: existing.prompt } : {}),
						...(existing.retryMessage ? { retryMessage: existing.retryMessage } : {}),
						cacheTtlSeconds: existing.cacheTtlSeconds,
						timeoutSeconds: existing.timeoutSeconds,
						remembered: remember,
						completedAt: new Date().toISOString(),
					};
					surface.status = "approved";
					// Never write password onto surface.payload or JSONL persistence.
					surface.payload = { ...nextPayload };
					const saved = store.upsert(sessionId, surface, true);
					store.resolveDecision<SudoDecisionOutcome>(sessionId, surface.surfaceId, {
						status: "submitted",
						password: rawPassword,
						remember,
					});
					return saved;
				}
				if (action.action === "cancel") {
					const reason =
						typeof payload.reason === "string" && payload.reason.trim()
							? payload.reason.trim().slice(0, 500)
							: "ユーザーによりキャンセルされました。";
					const existing = parseSudoAuthPayload(surface.payload);
					const nextPayload: SudoAuthSurfacePayload = {
						command: existing.command,
						cwd: existing.cwd,
						attempt: existing.attempt,
						...(existing.prompt ? { prompt: existing.prompt } : {}),
						...(existing.retryMessage ? { retryMessage: existing.retryMessage } : {}),
						cacheTtlSeconds: existing.cacheTtlSeconds,
						timeoutSeconds: existing.timeoutSeconds,
						cancelReason: reason,
						completedAt: new Date().toISOString(),
					};
					surface.status = "cancelled";
					surface.payload = { ...nextPayload };
					const saved = store.upsert(sessionId, surface, true);
					store.resolveDecision<SudoDecisionOutcome>(sessionId, surface.surfaceId, {
						status: "cancelled",
						reason,
					});
					return saved;
				}
				throw new HarnessError(`未対応の sudo 操作です: ${action.action}`, 400);
			},
		});
	}

	onSessionAbort(sessionId: string): void {
		this.clearCachedPassword(sessionId);
		for (const inv of this.invocations.values()) {
			if (inv.sessionId !== sessionId) continue;
			for (const controller of inv.abortControllers) controller.abort();
		}
	}

	async closeSession(sessionId: string): Promise<void> {
		this.clearCachedPassword(sessionId);
		this.sessionTokens.delete(sessionId);
		this.sessionOrigins.delete(sessionId);
		const matching = [...this.invocations.values()].filter((inv) => inv.sessionId === sessionId);
		await Promise.all(matching.map((inv) => this.cleanupInvocation(inv.token)));
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		for (const sessionId of [...this.passwordCache.keys()]) {
			this.clearCachedPassword(sessionId);
		}
		const invocationTokens = [...this.invocations.keys()];
		await Promise.all(invocationTokens.map((token) => this.cleanupInvocation(token)));
		this.sessionTokens.clear();
		this.sessionOrigins.clear();
		const server = this.server;
		this.server = undefined;
		this.url = undefined;
		this.startPromise = undefined;
		if (server) {
			server.closeAllConnections?.();
			await new Promise<void>((resolveClose) => {
				server.close(() => resolveClose());
			});
		}
	}

	private authenticateSession(request: IncomingMessage): string | undefined {
		const rawToken = extractBearerToken(request.headers.authorization);
		if (!rawToken) return undefined;
		let matched: string | undefined;
		for (const [sessionId, expected] of this.sessionTokens) {
			if (equalSecret(rawToken, expected)) matched = sessionId;
		}
		return matched;
	}

	private authenticateInvocation(request: IncomingMessage): ActiveInvocation | undefined {
		const rawToken = extractBearerToken(request.headers.authorization);
		if (!rawToken) return undefined;
		let matched: ActiveInvocation | undefined;
		for (const [token, inv] of this.invocations) {
			if (equalSecret(rawToken, token)) matched = inv;
		}
		return matched;
	}

	private async cleanupInvocation(invocationToken: string): Promise<void> {
		const inv = this.invocations.get(invocationToken);
		if (!inv) return;
		this.invocations.delete(invocationToken);
		for (const controller of inv.abortControllers) controller.abort();
		inv.abortControllers.clear();
		await rm(inv.askpassPath, { force: true }).catch(() => undefined);
	}

	private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
		try {
			if (request.method !== "POST") {
				sendJsonResponse(response, 405, { error: "Method not allowed" });
				return;
			}
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			if (url.pathname === "/prepare") {
				await this.handlePrepare(request, response);
				return;
			}
			if (url.pathname === "/complete") {
				await this.handleComplete(request, response);
				return;
			}
			if (url.pathname === "/askpass") {
				await this.handleAskpass(request, response);
				return;
			}
			sendJsonResponse(response, 404, { error: "Unknown sudo-askpass bridge route" });
		} catch (error) {
			if (error instanceof HarnessError) {
				sendJsonResponse(response, error.statusCode, { error: error.message });
				return;
			}
			sendJsonResponse(response, 500, { error: error instanceof Error ? error.message : String(error) });
		}
	}

	private async handlePrepare(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const sessionId = this.authenticateSession(request);
		if (!sessionId) {
			sendJsonResponse(response, 401, { error: "Unauthorized session token" });
			return;
		}
		const body = await readJsonBody(request);
		const command = typeof body.command === "string" && body.command.trim() ? body.command.trim() : "sudo";
		const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : process.cwd();

		// MCP-originated runs preserve pre-hook non-interactive sudo behavior.
		if (this.getSessionOrigin(sessionId) === "mcp") {
			sendJsonResponse(response, 200, { bypass: true });
			return;
		}

		// Always enforce project policy before preparing an interactive sudo prompt.
		const policy = await loadProjectPolicy(cwd).catch(() => undefined);
		if (policy) {
			const result = evaluateProjectPolicy(policy, {
				toolName: "bash",
				kind: "command",
				cwd,
				command,
			});
			if (result.decision === "deny") {
				sendJsonResponse(response, 200, { denied: true, reason: result.reason });
				return;
			}
		}

		const surfaces = this.options.getSurfaces();
		if (!surfaces || !this.url) {
			sendJsonResponse(response, 200, { bypass: true });
			return;
		}

		const invocationToken = randomBytes(32).toString("hex");
		const askpassPath = join(this.invocationsDir, `askpass-${randomUUID()}.sh`);
		await assertNotSymlink(askpassPath, "invocation askpass script");
		await writeFile(
			askpassPath,
			renderInvocationAskpassScript(this.nodePath, this.askpassScriptPath, this.url, invocationToken),
			{ encoding: "utf8", mode: 0o700 },
		);
		await chmod(askpassPath, 0o700);

		const invocation: ActiveInvocation = {
			token: invocationToken,
			sessionId,
			command,
			cwd,
			askpassPath,
			attempt: 0,
			abortControllers: new Set(),
		};
		this.invocations.set(invocationToken, invocation);

		sendJsonResponse(response, 200, {
			bypass: false,
			invocationToken,
			askpassPath,
		});
	}

	private async handleComplete(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const sessionId = this.authenticateSession(request);
		if (!sessionId) {
			sendJsonResponse(response, 401, { error: "Unauthorized session token" });
			return;
		}
		const body = await readJsonBody(request);
		const invocationToken = typeof body.invocationToken === "string" ? body.invocationToken : "";
		const inv = invocationToken ? this.invocations.get(invocationToken) : undefined;
		if (inv && inv.sessionId === sessionId) {
			await this.cleanupInvocation(invocationToken);
		}
		sendJsonResponse(response, 200, { ok: true });
	}

	private async handleAskpass(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const inv = this.authenticateInvocation(request);
		if (!inv) {
			sendTextResponse(response, 401, "Unauthorized sudo invocation");
			return;
		}
		if (this.getSessionOrigin(inv.sessionId) === "mcp") {
			sendTextResponse(response, 403, "Interactive sudo prompt is disabled for MCP-originated runs");
			return;
		}
		const surfaces = this.options.getSurfaces();
		if (!surfaces) {
			sendTextResponse(response, 503, "Surface manager is unavailable");
			return;
		}

		const body = await readJsonBody(request);
		const prompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 500) : undefined;

		inv.attempt += 1;
		if (inv.attempt > MAX_ASKPASS_ATTEMPTS) {
			sendTextResponse(response, 429, "sudo パスワードの試行回数が上限を超えました。");
			return;
		}

		const config = normalizeSudoAskpassConfig(this.options.getConfig());
		if (inv.attempt === 1) {
			const cached = this.readCachedPassword(inv.sessionId);
			if (cached !== undefined) {
				sendTextResponse(response, 200, cached);
				return;
			}
		} else {
			// Repeated askpass call in the same sudo invocation means the previous password failed.
			this.clearCachedPassword(inv.sessionId);
		}

		const surfaceId = `sudo-${randomUUID()}`;
		const now = new Date().toISOString();
		const retryMessage = inv.attempt >= 2 ? "パスワードが正しくありません。再入力してください。" : undefined;
		const payload: SudoAuthSurfacePayload = {
			command: inv.command,
			cwd: inv.cwd,
			attempt: inv.attempt,
			...(prompt ? { prompt } : {}),
			...(retryMessage ? { retryMessage } : {}),
			cacheTtlSeconds: config.cacheTtlSeconds,
			timeoutSeconds: config.timeoutSeconds,
		};
		const surface: PluginCustomSurface = {
			kind: "plugin_custom",
			surfaceId,
			sessionId: inv.sessionId,
			pluginId: SUDO_ASKPASS_ID,
			surfaceType: SUDO_AUTH_SURFACE_TYPE,
			title: "sudo パスワード入力",
			status: "pending",
			payload: { ...payload },
			createdAt: now,
			updatedAt: now,
		};
		surfaces.upsert(inv.sessionId, surface, false);

		const abortController = new AbortController();
		inv.abortControllers.add(abortController);
		let timedOut = false;
		const timeoutTimer = setTimeout(() => {
			timedOut = true;
			abortController.abort();
		}, config.timeoutSeconds * 1000);
		timeoutTimer.unref();

		const onClose = () => {
			if (!response.writableEnded) abortController.abort();
		};
		response.once("close", onClose);

		try {
			const outcome = await surfaces.waitForDecision<SudoDecisionOutcome>(inv.sessionId, surfaceId, {
				signal: abortController.signal,
				onCancel: (reason) => {
					const cancelReason = timedOut
						? `入力がタイムアウトしました（${config.timeoutSeconds} 秒）。`
						: (reason ?? "実行が中断されました。");
					if (surface.status === "pending") {
						surface.status = "cancelled";
						surface.payload = {
							...surface.payload,
							cancelReason,
							completedAt: new Date().toISOString(),
						};
						surfaces.upsert(inv.sessionId, surface, true);
					}
					return { status: "cancelled", reason: cancelReason };
				},
			});
			if (outcome.status === "submitted") {
				if (outcome.remember) {
					this.cachePassword(inv.sessionId, outcome.password, config.cacheTtlSeconds);
				}
				sendTextResponse(response, 200, outcome.password);
				return;
			}
			sendTextResponse(response, timedOut ? 408 : 403, outcome.reason);
		} finally {
			clearTimeout(timeoutTimer);
			response.removeListener("close", onClose);
			inv.abortControllers.delete(abortController);
		}
	}
}
