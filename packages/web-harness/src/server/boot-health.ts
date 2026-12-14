import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const CRASH_LOOP_THRESHOLD = 3;
export const STABLE_BOOT_MS = 10_000;

const SNAPSHOT_FILES = ["plugins.json", "settings.json", "models.json"] as const;

export interface BootHealthState {
	consecutiveCrashes: number;
	inFlightStartedAt?: string;
	lastCrashAt?: string;
	lastHealthyAt?: string;
}

export interface LastKnownGoodMeta {
	savedAt: string;
	files: string[];
}

export interface BootStartCheck {
	crashLoopDetected: boolean;
	consecutiveCrashes: number;
	reason?: string;
}

function bootHealthPath(agentDir: string): string {
	return join(agentDir, "web-harness", "boot-health.json");
}

export function lastKnownGoodDir(agentDir: string): string {
	return join(agentDir, "web-harness", "last-known-good");
}

async function writeAtomic(targetPath: string, content: string): Promise<void> {
	const temp = `${targetPath}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, content, { flag: "wx", mode: 0o600 });
		await rename(temp, targetPath);
	} finally {
		await rm(temp, { force: true });
	}
}

export async function readBootHealth(agentDir: string): Promise<BootHealthState> {
	const path = bootHealthPath(agentDir);
	try {
		const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
		if (!parsed || typeof parsed !== "object") return { consecutiveCrashes: 0 };
		const rec = parsed as Record<string, unknown>;
		const crashes =
			typeof rec.consecutiveCrashes === "number" &&
			Number.isSafeInteger(rec.consecutiveCrashes) &&
			rec.consecutiveCrashes >= 0
				? rec.consecutiveCrashes
				: 0;
		return {
			consecutiveCrashes: crashes,
			...(typeof rec.inFlightStartedAt === "string" ? { inFlightStartedAt: rec.inFlightStartedAt } : {}),
			...(typeof rec.lastCrashAt === "string" ? { lastCrashAt: rec.lastCrashAt } : {}),
			...(typeof rec.lastHealthyAt === "string" ? { lastHealthyAt: rec.lastHealthyAt } : {}),
		};
	} catch {
		return { consecutiveCrashes: 0 };
	}
}

async function writeBootHealth(agentDir: string, state: BootHealthState): Promise<void> {
	await mkdir(join(agentDir, "web-harness"), { recursive: true, mode: 0o700 });
	await writeAtomic(bootHealthPath(agentDir), `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * Records the start of a normal boot attempt.
 * If a previous boot left `inFlightStartedAt` uncleared (abrupt crash before 10s stability
 * or clean shutdown), increments `consecutiveCrashes` and triggers Recovery Mode at threshold.
 */
export async function recordBootStart(agentDir: string): Promise<BootStartCheck> {
	const now = new Date().toISOString();
	const current = await readBootHealth(agentDir);
	let consecutiveCrashes = current.consecutiveCrashes;
	let lastCrashAt = current.lastCrashAt;

	if (current.inFlightStartedAt) {
		consecutiveCrashes += 1;
		lastCrashAt = now;
	}

	if (consecutiveCrashes >= CRASH_LOOP_THRESHOLD) {
		await writeBootHealth(agentDir, {
			consecutiveCrashes,
			...(lastCrashAt ? { lastCrashAt } : {}),
			...(current.lastHealthyAt ? { lastHealthyAt: current.lastHealthyAt } : {}),
		});
		return {
			crashLoopDetected: true,
			consecutiveCrashes,
			reason: `起動直後の異常終了が ${consecutiveCrashes} 回連続で発生したため、クラッシュループ防止のためリカバリーモードを自動起動しました。`,
		};
	}

	await writeBootHealth(agentDir, {
		consecutiveCrashes,
		inFlightStartedAt: now,
		...(lastCrashAt ? { lastCrashAt } : {}),
		...(current.lastHealthyAt ? { lastHealthyAt: current.lastHealthyAt } : {}),
	});
	return { crashLoopDetected: false, consecutiveCrashes };
}

/** Called on clean shutdown so normal short-lived runs never count as crashes. */
export async function markBootCleanShutdown(agentDir: string): Promise<void> {
	const current = await readBootHealth(agentDir);
	if (!current.inFlightStartedAt) return;
	await writeBootHealth(agentDir, {
		consecutiveCrashes: current.consecutiveCrashes,
		...(current.lastCrashAt ? { lastCrashAt: current.lastCrashAt } : {}),
		...(current.lastHealthyAt ? { lastHealthyAt: current.lastHealthyAt } : {}),
	});
}

/** Resets the crash-loop counter (called on healthy boot or after a recovery action). */
export async function resetBootCrashCounter(agentDir: string): Promise<void> {
	const current = await readBootHealth(agentDir);
	await writeBootHealth(agentDir, {
		consecutiveCrashes: 0,
		...(current.lastHealthyAt ? { lastHealthyAt: current.lastHealthyAt } : {}),
	});
}

/** Saves a Last Known Good snapshot of core config files after stable startup. */
export async function saveLastKnownGoodSnapshot(agentDir: string): Promise<LastKnownGoodMeta> {
	const dir = lastKnownGoodDir(agentDir);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const savedFiles: string[] = [];
	for (const name of SNAPSHOT_FILES) {
		const source = join(agentDir, name);
		const dest = join(dir, name);
		if (existsSync(source)) {
			try {
				// Only snapshot valid JSON objects so we never overwrite a good snapshot with corrupt data.
				const parsed: unknown = JSON.parse(await readFile(source, "utf8"));
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					await copyFile(source, dest);
					savedFiles.push(name);
				}
			} catch {
				// Skip corrupt file.
			}
		} else {
			await rm(dest, { force: true });
		}
	}
	const meta: LastKnownGoodMeta = { savedAt: new Date().toISOString(), files: savedFiles };
	await writeAtomic(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
	return meta;
}

export async function readLastKnownGoodMeta(agentDir: string): Promise<LastKnownGoodMeta | undefined> {
	const metaPath = join(lastKnownGoodDir(agentDir), "meta.json");
	if (!existsSync(metaPath)) return undefined;
	try {
		const parsed: unknown = JSON.parse(await readFile(metaPath, "utf8"));
		if (!parsed || typeof parsed !== "object") return undefined;
		const rec = parsed as Record<string, unknown>;
		if (typeof rec.savedAt !== "string" || !Array.isArray(rec.files)) return undefined;
		return {
			savedAt: rec.savedAt,
			files: rec.files.filter((item): item is string => typeof item === "string"),
		};
	} catch {
		return undefined;
	}
}

/** Marks the current boot as healthy and captures a Last Known Good config snapshot. */
export async function markBootHealthy(agentDir: string): Promise<void> {
	const now = new Date().toISOString();
	await writeBootHealth(agentDir, {
		consecutiveCrashes: 0,
		lastHealthyAt: now,
	});
	await saveLastKnownGoodSnapshot(agentDir);
}
