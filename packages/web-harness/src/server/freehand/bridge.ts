import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isVisionImage } from "../../shared/attachments.ts";
import type { Goal } from "../../shared/goals.ts";
import { FREEHAND_ID } from "../../shared/plugin-profile.ts";
import type { GoalEngine } from "../plugins/goal-engine.ts";
import type { HarnessModeRegistry } from "../plugins/harness-mode.ts";
import { HarnessError, type SessionRegistry } from "../session-registry.ts";
import type { TeamManager } from "../team-manager.ts";
import { imageMime } from "../workspace-files.ts";
import { FREEHAND_CLI_SOURCE } from "./cli-source.ts";
import { computeEntryCacheTotals } from "./cost.ts";
import { type FreehandTranscriptManager, safeFreehandSessionId } from "./transcript.ts";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_VIEW_BYTES = 10 * 1024 * 1024;
const DEFAULT_WAIT_TIMEOUT_MS = 150_000;
const MAX_WAIT_TIMEOUT_MS = 300_000;

export interface FreehandBridgeDependencies {
	readonly agentDir: string;
	readonly transcripts: FreehandTranscriptManager;
	readonly getRegistry: () => SessionRegistry | undefined;
	readonly getTeams: () => TeamManager | undefined;
	readonly getGoalEngine: () => GoalEngine | undefined;
	readonly getHarnessModes: () => HarnessModeRegistry | undefined;
	/** Current working directory override for a session's bash tool, when it differs from the descriptor cwd. */
	readonly getSessionCwd?: (sessionId: string) => string | undefined;
	readonly setSessionCwd?: (sessionId: string, cwd: string) => void;
}

export interface FreehandSessionCredentials {
	readonly binDir: string;
	readonly cliPath: string;
	readonly url: string;
	readonly token: string;
	readonly tokenPath: string;
}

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
			throw new Error(`Freehand ${label} must not be a symlink: ${targetPath}`);
		}
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) return;
		throw error;
	}
}

function sendJsonResponse(response: ServerResponse, status: number, payload: unknown): void {
	if (response.writableEnded || response.destroyed) return;
	const body = JSON.stringify(payload);
	response.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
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
			throw new HarnessError("Request body exceeds 256 KiB limit", 413);
		}
		chunks.push(buf);
	}
	const raw = Buffer.concat(chunks).toString("utf8");
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch {
		throw new HarnessError("Malformed JSON request body", 400);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new HarnessError("Request body must be a JSON object", 400);
	}
	return parsed as Record<string, unknown>;
}

function extractBearerToken(header: string | undefined): string | undefined {
	if (!header) return undefined;
	const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
	return match?.[1];
}

function parseModelRef(raw: string): { provider: string; id: string } {
	const slash = raw.indexOf("/");
	if (slash <= 0 || slash >= raw.length - 1) {
		throw new HarnessError("Invalid --model format: expected provider/id", 400);
	}
	return { provider: raw.slice(0, slash), id: raw.slice(slash + 1) };
}

function nonEmptyString(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new HarnessError(`${field} must be a non-empty string`, 400);
	}
	return value.trim();
}

export class FreehandBridge {
	private readonly deps: FreehandBridgeDependencies;
	private readonly agentDir: string;
	private readonly baseDir: string;
	private readonly binDir: string;
	private readonly cliPath: string;
	private readonly tokensBySession = new Map<string, string>();
	private readonly pendingViews = new Map<string, { path: string; mimeType: string; data: string }[]>();
	private readonly activeRequests = new Set<AbortController>();
	private server?: Server;
	private url?: string;
	private startPromise?: Promise<void>;
	private disposed = false;

	constructor(deps: FreehandBridgeDependencies) {
		this.deps = deps;
		this.agentDir = resolve(deps.agentDir);
		this.baseDir = join(this.agentDir, "freehand");
		this.binDir = join(this.baseDir, "bin");
		this.cliPath = join(this.binDir, "fh");
	}

	async ensureStarted(): Promise<void> {
		if (this.disposed) throw new Error("Freehand bridge is disposed");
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
		await mkdir(this.binDir, { recursive: true, mode: 0o700 });
		await chmod(this.baseDir, 0o700);
		await chmod(this.binDir, 0o700);
		const canonicalAgent = await realpath(this.agentDir);
		const canonicalBin = await realpath(this.binDir);
		if (!isWithin(canonicalAgent, canonicalBin)) {
			throw new Error("Freehand bin directory escaped agentDir");
		}
		await assertNotSymlink(this.cliPath, "CLI script");
		await writeFile(this.cliPath, FREEHAND_CLI_SOURCE, { encoding: "utf8", mode: 0o700 });
		await chmod(this.cliPath, 0o700);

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
			throw new Error("Failed to bind Freehand IPC bridge on 127.0.0.1");
		}
		this.server = server;
		this.url = `http://127.0.0.1:${addr.port}`;
	}

	/** Credential file kept out of the bash environment so `env`/`ps e` output cannot leak it. */
	private tokenPath(sessionId: string): string {
		return join(this.baseDir, "sessions", safeFreehandSessionId(sessionId), "bridge.token");
	}

	async issueSessionCredentials(sessionId: string): Promise<FreehandSessionCredentials> {
		await this.ensureStarted();
		let token = this.tokensBySession.get(sessionId);
		if (!token) {
			token = randomBytes(32).toString("hex");
			this.tokensBySession.set(sessionId, token);
		}
		const tokenPath = this.tokenPath(sessionId);
		const dir = dirname(tokenPath);
		await assertNotSymlink(dir, "session directory");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await chmod(dir, 0o700);
		await assertNotSymlink(tokenPath, "credential file");
		await writeFile(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
		await chmod(tokenPath, 0o600);
		return {
			binDir: this.binDir,
			cliPath: this.cliPath,
			url: this.url!,
			token,
			tokenPath,
		};
	}

	/** Images queued by `fh view <path>`; the plugin drains them into the next request. */
	takePendingViews(sessionId: string): { path: string; mimeType: string; data: string }[] {
		const views = this.pendingViews.get(sessionId) ?? [];
		this.pendingViews.delete(sessionId);
		return views;
	}

	async revokeSession(sessionId: string): Promise<void> {
		this.tokensBySession.delete(sessionId);
		this.pendingViews.delete(sessionId);
		await rm(this.tokenPath(sessionId), { force: true }).catch(() => undefined);
	}

	getUrl(): string | undefined {
		return this.url;
	}

	private authenticate(request: IncomingMessage): string | undefined {
		const rawToken = extractBearerToken(request.headers.authorization);
		if (!rawToken) return undefined;
		const received = Buffer.from(rawToken, "utf8");
		let matchedSessionId: string | undefined;
		for (const [sessionId, expectedHex] of this.tokensBySession) {
			const expected = Buffer.from(expectedHex, "utf8");
			if (expected.length === received.length && timingSafeEqual(expected, received)) {
				matchedSessionId = sessionId;
			}
		}
		return matchedSessionId;
	}

	private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
		try {
			const sessionId = this.authenticate(request);
			if (!sessionId) {
				sendJsonResponse(response, 401, { error: "Unauthorized Freehand bridge token" });
				return;
			}
			if (request.method !== "POST") {
				sendJsonResponse(response, 405, { error: "Method not allowed; use POST" });
				return;
			}
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			const body = await readJsonBody(request);
			const abortController = new AbortController();
			this.activeRequests.add(abortController);
			const onClose = () => {
				if (!response.writableEnded) abortController.abort();
			};
			response.once("close", onClose);
			try {
				let result: unknown;
				switch (url.pathname) {
					case "/goal":
						result = await this.handleGoal(sessionId, body);
						break;
					case "/agent":
						result = await this.handleAgent(sessionId, body, abortController.signal);
						break;
					case "/context":
						result = await this.handleContext(sessionId, body);
						break;
					case "/workspace":
						result = await this.handleWorkspace(sessionId, body);
						break;
					case "/view":
						result = await this.handleView(sessionId, body);
						break;
					default:
						sendJsonResponse(response, 404, { error: `Unknown bridge route: ${url.pathname}` });
						return;
				}
				sendJsonResponse(response, 200, result);
			} finally {
				response.removeListener("close", onClose);
				this.activeRequests.delete(abortController);
			}
		} catch (error) {
			if (error instanceof HarnessError) {
				sendJsonResponse(response, error.statusCode, { error: error.message });
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			sendJsonResponse(response, 400, { error: message });
		}
	}

	private requireRegistryAndTeams(): { registry: SessionRegistry; teams: TeamManager } {
		const registry = this.deps.getRegistry();
		const teams = this.deps.getTeams();
		if (!registry || !teams) {
			throw new HarnessError("Session registry or team manager is unavailable", 503);
		}
		return { registry, teams };
	}

	private async handleGoal(sessionId: string, body: Record<string, unknown>): Promise<unknown> {
		const { registry, teams } = this.requireRegistryAndTeams();
		if (!registry.goalEnabled || !this.deps.getGoalEngine()) {
			throw new HarnessError("Goal plugin is disabled", 404);
		}
		const op = body.op;
		if (op === "get") {
			return structuredClone(registry.descriptor(sessionId).goal ?? null);
		}
		if (op === "start") {
			const objective = nonEmptyString(body.objective, "objective");
			const descriptor = registry.descriptor(sessionId);
			if (descriptor.parentSessionId) {
				throw new HarnessError("Goal mode requires a root session", 409);
			}
			await teams.ensureRoot(sessionId);
			return registry.mutate(async () => {
				if (!registry.goalEnabled || !this.deps.getGoalEngine()) {
					throw new HarnessError("Goal plugin is disabled", 404);
				}
				const agent = teams.agentForSession(sessionId);
				const currentDescriptor = registry.descriptor(sessionId);
				if (agent.parentAgentId || currentDescriptor.parentSessionId) {
					throw new HarnessError("Goal mode requires a root session", 409);
				}
				if (registry.runtimeSwarm(currentDescriptor)?.status === "active") {
					throw new HarnessError("Stop the active Hyakki-Yako swarm before starting a Goal", 409);
				}
				const current = currentDescriptor.goal;
				if (current && current.status !== "complete" && current.status !== "dropped") {
					throw new HarnessError("Drop the existing goal before starting another", 409);
				}
				const now = new Date().toISOString();
				const goal: Goal = {
					id: randomBytes(8).toString("hex"),
					objective,
					status: "active",
					createdAt: now,
					updatedAt: now,
				};
				currentDescriptor.goal = goal;
				await registry.persist();
				teams.notifyChanged(agent);
				return structuredClone(goal);
			});
		}
		if (op === "complete" || op === "block") {
			const reason = nonEmptyString(body.reason, "reason");
			return registry.mutate(async () => {
				const descriptor = registry.descriptor(sessionId);
				const goal = registry.runtimeGoal(descriptor);
				if (!goal || goal.status !== "active") {
					throw new HarnessError("No active goal", 409);
				}
				goal.status = op === "complete" ? "complete" : "blocked";
				goal.reason = reason;
				goal.updatedAt = new Date().toISOString();
				await registry.persist();
				const agent = registry.state.agents.find((entry) => entry.sessionId === sessionId);
				if (agent) teams.notifyChanged(agent);
				else registry.changed(sessionId);
				return structuredClone(goal);
			});
		}
		if (op === "pause" || op === "drop") {
			return registry.mutate(async () => {
				const descriptor = registry.descriptor(sessionId);
				const goal = registry.runtimeGoal(descriptor);
				if (
					!goal ||
					goal.status === "complete" ||
					goal.status === "dropped" ||
					(op === "pause" && goal.status !== "active")
				) {
					throw new HarnessError("Illegal goal transition", 409);
				}
				goal.status = op === "pause" ? "paused" : "dropped";
				goal.reason = op === "pause" ? "Paused via fh CLI" : "Dropped via fh CLI";
				goal.updatedAt = new Date().toISOString();
				await registry.persist();
				const agent = registry.state.agents.find((entry) => entry.sessionId === sessionId);
				if (agent) teams.notifyChanged(agent);
				else registry.changed(sessionId);
				return structuredClone(goal);
			});
		}
		throw new HarnessError(`Unknown goal op: ${String(op)}`, 400);
	}

	private async handleAgent(sessionId: string, body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
		const { registry, teams } = this.requireRegistryAndTeams();
		const op = body.op;
		if (op === "spawn") {
			const name = nonEmptyString(body.name, "name");
			const role = nonEmptyString(body.role, "role");
			const task = nonEmptyString(body.task, "task");
			const responsibility =
				typeof body.responsibility === "string" && body.responsibility.trim() ? body.responsibility.trim() : role;
			// fh subagents always run the freehand harness; other harness modes are not selectable from here.
			if (body.mode !== undefined && body.mode !== FREEHAND_ID) {
				throw new HarnessError(
					`fh subagents always run the freehand harness (got --mode ${String(body.mode)})`,
					400,
				);
			}
			const model = body.model !== undefined ? parseModelRef(nonEmptyString(body.model, "model")) : undefined;
			const parentDescriptor = registry.descriptor(sessionId);
			if (!parentDescriptor.parentSessionId) {
				await teams.ensureRoot(sessionId);
			}
			const spawned = await teams.spawn(sessionId, [
				{
					name,
					responsibility,
					task,
					...(model ? { model } : {}),
					harnessMode: FREEHAND_ID,
				},
			]);
			const results = spawned.agents.map((entry) => {
				const childDesc = registry.descriptor(entry.sessionId);
				return {
					...entry,
					role,
					harnessMode: childDesc.harnessMode ?? "standard",
					...(childDesc.worktree ? { worktreePath: childDesc.cwd } : {}),
				};
			});
			return results.length === 1 ? results[0] : { agents: results };
		}
		if (op === "list") {
			const callerDescriptor = registry.descriptor(sessionId);
			if (!callerDescriptor.parentSessionId) {
				await teams.ensureRoot(sessionId);
			}
			const caller = teams.agentForSession(sessionId);
			const snap = teams.snapshot(callerDescriptor.workspaceId);
			const agents = snap.agents
				.filter((entry) => entry.teamId === caller.teamId)
				.map((entry) => {
					const desc = registry.descriptor(entry.sessionId);
					const activeRun = entry.currentRun ?? entry.latestRun;
					return {
						agentId: entry.agentId,
						name: entry.name,
						role: entry.responsibility ?? entry.role,
						...(entry.responsibility !== undefined ? { responsibility: entry.responsibility } : {}),
						status: activeRun?.status ?? "idle",
						runId: activeRun?.runId,
						worktreePath: desc.worktree ? desc.cwd : undefined,
						harnessMode: desc.harnessMode ?? "standard",
						self: entry.agentId === caller.agentId,
					};
				});
			return { agents };
		}
		if (op === "wait") {
			const rawIds = body.agentIds;
			if (
				!Array.isArray(rawIds) ||
				rawIds.length === 0 ||
				rawIds.some((id) => typeof id !== "string" || !id.trim())
			) {
				throw new HarnessError("agentIds must be a non-empty array of strings", 400);
			}
			const agentIds = rawIds.map((id: string) => id.trim());
			const mode = body.mode === "any" ? "any" : "all";
			const timeoutMs =
				typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs)
					? Math.max(0, Math.min(MAX_WAIT_TIMEOUT_MS, Math.round(body.timeoutMs)))
					: DEFAULT_WAIT_TIMEOUT_MS;
			return teams.wait(sessionId, agentIds, timeoutMs, signal, mode);
		}
		if (op === "result") {
			const agentId = nonEmptyString(body.agentId, "agentId");
			const caller = teams.agentForSession(sessionId);
			const target = teams.agentById(agentId);
			teams.assertTarget(caller, target);
			const run = teams.currentRun(target) ?? teams.latestRun(target);
			return {
				agentId: target.agentId,
				name: target.name,
				status: run?.status ?? "idle",
				runId: run?.runId,
				result: run?.result,
				error: run?.error,
			};
		}
		if (op === "send") {
			const agentId = nonEmptyString(body.agentId, "agentId");
			const message = nonEmptyString(body.message, "message");
			return teams.send(sessionId, agentId, message);
		}
		if (op === "cancel") {
			const agentId = nonEmptyString(body.agentId, "agentId");
			const caller = teams.agentForSession(sessionId);
			const target = teams.agentById(agentId);
			teams.assertTarget(caller, target);
			if (target.agentId === caller.agentId || teams.isAncestor(target.agentId, caller)) {
				throw new HarnessError("Cannot cancel self or an ancestor", 403);
			}
			return teams.stopSubtree(target.sessionId, sessionId);
		}
		throw new HarnessError(`Unknown agent op: ${String(op)}`, 400);
	}

	private async handleView(sessionId: string, body: Record<string, unknown>): Promise<unknown> {
		const { registry } = this.requireRegistryAndTeams();
		const raw = nonEmptyString(body.path, "path");
		const cwd = this.deps.getSessionCwd?.(sessionId) ?? registry.descriptor(sessionId).cwd;
		const target = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
		let info: Awaited<ReturnType<typeof stat>>;
		try {
			info = await stat(target);
		} catch {
			throw new HarnessError(`File not found: ${target}`, 400);
		}
		if (!info.isFile()) throw new HarnessError(`Not a file: ${target}`, 400);
		if (info.size > MAX_VIEW_BYTES) throw new HarnessError(`Image exceeds 10 MB: ${target}`, 413);
		const bytes = await readFile(target);
		const mimeType = imageMime(bytes);
		if (!mimeType || !isVisionImage(mimeType)) {
			throw new HarnessError(`Unsupported image (png/jpeg/gif/webp): ${target}`, 400);
		}
		const queue = this.pendingViews.get(sessionId) ?? [];
		queue.push({ path: target, mimeType, data: bytes.toString("base64") });
		this.pendingViews.set(sessionId, queue);
		return { queued: true, path: target, mimeType, bytes: bytes.length };
	}

	private async handleWorkspace(sessionId: string, body: Record<string, unknown>): Promise<unknown> {
		const { registry } = this.requireRegistryAndTeams();
		const currentCwd = this.deps.getSessionCwd?.(sessionId) ?? registry.descriptor(sessionId).cwd;
		if (body.op === "list") {
			const workspaces = registry.listWorkspaces().map((workspace) => ({
				id: workspace.id,
				path: registry.getWorkspaceRoot(workspace.id),
			}));
			return { cwd: currentCwd, workspaces };
		}
		if (body.op === "use") {
			const raw = nonEmptyString(body.path, "path");
			const target = isAbsolute(raw) ? resolve(raw) : resolve(currentCwd, raw);
			let info: Awaited<ReturnType<typeof stat>>;
			try {
				info = await stat(target);
			} catch {
				throw new HarnessError(`Directory not found: ${target}`, 400);
			}
			if (!info.isDirectory()) {
				throw new HarnessError(`Not a directory: ${target}`, 400);
			}
			const canonical = await realpath(target);
			this.deps.setSessionCwd?.(sessionId, canonical);
			return { cwd: canonical, previousCwd: currentCwd };
		}
		throw new HarnessError("Unknown workspace op; use list or use", 400);
	}

	private async handleContext(sessionId: string, body: Record<string, unknown>): Promise<unknown> {
		const op = body.op;
		if (op === "info") {
			const info = await this.deps.transcripts.getInfo(sessionId);
			const entries = this.deps.getRegistry()?.getSessionEntries(sessionId) ?? [];
			return { ...info, cacheTotals: computeEntryCacheTotals(entries) };
		}
		if (op === "prune") {
			const keepLast = body.keepLast;
			if (typeof keepLast !== "number" || !Number.isInteger(keepLast) || keepLast < 0) {
				throw new HarnessError("keepLast must be a non-negative integer", 400);
			}
			return this.deps.transcripts.prune(sessionId, keepLast);
		}
		if (op === "drop") {
			const from = body.from;
			const to = body.to;
			if (
				typeof from !== "number" ||
				!Number.isInteger(from) ||
				from < 0 ||
				typeof to !== "number" ||
				!Number.isInteger(to) ||
				to < from
			) {
				throw new HarnessError("Invalid drop range: require integers 0 <= from <= to", 400);
			}
			const summary = typeof body.summary === "string" ? body.summary : undefined;
			return this.deps.transcripts.drop(sessionId, from, to, summary);
		}
		if (op === "reset") {
			return this.deps.transcripts.reset(sessionId);
		}
		throw new HarnessError(`Unknown context op: ${String(op)}`, 400);
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.tokensBySession.clear();
		for (const controller of this.activeRequests) {
			controller.abort();
		}
		this.activeRequests.clear();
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
		await rm(this.cliPath, { force: true }).catch(() => undefined);
	}
}
