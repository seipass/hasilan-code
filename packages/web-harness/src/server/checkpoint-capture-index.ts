import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const INDEX_DIR_NAME = "hasilan-checkpoint-indexes";
const IDLE_PRUNE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_INDEXES = 32;

export class StaleCaptureIndexError extends Error {
	constructor(message = "Checkpoint capture index is stale; rebuild without scratch index.") {
		super(message);
		this.name = "StaleCaptureIndexError";
	}
}

export interface CaptureWorktreeOptions {
	readonly excludePaths?: readonly string[];
}

interface CaptureIndexMeta {
	readonly scope: string;
	readonly cwd: string;
	readonly tree: string;
	readonly fingerprint: string;
	readonly updatedAt: number;
}

function cleanGitEnv(indexFile?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX", "LC_ALL"]) {
		delete env[key];
	}
	env.LC_MESSAGES = "C";
	env.LANGUAGE = "C";
	if (indexFile) env.GIT_INDEX_FILE = indexFile;
	return env;
}

function scopeHash(scope: string): string {
	return createHash("sha256").update(scope).digest("hex").slice(0, 12);
}

export function checkpointIndexRoot(gitCommonDir: string): string {
	return join(gitCommonDir, INDEX_DIR_NAME);
}

async function computeGitFingerprint(cwd: string, excludePaths?: readonly string[]): Promise<string> {
	const targets = [join(cwd, ".gitignore"), join(cwd, ".gitattributes")];
	const parts: string[] = [];
	for (const file of targets) {
		try {
			const info = await stat(file);
			parts.push(`${file}:${info.size}:${Math.trunc(info.mtimeMs)}`);
		} catch {
			parts.push(`${file}:missing`);
		}
	}
	if (excludePaths && excludePaths.length > 0) {
		parts.push(`exclude:${[...excludePaths].sort().join("\0")}`);
	}
	return createHash("sha256").update(parts.join("|")).digest("hex");
}

async function resolveGitCommonDir(cwd: string): Promise<string> {
	const { stdout } = await execFileAsync("git", ["rev-parse", "--git-common-dir"], {
		cwd,
		env: cleanGitEnv(),
		timeout: 5000,
	});
	const raw = stdout.trim();
	return raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw) ? raw : join(cwd, raw);
}

export async function pruneCheckpointCaptureIndexes(gitCommonDir: string): Promise<void> {
	const root = checkpointIndexRoot(gitCommonDir);
	let entries: string[] = [];
	try {
		entries = await readdir(root);
	} catch {
		return;
	}
	const now = Date.now();
	const active: Array<{ dir: string; updatedAt: number }> = [];
	for (const entry of entries) {
		const dir = join(root, entry);
		try {
			const metaRaw = await readFile(join(dir, "meta.json"), "utf8");
			const meta = JSON.parse(metaRaw) as Partial<CaptureIndexMeta>;
			const updatedAt = typeof meta.updatedAt === "number" ? meta.updatedAt : 0;
			if (now - updatedAt > IDLE_PRUNE_MS) {
				await rm(dir, { recursive: true, force: true });
			} else {
				active.push({ dir, updatedAt });
			}
		} catch {
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	}
	if (active.length > MAX_INDEXES) {
		active.sort((a, b) => a.updatedAt - b.updatedAt);
		for (const victim of active.slice(0, active.length - MAX_INDEXES)) {
			await rm(victim.dir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

/**
 * Captures a Git tree hash for `cwd` using a persistent per-scope scratch index stored inside
 * `.git/hasilan-checkpoint-indexes` so `git add` reuses stat caches instead of rehashing all files.
 */
export async function captureWorktreeTreeWithScratchIndex(
	cwd: string,
	scope: string,
	options?: CaptureWorktreeOptions,
): Promise<{ tree: string; reusedIndex: boolean }> {
	const gitCommonDir = await resolveGitCommonDir(cwd);
	const root = checkpointIndexRoot(gitCommonDir);
	const scopeDir = join(root, `${scopeHash(scope)}-${scopeHash(cwd)}`);
	const indexFile = join(scopeDir, "index");
	const metaFile = join(scopeDir, "meta.json");
	await mkdir(scopeDir, { recursive: true });

	const excludePaths = options?.excludePaths?.filter((entry) => entry.length > 0) ?? [];
	const fingerprint = await computeGitFingerprint(cwd, excludePaths);
	let reusedIndex = false;
	try {
		const meta = JSON.parse(await readFile(metaFile, "utf8")) as Partial<CaptureIndexMeta>;
		if (meta.fingerprint === fingerprint && meta.cwd === cwd && meta.scope === scope) {
			await stat(indexFile);
			reusedIndex = true;
		} else {
			await rm(indexFile, { force: true });
		}
	} catch {
		await rm(indexFile, { force: true }).catch(() => {});
	}

	const env = cleanGitEnv(indexFile);
	const addArgs =
		excludePaths.length > 0
			? [
					"-c",
					"core.fsmonitor=false",
					"-c",
					"core.autocrlf=false",
					"add",
					"-A",
					"--",
					".",
					...excludePaths.map((entry) => `:(exclude,top,literal)${entry}`),
				]
			: ["-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", "add", "-A"];
	await execFileAsync("git", addArgs, { cwd, env, timeout: 30_000 });
	const { stdout } = await execFileAsync("git", ["-c", "core.fsmonitor=false", "write-tree"], {
		cwd,
		env,
		timeout: 10_000,
	});
	const tree = stdout.trim();
	const meta: CaptureIndexMeta = {
		scope,
		cwd,
		tree,
		fingerprint,
		updatedAt: Date.now(),
	};
	await writeFile(metaFile, JSON.stringify(meta, null, 2), "utf8");
	void pruneCheckpointCaptureIndexes(gitCommonDir);
	return { tree, reusedIndex };
}
