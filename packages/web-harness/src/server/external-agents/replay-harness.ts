import {
	type JsonRpcCloseHandler,
	type JsonRpcId,
	type JsonRpcNotificationHandler,
	type JsonRpcRequestHandler,
	JsonRpcResponseError,
} from "./jsonrpc-stdio.ts";

export type ReplayStep =
	| {
			readonly kind: "expect_outbound";
			readonly method: string;
			readonly matchParams?: (params: unknown) => boolean;
			readonly result?: unknown;
			readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
	  }
	| {
			readonly kind: "emit_inbound_notification";
			readonly method: string;
			readonly params?: unknown;
	  }
	| {
			readonly kind: "emit_inbound_request";
			readonly id: JsonRpcId;
			readonly method: string;
			readonly params?: unknown;
			readonly assertResponse?: (response: { readonly result?: unknown; readonly error?: unknown }) => void;
	  }
	| {
			readonly kind: "runtime_exit";
			readonly code: number | null;
			readonly signal?: NodeJS.Signals | null;
			readonly error?: Error;
	  };

export interface RecordedOutboundMessage {
	readonly kind: "request" | "notification";
	readonly method: string;
	readonly params?: unknown;
}

/**
 * Deterministic JSON-RPC wire-frame replay transport for testing ACP and Codex App Server
 * state machines without spawning real CLI binaries.
 */
export class JsonRpcReplayTransport {
	private readonly steps: ReplayStep[];
	private readonly requestHandlers = new Set<JsonRpcRequestHandler>();
	private readonly notificationHandlers = new Set<JsonRpcNotificationHandler>();
	private readonly closeHandlers = new Set<JsonRpcCloseHandler>();
	readonly outbound: RecordedOutboundMessage[] = [];
	private cursor = 0;
	private closed = false;

	constructor(steps: readonly ReplayStep[]) {
		this.steps = [...steps];
	}

	get isClosed(): boolean {
		return this.closed;
	}

	get remainingSteps(): number {
		return Math.max(0, this.steps.length - this.cursor);
	}

	onRequest(handler: JsonRpcRequestHandler): () => void {
		this.requestHandlers.add(handler);
		return () => this.requestHandlers.delete(handler);
	}

	onNotification(handler: JsonRpcNotificationHandler): () => void {
		this.notificationHandlers.add(handler);
		return () => this.notificationHandlers.delete(handler);
	}

	onClose(handler: JsonRpcCloseHandler): () => void {
		this.closeHandlers.add(handler);
		return () => this.closeHandlers.delete(handler);
	}

	getStderrTail(): string {
		return "";
	}

	async request<T = unknown>(method: string, params?: unknown): Promise<T> {
		if (this.closed) throw new Error(`Replay transport closed before "${method}"`);
		this.outbound.push({ kind: "request", method, params });
		const step = this.steps[this.cursor];
		if (!step || step.kind !== "expect_outbound") {
			throw new Error(
				`Unexpected outbound request "${method}" at step ${this.cursor} (expected ${step?.kind ?? "end-of-transcript"})`,
			);
		}
		if (step.method !== method) {
			throw new Error(`Outbound method mismatch at step ${this.cursor}: expected "${step.method}", got "${method}"`);
		}
		if (step.matchParams && !step.matchParams(params)) {
			throw new Error(`Outbound params mismatch for "${method}" at step ${this.cursor}`);
		}
		this.cursor += 1;
		queueMicrotask(() => {
			void this.drainInboundSteps();
		});
		if (step.error) {
			throw new JsonRpcResponseError(step.error.code, step.error.message, step.error.data);
		}
		return step.result as T;
	}

	notify(method: string, params?: unknown): void {
		if (this.closed) return;
		this.outbound.push({ kind: "notification", method, params });
		const step = this.steps[this.cursor];
		if (step && step.kind === "expect_outbound" && step.method === method) {
			if (step.matchParams && !step.matchParams(params)) {
				throw new Error(`Outbound notification params mismatch for "${method}" at step ${this.cursor}`);
			}
			this.cursor += 1;
			queueMicrotask(() => {
				void this.drainInboundSteps();
			});
		}
	}

	async drainInboundSteps(): Promise<void> {
		while (!this.closed && this.cursor < this.steps.length) {
			const step = this.steps[this.cursor]!;
			if (step.kind === "expect_outbound") break;
			this.cursor += 1;
			if (step.kind === "emit_inbound_notification") {
				for (const handler of this.notificationHandlers) {
					handler(step.method, step.params);
				}
			} else if (step.kind === "emit_inbound_request") {
				let response: { result?: unknown; error?: unknown } = {};
				const handler = [...this.requestHandlers][0];
				if (!handler) {
					response = { error: { code: -32601, message: `Unhandled: ${step.method}` } };
				} else {
					try {
						response = { result: await handler(step.method, step.params, step.id) };
					} catch (error) {
						response = { error };
					}
				}
				step.assertResponse?.(response);
			} else if (step.kind === "runtime_exit") {
				this.closed = true;
				for (const handler of this.closeHandlers) {
					handler({ code: step.code, signal: step.signal ?? null, error: step.error });
				}
			}
		}
	}

	dispose(): void {
		this.closed = true;
	}
}
