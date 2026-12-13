import { useCallback, useMemo, useState } from "react";

export interface PluginOverlayStack {
	readonly activeIds: readonly string[];
	readonly isOpen: (id: string) => boolean;
	readonly open: (id: string) => void;
	readonly close: (id: string) => void;
	readonly toggle: (id: string) => void;
	readonly closeTop: () => boolean;
}

export interface ClientEventBus {
	readonly on: <T = unknown>(event: string, listener: (payload: T) => void) => () => void;
	readonly emit: <T = unknown>(event: string, payload?: T) => void;
}

export function createClientEventBus(): ClientEventBus {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	return {
		on<T = unknown>(event: string, listener: (payload: T) => void): () => void {
			let set = listeners.get(event);
			if (!set) {
				set = new Set();
				listeners.set(event, set);
			}
			const wrapped = listener as (payload: unknown) => void;
			set.add(wrapped);
			return () => {
				const current = listeners.get(event);
				if (!current) return;
				current.delete(wrapped);
				if (current.size === 0) listeners.delete(event);
			};
		},
		emit<T = unknown>(event: string, payload?: T): void {
			const set = listeners.get(event);
			if (!set) return;
			for (const listener of [...set]) {
				try {
					listener(payload);
				} catch (error) {
					console.error(`[client-event-bus] listener error for "${event}":`, error);
				}
			}
		},
	};
}

export const clientEventBus: ClientEventBus = createClientEventBus();

export interface PluginHostState {
	readonly overlays: PluginOverlayStack;
	readonly events: ClientEventBus;
}

export function usePluginHostState(): PluginHostState {
	const [stack, setStack] = useState<readonly string[]>([]);

	const isOpen = useCallback((id: string) => stack.includes(id), [stack]);
	const open = useCallback((id: string) => {
		setStack((previous) =>
			previous.includes(id) ? [...previous.filter((entry) => entry !== id), id] : [...previous, id],
		);
	}, []);
	const close = useCallback((id: string) => {
		setStack((previous) => (previous.includes(id) ? previous.filter((entry) => entry !== id) : previous));
	}, []);
	const toggle = useCallback((id: string) => {
		setStack((previous) => (previous.includes(id) ? previous.filter((entry) => entry !== id) : [...previous, id]));
	}, []);
	const closeTop = useCallback(() => {
		let closed = false;
		setStack((previous) => {
			if (previous.length === 0) return previous;
			closed = true;
			return previous.slice(0, -1);
		});
		return closed;
	}, []);

	const overlays = useMemo<PluginOverlayStack>(
		() => ({ activeIds: stack, isOpen, open, close, toggle, closeTop }),
		[stack, isOpen, open, close, toggle, closeTop],
	);

	return useMemo<PluginHostState>(() => ({ overlays, events: clientEventBus }), [overlays]);
}
