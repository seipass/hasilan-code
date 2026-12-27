import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadTeamProfiles } from "../src/server/team-profiles.ts";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; project: string; global: string }> {
	const root = await mkdtemp(join(tmpdir(), "hasilan-profiles-"));
	directories.push(root);
	const project = join(root, "workspace");
	const global = join(root, "agent");
	await mkdir(join(project, ".hasilan-code", "agents"), { recursive: true });
	await mkdir(join(global, "agents"), { recursive: true });
	return { root, project, global };
}

function definition(name: string, systemPrompt: string) {
	return { name, description: `${name} specialist`, systemPrompt };
}

describe("team profile loading", () => {
	it("sorts by exact name, prefers the project, deduplicates tools, and preserves instructions as text", async () => {
		const { project, global } = await fixture();
		const projectAgents = join(project, ".hasilan-code", "agents");
		const globalAgents = join(global, "agents");
		await writeFile(join(globalAgents, "zeta.json"), JSON.stringify(definition("zeta", "Global zeta")));
		await writeFile(join(globalAgents, "alpha.json"), JSON.stringify(definition("alpha", "Global alpha")));
		await writeFile(join(globalAgents, "middle.json"), JSON.stringify(definition("middle", "Global middle")));
		const prompt = "process.exit(42); // literal instructions, not JavaScript";
		await writeFile(
			join(projectAgents, "alpha.json"),
			JSON.stringify({
				...definition("alpha", prompt),
				model: { provider: "openai", id: "test-model" },
				tools: ["read", "send", "read"],
			}),
		);
		await writeFile(join(projectAgents, "Beta.json"), JSON.stringify(definition("Beta", "Project beta")));
		await writeFile(join(projectAgents, "ignored.txt"), "not JSON");

		const profiles = await loadTeamProfiles(project, global);
		expect(profiles.map(({ name }) => name)).toEqual(["Beta", "alpha", "middle", "zeta"]);
		expect(profiles[1]).toEqual({
			...definition("alpha", prompt),
			model: { provider: "openai", id: "test-model" },
			tools: ["read", "send"],
		});
	});

	it("accepts missing profile directories", async () => {
		const { root } = await fixture();
		expect(await loadTeamProfiles(join(root, "other-workspace"), join(root, "other-agent"))).toEqual([]);
	});

	it("rejects malformed JSON and schema errors with the offending path, including shadowed global profiles", async () => {
		const { project, global } = await fixture();
		const projectFile = join(project, ".hasilan-code", "agents", "builder.json");
		await writeFile(projectFile, "{ broken JSON");
		await expect(loadTeamProfiles(project, global)).rejects.toThrow(projectFile);

		await writeFile(projectFile, JSON.stringify(definition("builder", "Valid instructions")));
		const globalFile = join(global, "agents", "builder.json");
		await writeFile(
			globalFile,
			JSON.stringify({ ...definition("builder", "Global"), model: { provider: "x", id: "y", extra: true } }),
		);
		await expect(loadTeamProfiles(project, global)).rejects.toThrow(globalFile);

		await writeFile(globalFile, JSON.stringify({ ...definition("wrong-name", "Global") }));
		await expect(loadTeamProfiles(project, global)).rejects.toThrow(globalFile);

		await writeFile(globalFile, JSON.stringify({ ...definition("builder", "Global"), tools: ["read", 1] }));
		await expect(loadTeamProfiles(project, global)).rejects.toThrow(globalFile);
	});

	it("rejects symlinked profile files and configuration directories", async () => {
		const { root, project, global } = await fixture();
		const outside = join(root, "outside.json");
		await writeFile(outside, JSON.stringify(definition("outside", "Outside")));
		const link = join(project, ".hasilan-code", "agents", "outside.json");
		let fileLinkSupported = true;
		try {
			await symlink(outside, link, "file");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
			fileLinkSupported = false;
		}
		if (fileLinkSupported) {
			await expect(loadTeamProfiles(project, global)).rejects.toThrow(link);
			await rm(link);
		}

		const linkedDirectory = join(global, "agents");
		await rm(linkedDirectory, { recursive: true });
		await symlink(
			join(project, ".hasilan-code", "agents"),
			linkedDirectory,
			process.platform === "win32" ? "junction" : "dir",
		);
		await expect(loadTeamProfiles(project, global)).rejects.toThrow(linkedDirectory);
	});

	it("enforces a bounded profile size and total file count", async () => {
		const { project, global } = await fixture();
		const directory = join(project, ".hasilan-code", "agents");
		const oversized = join(directory, "oversized.json");
		await writeFile(oversized, JSON.stringify(definition("oversized", "x".repeat(65 * 1024))));
		await expect(loadTeamProfiles(project, global)).rejects.toThrow(oversized);
		await rm(oversized);
		for (let index = 0; index <= 128; index++) {
			const name = `agent-${index}`;
			await writeFile(join(directory, `${name}.json`), JSON.stringify(definition(name, "Instructions")));
		}
		await expect(loadTeamProfiles(project, global)).rejects.toThrow("more than 128 profile files");
	});

	it("loads Markdown profiles from .claude/agents, .omp/agents, and global agents with frontmatter parsing", async () => {
		const { project, global } = await fixture();
		const claudeAgents = join(project, ".claude", "agents");
		const ompAgents = join(project, ".omp", "agents");
		const globalAgents = join(global, "agents");
		await mkdir(claudeAgents, { recursive: true });
		await mkdir(ompAgents, { recursive: true });

		await writeFile(
			join(claudeAgents, "reviewer.md"),
			`---
name: reviewer
description: "Reviews pull requests"
model: anthropic/claude-sonnet-4-5
tools: read, grep, read
color: blue
---
Focus on correctness and edge cases.
`,
		);
		await writeFile(
			join(ompAgents, "tester.md"),
			`---
description: Runs targeted tests
model:
  provider: openai
  id: gpt-5
tools:
  - bash
  - read
  - bash
---
Run only targeted test files.
`,
		);
		await writeFile(
			join(globalAgents, "docs.md"),
			`---
description: Maintains docs
model: sonnet
tools: [read, "edit"]
---
Keep documentation concise.
`,
		);

		const profiles = await loadTeamProfiles(project, global);
		expect(profiles).toEqual([
			{
				name: "docs",
				description: "Maintains docs",
				systemPrompt: "Keep documentation concise.",
				tools: ["read", "edit"],
			},
			{
				name: "reviewer",
				description: "Reviews pull requests",
				systemPrompt: "Focus on correctness and edge cases.",
				model: { provider: "anthropic", id: "claude-sonnet-4-5" },
				tools: ["read", "grep"],
			},
			{
				name: "tester",
				description: "Runs targeted tests",
				systemPrompt: "Run only targeted test files.",
				model: { provider: "openai", id: "gpt-5" },
				tools: ["bash", "read"],
			},
		]);
	});

	it("applies precedence .hasilan-code json > .claude md > .omp md > global json > global md", async () => {
		const { project, global } = await fixture();
		const hcodeAgents = join(project, ".hasilan-code", "agents");
		const claudeAgents = join(project, ".claude", "agents");
		const ompAgents = join(project, ".omp", "agents");
		const globalAgents = join(global, "agents");
		await mkdir(claudeAgents, { recursive: true });
		await mkdir(ompAgents, { recursive: true });

		await writeFile(join(hcodeAgents, "same.json"), JSON.stringify(definition("same", "from hcode json")));
		await writeFile(join(claudeAgents, "same.md"), "---\ndescription: claude\n---\nfrom claude md\n");
		await writeFile(join(claudeAgents, "second.md"), "---\ndescription: claude second\n---\nfrom claude second\n");
		await writeFile(join(ompAgents, "second.md"), "---\ndescription: omp second\n---\nfrom omp second\n");
		await writeFile(join(ompAgents, "third.md"), "---\ndescription: omp third\n---\nfrom omp third\n");
		await writeFile(join(globalAgents, "third.json"), JSON.stringify(definition("third", "from global json")));
		await writeFile(join(globalAgents, "fourth.json"), JSON.stringify(definition("fourth", "from global json")));
		await writeFile(
			join(globalAgents, "fourth.md"),
			"---\ndescription: global md fourth\n---\nfrom global md fourth\n",
		);

		const profiles = await loadTeamProfiles(project, global);
		const byName = new Map(profiles.map((profile) => [profile.name, profile.systemPrompt]));
		expect(byName.get("same")).toBe("from hcode json");
		expect(byName.get("second")).toBe("from claude second");
		expect(byName.get("third")).toBe("from omp third");
		expect(byName.get("fourth")).toBe("from global json");
	});

	it("rejects symlinked Markdown profiles and symlinked .claude/.omp agent directories", async () => {
		const { root, project, global } = await fixture();
		const outsideDir = join(root, "outside-agents");
		await mkdir(outsideDir, { recursive: true });
		const outsideMd = join(outsideDir, "outside.md");
		await writeFile(outsideMd, "---\ndescription: Outside\n---\nOutside body.\n");

		const claudeAgents = join(project, ".claude", "agents");
		await mkdir(claudeAgents, { recursive: true });
		const mdLink = join(claudeAgents, "outside.md");
		try {
			await symlink(outsideMd, mdLink, "file");
			await expect(loadTeamProfiles(project, global)).rejects.toThrow(mdLink);
			await rm(mdLink);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
		}

		const ompAgents = join(project, ".omp", "agents");
		await mkdir(join(project, ".omp"), { recursive: true });
		await symlink(outsideDir, ompAgents, process.platform === "win32" ? "junction" : "dir");
		await expect(loadTeamProfiles(project, global)).rejects.toThrow(ompAgents);
	});
});
