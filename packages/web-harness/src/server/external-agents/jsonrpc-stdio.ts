import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { scrubExternalAgentEnv } from "../login-env.ts";
import { sanitizeAcpStderrExcerpt } from "./acp-compat.ts";
import {
	attachPidToLinuxCgroup,
	type LinuxCgroupLease,
	terminateProcessTree,
	tryCreateLinuxCgroupLease,
} from "./process-tree.ts";

export type JsonRpcId = number | string;

export interface JsonRpcErrorObject {
	code: number;
	message: string;
	data?: unknown;
}

export class JsonRpcResponseError extends Error {
	readonly code: number;
	readonly data?: unknown;

	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.name = "JsonRpcResponseError";
		this.code = code;
		this.data = data;
	}
}

export interface JsonRpcTransportOptions {
	command: string;
	args: readonly string[];
	cwd: string;
	env?: Record<string, string>;
	/** Codex app-server omits `"jsonrpc": "2.0"` on outbound requests; standard JSON-RPC 2.0 (ACP) includes it. */
	omitJsonrpcHeader?: boolean;
	defaultTimeoutMs?: number;
}

export type JsonRpcRequestHandler = (method: string, params: unknown, id: JsonRpcId) => Promise<unknown>;
export type JsonRpcNotificationHandler = (method: string, params: unknown) => void;
export type JsonRpcCloseHandler = (reason: {
	code: number | null;
	signal: NodeJS.Signals | null;
	error?: Error;
}) => void;

interface PendingRequest {
	method: string;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
}

const MAX_STDERR_LINES = 64;
const MAX_STDERR_LINE_BYTES = 64 * 1024;
const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function spawnExternalCommand(
	command: string,
	args: readonly string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; detached?: boolean },
): ChildProcessWithoutNullStreams {
	const env = scrubExternalAgentEnv(options.env);
	// Windows `detached` opens a separate console and breaks stdio pipes through `.cmd` shims.
	const detached = options.detached && process.platform !== "win32";
	if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command)) {
		const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
		const commandLine = [quote(command), ...args.map(quote)].join(" ");
		return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${commandLine}"`], {
			cwd: options.cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			windowsVerbatimArguments: true,
		});
	}
	return spawn(command, [...args], {
		cwd: options.cwd,
		env,
		detached,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
}

/**
 * Bidirectional newline-delimited JSON-RPC transport over child process stdio.
 * Tolerates both strict JSON-RPC 2.0 (`"jsonrpc": "2.0"`) and Codex wire payloads without that field.
 */
export class JsonRpcStdioTransport {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly omitJsonrpcHeader: boolean;
	private readonly defaultTimeoutMs: number;
	private readonly pending = new Map<JsonRpcId, PendingRequest>();
	private readonly requestHandlers = new Set<JsonRpcRequestHandler>();
	private readonly notificationHandlers = new Set<JsonRpcNotificationHandler>();
	private readonly closeHandlers = new Set<JsonRpcCloseHandler>();
	private readonly stderrLines: string[] = [];
	private nextId = 1;
	private stdoutBuffer = "";
	private stderrBuffer = "";
	private readonly cgroupLease?: LinuxCgroupLease;
	private readonly detached: boolean;
	private disposed = false;
	private closed = false;
	private killTimer?: ReturnType<typeof setTimeout>;

	constructor(options: JsonRpcTransportOptions) {
		this.omitJsonrpcHeader = options.omitJsonrpcHeader ?? false;
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		this.detached = process.platform !== "win32";
		this.cgroupLease = tryCreateLinuxCgroupLease();
		const env = scrubExternalAgentEnv(process.env, options.env);
		this.child = spawnExternalCommand(options.command, options.args, {
			cwd: options.cwd,
			env,
			detached: this.detached,
		});
		attachPidToLinuxCgroup(this.cgroupLease, this.child.pid);
		this.child.stdout.setEncoding("utf8");
		this.child.stderr.setEncoding("utf8");
		this.child.stdin.on("error", () => {
			// Broken pipe errors are surfaced via pending request rejection / child close.
		});
		this.child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
		this.child.stdout.on("end", () => this.flushStdout());
		this.child.stderr.on("data", (chunk: string) => this.handleStderr(chunk));
		this.child.on("error", (error: Error) => this.handleProcessClose(null, null, error));
		this.child.on("close", (code: number | null, signal: NodeJS.Signals | null) =>
			this.handleProcessClose(code, signal),
		);
	}

	get isClosed(): boolean {
		return this.closed || this.disposed;
	}

	get pid(): number | undefined {
		return this.child.pid;
	}

	getStderrTail(): string {
		const extra = this.stderrBuffer.trim();
		const lines = extra ? [...this.stderrLines, extra] : this.stderrLines;
		return sanitizeAcpStderrExcerpt(lines.slice(-24).join("\n").trim());
	}

	onRequest(handler: JsonRpcRequestHandler): () => void {
		this.requestHandlers.add(handler);
		return () => {
			this.requestHandlers.delete(handler);
		};
	}

	onNotification(handler: JsonRpcNotificationHandler): () => void {
		this.notificationHandlers.add(handler);
		return () => {
			this.notificationHandlers.delete(handler);
		};
	}

	onClose(handler: JsonRpcCloseHandler): () => void {
		this.closeHandlers.add(handler);
		return () => {
			this.closeHandlers.delete(handler);
		};
	}

	request<TResult = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<TResult> {
		if (this.closed || this.disposed) {
			return Promise.reject(new Error(`Cannot send JSON-RPC request "${method}": process is closed`));
		}
		const id = this.nextId++;
		const payload: Record<string, unknown> = this.omitJsonrpcHeader
			? { id, method, ...(params !== undefined ? { params } : {}) }
			: { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
		const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
		return new Promise<TResult>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					if (!this.pending.has(id)) return;
					this.pending.delete(id);
					reject(new Error(`JSON-RPC request "${method}" timed out after ${timeoutMs}ms`));
				}, timeoutMs);
				timer.unref();
			}
			this.pending.set(id, {
				method,
				resolve: (value) => resolve(value as TResult),
				reject,
				timer,
			});
			try {
				this.writeLine(payload);
			} catch (error) {
				this.pending.delete(id);
				if (timer) clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	notify(method: string, params?: unknown): void {
		if (this.closed || this.disposed) return;
		const payload: Record<string, unknown> = this.omitJsonrpcHeader
			? { method, ...(params !== undefined ? { params } : {}) }
			: { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) };
		try {
			this.writeLine(payload);
		} catch {
			// Ignore write failures if child stdin closed concurrently.
		}
	}

	private respondResult(id: JsonRpcId, result: unknown): void {
		if (this.closed || this.disposed) return;
		const payload: Record<string, unknown> = this.omitJsonrpcHeader
			? { id, result: result ?? null }
			: { jsonrpc: "2.0", id, result: result ?? null };
		try {
			this.writeLine(payload);
		} catch {
			// Ignore write failures if child closed while handling an incoming request.
		}
	}

	private respondError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
		if (this.closed || this.disposed) return;
		const errorObj: JsonRpcErrorObject = data === undefined ? { code, message } : { code, message, data };
		const payload: Record<string, unknown> = this.omitJsonrpcHeader
			? { id, error: errorObj }
			: { jsonrpc: "2.0", id, error: errorObj };
		try {
			this.writeLine(payload);
		} catch {
			// Ignore write failures if child closed while handling an incoming request.
		}
	}

	private writeLine(payload: Record<string, unknown>): void {
		const stdin: Writable = this.child.stdin;
		if (!stdin.writable) {
			throw new Error("Child process stdin is not writable");
		}
		stdin.write(`${JSON.stringify(payload)}\n`);
	}

	private handleStdout(chunk: string): void {
		if (this.closed || this.disposed) return;
		this.stdoutBuffer += chunk;
		for (;;) {
			const newline = this.stdoutBuffer.indexOf("\n");
			if (newline === -1) {
				if (Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_STDOUT_LINE_BYTES) {
					this.stdoutBuffer = "";
					const err = new Error(
						`External agent stdout message exceeded maximum size (${MAX_STDOUT_LINE_BYTES} bytes)`,
					);
					this.handleProcessClose(null, null, err);
					this.dispose();
				}
				break;
			}
			const segment = this.stdoutBuffer.slice(0, newline);
			this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
			if (Buffer.byteLength(segment, "utf8") > MAX_STDOUT_LINE_BYTES) {
				this.stdoutBuffer = "";
				const err = new Error(
					`External agent stdout message exceeded maximum size (${MAX_STDOUT_LINE_BYTES} bytes)`,
				);
				this.handleProcessClose(null, null, err);
				this.dispose();
				return;
			}
			const rawLine = segment.replace(/\r$/, "").trim();
			if (!rawLine) continue;
			this.parseAndDispatchLine(rawLine);
			if (this.closed || this.disposed) return;
		}
	}

	private flushStdout(): void {
		const remaining = this.stdoutBuffer.replace(/\r$/, "").trim();
		this.stdoutBuffer = "";
		if (!remaining) return;
		this.parseAndDispatchLine(remaining);
	}

	private parseAndDispatchLine(rawLine: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawLine);
		} catch {
			return;
		}
		this.dispatchMessage(parsed);
	}

	private truncateStderrLine(line: string): string {
		if (Buffer.byteLength(line, "utf8") <= MAX_STDERR_LINE_BYTES) return line;
		const buf = Buffer.from(line, "utf8");
		let end = MAX_STDERR_LINE_BYTES;
		while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
		return `${buf.subarray(0, end).toString("utf8")}… [truncated]`;
	}

	private handleStderr(chunk: string): void {
		this.stderrBuffer += chunk;
		for (;;) {
			const newline = this.stderrBuffer.indexOf("\n");
			if (newline === -1) {
				if (Buffer.byteLength(this.stderrBuffer, "utf8") > MAX_STDERR_LINE_BYTES) {
					this.stderrBuffer = this.truncateStderrLine(this.stderrBuffer);
				}
				break;
			}
			const line = this.truncateStderrLine(this.stderrBuffer.slice(0, newline).replace(/\r$/, "").trimEnd());
			this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
			if (!line) continue;
			this.stderrLines.push(line);
			if (this.stderrLines.length > MAX_STDERR_LINES) {
				this.stderrLines.splice(0, this.stderrLines.length - MAX_STDERR_LINES);
			}
		}
	}

	private dispatchMessage(message: unknown): void {
		if (!isRecord(message)) return;
		const id = message.id;
		const hasId = typeof id === "string" || typeof id === "number";
		const method = typeof message.method === "string" ? message.method : undefined;

		if (hasId && !method) {
			const entry = this.pending.get(id);
			if (!entry) return;
			this.pending.delete(id);
			if (entry.timer) clearTimeout(entry.timer);
			if ("error" in message && isRecord(message.error)) {
				const code = typeof message.error.code === "number" ? message.error.code : -32603;
				const errMsg = typeof message.error.message === "string" ? message.error.message : "JSON-RPC error";
				entry.reject(new JsonRpcResponseError(code, errMsg, message.error.data));
				return;
			}
			entry.resolve(message.result);
			return;
		}

		if (hasId && method) {
			void this.dispatchIncomingRequest(id, method, message.params);
			return;
		}

		if (method) {
			for (const handler of this.notificationHandlers) {
				try {
					handler(method, message.params);
				} catch {
					// Isolate listener exceptions from message loop.
				}
			}
		}
	}

	private async dispatchIncomingRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
		if (this.requestHandlers.size === 0) {
			this.respondError(id, -32601, `Method not handled: ${method}`);
			return;
		}
		for (const handler of this.requestHandlers) {
			try {
				const result = await handler(method, params, id);
				this.respondResult(id, result);
				return;
			} catch (error) {
				if (error instanceof JsonRpcResponseError) {
					this.respondError(id, error.code, error.message, error.data);
					return;
				}
				const message = error instanceof Error ? error.message : String(error);
				this.respondError(id, -32000, message);
				return;
			}
		}
	}

	private handleProcessClose(code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
		if (this.closed) return;
		this.closed = true;
		if (this.killTimer) {
			clearTimeout(this.killTimer);
			this.killTimer = undefined;
		}
		this.cgroupLease?.cleanup();
		const tail = this.getStderrTail();
		const detail = error
			? error.message
			: signal
				? `exited via signal ${signal}`
				: `exited with code ${code ?? "unknown"}`;
		const fullMessage = tail ? `External agent process ${detail}: ${tail}` : `External agent process ${detail}`;
		for (const [id, entry] of this.pending) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(new Error(`${fullMessage} (during "${entry.method}")`));
			this.pending.delete(id);
		}
		for (const handler of this.closeHandlers) {
			try {
				handler({ code, signal, error });
			} catch {
				// Ignore close handler exceptions.
			}
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const [id, entry] of this.pending) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(new Error(`External agent transport disposed (during "${entry.method}")`));
			this.pending.delete(id);
		}
		if (!this.closed) {
			try {
				this.child.stdin.end();
			} catch {
				// Ignore stdin close error.
			}
			this.killTimer = terminateProcessTree(this.child, {
				graceMs: 1500,
				detached: this.detached,
				cgroupLease: this.cgroupLease,
			});
		}
	}
}
