/**
 * Output files: files pi writes so the model can use output it was not shown in full, such as the
 * full text of truncated tool output, binary MCP resources, and images shown by codemode scripts.
 * Every output file is created here, so where they are stored can change in one place. Today they
 * go to the OS temp directory.
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, type Dirent, type WriteStream } from "node:fs";
import { readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Output can carry private data, so only the user may read the files. */
const OUTPUT_FILE_MODE = 0o600;

/** Output files older than this are housekeeping garbage: the model has long since moved on. */
const OUTPUT_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** How many output files we keep at most, even when they are all fresh. */
const OUTPUT_FILE_MAX_COUNT = 200;
/** Sweep at most once per process unless this much time has passed. */
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
/** Matches the names `createOutputFilePath` produces, so foreign temp files are never touched. */
const OUTPUT_FILE_NAME = /^pi-[a-z0-9-]+-[0-9a-f]{16}\.[a-z0-9]+$/;

let lastSweepAt = 0;
let sweepInFlight: Promise<void> | undefined;

/**
 * Delete stale output files from the temp directory so truncated tool output cannot fill the disk.
 * Best effort: never throws and never removes files that do not look like output files.
 */
export async function pruneOutputFiles(now = Date.now()): Promise<void> {
	if (sweepInFlight) return sweepInFlight;
	const dir = tmpdir();
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	sweepInFlight = (async () => {
		try {
			const candidates: { path: string; mtimeMs: number }[] = [];
			for (const entry of entries) {
				if (!entry.isFile() || !OUTPUT_FILE_NAME.test(entry.name)) continue;
				const path = join(dir, entry.name);
				try {
					const info = await stat(path);
					if (now - info.mtimeMs > OUTPUT_FILE_MAX_AGE_MS) await rm(path, { force: true });
					else candidates.push({ path, mtimeMs: info.mtimeMs });
				} catch {
					// Raced with another process; nothing to do.
				}
			}
			if (candidates.length > OUTPUT_FILE_MAX_COUNT) {
				candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
				for (const stale of candidates.slice(0, candidates.length - OUTPUT_FILE_MAX_COUNT)) {
					await rm(stale.path, { force: true }).catch(() => undefined);
				}
			}
		} finally {
			sweepInFlight = undefined;
		}
	})();
	return sweepInFlight;
}

function maybeSweepOutputFiles(): void {
	const now = Date.now();
	if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
	lastSweepAt = now;
	void pruneOutputFiles(now).catch(() => undefined);
}

/** A new, unused path: `<dir>/<prefix>-<random hex><extension>`. `extension` includes the dot. */
function createOutputFilePath(prefix: string, extension: string): string {
	maybeSweepOutputFiles();
	return join(tmpdir(), `${prefix}-${randomBytes(8).toString("hex")}${extension}`);
}

/** Write `data` to a new output file and return its path. */
export async function writeOutputFile(prefix: string, extension: string, data: string | Uint8Array): Promise<string> {
	const path = createOutputFilePath(prefix, extension);
	// `wx` never follows a link someone else placed at the path.
	await writeFile(path, data, { mode: OUTPUT_FILE_MODE, flag: "wx" });
	return path;
}

/** Where streamed output ended up: a complete file, or why it could not be saved. */
export type OutputFileResult = { kind: "saved"; path: string } | { kind: "failed"; error: string };

/**
 * An output file written while output streams in. Open and write failures (full disk, quota, unwritable
 * temp dir) never throw: they arrive later as stream events, and an unhandled one would crash the
 * process. The first failure drops the file instead, and `close()` reports why.
 */
export interface OutputFileStream {
	/** `saved` while writing has not failed; the file is complete only once `close()` resolves. */
	readonly result: OutputFileResult;
	write(data: string | Uint8Array): void;
	/** Flush and close the file. Never rejects. */
	close(): Promise<OutputFileResult>;
}

/** Open a new output file for streamed output. */
export function createOutputFileStream(prefix: string, extension: string): OutputFileStream {
	const path = createOutputFilePath(prefix, extension);
	const stream: WriteStream = createWriteStream(path, { mode: OUTPUT_FILE_MODE, flags: "wx" });
	let result: OutputFileResult = { kind: "saved", path };
	let opened = false;
	let removed: Promise<void> | undefined;
	stream.once("open", () => {
		opened = true;
	});
	stream.on("error", (cause) => {
		if (result.kind === "saved") result = { kind: "failed", error: cause.message };
		// A partial file would pass for the full output. A failed open (`wx` found a file) leaves
		// the path alone: whatever is there is not ours.
		if (opened) removed ??= rm(path, { force: true }).catch(() => {});
	});
	// `close`, not `finish`: closing the descriptor can still fail (delayed ENOSPC or EDQUOT on quota,
	// NFS or FUSE file systems), and that error comes after `finish`. It always comes before `close`.
	const closed = new Promise<void>((resolve) => stream.once("close", resolve));
	return {
		get result() {
			return result;
		},
		write(data) {
			// Not after a failure, and not after `close()`: a write after `end()` would fail the file.
			if (result.kind === "saved" && stream.writable) stream.write(data);
		},
		async close() {
			// A stream destroyed by an error is already closing; `end()` would do nothing.
			if (!stream.destroyed) stream.end();
			await closed;
			await removed;
			return result;
		},
	};
}
