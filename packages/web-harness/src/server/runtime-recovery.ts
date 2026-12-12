import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface RuntimeRecoverySummary {
	readonly scannedFiles: number;
	readonly reconciledSurfaces: number;
	readonly errors: number;
}

/**
 * Reconciles stale pending approval surfaces or orphaned active runtime markers left on disk
 * after an abrupt host crash or SIGKILL, so clients never see unanswerable pending prompts.
 */
export async function reconcileOrphanedRuntimeState(agentDir: string): Promise<RuntimeRecoverySummary> {
	let scannedFiles = 0;
	let reconciledSurfaces = 0;
	let errors = 0;
	const surfaceDir = join(agentDir, "web-harness", "surfaces");

	let entries: string[] = [];
	try {
		entries = await readdir(surfaceDir);
	} catch {
		return { scannedFiles: 0, reconciledSurfaces: 0, errors: 0 };
	}

	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		const filePath = join(surfaceDir, entry);
		scannedFiles += 1;
		try {
			const raw = await readFile(filePath, "utf8");
			const parsed = JSON.parse(raw) as unknown;
			if (!parsed || typeof parsed !== "object") continue;
			const rec = parsed as Record<string, unknown>;
			if (rec.status === "pending" && rec.ephemeral === true) {
				rec.status = "cancelled";
				rec.resolvedReason = "Host restarted before approval was answered.";
				rec.resolvedAt = new Date().toISOString();
				await writeFile(filePath, JSON.stringify(rec, null, 2), "utf8");
				reconciledSurfaces += 1;
			}
		} catch {
			errors += 1;
		}
	}

	return { scannedFiles, reconciledSurfaces, errors };
}
