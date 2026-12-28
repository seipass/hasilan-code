import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	rm,
	rmdir,
	stat,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { captureWorktreeTreeWithScratchIndex } from "./checkpoint-capture-index.ts";

const execute = promisify(execFile);
const previewLimit = 120_000;
const worktreeUuidPattern = /^[a-f0-9-]{36}$/;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const batchConcurrency = 8;
const dependencyContainerDirs = ["packages", "apps"] as const;
const rootVenvDirs = [".venv", "venv"] as const;
const maxDependencyScanDepth = 3;
const refPrefix = "refs/hasilan/agent-worktrees";

export interface AgentWorktree {
	id: string;
	baseline: string;
	status: "active" | "adopted" | "discarded";
	branch?: string;
}

export interface AgentWorktreeSummary {
	changed: boolean;
	changedFiles: string[];
	shortStat: string;
	baseline: string;
}

export class WorktreeMergeConflictError extends Error {
	readonly conflictFiles: readonly string[];

	constructor(conflictFiles: readonly string[], message?: string) {
		const files = [...new Set(conflictFiles)].sort();
		super(
			message ??
				(files.length > 0
					? `Merge conflict in ${files.join(", ")}`
					: "Worktree has conflicting local changes against the updated workspace"),
		);
		this.name = "WorktreeMergeConflictError";
		this.conflictFiles = files;
	}
}

type MergeTreeOutcome =
	| { kind: "merged"; tree: string }
	| { kind: "conflict"; conflictFiles: string[] }
	| { kind: "unsupported" };

function isErrorWithCode(error: unknown, code: string | number): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

function getErrorOutput(error: unknown, field: "stdout" | "stderr"): string {
	if (!error || typeof error !== "object" || !(field in error)) return "";
	const value = (error as Record<string, unknown>)[field];
	return typeof value === "string" ? value : "";
}

function isLockContentionError(error: unknown): boolean {
	const stderr = getErrorOutput(error, "stderr");
	return stderr.includes(".lock") && (stderr.includes("File exists") || stderr.includes("Unable to create"));
}

function isMergeTreeUnsupportedError(error: unknown): boolean {
	const stderr = getErrorOutput(error, "stderr").toLowerCase();
	return (
		stderr.includes("unknown option `write-tree'") ||
		stderr.includes("unknown option: write-tree") ||
		stderr.includes("unrecognized argument: --write-tree") ||
		stderr.includes("usage: git merge-tree") ||
		stderr.includes("not a git command")
	);
}

function parseMergeTreeConflictsZ(stdout: string): string[] {
	const parts = stdout.split("\0");
	const files: string[] = [];
	// Format: <tree-oid>\0<conflict-file-1>\0<conflict-file-2>\0\0<info-messages...>
	for (let i = 1; i < parts.length; i += 1) {
		const entry = parts[i];
		if (entry === "") break;
		files.push(entry);
	}
	return [...new Set(files)].sort();
}

function isMissingPathError(error: unknown): boolean {
	return isErrorWithCode(error, "ENOENT") || isErrorWithCode(error, "ENOTDIR");
}

function symlinkType(): "junction" | "dir" {
	return process.platform === "win32" ? "junction" : "dir";
}

async function isDirectory(target: string): Promise<boolean> {
	try {
		return (await stat(target)).isDirectory();
	} catch {
		return false;
	}
}

async function pathExists(target: string): Promise<boolean> {
	try {
		await lstat(target);
		return true;
	} catch {
		return false;
	}
}

function normalizeGitPath(relPath: string): string {
	return sep === "\\" ? relPath.replaceAll("\\", "/") : relPath;
}

function isOutsideRoot(rootDir: string, targetPath: string): boolean {
	const rel = relative(rootDir, targetPath);
	return isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
}

async function isHydratedSymlink(worktreeDir: string, target: string): Promise<boolean> {
	try {
		const info = await lstat(target);
		if (!info.isSymbolicLink()) return false;
		const linkTarget = await readlink(target);
		const resolvedTarget = resolve(dirname(target), linkTarget);
		return isOutsideRoot(worktreeDir, resolvedTarget);
	} catch {
		return false;
	}
}

async function removeSymlinkIfPresent(worktreeDir: string, target: string): Promise<void> {
	if (!(await isHydratedSymlink(worktreeDir, target))) return;
	await unlink(target).catch(async (error: unknown) => {
		if (process.platform === "win32" && !isMissingPathError(error)) {
			await rmdir(target);
			return;
		}
		if (!isMissingPathError(error)) throw error;
	});
}

async function collectNodeModulesInDir(
	rootDir: string,
	currentRel: string,
	depth: number,
	results: string[],
	followOnlyRealDirs: boolean,
): Promise<void> {
	const currentAbs = join(rootDir, currentRel);
	let entries: Dirent[];
	try {
		entries = await readdir(currentAbs, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const name = entry.name;
		if (name === ".git" || name === ".venv" || name === "venv") continue;
		const relPath = join(currentRel, name);
		if (name === "node_modules") {
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				results.push(relPath);
			}
			// Never recurse inside node_modules.
			continue;
		}
		if (depth >= maxDependencyScanDepth) continue;
		if (entry.isSymbolicLink() && followOnlyRealDirs) continue;
		if (entry.isDirectory()) {
			await collectNodeModulesInDir(rootDir, relPath, depth + 1, results, followOnlyRealDirs);
		}
	}
}

export class AgentWorktrees {
	constructor(privateDirectory: string) {
		this.directory = join(privateDirectory, "web-harness", "agent-worktrees");
	}

	private readonly directory: string;

	private async git(cwd: string, args: string[], options?: { index?: string; input?: string }): Promise<string> {
		const env = { ...process.env };
		for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX", "LC_ALL"]) {
			delete env[key];
		}
		env.LC_MESSAGES = "C";
		env.LANGUAGE = "C";
		if (options?.index) env.GIT_INDEX_FILE = options.index;
		const gitArgs = [
			"-c",
			"core.fsmonitor=false",
			"-c",
			"core.autocrlf=false",
			"-c",
			`core.hooksPath=${join(this.directory, "hooks-disabled")}`,
			...args,
		];
		if (options?.input !== undefined) {
			return await new Promise<string>((resolvePromise, rejectPromise) => {
				const child = execFile(
					"git",
					gitArgs,
					{
						cwd,
						env,
						windowsHide: true,
						timeout: 120_000,
						maxBuffer: 4 * 1024 * 1024,
					},
					(error, stdout) => {
						if (error) rejectPromise(error);
						else resolvePromise(stdout);
					},
				);
				child.stdin?.end(options.input);
			});
		}
		const { stdout } = await execute("git", gitArgs, {
			cwd,
			env,
			windowsHide: true,
			timeout: 120_000,
			maxBuffer: 4 * 1024 * 1024,
		});
		return stdout;
	}

	private async canonical(target: string): Promise<string> {
		let current = resolve(target);
		const missing: string[] = [];
		while (true) {
			try {
				return join(await realpath(current), ...missing.reverse());
			} catch (error) {
				const parent = dirname(current);
				if (!isErrorWithCode(error, "ENOENT") || parent === current) {
					return resolve(target);
				}
				missing.push(basename(current));
				current = parent;
			}
		}
	}

	private async repository(cwd: string): Promise<string | undefined> {
		try {
			const top = (await this.git(cwd, ["rev-parse", "--show-toplevel"])).trimEnd();
			return top ? await this.canonical(top) : undefined;
		} catch (error) {
			if (isErrorWithCode(error, "ENOENT") || getErrorOutput(error, "stderr").includes("not a git repository")) {
				return undefined;
			}
			throw error;
		}
	}

	private async commonDir(cwd: string): Promise<string> {
		const raw = (await this.git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trimEnd();
		return await this.canonical(raw);
	}

	private checkout(worktree: AgentWorktree): string {
		if (!worktreeUuidPattern.test(worktree.id) || !oidPattern.test(worktree.baseline)) {
			throw new Error("Invalid agent worktree metadata");
		}
		return join(this.directory, worktree.id);
	}

	private async readHead(cwd: string): Promise<string> {
		return (
			await this.git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch((error: unknown) => {
				if (isErrorWithCode(error, 1)) return "";
				throw error;
			})
		).trim();
	}

	async cwd(worktree: AgentWorktree, source: string): Promise<string> {
		const canonicalSource = await this.canonical(source);
		const repository = await this.repository(canonicalSource);
		const checkout = await this.canonical(this.checkout(worktree));
		if (!repository || (await this.repository(checkout)) !== checkout)
			throw new Error("Agent worktree is unavailable");
		return join(checkout, relative(repository, canonicalSource));
	}

	private async discoverGitignoredDependencies(sourceRepo: string): Promise<string[]> {
		const candidates: string[] = [];
		if (await isDirectory(join(sourceRepo, "node_modules"))) {
			candidates.push("node_modules");
		}
		for (const venv of rootVenvDirs) {
			if (await isDirectory(join(sourceRepo, venv))) {
				candidates.push(venv);
			}
		}
		for (const container of dependencyContainerDirs) {
			if (await isDirectory(join(sourceRepo, container))) {
				await collectNodeModulesInDir(sourceRepo, container, 1, candidates, true);
			}
		}
		if (candidates.length === 0) return [];
		const normalized = candidates.map((entry) => normalizeGitPath(entry));
		try {
			const ignoredRaw = await this.git(sourceRepo, ["check-ignore", "--stdin", "-z"], {
				input: `${normalized.join("\0")}\0`,
			});
			const ignored = new Set(ignoredRaw.split("\0").filter((entry) => entry.length > 0));
			return normalized.filter((entry) => ignored.has(entry));
		} catch (error) {
			// Exit code 1 means none of the candidate paths matched .gitignore rules.
			if (isErrorWithCode(error, 1)) return [];
			return [];
		}
	}

	private async hydrateWorktreeDependencies(
		sourceRepo: string,
		worktreeDir: string,
		precomputedDeps?: readonly string[],
	): Promise<void> {
		const deps = precomputedDeps ?? (await this.discoverGitignoredDependencies(sourceRepo));
		if (deps.length === 0) return;
		const type = symlinkType();
		for (const relPath of deps) {
			const sourcePath = join(sourceRepo, relPath);
			const targetPath = join(worktreeDir, relPath);
			if (await pathExists(targetPath)) continue;
			if (!(await isDirectory(sourcePath))) continue;
			if (!(await isDirectory(dirname(targetPath)))) continue;
			try {
				await symlink(sourcePath, targetPath, type);
			} catch (error) {
				if (!isErrorWithCode(error, "EEXIST")) throw error;
			}
		}
	}

	private async findHydratedSymlinks(worktreeDir: string): Promise<string[]> {
		const candidates: string[] = ["node_modules", ...rootVenvDirs];
		for (const container of dependencyContainerDirs) {
			if (await isDirectory(join(worktreeDir, container))) {
				await collectNodeModulesInDir(worktreeDir, container, 1, candidates, true);
			}
		}
		const hydrated: string[] = [];
		for (const relPath of candidates) {
			if (await isHydratedSymlink(worktreeDir, join(worktreeDir, relPath))) {
				hydrated.push(normalizeGitPath(relPath));
			}
		}
		return hydrated;
	}

	private async removeHydratedSymlinks(worktreeDir: string): Promise<void> {
		const hydrated = await this.findHydratedSymlinks(worktreeDir);
		for (const relPath of hydrated) {
			await removeSymlinkIfPresent(worktreeDir, join(worktreeDir, relPath));
		}
	}

	private async snapshotWithTempIndex(cwd: string, excludePaths?: readonly string[]): Promise<string> {
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const scratch = await mkdtemp(join(this.directory, "snapshot-"));
		const index = join(scratch, "index");
		try {
			const head = await this.readHead(cwd);
			await this.git(cwd, ["read-tree", head || "--empty"], { index });
			const excludes = excludePaths?.filter((entry) => entry.length > 0) ?? [];
			const addArgs =
				excludes.length > 0
					? ["add", "-A", "--", ".", ...excludes.map((entry) => `:(exclude,top,literal)${entry}`)]
					: ["add", "-A", "--", "."];
			await this.git(cwd, addArgs, { index });
			return (await this.git(cwd, ["write-tree"], { index })).trim();
		} finally {
			await rm(index, { force: true });
			await rmdir(scratch).catch(() => undefined);
		}
	}

	private async snapshotTree(cwd: string, scope: string, excludePaths?: readonly string[]): Promise<string> {
		try {
			const { tree } = await captureWorktreeTreeWithScratchIndex(
				cwd,
				scope,
				excludePaths && excludePaths.length > 0 ? { excludePaths } : undefined,
			);
			return tree;
		} catch {
			return await this.snapshotWithTempIndex(cwd, excludePaths);
		}
	}

	private async snapshotWorktreeTree(checkout: string, worktreeId: string): Promise<string> {
		const excludePaths = await this.findHydratedSymlinks(checkout);
		return await this.snapshotTree(checkout, `agent-worktree:${worktreeId}`, excludePaths);
	}

	private async snapshot(cwd: string, scope: string): Promise<{ head: string; tree: string }> {
		const [head, tree] = await Promise.all([this.readHead(cwd), this.snapshotTree(cwd, scope)]);
		return { head, tree };
	}

	private async runMergeTree(
		cwd: string,
		baseTree: string,
		oursTree: string,
		theirsTree: string,
	): Promise<MergeTreeOutcome> {
		try {
			const stdout = await this.git(cwd, [
				"merge-tree",
				"--write-tree",
				"--name-only",
				"-z",
				`--merge-base=${baseTree}`,
				oursTree,
				theirsTree,
			]);
			const tree = stdout.split("\0")[0]?.trim() ?? "";
			if (!oidPattern.test(tree)) {
				return { kind: "unsupported" };
			}
			return { kind: "merged", tree };
		} catch (error) {
			if (isErrorWithCode(error, 1)) {
				const conflictFiles = parseMergeTreeConflictsZ(getErrorOutput(error, "stdout"));
				return { kind: "conflict", conflictFiles };
			}
			if (isMergeTreeUnsupportedError(error)) {
				return { kind: "unsupported" };
			}
			throw error;
		}
	}

	private async resolveUniqueBranch(
		repository: string,
		preferredBranch: string | undefined,
		id: string,
		usedBranches: Set<string>,
	): Promise<string | undefined> {
		if (!preferredBranch?.trim()) return undefined;
		const sanitized = preferredBranch
			.trim()
			.replace(/[^a-zA-Z0-9/_-]+/g, "-")
			.replace(/\/+/g, "/")
			.replace(/^-+|-+$|^\/+|\/+$/g, "")
			.slice(0, 72);
		if (!sanitized || sanitized.includes("..")) return undefined;
		const existsInRepo = async (name: string): Promise<boolean> =>
			await this.git(repository, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`])
				.then(() => true)
				.catch(() => false);
		let candidate = sanitized;
		if (usedBranches.has(candidate) || (await existsInRepo(candidate))) {
			candidate = `${sanitized}-${id.slice(0, 6)}`;
			let suffix = 1;
			while (usedBranches.has(candidate) || (await existsInRepo(candidate))) {
				candidate = `${sanitized}-${id.slice(0, 6)}-${suffix}`;
				suffix += 1;
			}
		}
		usedBranches.add(candidate);
		return candidate;
	}

	private async addWorktreeWithRetry(
		repository: string,
		checkoutPath: string,
		commit: string,
		branch?: string,
	): Promise<void> {
		const args = branch
			? ["worktree", "add", "-b", branch, "--", checkoutPath, commit]
			: ["worktree", "add", "--detach", "--", checkoutPath, commit];
		for (let attempt = 0; attempt < 4; attempt += 1) {
			try {
				await this.git(repository, args);
				return;
			} catch (error) {
				if (attempt < 3 && isLockContentionError(error)) {
					await new Promise((resolvePromise) => setTimeout(resolvePromise, 25 * (attempt + 1)));
					continue;
				}
				throw error;
			}
		}
	}

	async createBatch(
		source: string,
		count: number,
		preferredBranches?: readonly (string | undefined)[],
	): Promise<(AgentWorktree | undefined)[]> {
		if (count <= 0) return [];
		const repository = await this.repository(source);
		if (!repository) return Array.from({ length: count }, () => undefined);
		const worktreeLocation = relative(repository, await this.canonical(this.directory));
		if (!isAbsolute(worktreeLocation) && worktreeLocation !== ".." && !worktreeLocation.startsWith(`..${sep}`))
			throw new Error("Agent worktree storage must be outside the source repository");
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const { head, tree: baseline } = await this.snapshot(repository, "agent-worktree-source");
		const commit = (
			await this.git(repository, [
				"-c",
				"user.name=hCode",
				"-c",
				"user.email=worktree@hasilan.invalid",
				"commit-tree",
				baseline,
				...(head ? ["-p", head] : []),
				"-m",
				"Agent worktree baseline",
			])
		).trim();
		const deps = await this.discoverGitignoredDependencies(repository);
		const usedBranches = new Set<string>();
		const specs: AgentWorktree[] = [];
		for (let i = 0; i < count; i += 1) {
			const id = randomUUID();
			const branch = await this.resolveUniqueBranch(repository, preferredBranches?.[i], id, usedBranches);
			specs.push({ id, baseline, status: "active", ...(branch ? { branch } : {}) });
		}
		const attempted: AgentWorktree[] = [];
		const results = new Array<AgentWorktree>(specs.length);
		let nextIndex = 0;
		let firstError: unknown;
		let hasFailed = false;
		const workerCount = Math.min(Math.max(1, batchConcurrency), specs.length);
		const workers = Array.from({ length: workerCount }, async () => {
			while (!hasFailed) {
				const current = nextIndex;
				nextIndex += 1;
				if (current >= specs.length) return;
				const worktree = specs[current];
				attempted.push(worktree);
				try {
					const checkoutPath = this.checkout(worktree);
					await this.addWorktreeWithRetry(repository, checkoutPath, commit, worktree.branch);
					await this.hydrateWorktreeDependencies(repository, checkoutPath, deps);
					results[current] = worktree;
				} catch (error) {
					if (!hasFailed) {
						hasFailed = true;
						firstError = error;
					}
					return;
				}
			}
		});
		await Promise.allSettled(workers);
		if (hasFailed) {
			for (const worktree of attempted) {
				await this.remove(worktree, repository).catch(() => undefined);
				if (worktree.branch) {
					await this.git(repository, ["branch", "-D", worktree.branch]).catch(() => undefined);
				}
			}
			throw firstError;
		}
		return results;
	}

	async create(source: string, preferredBranch?: string): Promise<AgentWorktree | undefined> {
		const [worktree] = await this.createBatch(source, 1, [preferredBranch]);
		return worktree;
	}

	async summary(worktree: AgentWorktree): Promise<AgentWorktreeSummary> {
		const checkout = await this.canonical(this.checkout(worktree));
		if ((await this.repository(checkout)) !== checkout) throw new Error("Agent worktree is unavailable");
		const baseline = await this.snapshotWorktreeTree(checkout, worktree.id);
		if (baseline === worktree.baseline) {
			return { changed: false, changedFiles: [], shortStat: "", baseline };
		}
		const [namesRaw, shortStatRaw] = await Promise.all([
			this.git(checkout, [
				"diff",
				"--name-only",
				"-z",
				"--no-ext-diff",
				"--no-textconv",
				"--no-color",
				worktree.baseline,
				baseline,
			]),
			this.git(checkout, [
				"diff",
				"--shortstat",
				"--no-ext-diff",
				"--no-textconv",
				"--no-color",
				worktree.baseline,
				baseline,
			]),
		]);
		return {
			changed: true,
			changedFiles: namesRaw.split("\0").filter((entry) => entry.length > 0),
			shortStat: shortStatRaw.trim(),
			baseline,
		};
	}

	async changes(
		worktree: AgentWorktree,
		destination?: string,
	): Promise<{ diff: string; truncated: boolean; baseline: string; changed: boolean }> {
		const checkout = await this.canonical(this.checkout(worktree));
		if ((await this.repository(checkout)) !== checkout) throw new Error("Agent worktree is unavailable");
		const scratch = await mkdtemp(join(this.directory, "diff-"));
		const patch = join(scratch, "changes.patch");
		try {
			const workerTree = await this.snapshotWorktreeTree(checkout, worktree.id);
			if (workerTree === worktree.baseline) {
				return { diff: "", truncated: false, baseline: workerTree, changed: false };
			}
			if (destination) {
				const repository = await this.repository(destination);
				if (!repository) throw new Error("The receiving workspace is no longer a Git repository");
				const [repoCommon, checkoutCommon] = await Promise.all([
					this.commonDir(repository),
					this.commonDir(checkout),
				]);
				if (repoCommon !== checkoutCommon)
					throw new Error("The receiving workspace belongs to a different repository");
				const parentTree = await this.snapshotTree(repository, "agent-worktree-source");
				if (parentTree === worktree.baseline) {
					// Pin the tree before applying it so later comparisons survive Git garbage collection.
					await this.git(checkout, ["update-ref", `${refPrefix}/${worktree.id}/${workerTree}`, workerTree]);
					await this.writeDiffPatch(checkout, worktree.baseline, workerTree, patch);
					await this.applyPatchIdempotent(repository, patch);
					return { diff: "", truncated: false, baseline: workerTree, changed: true };
				}
				const merge = await this.runMergeTree(repository, worktree.baseline, parentTree, workerTree);
				if (merge.kind === "conflict") {
					throw new WorktreeMergeConflictError(merge.conflictFiles);
				}
				if (merge.kind === "merged") {
					// Pin the tree before applying it so later comparisons survive Git garbage collection.
					await this.git(checkout, ["update-ref", `${refPrefix}/${worktree.id}/${workerTree}`, workerTree]);
					if (merge.tree !== parentTree) {
						await this.writeDiffPatch(repository, parentTree, merge.tree, patch);
						await this.applyPatchIdempotent(repository, patch);
					}
					return { diff: "", truncated: false, baseline: workerTree, changed: true };
				}
				// Git < 2.38 fallback: git apply --3way with clean rollback on failure.
				const changedFiles = (
					await this.git(checkout, [
						"diff",
						"--name-only",
						"-z",
						"--no-ext-diff",
						"--no-textconv",
						"--no-color",
						worktree.baseline,
						workerTree,
					])
				)
					.split("\0")
					.filter((entry) => entry.length > 0);
				await this.writeDiffPatch(checkout, worktree.baseline, workerTree, patch);
				await this.git(checkout, ["update-ref", `${refPrefix}/${worktree.id}/${workerTree}`, workerTree]);
				await this.applyThreeWayFallback(repository, patch, changedFiles);
				return { diff: "", truncated: false, baseline: workerTree, changed: true };
			}
			await this.writeDiffPatch(checkout, worktree.baseline, workerTree, patch);
			const file = await open(patch, "r");
			try {
				const buffer = Buffer.alloc(previewLimit + 1);
				const { bytesRead } = await file.read(buffer);
				return {
					diff: buffer.toString("utf8", 0, Math.min(previewLimit, bytesRead)),
					truncated: bytesRead > previewLimit,
					baseline: workerTree,
					changed: true,
				};
			} finally {
				await file.close();
			}
		} finally {
			await rm(patch, { force: true });
			await rmdir(scratch).catch(() => undefined);
		}
	}

	private async writeDiffPatch(cwd: string, fromTree: string, toTree: string, patchPath: string): Promise<void> {
		await this.git(cwd, [
			"diff",
			"--binary",
			"--no-ext-diff",
			"--no-textconv",
			"--no-color",
			"--src-prefix=a/",
			"--dst-prefix=b/",
			`--output=${patchPath}`,
			fromTree,
			toTree,
		]);
	}

	private async applyPatchIdempotent(repository: string, patchPath: string): Promise<void> {
		try {
			await this.git(repository, ["apply", "--whitespace=nowarn", "--", patchPath]);
		} catch (error) {
			// A retry after a process interruption can find the complete patch already applied.
			try {
				await this.git(repository, ["apply", "--reverse", "--check", "--whitespace=nowarn", "--", patchPath]);
			} catch {
				throw error;
			}
		}
	}

	private async applyThreeWayFallback(
		repository: string,
		patchPath: string,
		targetFiles: readonly string[],
	): Promise<void> {
		try {
			await this.git(repository, ["apply", "--3way", "--check", "--whitespace=nowarn", "--", patchPath]);
		} catch (error) {
			const stderr = getErrorOutput(error, "stderr");
			const conflictFiles = stderr
				.split(/\r?\n/)
				.map((line) => /^error:\s+(?:patch failed:\s+)?([^:\s][^:]*?):/.exec(line.trim())?.[1]?.trim() ?? "")
				.filter(Boolean);
			throw new WorktreeMergeConflictError(conflictFiles, stderr.trim() || undefined);
		}
		// Snapshot pre-apply bytes and index entries for touched files so rollback never wipes pre-existing edits.
		const snapshots = new Map<string, { content: Buffer | undefined; stageInfo: string }>();
		for (const relPath of targetFiles) {
			const absPath = join(repository, relPath);
			const content = await readFile(absPath).catch(() => undefined);
			const stageInfo = await this.git(repository, ["ls-files", "--stage", "--", relPath]).catch(() => "");
			snapshots.set(relPath, { content, stageInfo });
		}
		try {
			await this.git(repository, ["apply", "--3way", "--whitespace=nowarn", "--", patchPath]);
		} catch (error) {
			const conflictFiles = await this.git(repository, ["diff", "--name-only", "--diff-filter=U"])
				.then((out) =>
					out
						.split(/\r?\n/)
						.map((line) => line.trim())
						.filter(Boolean),
				)
				.catch(() => []);
			for (const [relPath, snap] of snapshots) {
				await this.git(repository, ["update-index", "--force-remove", "--", relPath]).catch(() => undefined);
				if (snap.stageInfo.trim()) {
					await this.git(repository, ["update-index", "--index-info"], { input: snap.stageInfo }).catch(
						() => undefined,
					);
				}
				const absPath = join(repository, relPath);
				if (snap.content !== undefined) {
					await mkdir(dirname(absPath), { recursive: true }).catch(() => undefined);
					await writeFile(absPath, snap.content).catch(() => undefined);
				} else {
					await rm(absPath, { force: true }).catch(() => undefined);
				}
			}
			throw new WorktreeMergeConflictError(conflictFiles, getErrorOutput(error, "stderr").trim() || undefined);
		}
	}

	async sync(
		worktree: AgentWorktree,
		source: string,
		options?: { onlyIfClean?: boolean },
	): Promise<{ baseline: string; updated: boolean; hadLocalChanges: boolean }> {
		const checkout = await this.canonical(this.checkout(worktree));
		if ((await this.repository(checkout)) !== checkout) throw new Error("Agent worktree is unavailable");
		const repository = await this.repository(source);
		if (!repository) throw new Error("The source workspace is no longer a Git repository");
		const [repoCommon, checkoutCommon] = await Promise.all([this.commonDir(repository), this.commonDir(checkout)]);
		if (repoCommon !== checkoutCommon) throw new Error("The source workspace belongs to a different repository");
		const scratch = await mkdtemp(join(this.directory, "sync-"));
		const patch = join(scratch, "local.patch");
		try {
			const [{ head, tree: sourceTree }, localTree] = await Promise.all([
				this.snapshot(repository, "agent-worktree-source"),
				this.snapshotWorktreeTree(checkout, worktree.id),
			]);
			const hadLocalChanges = localTree !== worktree.baseline;
			if (sourceTree === worktree.baseline) {
				return { baseline: sourceTree, updated: false, hadLocalChanges };
			}
			if (hadLocalChanges && options?.onlyIfClean) {
				return { baseline: worktree.baseline, updated: false, hadLocalChanges: true };
			}
			const nextCommit = (
				await this.git(repository, [
					"-c",
					"user.name=hCode",
					"-c",
					"user.email=worktree@hasilan.invalid",
					"commit-tree",
					sourceTree,
					...(head ? ["-p", head] : []),
					"-m",
					"Agent worktree sync",
				])
			).trim();
			if (!hadLocalChanges) {
				await this.removeHydratedSymlinks(checkout);
				try {
					await this.git(checkout, ["reset", "--hard", nextCommit]);
					await this.git(checkout, ["clean", "-fd"]);
				} finally {
					await this.hydrateWorktreeDependencies(repository, checkout);
				}
				return { baseline: sourceTree, updated: true, hadLocalChanges: false };
			}
			const merge = await this.runMergeTree(checkout, worktree.baseline, sourceTree, localTree);
			if (merge.kind === "conflict") {
				const detail = merge.conflictFiles.length > 0 ? ` (${merge.conflictFiles.join(", ")})` : "";
				throw new WorktreeMergeConflictError(
					merge.conflictFiles,
					`Worktree has conflicting local changes against the updated workspace${detail}; inspect, adopt, or discard them before syncing`,
				);
			}
			if (merge.kind === "merged") {
				if (merge.tree !== sourceTree) {
					await this.writeDiffPatch(checkout, sourceTree, merge.tree, patch);
				}
				const backupCommit = (
					await this.git(checkout, [
						"-c",
						"user.name=hCode",
						"-c",
						"user.email=worktree@hasilan.invalid",
						"commit-tree",
						localTree,
						"-m",
						"Agent worktree pre-sync backup",
					])
				).trim();
				await this.removeHydratedSymlinks(checkout);
				try {
					await this.git(checkout, ["reset", "--hard", nextCommit]);
					await this.git(checkout, ["clean", "-fd"]);
					if (merge.tree !== sourceTree) {
						try {
							await this.git(checkout, ["apply", "--whitespace=nowarn", "--", patch]);
						} catch {
							await this.git(checkout, ["reset", "--hard", backupCommit]);
							await this.git(checkout, ["clean", "-fd"]);
							throw new WorktreeMergeConflictError(
								[],
								"Worktree has conflicting local changes against the updated workspace; inspect, adopt, or discard them before syncing",
							);
						}
					}
				} finally {
					await this.hydrateWorktreeDependencies(repository, checkout);
				}
				return { baseline: sourceTree, updated: true, hadLocalChanges: true };
			}
			// Git < 2.38 fallback: git apply --3way with backup rollback on failure.
			await this.writeDiffPatch(checkout, worktree.baseline, localTree, patch);
			const backupCommit = (
				await this.git(checkout, [
					"-c",
					"user.name=hCode",
					"-c",
					"user.email=worktree@hasilan.invalid",
					"commit-tree",
					localTree,
					"-m",
					"Agent worktree pre-sync backup",
				])
			).trim();
			await this.removeHydratedSymlinks(checkout);
			try {
				await this.git(checkout, ["reset", "--hard", nextCommit]);
				await this.git(checkout, ["clean", "-fd"]);
				try {
					await this.git(checkout, ["apply", "--3way", "--whitespace=nowarn", "--", patch]);
				} catch {
					await this.git(checkout, ["reset", "--hard", backupCommit]);
					await this.git(checkout, ["clean", "-fd"]);
					throw new WorktreeMergeConflictError(
						[],
						"Worktree has conflicting local changes against the updated workspace; inspect, adopt, or discard them before syncing",
					);
				}
			} finally {
				await this.hydrateWorktreeDependencies(repository, checkout);
			}
			return { baseline: sourceTree, updated: true, hadLocalChanges: true };
		} finally {
			await rm(patch, { force: true });
			await rmdir(scratch).catch(() => undefined);
		}
	}

	private async deleteRefsWithPrefix(gitTarget: string, prefix: string, useGitDirFlag: boolean): Promise<void> {
		const baseArgs = useGitDirFlag ? ["--git-dir", gitTarget] : [];
		let refsRaw = "";
		try {
			refsRaw = await this.git(gitTarget, [...baseArgs, "for-each-ref", "--format=%(refname)", prefix]);
		} catch {
			return;
		}
		const refs = refsRaw
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
		if (refs.length === 0) return;
		const stdin = refs.map((ref) => `delete ${ref}\n`).join("");
		await this.git(gitTarget, [...baseArgs, "update-ref", "--stdin"], { input: stdin }).catch(() => undefined);
	}

	private async resolveCheckoutGitCommonDir(checkoutPath: string): Promise<string | undefined> {
		try {
			return await this.commonDir(checkoutPath);
		} catch {
			return undefined;
		}
	}

	private async removeWorktreeDirectory(
		id: string,
		sourceRepo: string | undefined,
		fallbackGitCommonDir: string | undefined,
	): Promise<void> {
		const checkoutPath = join(this.directory, id);
		if (await pathExists(checkoutPath)) {
			await this.removeHydratedSymlinks(checkoutPath).catch(() => undefined);
		}
		if (sourceRepo) {
			await this.git(sourceRepo, ["worktree", "remove", "--force", "--", checkoutPath]).catch(() => undefined);
		} else if (fallbackGitCommonDir) {
			await this.git(fallbackGitCommonDir, [
				"--git-dir",
				fallbackGitCommonDir,
				"worktree",
				"remove",
				"--force",
				"--",
				checkoutPath,
			]).catch(() => undefined);
		}
		await rm(checkoutPath, { recursive: true, force: true }).catch(() => undefined);
		if (sourceRepo) {
			await this.deleteRefsWithPrefix(sourceRepo, `${refPrefix}/${id}/`, false);
			await this.git(sourceRepo, ["worktree", "prune"]).catch(() => undefined);
		} else if (fallbackGitCommonDir) {
			await this.deleteRefsWithPrefix(fallbackGitCommonDir, `${refPrefix}/${id}/`, true);
			await this.git(fallbackGitCommonDir, ["--git-dir", fallbackGitCommonDir, "worktree", "prune"]).catch(
				() => undefined,
			);
		}
	}

	async remove(worktree: AgentWorktree, sourceRepository?: string): Promise<void> {
		if (!worktreeUuidPattern.test(worktree.id)) {
			throw new Error("Invalid agent worktree metadata");
		}
		const checkoutPath = join(this.directory, worktree.id);
		const resolvedRepo = sourceRepository ? await this.repository(sourceRepository) : undefined;
		const fallbackCommonDir = resolvedRepo ? undefined : await this.resolveCheckoutGitCommonDir(checkoutPath);
		await this.removeWorktreeDirectory(worktree.id, resolvedRepo, fallbackCommonDir);
	}

	async pruneOrphans(activeWorktreeIds: ReadonlySet<string>, sourceRepositories?: readonly string[]): Promise<number> {
		const repos: string[] = [];
		const seenCommonDirs = new Set<string>();
		for (const source of sourceRepositories ?? []) {
			const repo = await this.repository(source);
			if (!repo) continue;
			const common = await this.commonDir(repo).catch(() => undefined);
			if (common && seenCommonDirs.has(common)) continue;
			if (common) seenCommonDirs.add(common);
			repos.push(repo);
		}
		const discoveredCommonDirs = new Set<string>();
		let removed = 0;
		let entries: Dirent[] = [];
		try {
			entries = await readdir(this.directory, { withFileTypes: true });
		} catch (error) {
			if (!isMissingPathError(error)) throw error;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
			if (!worktreeUuidPattern.test(entry.name)) continue;
			if (activeWorktreeIds.has(entry.name)) continue;
			const checkoutPath = join(this.directory, entry.name);
			const common = await this.resolveCheckoutGitCommonDir(checkoutPath);
			if (common && !seenCommonDirs.has(common)) {
				discoveredCommonDirs.add(common);
			}
			const matchingRepo = common ? undefined : repos[0];
			await this.removeWorktreeDirectory(entry.name, matchingRepo, common);
			for (const repo of repos) {
				await this.deleteRefsWithPrefix(repo, `${refPrefix}/${entry.name}/`, false);
			}
			removed += 1;
		}
		// Clean up orphan refs for worktree IDs whose directories were already removed.
		for (const repo of repos) {
			const refsRaw = await this.git(repo, ["for-each-ref", "--format=%(refname)", `${refPrefix}/`]).catch(() => "");
			const orphanRefs = refsRaw
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((ref) => {
					const rest = ref.slice(`${refPrefix}/`.length);
					const id = rest.split("/")[0] ?? "";
					return worktreeUuidPattern.test(id) && !activeWorktreeIds.has(id);
				});
			if (orphanRefs.length > 0) {
				const stdin = orphanRefs.map((ref) => `delete ${ref}\n`).join("");
				await this.git(repo, ["update-ref", "--stdin"], { input: stdin }).catch(() => undefined);
			}
			await this.git(repo, ["worktree", "prune"]).catch(() => undefined);
		}
		for (const common of discoveredCommonDirs) {
			await this.git(common, ["--git-dir", common, "worktree", "prune"]).catch(() => undefined);
		}
		return removed;
	}
}
