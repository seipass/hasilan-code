import type { AgentSessionEvent, SessionManager } from "@hasilan-code/pi-coding-agent";
import { isSessionSurface, type SessionSurface, SURFACE_CUSTOM_TYPE, type SurfaceAction } from "../shared/surfaces.ts";
import { HarnessError } from "./session-registry.ts";

export interface SurfaceManagerHooks {
	getManager: (sessionId: string) => SessionManager | undefined;
	getRunId: (sessionId: string) => string | undefined;
	onChanged: (sessionId: string) => void;
}

export interface SurfaceActionContext<S extends SessionSurface = SessionSurface> {
	readonly sessionId: string;
	readonly surface: S;
	readonly action: SurfaceAction;
	readonly store: SurfaceManager;
}

export interface SurfaceHandler<S extends SessionSurface = SessionSurface> {
	readonly onRestore?: (surface: S) => S;
	readonly handleAction?: (ctx: SurfaceActionContext<S>) => SessionSurface | Promise<SessionSurface>;
	readonly onExecutionEvent?: (sessionId: string, event: AgentSessionEvent, store: SurfaceManager) => void;
	readonly onAbort?: (sessionId: string, surface: S, store: SurfaceManager) => void;
}

interface PendingDecision {
	resolve: (value: unknown) => void;
	cancel: (reason?: string) => void;
}

function handlerKeyForSurface(surface: SessionSurface): string {
	return surface.kind === "plugin_custom" ? `${surface.pluginId}:${surface.surfaceType}` : surface.kind;
}

/**
 * Generic session surface store: persists surfaces to JSONL, manages decision waiters,
 * and dispatches restore / action / execution events to plugin-registered handlers.
 */
export class SurfaceManager {
	private readonly hooks: SurfaceManagerHooks;
	private readonly sessions = new Map<string, Map<string, SessionSurface>>();
	private readonly handlers = new Map<string, SurfaceHandler>();
	private readonly waiters = new Map<string, PendingDecision>();

	constructor(hooks: SurfaceManagerHooks) {
		this.hooks = hooks;
	}

	registerHandler<S extends SessionSurface>(kindOrKey: string, handler: SurfaceHandler<S>): () => void {
		const typed = handler as unknown as SurfaceHandler;
		this.handlers.set(kindOrKey, typed);
		return () => {
			if (this.handlers.get(kindOrKey) === typed) this.handlers.delete(kindOrKey);
		};
	}

	private resolveHandler(surface: SessionSurface): SurfaceHandler | undefined {
		const primary = this.handlers.get(handlerKeyForSurface(surface));
		if (primary) return primary;
		if (surface.kind === "plugin_custom") {
			return this.handlers.get(surface.surfaceType) ?? this.handlers.get(surface.kind);
		}
		return undefined;
	}

	getRunId(sessionId: string): string | undefined {
		return this.hooks.getRunId(sessionId);
	}

	restore(sessionId: string, manager: SessionManager): void {
		const map = new Map<string, SessionSurface>();
		for (const entry of manager.getEntries()) {
			if (entry.type === "custom" && entry.customType === SURFACE_CUSTOM_TYPE && isSessionSurface(entry.data)) {
				let copy = structuredClone(entry.data);
				const handler = this.resolveHandler(copy);
				if (handler?.onRestore) copy = handler.onRestore(copy);
				else if (copy.kind === "external_approval" && copy.status === "pending") {
					copy.status = "cancelled";
				}
				map.set(copy.surfaceId, copy);
			}
		}
		if (map.size > 0) this.sessions.set(sessionId, map);
	}

	list(sessionId: string): SessionSurface[] {
		const map = this.sessions.get(sessionId);
		return map ? [...map.values()].map((surface) => structuredClone(surface)) : [];
	}

	listRaw(sessionId: string): readonly SessionSurface[] {
		const map = this.sessions.get(sessionId);
		return map ? [...map.values()] : [];
	}

	get(sessionId: string, surfaceId: string): SessionSurface | undefined {
		return this.sessions.get(sessionId)?.get(surfaceId);
	}

	upsert<S extends SessionSurface>(sessionId: string, surface: S, persist: boolean): S {
		let map = this.sessions.get(sessionId);
		if (!map) {
			map = new Map();
			this.sessions.set(sessionId, map);
		}
		surface.updatedAt = new Date().toISOString();
		map.set(surface.surfaceId, surface);
		if (persist) {
			const manager = this.hooks.getManager(sessionId);
			manager?.appendCustomEntry(SURFACE_CUSTOM_TYPE, structuredClone(surface));
		}
		this.hooks.onChanged(sessionId);
		return structuredClone(surface);
	}

	waitForDecision<T>(
		sessionId: string,
		surfaceId: string,
		options: { signal?: AbortSignal; onCancel: (reason?: string) => T },
	): Promise<T> {
		const key = `${sessionId}:${surfaceId}`;
		return new Promise<T>((resolve) => {
			let settled = false;
			const finish = (value: T) => {
				if (settled) return;
				settled = true;
				this.waiters.delete(key);
				options.signal?.removeEventListener("abort", onAbort);
				resolve(value);
			};
			const cancel = (reason?: string) => {
				if (settled) return;
				finish(options.onCancel(reason));
			};
			const onAbort = () => cancel("Aborted");
			if (options.signal?.aborted) {
				onAbort();
				return;
			}
			options.signal?.addEventListener("abort", onAbort, { once: true });
			this.waiters.set(key, {
				resolve: (value) => finish(value as T),
				cancel,
			});
		});
	}

	resolveDecision<T>(sessionId: string, surfaceId: string, value: T): boolean {
		const key = `${sessionId}:${surfaceId}`;
		const waiter = this.waiters.get(key);
		if (!waiter) return false;
		waiter.resolve(value);
		return true;
	}

	hasPendingDecision(sessionId: string, surfaceId: string): boolean {
		return this.waiters.has(`${sessionId}:${surfaceId}`);
	}

	cancelDecision(sessionId: string, surfaceId: string, reason?: string): boolean {
		const key = `${sessionId}:${surfaceId}`;
		const waiter = this.waiters.get(key);
		if (!waiter) return false;
		waiter.cancel(reason);
		return true;
	}

	handleAction(sessionId: string, surfaceId: string, action: SurfaceAction): SessionSurface {
		const existing = this.sessions.get(sessionId)?.get(surfaceId);
		if (!existing) throw new HarnessError("対象のカードが見つかりません。", 404);
		const handler = this.resolveHandler(existing);
		if (!handler?.handleAction) throw new HarnessError("この操作には対応していません。", 400);
		const result = handler.handleAction({ sessionId, surface: existing, action, store: this });
		if (result && typeof (result as Promise<SessionSurface>).then === "function") {
			throw new HarnessError("この操作は非同期実行が必要です。", 500);
		}
		return result as SessionSurface;
	}

	async handleActionAsync(sessionId: string, surfaceId: string, action: SurfaceAction): Promise<SessionSurface> {
		const existing = this.sessions.get(sessionId)?.get(surfaceId);
		if (!existing) throw new HarnessError("対象のカードが見つかりません。", 404);
		const handler = this.resolveHandler(existing);
		if (!handler?.handleAction) throw new HarnessError("この操作には対応していません。", 400);
		return await handler.handleAction({ sessionId, surface: existing, action, store: this });
	}

	onExecutionEvent(sessionId: string, event: AgentSessionEvent): void {
		for (const handler of this.handlers.values()) {
			handler.onExecutionEvent?.(sessionId, event, this);
		}
		if (event.type === "agent_settled") {
			this.settlePendingOnAbort(sessionId);
		}
	}

	settlePendingOnAbort(sessionId: string): void {
		const map = this.sessions.get(sessionId);
		if (!map) return;
		for (const surface of [...map.values()]) {
			const handler = this.resolveHandler(surface);
			handler?.onAbort?.(sessionId, surface, this);
			this.cancelDecision(sessionId, surface.surfaceId, "Execution stopped");
		}
	}

	closeSession(sessionId: string): void {
		this.settlePendingOnAbort(sessionId);
		this.sessions.delete(sessionId);
	}

	close(): void {
		for (const sessionId of [...this.sessions.keys()]) this.closeSession(sessionId);
	}
}
