import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { EnvironmentStatusItem } from "../plugins/core-services.ts";
import { KERNEL_BRIDGE_SOURCE } from "./kernel-bridge-source.ts";

const execFileAsync = promisify(execFile);

export const PYTHON_DEFAULT_TIMEOUT_MS = 60_000;
export const PYTHON_MAX_TIMEOUT_MS = 300_000;
export const PYTHON_MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_BRIDGE_LINE_BYTES = 16 * 1024 * 1024;
const ALLOWED_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot"] as const;

function minimalPythonEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { PYTHONUTF8: "1" };
	for (const key of ALLOWED_ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

export const pythonExecSchema = Type.Object(
	{
		code: Type.String({ minLength: 1 }),
		reset: Type.Optional(Type.Boolean()),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: PYTHON_MAX_TIMEOUT_MS })),
	},
	{ additionalProperties: false },
);

export type PythonExecInput = Static<typeof pythonExecSchema>;

export interface PythonToolCallOutcome {
	readonly isError: boolean;
	readonly result: {
		readonly content: readonly { type: string; text?: string }[];
		readonly details?: unknown;
	};
}

export type PythonToolExecutor = (
	name: string,
	args: unknown,
	options?: { signal?: AbortSignal },
) => Promise<PythonToolCallOutcome>;

export interface PythonExecDetails {
	ok: boolean;
	stdout: string;
	stderr: string;
	result: string | null;
	error: string | null;
	truncated: boolean;
	reset: boolean;
	timedOut: boolean;
	durationMs: number;
}

export interface PythonKernelManagerOptions {
	pythonExecutable?: string;
	bridgeSource?: string;
	defaultTimeoutMs?: number;
}

interface WorkerResponse {
	type?: string;
	id?: number;
	ok?: boolean;
	stdout?: string;
	stderr?: string;
	result?: string | null;
	error?: string | null;
	truncated?: boolean;
}

interface PendingExecution {
	resolve: (value: WorkerResponse) => void;
	reject: (error: Error) => void;
}

function killProcessTree(pid: number): void {
	if (process.platform === "win32") {
		try {
			spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", detached: true }).unref();
		} catch {
			// Best-effort cleanup.
		}
		return;
	}
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			return;
		}
	}
	const timer = setTimeout(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Already exited.
			}
		}
	}, 1000);
	timer.unref();
}

function truncateUtf8(text: string, limit: number): { text: string; truncated: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= limit) return { text, truncated: false };
	let end = limit;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

function verifyToken(expectedHex: string, received: unknown): boolean {
	if (typeof received !== "string") return false;
	const expected = Buffer.from(expectedHex, "utf8");
	const actual = Buffer.from(received, "utf8");
	if (expected.length !== actual.length) return false;
	return timingSafeEqual(expected, actual);
}

function extractOutcomeValue(
	outcome: PythonToolCallOutcome,
): { ok: true; result: unknown } | { ok: false; error: string } {
	const texts: string[] = [];
	for (const part of outcome.result.content) {
		if (part.type === "text" && typeof part.text === "string") {
			texts.push(part.text);
		}
	}
	const combined = texts.join("\n");
	if (outcome.isError) {
		return { ok: false, error: combined || "Tool call failed" };
	}
	if (combined) {
		try {
			return { ok: true, result: JSON.parse(combined) as unknown };
		} catch {
			return { ok: true, result: combined };
		}
	}
	if (outcome.result.details !== undefined) {
		return { ok: true, result: outcome.result.details };
	}
	return { ok: true, result: null };
}

class SessionKernel {
	readonly sessionId: string;
	readonly cwd: string;
	private readonly pythonExecutable: string;
	private readonly bridgeSource: string;
	private readonly token: string;
	private server?: Server;
	private child?: ChildProcessWithoutNullStreams;
	private readyPromise?: Promise<void>;
	private nextRequestId = 0;
	private readonly pending = new Map<number, PendingExecution>();
	private activeExecutor?: PythonToolExecutor;
	private activeSignal?: AbortSignal;
	private queue: Promise<void> = Promise.resolve();
	private disposed = false;

	constructor(sessionId: string, cwd: string, pythonExecutable: string, bridgeSource: string) {
		this.sessionId = sessionId;
		this.cwd = cwd;
		this.pythonExecutable = pythonExecutable;
		this.bridgeSource = bridgeSource;
		this.token = randomBytes(32).toString("hex");
	}

	private async ensureStarted(): Promise<void> {
		if (this.disposed) throw new Error("Python kernel is closed");
		if (this.readyPromise) return this.readyPromise;
		this.readyPromise = this.start();
		try {
			await this.readyPromise;
		} catch (error) {
			this.readyPromise = undefined;
			await this.destroy();
			throw error;
		}
	}

	private handleBridgeSocket(socket: Socket): void {
		let buffered = Buffer.alloc(0);
		let handled = false;
		const sendReply = (payload: Record<string, unknown>) => {
			if (!socket.destroyed) {
				socket.end(`${JSON.stringify(payload)}\n`);
			}
		};
		socket.on("error", () => {
			// Ignore broken client sockets.
		});
		socket.on("data", (chunk: Buffer) => {
			if (handled) return;
			buffered = Buffer.concat([buffered, chunk]);
			if (buffered.length > MAX_BRIDGE_LINE_BYTES) {
				handled = true;
				sendReply({ ok: false, error: "Tool callback request exceeded maximum size" });
				return;
			}
			const newline = buffered.indexOf(0x0a);
			if (newline === -1) return;
			handled = true;
			const raw = buffered.subarray(0, newline).toString("utf8");
			void this.dispatchBridgeCall(raw).then(sendReply, (error) => {
				sendReply({ ok: false, error: error instanceof Error ? error.message : String(error) });
			});
		});
	}

	private async dispatchBridgeCall(raw: string): Promise<Record<string, unknown>> {
		let request: { token?: unknown; tool?: unknown; args?: unknown };
		try {
			request = JSON.parse(raw) as { token?: unknown; tool?: unknown; args?: unknown };
		} catch {
			return { ok: false, error: "Malformed JSON in tool callback request" };
		}
		if (!verifyToken(this.token, request.token)) {
			return { ok: false, error: "Unauthorized tool callback token" };
		}
		if (typeof request.tool !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(request.tool)) {
			return { ok: false, error: "Invalid tool name in callback request" };
		}
		if (!this.activeExecutor) {
			return { ok: false, error: "Tool callbacks require an active session tool execution context" };
		}
		const outcome = await this.activeExecutor(request.tool, request.args ?? {}, {
			signal: this.activeSignal,
		});
		return extractOutcomeValue(outcome);
	}

	private async start(): Promise<void> {
		const server = createServer((socket) => this.handleBridgeSocket(socket));
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
		server.unref();
		this.server = server;
		const addr = server.address();
		if (!addr || typeof addr === "string") {
			throw new Error("Failed to bind local Python tool-callback bridge server");
		}

		const child = spawn(this.pythonExecutable, ["-I", "-u", "-c", this.bridgeSource], {
			cwd: this.cwd,
			detached: process.platform !== "win32",
			env: minimalPythonEnv(),
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = child;
		child.stdin.on("error", () => {
			// Ignore EPIPE when the worker exits while a write is in flight.
		});

		const rl = createInterface({ input: child.stdout });
		let stderrTail = "";
		child.stderr.on("data", (chunk: Buffer) => {
			stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
		});

		const ready = Promise.withResolvers<void>();
		let isReady = false;

		rl.on("line", (line) => {
			if (this.child !== child) return;
			let msg: WorkerResponse;
			try {
				msg = JSON.parse(line) as WorkerResponse;
			} catch {
				return;
			}
			if (msg.type === "ready" && !isReady) {
				isReady = true;
				ready.resolve();
				return;
			}
			if (typeof msg.id === "number") {
				const pending = this.pending.get(msg.id);
				if (pending) {
					this.pending.delete(msg.id);
					pending.resolve(msg);
				}
			}
		});

		child.once("error", (error) => {
			if (this.child !== child) return;
			if (!isReady) ready.reject(error);
			this.failPending(error);
		});
		child.once("exit", (code, signal) => {
			if (this.child !== child) return;
			const message = `Python kernel exited (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrTail ? `: ${stderrTail.trim()}` : ""}`;
			const error = new Error(message);
			if (!isReady) ready.reject(error);
			this.failPending(error);
			this.readyPromise = undefined;
			this.child = undefined;
		});

		child.stdin.write(`${JSON.stringify({ type: "init", host: "127.0.0.1", port: addr.port, token: this.token })}\n`);

		const startTimer = setTimeout(() => {
			if (!isReady) ready.reject(new Error("Python kernel failed to start within 10s"));
		}, 10_000);
		try {
			await ready.promise;
		} finally {
			clearTimeout(startTimer);
		}
	}

	private failPending(error: Error): void {
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
	}

	execute(
		code: string,
		options: {
			reset: boolean;
			timeoutMs: number;
			signal?: AbortSignal;
			executeTool?: PythonToolExecutor;
		},
	): Promise<PythonExecDetails> {
		const run = async (): Promise<PythonExecDetails> => {
			const startedAt = Date.now();
			options.signal?.throwIfAborted();
			await this.ensureStarted();
			const child = this.child;
			if (!child || child.killed) {
				throw new Error("Python kernel process is not running");
			}

			const id = ++this.nextRequestId;
			let timedOut = false;
			let aborted = false;

			const abortController = new AbortController();
			const onCallerAbort = () => {
				aborted = true;
				abortController.abort(options.signal?.reason ?? new Error("Python execution aborted"));
				if (child.pid) killProcessTree(child.pid);
			};
			options.signal?.addEventListener("abort", onCallerAbort, { once: true });

			const timer = setTimeout(() => {
				timedOut = true;
				abortController.abort(new Error(`Python execution timed out after ${options.timeoutMs}ms`));
				if (child.pid) killProcessTree(child.pid);
			}, options.timeoutMs);

			this.activeExecutor = options.executeTool;
			this.activeSignal = abortController.signal;

			const responsePromise = new Promise<WorkerResponse>((resolve, reject) => {
				this.pending.set(id, { resolve, reject });
				try {
					child.stdin.write(`${JSON.stringify({ id, code, reset: options.reset })}\n`);
				} catch (error) {
					this.pending.delete(id);
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			});

			try {
				const raw = await responsePromise;
				const stdout = truncateUtf8(raw.stdout ?? "", PYTHON_MAX_OUTPUT_BYTES);
				const stderr = truncateUtf8(raw.stderr ?? "", PYTHON_MAX_OUTPUT_BYTES);
				const result =
					typeof raw.result === "string"
						? truncateUtf8(raw.result, PYTHON_MAX_OUTPUT_BYTES)
						: { text: null, truncated: false };
				const error =
					typeof raw.error === "string"
						? truncateUtf8(raw.error, PYTHON_MAX_OUTPUT_BYTES)
						: { text: null, truncated: false };
				return {
					ok: raw.ok === true,
					stdout: stdout.text,
					stderr: stderr.text,
					result: result.text,
					error: error.text,
					truncated: Boolean(
						raw.truncated || stdout.truncated || stderr.truncated || result.truncated || error.truncated,
					),
					reset: options.reset,
					timedOut: false,
					durationMs: Date.now() - startedAt,
				};
			} catch (err) {
				await this.destroy();
				if (timedOut) {
					return {
						ok: false,
						stdout: "",
						stderr: "",
						result: null,
						error: `Execution timed out after ${options.timeoutMs}ms; kernel process terminated`,
						truncated: false,
						reset: options.reset,
						timedOut: true,
						durationMs: Date.now() - startedAt,
					};
				}
				if (aborted) {
					throw new Error("Python execution aborted; kernel process terminated");
				}
				throw err;
			} finally {
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onCallerAbort);
				this.activeExecutor = undefined;
				this.activeSignal = undefined;
			}
		};

		const next = this.queue.then(run, run);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	async destroy(): Promise<void> {
		const child = this.child;
		this.child = undefined;
		this.readyPromise = undefined;
		this.failPending(new Error("Python kernel terminated"));
		const exitWait =
			child && child.exitCode === null && child.signalCode === null
				? new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, 3000);
						child.once("close", () => {
							clearTimeout(timer);
							resolve();
						});
					})
				: undefined;
		if (child?.pid) {
			killProcessTree(child.pid);
		}
		if (exitWait) {
			await exitWait;
		}
		const server = this.server;
		this.server = undefined;
		if (server) {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
		}
	}

	async close(): Promise<void> {
		this.disposed = true;
		await this.destroy();
	}
}

function formatDetails(details: PythonExecDetails): string {
	const parts: string[] = [];
	if (details.stdout) parts.push(details.stdout.trimEnd());
	if (details.stderr) parts.push(`[stderr]\n${details.stderr.trimEnd()}`);
	if (details.result !== null) parts.push(`[result]\n${details.result}`);
	if (details.error !== null) parts.push(`[error]\n${details.error.trimEnd()}`);
	if (details.truncated) parts.push("[output truncated at 64 KiB]");
	if (parts.length === 0) return details.ok ? "(no output)" : "(execution failed)";
	return parts.join("\n\n");
}

export class PythonKernelManager {
	private readonly pythonExecutable: string;
	private readonly bridgeSource: string;
	private readonly defaultTimeoutMs: number;
	private readonly kernels = new Map<string, SessionKernel>();
	private closed = false;

	constructor(options: PythonKernelManagerOptions = {}) {
		this.pythonExecutable = options.pythonExecutable ?? "python3";
		this.bridgeSource = options.bridgeSource ?? KERNEL_BRIDGE_SOURCE;
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? PYTHON_DEFAULT_TIMEOUT_MS;
	}

	async checkAvailability(): Promise<EnvironmentStatusItem> {
		try {
			await execFileAsync(this.pythonExecutable, ["--version"], { timeout: 3000 });
			return { ready: true };
		} catch (error) {
			return {
				ready: false,
				error: error instanceof Error ? `Python 3 is unavailable: ${error.message}` : "Python 3 is unavailable",
				setup: ["Install Python 3 and ensure `python3` is on PATH."],
			};
		}
	}

	private getOrCreateKernel(sessionId: string, cwd: string): SessionKernel {
		if (this.closed) throw new Error("Python kernel manager is closed");
		let kernel = this.kernels.get(sessionId);
		if (!kernel) {
			kernel = new SessionKernel(sessionId, cwd, this.pythonExecutable, this.bridgeSource);
			this.kernels.set(sessionId, kernel);
		}
		return kernel;
	}

	async execute(
		sessionId: string,
		cwd: string,
		input: unknown,
		options?: { signal?: AbortSignal; executeTool?: PythonToolExecutor },
	): Promise<PythonExecDetails> {
		if (!Check(pythonExecSchema, input)) {
			throw new Error("Invalid python_exec arguments; expected { code, reset?, timeoutMs? }");
		}
		const kernel = this.getOrCreateKernel(sessionId, cwd);
		return kernel.execute(input.code, {
			reset: input.reset === true,
			timeoutMs: input.timeoutMs ?? this.defaultTimeoutMs,
			signal: options?.signal,
			executeTool: options?.executeTool,
		});
	}

	createTool(sessionId: string, cwd: string): ToolDefinition<typeof pythonExecSchema, PythonExecDetails> {
		return {
			name: "python_exec",
			label: "Python exec",
			description:
				"Execute Python 3 code in a persistent per-session kernel. Variables, imports, and functions persist across calls until reset=true or the session closes. Subagents never share kernel state. Call host session tools synchronously via tools.<name>(**kwargs), which executes through the session's normal tool policy and approval pipeline.",
			promptSnippet: "Run stateful Python 3 code in a session-isolated kernel with tools.<name>(...) callbacks",
			parameters: pythonExecSchema,
			execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
				const executeTool: PythonToolExecutor | undefined = ctx
					? (name, args, opts) => ctx.executeTool(name, args, opts)
					: undefined;
				const details = await this.execute(sessionId, cwd, params, { signal, executeTool });
				return {
					content: [{ type: "text", text: formatDetails(details) }],
					details,
					isError: !details.ok,
				};
			},
		};
	}

	async closeSession(sessionId: string): Promise<void> {
		const kernel = this.kernels.get(sessionId);
		if (!kernel) return;
		this.kernels.delete(sessionId);
		await kernel.close();
	}

	async close(): Promise<void> {
		this.closed = true;
		const kernels = [...this.kernels.values()];
		this.kernels.clear();
		await Promise.allSettled(kernels.map((kernel) => kernel.close()));
	}
}
