import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SAFE_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export interface PluginConfigStore {
	get<T = Record<string, unknown>>(pluginId: string): Promise<T | undefined>;
	set(pluginId: string, value: Record<string, unknown>): Promise<Record<string, unknown>>;
	patch(pluginId: string, partial: Record<string, unknown>): Promise<Record<string, unknown>>;
	delete(pluginId: string): Promise<boolean>;
}

export function createPluginConfigStore(agentDir: string): PluginConfigStore {
	const dir = join(agentDir, "plugin-configs");
	const queues = new Map<string, Promise<unknown>>();

	function resolvePath(pluginId: string): string {
		if (!SAFE_PLUGIN_ID.test(pluginId)) {
			throw new Error(`Invalid plugin ID for config store: ${pluginId}`);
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
			return parsed as Record<string, unknown>;
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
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
		return value;
	}

	return {
		async get<T = Record<string, unknown>>(pluginId: string): Promise<T | undefined> {
			return (await readRaw(pluginId)) as T | undefined;
		},
		set(pluginId: string, value: Record<string, unknown>) {
			return serialize(pluginId, () => writeRaw(pluginId, { ...value }));
		},
		patch(pluginId: string, partial: Record<string, unknown>) {
			return serialize(pluginId, async () => {
				const existing = (await readRaw(pluginId)) ?? {};
				return writeRaw(pluginId, { ...existing, ...partial });
			});
		},
		delete(pluginId: string) {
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
