import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentWorktrees, WorktreeMergeConflictError } from "../src/server/agent-worktrees.ts";
import { SessionRegistry } from "../src/server/session-registry.ts";
import { TeamManager } from "../src/server/team-manager.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

describe("agent Git worktrees", () => {
	it("lets the assigning AI discard, restore and adopt a specialist's isolated changes", async () => {
		const directory = await mkdtemp(join(tmpdir(), "hasilan-agent-review-"));
		const agentWorktrees = new AgentWorktrees(directory);
		const registry = new SessionRegistry({
			agentDir: directory,
			workspaceFiles: new WorkspaceFiles(),
			isolatedFiles: new WorkspaceFiles(),
			agentWorktrees,
		});
		const model = { provider: "test", id: "coding" };
		const teams = new TeamManager(registry, {
			agentWorktrees,
			getAgentModels: () => ({ coding: { ...model, thinkingLevel: "high" } }),
		});
		try {
			const source = join(directory, "source");
			await mkdir(source);
			git(source, "init", "-q");
			const workspace = await registry.addWorkspace(source);
			const parent = await registry.create({ workspaceId: workspace.id });
			await teams.ensureRoot(parent.sessionId);
			const tool = teams.createTool(parent.sessionId);
			const {
				agents: [child],
			} = await teams.spawn(parent.sessionId, [{ name: "Engineer", task: "Edit the file", category: "coding" }]);
			await expect
				.poll(() => teams.workOverview().find((item) => item.sessionId === child.sessionId)?.status)
				.toBe("failed");
			const isolated = registry.descriptor(child.sessionId);
			expect(isolated.model).toEqual(model);
			expect(isolated.thinkingLevel).toBe("high");
			await writeFile(join(isolated.cwd, "result.txt"), "new work\n");
			const run = (op: "diff" | "adopt" | "discard" | "restore") =>
				tool.execute(
					"test",
					{ action: "work", op, agentId: child.agentId },
					undefined,
					undefined,
					{} as Parameters<typeof tool.execute>[4],
				);
			await expect(teams.agentWork(child.sessionId, "adopt")).rejects.toThrow("assigning agent");
			await expect(run("diff")).resolves.toMatchObject({ details: { changed: true } });
			await expect(run("discard")).resolves.toMatchObject({ details: { status: "discarded" } });
			await expect(run("adopt")).rejects.toThrow("Restore discarded work");
			await expect(readFile(join(source, "result.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
			await expect(run("restore")).resolves.toMatchObject({ details: { status: "active" } });
			await expect(run("adopt")).resolves.toMatchObject({ details: { status: "adopted" } });
			await expect(readFile(join(source, "result.txt"), "utf8")).resolves.toMatch(/^new work\r?\n$/);
			const restored = new SessionRegistry({
				agentDir: directory,
				workspaceFiles: new WorkspaceFiles(),
				isolatedFiles: new WorkspaceFiles(),
				agentWorktrees,
			});
			await restored.initialize();
			expect(restored.descriptor(child.sessionId).cwd).toBe(isolated.cwd);
			expect(restored.descriptor(child.sessionId).worktree?.status).toBe("adopted");
		} finally {
			await teams.close();
			await registry.close();
			await rm(directory, { recursive: true, force: true });
		}
	}, 30_000);

	it("keeps source edits and the index intact, and applies only the chosen agent's changes", async () => {
		const directory = await mkdtemp(join(tmpdir(), "hasilan-agent-worktrees-"));
		try {
			const source = join(directory, "source");
			await mkdir(source);
			git(source, "init", "-q");
			await writeFile(join(source, "shared.txt"), "base\n");
			git(source, "add", "shared.txt");
			git(
				source,
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-qm",
				"base",
			);
			await writeFile(join(source, "shared.txt"), "staged\n");
			git(source, "add", "shared.txt");
			await writeFile(join(source, "shared.txt"), "working\n");
			await writeFile(join(source, "existing.txt"), "untracked\n");
			const service = new AgentWorktrees(directory);
			const first = await service.create(source);
			const second = await service.create(source);
			if (!first || !second) throw new Error("Worktrees were not created");
			const firstCwd = await service.cwd(first, source);
			const secondCwd = await service.cwd(second, source);
			expect(await readFile(join(firstCwd, "existing.txt"), "utf8")).toMatch(/^untracked\r?\n$/);
			expect(await readFile(join(firstCwd, "shared.txt"), "utf8")).toMatch(/^working\r?\n$/);
			await writeFile(join(firstCwd, "shared.txt"), "first\n");
			await writeFile(join(secondCwd, "shared.txt"), "second\n");
			expect((await service.changes(first)).diff).toContain("+first");
			const applied = await service.changes(first, source);
			expect(applied.changed).toBe(true);
			first.baseline = applied.baseline;
			expect((await service.changes(first)).changed).toBe(false);
			await expect(service.changes(second, source)).rejects.toThrow();
			expect(await readFile(join(source, "shared.txt"), "utf8")).toMatch(/^first\r?\n$/);
			expect(git(source, "show", ":shared.txt")).toBe("staged");
			expect((await service.changes(second)).diff).toContain("+second");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 30_000);

	it("resolves symlinked private directories and source paths consistently with git", async () => {
		const realRoot = await mkdtemp(join(tmpdir(), "hasilan-agent-worktree-link-"));
		const linkParent = await mkdtemp(join(tmpdir(), "hasilan-agent-worktree-alias-"));
		try {
			const linkedRoot = join(linkParent, "alias");
			await symlink(realRoot, linkedRoot, process.platform === "win32" ? "junction" : "dir");
			const source = join(linkedRoot, "source");
			const subdir = join(source, "nested");
			await mkdir(subdir, { recursive: true });
			git(source, "init", "-q");
			await writeFile(join(subdir, "note.txt"), "initial\n");
			const service = new AgentWorktrees(linkedRoot);
			const worktree = await service.create(subdir);
			if (!worktree) throw new Error("Worktree was not created");
			const worktreeCwd = await service.cwd(worktree, subdir);
			await writeFile(join(worktreeCwd, "note.txt"), "updated\n");
			const applied = await service.changes(worktree, subdir);
			expect(applied.changed).toBe(true);
			expect(await readFile(join(realRoot, "source", "nested", "note.txt"), "utf8")).toMatch(/^updated\r?\n$/);
		} finally {
			await rm(linkParent, { recursive: true, force: true });
			await rm(realRoot, { recursive: true, force: true });
		}
	}, 30_000);

	it("syncs clean and non-conflicting worktrees after adoption while rolling back conflicting local edits safely", async () => {
		const directory = await mkdtemp(join(tmpdir(), "hasilan-agent-sync-"));
		try {
			const source = join(directory, "source");
			await mkdir(source);
			git(source, "init", "-q");
			await writeFile(join(source, "shared.txt"), "v1\n");
			const service = new AgentWorktrees(directory);
			const alpha = await service.create(source);
			const beta = await service.create(source);
			const gamma = await service.create(source);
			if (!alpha || !beta || !gamma) throw new Error("Worktrees were not created");
			const alphaCwd = await service.cwd(alpha, source);
			const betaCwd = await service.cwd(beta, source);
			const gammaCwd = await service.cwd(gamma, source);

			// Alpha edits shared.txt and adds auth.txt, then adopts into source.
			await writeFile(join(alphaCwd, "shared.txt"), "v2-from-alpha\n");
			await writeFile(join(alphaCwd, "auth.txt"), "auth-impl\n");
			const adopted = await service.changes(alpha, source);
			expect(adopted.changed).toBe(true);
			alpha.baseline = adopted.baseline;

			// Beta edits an independent file and syncs: onlyIfClean skips, full sync merges cleanly.
			await writeFile(join(betaCwd, "ui.txt"), "ui-impl\n");
			const skipped = await service.sync(beta, source, { onlyIfClean: true });
			expect(skipped).toMatchObject({ updated: false, hadLocalChanges: true });
			const syncedBeta = await service.sync(beta, source);
			expect(syncedBeta).toMatchObject({ updated: true, hadLocalChanges: true });
			beta.baseline = syncedBeta.baseline;
			expect(await readFile(join(betaCwd, "auth.txt"), "utf8")).toMatch(/^auth-impl\r?\n$/);
			expect(await readFile(join(betaCwd, "ui.txt"), "utf8")).toMatch(/^ui-impl\r?\n$/);
			const betaDiff = await service.changes(beta);
			expect(betaDiff.changed).toBe(true);
			expect(betaDiff.diff).toContain("+ui-impl");
			expect(betaDiff.diff).not.toContain("+auth-impl");

			// Clean gamma syncs directly and sees alpha's adopted files with zero local diff.
			const syncedGamma = await service.sync(gamma, source, { onlyIfClean: true });
			expect(syncedGamma).toMatchObject({ updated: true, hadLocalChanges: false });
			gamma.baseline = syncedGamma.baseline;
			expect(await readFile(join(gammaCwd, "auth.txt"), "utf8")).toMatch(/^auth-impl\r?\n$/);
			expect((await service.changes(gamma)).changed).toBe(false);

			// Conflicting local change on gamma is rolled back cleanly when sync conflicts with source.
			await writeFile(join(source, "shared.txt"), "v3-source\n");
			await writeFile(join(gammaCwd, "shared.txt"), "v3-gamma-conflict\n");
			await expect(service.sync(gamma, source)).rejects.toThrow("conflicting local changes");
			expect(await readFile(join(gammaCwd, "shared.txt"), "utf8")).toMatch(/^v3-gamma-conflict\r?\n$/);
			expect((await service.changes(gamma)).diff).toContain("+v3-gamma-conflict");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 30_000);

	it("hydrates gitignored node_modules, workspace node_modules, and .venv symlinks and preserves them across sync without mutating source", async () => {
		const directory = await mkdtemp(join(tmpdir(), "hasilan-agent-hydrate-"));
		try {
			const source = join(directory, "source");
			await mkdir(join(source, "node_modules", "dep-root"), { recursive: true });
			await mkdir(join(source, "packages", "web", "node_modules", "dep-pkg"), { recursive: true });
			await mkdir(join(source, "apps", "desktop", "node_modules", "dep-app"), { recursive: true });
			await mkdir(join(source, ".venv", "bin"), { recursive: true });
			// Include trailing slashes in .gitignore to verify symlinks are never staged as diffs.
			await writeFile(
				join(source, ".gitignore"),
				"node_modules/\npackages/*/node_modules/\napps/*/node_modules/\n.venv/\n",
			);
			await writeFile(join(source, "node_modules", "dep-root", "index.js"), "module.exports = 'root';\n");
			await writeFile(join(source, "packages", "web", "index.ts"), "export const web = 1;\n");
			await writeFile(
				join(source, "packages", "web", "node_modules", "dep-pkg", "index.js"),
				"module.exports = 'pkg';\n",
			);
			await writeFile(join(source, "apps", "desktop", "index.ts"), "export const app = 1;\n");
			await writeFile(
				join(source, "apps", "desktop", "node_modules", "dep-app", "index.js"),
				"module.exports = 'app';\n",
			);
			await writeFile(join(source, ".venv", "bin", "python"), "#!/bin/sh\n");
			git(source, "init", "-q");

			const service = new AgentWorktrees(directory);
			const worktree = await service.create(source);
			if (!worktree) throw new Error("Worktree was not created");
			const worktreeCwd = await service.cwd(worktree, source);

			const expectedLinks = [
				"node_modules",
				join("packages", "web", "node_modules"),
				join("apps", "desktop", "node_modules"),
				".venv",
			];
			for (const rel of expectedLinks) {
				const target = join(worktreeCwd, rel);
				expect((await lstat(target)).isSymbolicLink()).toBe(true);
				expect(await realpath(target)).toBe(await realpath(join(source, rel)));
			}

			// Hydrated symlinks must not register as uncommitted changes.
			expect(await service.summary(worktree)).toMatchObject({ changed: false, changedFiles: [] });
			expect((await service.changes(worktree)).changed).toBe(false);

			// Update source and sync worktree; symlinks must be safely unlinked before clean and re-hydrated afterward.
			await writeFile(join(source, "packages", "web", "index.ts"), "export const web = 2;\n");
			const synced = await service.sync(worktree, source);
			expect(synced).toMatchObject({ updated: true, hadLocalChanges: false });
			worktree.baseline = synced.baseline;

			for (const rel of expectedLinks) {
				const target = join(worktreeCwd, rel);
				expect((await lstat(target)).isSymbolicLink()).toBe(true);
			}
			// Source dependency directories must remain real directories with intact contents.
			expect((await lstat(join(source, "node_modules"))).isDirectory()).toBe(true);
			expect((await lstat(join(source, "node_modules"))).isSymbolicLink()).toBe(false);
			expect(await readFile(join(source, "node_modules", "dep-root", "index.js"), "utf8")).toContain("root");
			expect(
				await readFile(join(source, "packages", "web", "node_modules", "dep-pkg", "index.js"), "utf8"),
			).toContain("pkg");
			expect(await readFile(join(source, ".venv", "bin", "python"), "utf8")).toContain("#!/bin/sh");
			expect(await service.summary(worktree)).toMatchObject({ changed: false, changedFiles: [] });
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 30_000);

	it("creates multiple worktrees in parallel from a single snapshot via createBatch", async () => {
		const directory = await mkdtemp(join(tmpdir(), "hasilan-agent-batch-"));
		try {
			const source = join(directory, "source");
			await mkdir(join(source, "node_modules", "shared-dep"), { recursive: true });
			await writeFile(join(source, ".gitignore"), "node_modules/\n");
			await writeFile(join(source, "node_modules", "shared-dep", "pkg.json"), '{"name":"shared"}\n');
			await writeFile(join(source, "app.ts"), "export const version = 1;\n");
			git(source, "init", "-q");

			const service = new AgentWorktrees(directory);
			const batch = await service.createBatch(source, 3, ["worker/task", "worker/task", undefined]);
			expect(batch).toHaveLength(3);
			const worktrees = batch.map((wt) => {
				if (!wt) throw new Error("Expected worktree in batch");
				return wt;
			});

			// All 3 worktrees share the exact same single snapshot baseline and distinct IDs/branches.
			expect(new Set(worktrees.map((wt) => wt.baseline)).size).toBe(1);
			expect(new Set(worktrees.map((wt) => wt.id)).size).toBe(3);
			expect(worktrees[0].branch).toBe("worker/task");
			expect(worktrees[1].branch).toMatch(/^worker\/task-[a-f0-9]{6}$/);
			expect(worktrees[2].branch).toBeUndefined();

			for (const wt of worktrees) {
				const cwd = await service.cwd(wt, source);
				expect(await readFile(join(cwd, "app.ts"), "utf8")).toMatch(/^export const version = 1;\r?\n$/);
				expect((await lstat(join(cwd, "node_modules"))).isSymbolicLink()).toBe(true);
				expect(await service.summary(wt)).toMatchObject({ changed: false, changedFiles: [] });
			}
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 30_000);

	it("3-way auto-merges close non-overlapping edits and throws WorktreeMergeConflictError with conflictFiles on true conflicts", async () => {
		const directory = await mkdtemp(join(tmpdir(), "hasilan-agent-merge3-"));
		try {
			const source = join(directory, "source");
			await mkdir(source);
			git(source, "init", "-q");
			await writeFile(join(source, "shared.txt"), "line1\nline2\nline3\nline4\nline5\n");
			await writeFile(join(source, "conflict.txt"), "alpha\nbeta\ngamma\n");

			const service = new AgentWorktrees(directory);
			const [workerA, workerB] = await service.createBatch(source, 2);
			if (!workerA || !workerB) throw new Error("Worktrees were not created");
			const cwdA = await service.cwd(workerA, source);
			const cwdB = await service.cwd(workerB, source);

			// Parent edits line 1; workerA edits line 3 (within 3-line unified diff context, where plain git apply fails).
			await writeFile(join(source, "shared.txt"), "line1-parent\nline2\nline3\nline4\nline5\n");
			await writeFile(join(cwdA, "shared.txt"), "line1\nline2\nline3-workerA\nline4\nline5\n");

			const adopted = await service.changes(workerA, source);
			expect(adopted.changed).toBe(true);
			expect(await readFile(join(source, "shared.txt"), "utf8")).toBe(
				"line1-parent\nline2\nline3-workerA\nline4\nline5\n",
			);

			// WorkerB also edits line 5 in shared.txt and syncs against source (which now has line1-parent & line3-workerA).
			await writeFile(join(cwdB, "shared.txt"), "line1\nline2\nline3\nline4\nline5-workerB\n");
			const synced = await service.sync(workerB, source);
			expect(synced).toMatchObject({ updated: true, hadLocalChanges: true });
			workerB.baseline = synced.baseline;
			expect(await readFile(join(cwdB, "shared.txt"), "utf8")).toBe(
				"line1-parent\nline2\nline3-workerA\nline4\nline5-workerB\n",
			);

			// True overlapping conflict on conflict.txt must throw WorktreeMergeConflictError without dirtying source.
			await writeFile(join(source, "conflict.txt"), "alpha-source\nbeta\ngamma\n");
			await writeFile(join(cwdB, "conflict.txt"), "alpha-workerB\nbeta\ngamma\n");
			let adoptError: unknown;
			try {
				await service.changes(workerB, source);
			} catch (error) {
				adoptError = error;
			}
			expect(adoptError).toBeInstanceOf(WorktreeMergeConflictError);
			expect((adoptError as WorktreeMergeConflictError).conflictFiles).toEqual(["conflict.txt"]);
			// Source remains clean with its original content.
			expect(await readFile(join(source, "conflict.txt"), "utf8")).toBe("alpha-source\nbeta\ngamma\n");

			// Syncing with the same overlapping conflict also throws WorktreeMergeConflictError with conflictFiles.
			let syncError: unknown;
			try {
				await service.sync(workerB, source);
			} catch (error) {
				syncError = error;
			}
			expect(syncError).toBeInstanceOf(WorktreeMergeConflictError);
			expect((syncError as WorktreeMergeConflictError).conflictFiles).toEqual(["conflict.txt"]);
			expect(await readFile(join(cwdB, "conflict.txt"), "utf8")).toBe("alpha-workerB\nbeta\ngamma\n");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 30_000);

	it("returns fast changedFiles and shortStat via summary()", async () => {
		const directory = await mkdtemp(join(tmpdir(), "hasilan-agent-summary-"));
		try {
			const source = join(directory, "source");
			await mkdir(source);
			git(source, "init", "-q");
			await writeFile(join(source, "keep.txt"), "hello\n");
			await writeFile(join(source, "remove.txt"), "bye\n");

			const service = new AgentWorktrees(directory);
			const worktree = await service.create(source);
			if (!worktree) throw new Error("Worktree was not created");
			const cwd = await service.cwd(worktree, source);

			const cleanSummary = await service.summary(worktree);
			expect(cleanSummary).toEqual({
				changed: false,
				changedFiles: [],
				shortStat: "",
				baseline: worktree.baseline,
			});

			await writeFile(join(cwd, "keep.txt"), "hello\nworld\n");
			await writeFile(join(cwd, "added.txt"), "new line\n");
			await rm(join(cwd, "remove.txt"));

			const dirtySummary = await service.summary(worktree);
			expect(dirtySummary.changed).toBe(true);
			expect(dirtySummary.changedFiles.sort()).toEqual(["added.txt", "keep.txt", "remove.txt"]);
			expect(dirtySummary.shortStat).toContain("3 files changed");
			expect(dirtySummary.baseline).not.toBe(worktree.baseline);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 30_000);

	it("removes worktrees and prunes orphan directories and refs/hasilan/agent-worktrees/* safely", async () => {
		const directory = await mkdtemp(join(tmpdir(), "hasilan-agent-gc-"));
		try {
			const source = join(directory, "source");
			await mkdir(join(source, "node_modules", "dep"), { recursive: true });
			await writeFile(join(source, ".gitignore"), "node_modules/\n");
			await writeFile(join(source, "node_modules", "dep", "index.js"), "module.exports = 42;\n");
			await writeFile(join(source, "file.txt"), "base\n");
			git(source, "init", "-q");

			const service = new AgentWorktrees(directory);
			const [activeWt, removedWt, orphanWt] = await service.createBatch(source, 3);
			if (!activeWt || !removedWt || !orphanWt) throw new Error("Worktrees were not created");
			const activeCwd = await service.cwd(activeWt, source);
			const removedCwd = await service.cwd(removedWt, source);
			const orphanCwd = await service.cwd(orphanWt, source);

			// Adopt removedWt and orphanWt so each pins a ref under refs/hasilan/agent-worktrees/<id>/*.
			await writeFile(join(removedCwd, "removed-note.txt"), "from removed\n");
			await service.changes(removedWt, source);
			await writeFile(join(orphanCwd, "orphan-note.txt"), "from orphan\n");
			await service.changes(orphanWt, source);
			await writeFile(join(activeCwd, "active-note.txt"), "from active\n");
			await service.changes(activeWt, source);

			const refsBefore = git(source, "for-each-ref", "--format=%(refname)", "refs/hasilan/agent-worktrees/")
				.split(/\r?\n/)
				.filter(Boolean);
			expect(refsBefore.some((ref) => ref.startsWith(`refs/hasilan/agent-worktrees/${removedWt.id}/`))).toBe(true);
			expect(refsBefore.some((ref) => ref.startsWith(`refs/hasilan/agent-worktrees/${orphanWt.id}/`))).toBe(true);
			expect(refsBefore.some((ref) => ref.startsWith(`refs/hasilan/agent-worktrees/${activeWt.id}/`))).toBe(true);

			// Explicit remove() cleans checkout dir, prunes worktree registration, and deletes refs for removedWt.
			await service.remove(removedWt, source);
			await expect(lstat(removedCwd)).rejects.toMatchObject({ code: "ENOENT" });
			const refsAfterRemove = git(source, "for-each-ref", "--format=%(refname)", "refs/hasilan/agent-worktrees/")
				.split(/\r?\n/)
				.filter(Boolean);
			expect(refsAfterRemove.some((ref) => ref.startsWith(`refs/hasilan/agent-worktrees/${removedWt.id}/`))).toBe(
				false,
			);

			// Also create a stale UUID directory without git metadata to ensure pruneOrphans cleans it too.
			const staleId = "00000000-0000-4000-8000-000000000099";
			const staleDir = join(directory, "web-harness", "agent-worktrees", staleId);
			await mkdir(staleDir, { recursive: true });
			await writeFile(join(staleDir, "leftover.txt"), "stale\n");

			// pruneOrphans keeps activeWt and cleans orphanWt + staleDir + orphan refs.
			const prunedCount = await service.pruneOrphans(new Set([activeWt.id]), [source]);
			expect(prunedCount).toBe(2);
			await expect(lstat(orphanCwd)).rejects.toMatchObject({ code: "ENOENT" });
			await expect(lstat(staleDir)).rejects.toMatchObject({ code: "ENOENT" });
			expect((await lstat(activeCwd)).isDirectory()).toBe(true);

			const refsAfterPrune = git(source, "for-each-ref", "--format=%(refname)", "refs/hasilan/agent-worktrees/")
				.split(/\r?\n/)
				.filter(Boolean);
			expect(refsAfterPrune.some((ref) => ref.startsWith(`refs/hasilan/agent-worktrees/${orphanWt.id}/`))).toBe(
				false,
			);
			expect(refsAfterPrune.some((ref) => ref.startsWith(`refs/hasilan/agent-worktrees/${activeWt.id}/`))).toBe(
				true,
			);

			// Source node_modules remains untouched after worktree removal and orphan pruning.
			expect(await readFile(join(source, "node_modules", "dep", "index.js"), "utf8")).toContain("42");

			// Verify git worktree list only has main repo + activeWt.
			const worktreeList = git(source, "worktree", "list", "--porcelain");
			expect(worktreeList).not.toContain(removedWt.id);
			expect(worktreeList).not.toContain(orphanWt.id);
			expect(worktreeList).toContain(activeWt.id);

			// Also verify remove() without passing sourceRepository still cleans up checkout and refs via fallback commonDir.
			await service.remove(activeWt);
			await expect(lstat(activeCwd)).rejects.toMatchObject({ code: "ENOENT" });
			const refsFinal = git(source, "for-each-ref", "--format=%(refname)", "refs/hasilan/agent-worktrees/")
				.split(/\r?\n/)
				.filter(Boolean);
			expect(refsFinal).toEqual([]);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 30_000);

	it("rolls back all created worktrees and branches when createBatch fails partway", async () => {
		const directory = await mkdtemp(join(tmpdir(), "hasilan-agent-batch-rollback-"));
		try {
			const source = join(directory, "source");
			await mkdir(source);
			await writeFile(join(source, "app.ts"), "export const ok = true;\n");
			git(source, "init", "-q");

			const service = new AgentWorktrees(directory);
			// Git forbids creating both refs/heads/clash and refs/heads/clash/sub simultaneously,
			// causing one worktree creation to succeed while another fails in parallel.
			await expect(service.createBatch(source, 3, ["batch-ok", "clash", "clash/sub"])).rejects.toThrow();

			const worktreeRoot = join(directory, "web-harness", "agent-worktrees");
			const remainingDirs = (await readdir(worktreeRoot)).filter((name) => /^[a-f0-9-]{36}$/.test(name));
			expect(remainingDirs).toEqual([]);

			const worktreeList = git(source, "worktree", "list", "--porcelain");
			expect(worktreeList.split(/\r?\n/).filter((line) => line.startsWith("worktree "))).toHaveLength(1);

			const branches = git(source, "for-each-ref", "--format=%(refname:short)", "refs/heads/")
				.split(/\r?\n/)
				.filter(Boolean);
			expect(branches).not.toContain("batch-ok");
			expect(branches).not.toContain("clash");
			expect(branches).not.toContain("clash/sub");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 30_000);
});
