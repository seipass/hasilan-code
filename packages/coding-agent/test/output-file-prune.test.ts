import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneOutputFiles } from "../src/utils/output-files.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const run of cleanup.splice(0)) run();
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-output-prune-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("output file housekeeping", () => {
	it("removes stale pi output files and leaves fresh or foreign files alone", async () => {
		const dir = makeTempDir();
		// pruneOutputFiles sweeps os.tmpdir(); point the process temp dir at our fixture directory.
		const original = process.env.TMPDIR;
		process.env.TMPDIR = dir;
		cleanup.push(() => {
			if (original === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = original;
		});

		const stale = join(dir, `pi-bash-${randomBytes(8).toString("hex")}.log`);
		const fresh = join(dir, `pi-output-${randomBytes(8).toString("hex")}.txt`);
		const foreign = join(dir, "pi-notes.log");
		writeFileSync(stale, "old output");
		writeFileSync(fresh, "new output");
		writeFileSync(foreign, "mine");
		const now = Date.now();
		const twoDaysAgo = new Date(now - 2 * 24 * 60 * 60 * 1000);
		await utimes(stale, twoDaysAgo, twoDaysAgo);

		await pruneOutputFiles(now);

		expect(existsSync(stale)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
		expect(existsSync(foreign)).toBe(true);
	});
});
