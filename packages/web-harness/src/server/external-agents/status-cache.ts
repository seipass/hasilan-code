import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface CachedProviderModel {
	readonly slug: string;
	readonly name?: string;
	readonly isCustom?: boolean;
}

export interface ProviderStatusSnapshot {
	readonly instanceId: string;
	readonly driver: string;
	readonly enabled: boolean;
	readonly installed: boolean;
	readonly version?: string;
	readonly status: "ready" | "unconfigured" | "error" | "unknown";
	readonly checkedAt?: string;
	readonly message?: string;
	readonly models: readonly CachedProviderModel[];
	readonly slashCommands?: readonly string[];
}

export function isCachedProviderCorrelated(cached: ProviderStatusSnapshot, fallback: ProviderStatusSnapshot): boolean {
	return cached.instanceId === fallback.instanceId && cached.driver === fallback.driver;
}

function mergeProviderModels(
	fallbackModels: readonly CachedProviderModel[],
	cachedModels: readonly CachedProviderModel[],
): CachedProviderModel[] {
	const fallbackSlugs = new Set(fallbackModels.map((m) => m.slug));
	// Never resurrect removed user custom models from a stale cache file.
	return [...fallbackModels, ...cachedModels.filter((m) => !m.isCustom && !fallbackSlugs.has(m.slug))];
}

export function hydrateCachedProvider(
	cached: ProviderStatusSnapshot | undefined,
	fallback: ProviderStatusSnapshot,
): ProviderStatusSnapshot {
	if (!cached || !isCachedProviderCorrelated(cached, fallback)) {
		return fallback;
	}
	if (!fallback.enabled || cached.enabled !== fallback.enabled) {
		return fallback;
	}
	return {
		...fallback,
		models: mergeProviderModels(fallback.models, cached.models),
		installed: cached.installed,
		version: cached.version,
		status: cached.status,
		checkedAt: cached.checkedAt,
		slashCommands: cached.slashCommands ?? fallback.slashCommands,
		...(cached.message ? { message: cached.message } : {}),
	};
}

export class ProviderStatusCacheStore {
	private readonly dir: string;

	constructor(agentDir: string) {
		this.dir = join(agentDir, "web-harness", "provider-status-cache");
	}

	private filePath(instanceId: string): string {
		const safe = instanceId.replace(/[^a-zA-Z0-9._-]/g, "_");
		return join(this.dir, `${safe}.json`);
	}

	async read(instanceId: string): Promise<ProviderStatusSnapshot | undefined> {
		try {
			const raw = await readFile(this.filePath(instanceId), "utf8");
			const parsed = JSON.parse(raw) as Partial<ProviderStatusSnapshot>;
			if (
				parsed &&
				typeof parsed.instanceId === "string" &&
				typeof parsed.driver === "string" &&
				Array.isArray(parsed.models)
			) {
				return parsed as ProviderStatusSnapshot;
			}
		} catch {
			// Missing or invalid cache is ignored.
		}
		return undefined;
	}

	async write(snapshot: ProviderStatusSnapshot): Promise<void> {
		const target = this.filePath(snapshot.instanceId);
		await mkdir(dirname(target), { recursive: true });
		const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
		await writeFile(tmp, JSON.stringify(snapshot, null, 2), { encoding: "utf8", mode: 0o600 });
		try {
			await rename(tmp, target);
		} catch (error) {
			await rm(tmp, { force: true }).catch(() => {});
			throw error;
		}
	}
}
