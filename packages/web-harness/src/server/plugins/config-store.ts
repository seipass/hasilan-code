import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SAFE_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export class PluginConfigValidationError extends Error {
	readonly statusCode = 400;
}

export interface PluginConfigHandler {
	validate?: (
		next: Record<string, unknown>,
		existing: Record<string, unknown> | undefined,
	) => Record<string, unknown> | Promise<Record<string, unknown>>;
	transformGet?: (
		stored: Record<string, unknown> | undefined,
	) => Record<string, unknown> | Promise<Record<string, unknown>>;
	onChange?: (next: Record<string, unknown>, previous: Record<string, unknown> | undefined) => void | Promise<void>;
}

export interface PluginConfigStore {
	preload(): Promise<void>;
	getSync<T = Record<string, unknown>>(pluginId: string): T | undefined;
	get<T = Record<string, unknown>>(pluginId: string): Promise<T | undefined>;
	getTransformed(pluginId: string): Promise<Record<string, unknown>>;
	set(pluginId: string, value: Record<string, unknown>): Promise<Record<string, unknown>>;
	patch(pluginId: string, partial: Record<string, unknown>): Promise<Record<string, unknown>>;
	delete(pluginId: string): Promise<boolean>;
	registerHandler(pluginId: string, handler: PluginConfigHandler): () => void;
}

export function createPluginConfigStore(agentDir: string): PluginConfigStore {
	const dir = join(agentDir, "plugin-configs");
	const queues = new Map<string, Promise<unknown>>();
	const cache = new Map<string, Record<string, unknown>>();
	const handlers = new Map<string, PluginConfigHandler>();

	function resolvePath(pluginId: string): string {
		if (!SAFE_PLUGIN_ID.test(pluginId)) {
			throw new PluginConfigValidationError(`Invalid plugin ID for config store: ${pluginId}`);
		}
		return join(dir, `${pluginId}.json`);
	}

	function serialize<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
		const prev = queues.get(pluginId) ?? Promise.resolve();
		const next = prev.then(fn, fn);
		const settled = next.then(
			() => undefined,
			() => undefined,
		);
		queues.set(pluginId, settled);
		return next;
	}

	async function readRaw(pluginId: string): Promise<Record<string, unknown> | undefined> {
		const path = resolvePath(pluginId);
		try {
			const raw = await readFile(path, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
			const record = parsed as Record<string, unknown>;
			cache.set(pluginId, record);
			return record;
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
				cache.delete(pluginId);
				return undefined;
			}
			throw error;
		}
	}

	async function writeRaw(pluginId: string, value: Record<string, unknown>): Promise<Record<string, unknown>> {
		const path = resolvePath(pluginId);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
			await rename(temp, path);
		} finally {
			await rm(temp, { force: true });
		}
		cache.set(pluginId, value);
		return value;
	}

	async function applyTransform(
		pluginId: string,
		stored: Record<string, unknown> | undefined,
	): Promise<Record<string, unknown>> {
		const handler = handlers.get(pluginId);
		if (handler?.transformGet) {
			return await handler.transformGet(stored ? structuredClone(stored) : undefined);
		}
		return stored ? structuredClone(stored) : {};
	}

	return {
		async preload(): Promise<void> {
			let entries: string[];
			try {
				entries = await readdir(dir);
			} catch (error) {
				if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
				throw error;
			}
			await Promise.all(
				entries
					.filter((name) => name.endsWith(".json"))
					.map(async (name) => {
						const pluginId = name.slice(0, -".json".length);
						if (!SAFE_PLUGIN_ID.test(pluginId)) return;
						try {
							await readRaw(pluginId);
						} catch {
							// Ignore malformed files during bulk preload; explicit reads report errors.
						}
					}),
			);
		},
		getSync<T = Record<string, unknown>>(pluginId: string): T | undefined {
			const cached = cache.get(pluginId);
			return cached ? (structuredClone(cached) as T) : undefined;
		},
		async get<T = Record<string, unknown>>(pluginId: string): Promise<T | undefined> {
			const stored = await readRaw(pluginId);
			return stored ? (structuredClone(stored) as T) : undefined;
		},
		async getTransformed(pluginId: string): Promise<Record<string, unknown>> {
			const stored = await readRaw(pluginId);
			return await applyTransform(pluginId, stored);
		},
		set(pluginId: string, value: Record<string, unknown>) {
			return serialize(pluginId, async () => {
				const existing = await readRaw(pluginId);
				const handler = handlers.get(pluginId);
				const validated = handler?.validate ? await handler.validate({ ...value }, existing) : { ...value };
				const written = await writeRaw(pluginId, validated);
				await handler?.onChange?.(structuredClone(written), existing ? structuredClone(existing) : undefined);
				return await applyTransform(pluginId, written);
			});
		},
		patch(pluginId: string, partial: Record<string, unknown>) {
			return serialize(pluginId, async () => {
				const existing = await readRaw(pluginId);
				const merged = { ...(existing ?? {}), ...partial };
				const handler = handlers.get(pluginId);
				const validated = handler?.validate ? await handler.validate(merged, existing) : merged;
				const written = await writeRaw(pluginId, validated);
				await handler?.onChange?.(structuredClone(written), existing ? structuredClone(existing) : undefined);
				return await applyTransform(pluginId, written);
			});
		},
		delete(pluginId: string) {
			return serialize(pluginId, async () => {
				const existing = await readRaw(pluginId);
				const path = resolvePath(pluginId);
				let deleted = false;
				try {
					await rm(path);
					deleted = true;
				} catch (error) {
					if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") deleted = false;
					else throw error;
				}
				cache.delete(pluginId);
				if (deleted) {
					const handler = handlers.get(pluginId);
					await handler?.onChange?.({}, existing ? structuredClone(existing) : undefined);
				}
				return deleted;
			});
		},
		registerHandler(pluginId: string, handler: PluginConfigHandler): () => void {
			if (!SAFE_PLUGIN_ID.test(pluginId)) {
				throw new PluginConfigValidationError(`Invalid plugin ID for config handler: ${pluginId}`);
			}
			handlers.set(pluginId, handler);
			return () => {
				if (handlers.get(pluginId) === handler) handlers.delete(pluginId);
			};
		},
	};
}
