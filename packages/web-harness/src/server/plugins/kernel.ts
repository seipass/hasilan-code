import type { IncomingMessage, ServerResponse } from "node:http";
import type { Provider } from "@hasilan-code/pi-ai";
import type { WebSocket } from "ws";
import type { PluginManifestMeta, ThemePlugin } from "../../shared/plugin-profile.ts";
import type { PluginConfigHandler, PluginConfigStore } from "./config-store.ts";
import type { ServerHarnessModeContribution } from "./harness-mode.ts";
import type { ScopedPluginSecrets } from "./secret-store.ts";
import type { AgentLifecycleHooks, PiExtensionFactory, RuntimeContextFactory, ToolFactory } from "./session.ts";
import type { SessionStorage } from "./session-storage.ts";

export type PluginApi = (
	request: IncomingMessage,
	response: ServerResponse,
	url: URL,
	parts: readonly string[],
) => boolean | Promise<boolean>;

export type PluginWebSocketHandler = (socket: WebSocket, request: IncomingMessage) => void;

export interface ServiceKey<T> {
	readonly id: string;
	readonly __phantom?: T;
}

export function createServiceKey<T>(id: string): ServiceKey<T> {
	return { id };
}

export interface EffectScope {
	readonly disposed: boolean;
	onDispose(cleanup: () => void | Promise<void>): () => void;
	dispose(): Promise<void>;
}

export function createEffectScope(onError?: (error: unknown) => void): EffectScope {
	const cleanups: (() => void | Promise<void>)[] = [];
	let disposed = false;
	return {
		get disposed() {
			return disposed;
		},
		onDispose(cleanup) {
			if (disposed) {
				try {
					const result = cleanup();
					if (result && typeof result.then === "function") {
						void result.catch((error: unknown) => onError?.(error));
					}
				} catch (error) {
					onError?.(error);
				}
				return () => {};
			}
			cleanups.push(cleanup);
			return () => {
				const index = cleanups.indexOf(cleanup);
				if (index !== -1) cleanups.splice(index, 1);
			};
		},
		async dispose() {
			if (disposed) return;
			disposed = true;
			const pending = cleanups.splice(0).reverse();
			for (const cleanup of pending) {
				try {
					await cleanup();
				} catch (error) {
					onError?.(error);
				}
			}
		},
	};
}

interface ServiceEntry {
	readonly ownerId: string;
	readonly value: unknown;
}

interface ServiceListener {
	readonly ownerId: string;
	readonly listener: (value: unknown) => (() => void) | undefined;
	cleanup?: () => void;
}

export interface PluginServiceRegistry {
	provide<T>(key: ServiceKey<T> | string, value: T, ownerId?: string): () => void;
	get<T>(key: ServiceKey<T> | string): T | undefined;
	require<T>(key: ServiceKey<T> | string): T;
	has(key: ServiceKey<unknown> | string): boolean;
	delete(key: ServiceKey<unknown> | string, expectedOwnerId?: string): boolean;
	onAvailable<T>(
		key: ServiceKey<T> | string,
		listener: (value: T) => (() => void) | undefined,
		ownerId?: string,
	): () => void;
	removeOwnedBy(ownerId: string): void;
}

function keyId(key: ServiceKey<unknown> | string): string {
	return typeof key === "string" ? key : key.id;
}

export function createPluginServiceRegistry(onError?: (message: string) => void): PluginServiceRegistry {
	const store = new Map<string, ServiceEntry>();
	const listeners = new Map<string, Set<ServiceListener>>();

	function invokeListener(entry: ServiceListener, value: unknown): void {
		try {
			entry.cleanup?.();
			entry.cleanup = undefined;
			const result = entry.listener(value);
			if (typeof result === "function") entry.cleanup = result;
		} catch (error) {
			onError?.(
				`Service listener for ${entry.ownerId} failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	function releaseListenersFor(id: string): void {
		const group = listeners.get(id);
		if (!group) return;
		for (const entry of group) {
			try {
				entry.cleanup?.();
			} catch (error) {
				onError?.(
					`Service listener cleanup for ${entry.ownerId} failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			entry.cleanup = undefined;
		}
	}

	return {
		provide<T>(key: ServiceKey<T> | string, value: T, ownerId = "host") {
			const id = keyId(key);
			store.set(id, { ownerId, value });
			const group = listeners.get(id);
			if (group) {
				for (const entry of [...group]) invokeListener(entry, value);
			}
			return () => {
				const current = store.get(id);
				if (current && current.ownerId === ownerId && current.value === value) {
					store.delete(id);
					releaseListenersFor(id);
				}
			};
		},
		get<T>(key: ServiceKey<T> | string): T | undefined {
			return store.get(keyId(key))?.value as T | undefined;
		},
		require<T>(key: ServiceKey<T> | string): T {
			const id = keyId(key);
			const entry = store.get(id);
			if (!entry) throw new Error(`Required service is unavailable: ${id}`);
			return entry.value as T;
		},
		has(key: ServiceKey<unknown> | string): boolean {
			return store.has(keyId(key));
		},
		delete(key: ServiceKey<unknown> | string, expectedOwnerId?: string): boolean {
			const id = keyId(key);
			const current = store.get(id);
			if (!current) return false;
			if (expectedOwnerId !== undefined && current.ownerId !== expectedOwnerId) return false;
			store.delete(id);
			releaseListenersFor(id);
			return true;
		},
		onAvailable<T>(
			key: ServiceKey<T> | string,
			listener: (value: T) => (() => void) | undefined,
			ownerId = "host",
		): () => void {
			const id = keyId(key);
			const entry: ServiceListener = {
				ownerId,
				listener: listener as (value: unknown) => (() => void) | undefined,
			};
			let group = listeners.get(id);
			if (!group) {
				group = new Set();
				listeners.set(id, group);
			}
			group.add(entry);
			const existing = store.get(id);
			if (existing) invokeListener(entry, existing.value);
			return () => {
				group?.delete(entry);
				if (group && group.size === 0) listeners.delete(id);
				try {
					entry.cleanup?.();
				} catch (error) {
					onError?.(
						`Service listener cleanup for ${ownerId} failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				entry.cleanup = undefined;
			};
		},
		removeOwnedBy(ownerId: string): void {
			for (const [id, entry] of [...store]) {
				if (entry.ownerId === ownerId) {
					store.delete(id);
					releaseListenersFor(id);
				}
			}
			for (const [id, group] of [...listeners]) {
				for (const entry of [...group]) {
					if (entry.ownerId === ownerId) {
						group.delete(entry);
						try {
							entry.cleanup?.();
						} catch (error) {
							onError?.(
								`Service listener cleanup for ${ownerId} failed: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
						entry.cleanup = undefined;
					}
				}
				if (group.size === 0) listeners.delete(id);
			}
		},
	};
}

export interface ScopedPluginConfig {
	getSync<T = Record<string, unknown>>(): T | undefined;
	get<T = Record<string, unknown>>(): Promise<T | undefined>;
	set(value: Record<string, unknown>): Promise<Record<string, unknown>>;
	patch(partial: Record<string, unknown>): Promise<Record<string, unknown>>;
	delete(): Promise<boolean>;
}

export function scopePluginConfig(store: PluginConfigStore, pluginId: string): ScopedPluginConfig {
	return {
		getSync: <T = Record<string, unknown>>() => store.getSync<T>(pluginId),
		get: <T = Record<string, unknown>>() => store.get<T>(pluginId),
		set: (value) => store.set(pluginId, value),
		patch: (partial) => store.patch(pluginId, partial),
		delete: () => store.delete(pluginId),
	};
}

export interface PanelDeclaration {
	readonly title: string;
	readonly script: string;
	readonly scope?: "application";
}

export interface PluginContext {
	readonly pluginId: string;
	readonly agentDir: string;
	readonly scope: EffectScope;
	readonly config: ScopedPluginConfig;
	readonly secrets: ScopedPluginSecrets;
	provideService<T>(key: ServiceKey<T> | string, value: T): () => void;
	getService<T>(key: ServiceKey<T> | string): T | undefined;
	requireService<T>(key: ServiceKey<T> | string): T;
	onServiceAvailable<T>(key: ServiceKey<T> | string, listener: (value: T) => (() => void) | undefined): () => void;
	registerTools(factory: ToolFactory): () => void;
	registerPiExtension(factory: PiExtensionFactory): () => void;
	registerContext(factory: RuntimeContextFactory): () => void;
	registerHooks(hooks: AgentLifecycleHooks): () => void;
	registerApi(handler: PluginApi): () => void;
	registerWebSocket(matcher: (url: URL) => PluginWebSocketHandler | undefined): () => void;
	registerProviders(providers: readonly Provider[]): () => void;
	registerSessionStorage(storage: SessionStorage): Promise<() => void>;
	registerTheme(theme: ThemePlugin): () => void;
	registerPanel(panel: PanelDeclaration): () => void;
	registerClientModule(script: string): () => void;
	registerActivityReporter(id: string, count: () => number): () => void;
	registerConfigHandler(handler: PluginConfigHandler): () => void;
	registerHarnessMode(mode: ServerHarnessModeContribution): () => void;
	onSessionClose(handler: (sessionId: string) => void | Promise<void>): () => void;
}

export interface ServerPlugin {
	readonly apiVersion: 2;
	readonly meta?: PluginManifestMeta;
	readonly requires?: readonly string[];
	readonly hotReloadable?: boolean;
	readonly clientFeature?: boolean;
	readonly locked?: true;
	readonly bundledApplication?: true;
	readonly bundledModelProviders?: true;
	activate(ctx: PluginContext): void | Promise<void>;
}

export interface BuiltinPluginSpec {
	readonly id: string;
	readonly meta?: PluginManifestMeta;
	readonly requires?: readonly string[];
	readonly hotReloadable?: boolean;
	readonly clientFeature?: boolean;
	readonly locked?: true;
	readonly bundledApplication?: true;
	readonly bundledModelProviders?: true;
	readonly load: () => ServerPlugin | Promise<ServerPlugin>;
}

export function defineServerPlugin(plugin: ServerPlugin): ServerPlugin {
	return plugin;
}

export function defineBuiltinPlugin(spec: BuiltinPluginSpec): BuiltinPluginSpec {
	return spec;
}
