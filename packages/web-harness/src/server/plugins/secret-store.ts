import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SAFE_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/** Host-only secret store for plugin credentials; never serialize values into HTTP, WS, or logs. */
export interface PluginSecretStore {
	get(pluginId: string, key: string): Promise<string | undefined>;
	has(pluginId: string, key: string): Promise<boolean>;
	keys(pluginId: string): Promise<string[]>;
	set(pluginId: string, key: string, value: string): Promise<void>;
	delete(pluginId: string, key: string): Promise<boolean>;
	deleteAll(pluginId: string): Promise<boolean>;
}

export interface ScopedPluginSecrets {
	get(key: string): Promise<string | undefined>;
	has(key: string): Promise<boolean>;
	keys(): Promise<string[]>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<boolean>;
}

export function createPluginSecretStore(agentDir: string): PluginSecretStore {
	const dir = join(agentDir, "plugin-secrets");
	const queues = new Map<string, Promise<unknown>>();

	function resolvePath(pluginId: string): string {
		if (!SAFE_PLUGIN_ID.test(pluginId)) {
			throw new Error(`Invalid plugin ID for secret store: ${pluginId}`);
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

	async function readMap(pluginId: string): Promise<Record<string, string>> {
		const path = resolvePath(pluginId);
		try {
			const raw = await readFile(path, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
			const result: Record<string, string> = {};
			for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
				if (typeof v === "string") result[k] = v;
			}
			return result;
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return {};
			throw error;
		}
	}

	async function writeMap(pluginId: string, values: Record<string, string>): Promise<void> {
		const path = resolvePath(pluginId);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		if (process.platform !== "win32") await chmod(dir, 0o700).catch(() => undefined);
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temp, `${JSON.stringify(values, null, 2)}\n`, { flag: "wx", mode: 0o600 });
			await rename(temp, path);
			if (process.platform !== "win32") await chmod(path, 0o600).catch(() => undefined);
		} finally {
			await rm(temp, { force: true });
		}
	}

	return {
		async get(pluginId, key) {
			return (await readMap(pluginId))[key];
		},
		async has(pluginId, key) {
			return typeof (await readMap(pluginId))[key] === "string";
		},
		async keys(pluginId) {
			return Object.keys(await readMap(pluginId));
		},
		set(pluginId, key, value) {
			return serialize(pluginId, async () => {
				const map = await readMap(pluginId);
				map[key] = value;
				await writeMap(pluginId, map);
			});
		},
		delete(pluginId, key) {
			return serialize(pluginId, async () => {
				const map = await readMap(pluginId);
				if (!(key in map)) return false;
				delete map[key];
				await writeMap(pluginId, map);
				return true;
			});
		},
		deleteAll(pluginId) {
			return serialize(pluginId, async () => {
				const path = resolvePath(pluginId);
				try {
					await rm(path);
					return true;
				} catch (error) {
					if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
					throw error;
				}
			});
		},
	};
}

export function scopePluginSecrets(store: PluginSecretStore, pluginId: string): ScopedPluginSecrets {
	return {
		get: (key) => store.get(pluginId, key),
		has: (key) => store.has(pluginId, key),
		keys: () => store.keys(pluginId),
		set: (key, value) => store.set(pluginId, key, value),
		delete: (key) => store.delete(pluginId, key),
	};
}
