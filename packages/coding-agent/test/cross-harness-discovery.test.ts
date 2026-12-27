import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPromptTemplates } from "../src/core/prompt-templates.ts";
import { DefaultResourceLoader, loadProjectContextFiles } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { loadSkills } from "../src/core/skills.ts";

function writeSkill(baseDir: string, skillName: string, description: string): string {
	const dir = join(baseDir, skillName);
	mkdirSync(dir, { recursive: true });
	const filePath = join(dir, "SKILL.md");
	writeFileSync(
		filePath,
		`---
name: ${skillName}
description: ${description}
---
Skill body for ${description}.
`,
	);
	return filePath;
}

function writeCommand(baseDir: string, name: string, content: string): string {
	mkdirSync(baseDir, { recursive: true });
	const filePath = join(baseDir, `${name}.md`);
	writeFileSync(filePath, content);
	return filePath;
}

describe("cross-harness discovery", () => {
	let tempDir: string;
	let agentDir: string;
	let homeDir: string;
	let cwd: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "hcode-cross-harness-"));
		agentDir = join(tempDir, "agent");
		homeDir = join(tempDir, "home");
		cwd = join(tempDir, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(tempDir, { recursive: true, force: true });
	});

	describe("context files and unconditional rules", () => {
		it("co-loads AGENTS.md and CLAUDE.md in the same directory with AGENTS.md first", () => {
			writeFileSync(join(cwd, "AGENTS.md"), "agents instructions");
			writeFileSync(join(cwd, "CLAUDE.md"), "claude instructions");

			const files = loadProjectContextFiles({ cwd, agentDir });

			expect(files).toEqual([
				{ path: join(cwd, "AGENTS.md"), content: "agents instructions" },
				{ path: join(cwd, "CLAUDE.md"), content: "claude instructions" },
			]);
		});

		it("deduplicates CLAUDE.md when it symlinks to AGENTS.md in the same directory", () => {
			const agentsPath = join(cwd, "AGENTS.md");
			writeFileSync(agentsPath, "shared instructions");
			symlinkSync(agentsPath, join(cwd, "CLAUDE.md"));

			const files = loadProjectContextFiles({ cwd, agentDir });

			expect(files).toEqual([{ path: agentsPath, content: "shared instructions" }]);
		});

		it("preserves AGENTS.override.md override semantics over both AGENTS.md and CLAUDE.md", () => {
			writeFileSync(join(cwd, "AGENTS.override.md"), "override instructions");
			writeFileSync(join(cwd, "AGENTS.md"), "agents instructions");
			writeFileSync(join(cwd, "CLAUDE.md"), "claude instructions");

			const files = loadProjectContextFiles({ cwd, agentDir });

			expect(files).toEqual([{ path: join(cwd, "AGENTS.override.md"), content: "override instructions" }]);
		});

		it("loads unconditional rules from .hasilan-code/rules and .claude/rules only when projectTrusted is true", () => {
			const hcodeRules = join(cwd, ".hasilan-code", "rules");
			const claudeRules = join(cwd, ".claude", "rules");
			mkdirSync(hcodeRules, { recursive: true });
			mkdirSync(claudeRules, { recursive: true });

			writeFileSync(join(hcodeRules, "a-style.md"), "Use erasable TypeScript.");
			writeFileSync(
				join(hcodeRules, "b-ttsr.md"),
				`---
condition: /\\bany\\b/
scope: text
---
Avoid any.
`,
			);
			writeFileSync(
				join(hcodeRules, "c-empty-condition.md"),
				`---
condition: ""
---
Unconditional rule with empty condition.
`,
			);
			writeFileSync(
				join(hcodeRules, "d-regex-colon.md"),
				`---
condition: foo: bar
---
TTSR rule with colon in condition.
`,
			);
			writeFileSync(join(claudeRules, "e-claude.md"), "Keep edits minimal.");
			writeFileSync(
				join(claudeRules, "f-claude-ttsr.md"),
				`---
condition: console\\.log
---
No leftover logs.
`,
			);

			const untrusted = loadProjectContextFiles({ cwd, agentDir, projectTrusted: false });
			expect(untrusted).toEqual([]);

			const omittedTrust = loadProjectContextFiles({ cwd, agentDir });
			expect(omittedTrust).toEqual([]);

			const trusted = loadProjectContextFiles({ cwd, agentDir, projectTrusted: true });
			expect(trusted.map((file) => file.path)).toEqual([
				join(hcodeRules, "a-style.md"),
				join(hcodeRules, "c-empty-condition.md"),
				join(claudeRules, "e-claude.md"),
			]);
		});

		it("rejects symlinked rule files, symlinked rules dirs, and oversized rule files", () => {
			const outsideDir = join(tempDir, "outside");
			mkdirSync(outsideDir, { recursive: true });
			const outsideRule = join(outsideDir, "secret.md");
			writeFileSync(outsideRule, "Should not be loaded.");

			const hcodeRules = join(cwd, ".hasilan-code", "rules");
			mkdirSync(hcodeRules, { recursive: true });
			writeFileSync(join(hcodeRules, "ok.md"), "Valid rule.");
			writeFileSync(join(hcodeRules, "huge.md"), "x".repeat(65 * 1024));
			symlinkSync(outsideRule, join(hcodeRules, "escaped.md"));

			const claudeDir = join(cwd, ".claude");
			mkdirSync(claudeDir, { recursive: true });
			symlinkSync(outsideDir, join(claudeDir, "rules"), "dir");

			const trusted = loadProjectContextFiles({ cwd, agentDir, projectTrusted: true });
			expect(trusted).toEqual([{ path: join(hcodeRules, "ok.md"), content: "Valid rule." }]);
		});
	});

	describe("cross-harness skills discovery", () => {
		it("enforces precedence .hasilan-code > .pi > .agents > .claude > .codex > global and reports collisions", () => {
			const pHcode = join(cwd, ".hasilan-code", "skills");
			const pPi = join(cwd, ".pi", "skills");
			const pAgents = join(cwd, ".agents", "skills");
			const pClaude = join(cwd, ".claude", "skills");
			const pCodex = join(cwd, ".codex", "skills");
			const gAgent = join(agentDir, "skills");
			const gClaude = join(homeDir, ".claude", "skills");
			const gCodex = join(homeDir, ".codex", "skills");

			const winHcode = writeSkill(pHcode, "shared-top", "from-hcode");
			writeSkill(pPi, "shared-top", "from-pi");
			writeSkill(pClaude, "shared-top", "from-claude");

			const winPi = writeSkill(pPi, "shared-pi", "from-pi");
			writeSkill(pAgents, "shared-pi", "from-agents");

			const winAgents = writeSkill(pAgents, "shared-agents", "from-agents");
			writeSkill(pClaude, "shared-agents", "from-claude");

			const winClaude = writeSkill(pClaude, "shared-claude", "from-claude");
			writeSkill(pCodex, "shared-claude", "from-codex");

			const winCodex = writeSkill(pCodex, "shared-codex", "from-codex");
			writeSkill(gAgent, "shared-codex", "from-global-agent");

			const winGlobalClaude = writeSkill(gClaude, "only-g-claude", "from-global-claude");
			const winGlobalCodex = writeSkill(gCodex, "only-g-codex", "from-global-codex");

			const result = loadSkills({
				cwd,
				agentDir,
				homeDir,
				projectTrusted: true,
				skillPaths: [],
				includeDefaults: true,
			});

			const byName = new Map(result.skills.map((skill) => [skill.name, skill]));
			expect(byName.get("shared-top")?.filePath).toBe(winHcode);
			expect(byName.get("shared-pi")?.filePath).toBe(winPi);
			expect(byName.get("shared-agents")?.filePath).toBe(winAgents);
			expect(byName.get("shared-claude")?.filePath).toBe(winClaude);
			expect(byName.get("shared-codex")?.filePath).toBe(winCodex);
			expect(byName.get("only-g-claude")?.filePath).toBe(winGlobalClaude);
			expect(byName.get("only-g-codex")?.filePath).toBe(winGlobalCodex);

			expect(result.diagnostics.some((d) => d.type === "collision" && d.collision?.name === "shared-top")).toBe(
				true,
			);
			expect(result.diagnostics.some((d) => d.type === "collision" && d.collision?.name === "shared-pi")).toBe(true);
			expect(result.diagnostics.some((d) => d.type === "collision" && d.collision?.name === "shared-agents")).toBe(
				true,
			);
			expect(result.diagnostics.some((d) => d.type === "collision" && d.collision?.name === "shared-claude")).toBe(
				true,
			);
			expect(result.diagnostics.some((d) => d.type === "collision" && d.collision?.name === "shared-codex")).toBe(
				true,
			);
		});

		it("skips project cross-harness skills when projectTrusted is false while keeping global skills", () => {
			writeSkill(join(cwd, ".hasilan-code", "skills"), "proj-hcode", "project hcode");
			writeSkill(join(cwd, ".claude", "skills"), "proj-claude", "project claude");
			writeSkill(join(cwd, ".codex", "skills"), "proj-codex", "project codex");
			writeSkill(join(homeDir, ".claude", "skills"), "global-claude", "global claude");
			writeSkill(join(homeDir, ".codex", "skills"), "global-codex", "global codex");

			const result = loadSkills({
				cwd,
				agentDir,
				homeDir,
				projectTrusted: false,
				skillPaths: [],
				includeDefaults: true,
			});

			const names = result.skills.map((s) => s.name).sort();
			expect(names).toEqual(["global-claude", "global-codex"]);
		});
	});

	describe("cross-harness commands discovery", () => {
		it("discovers .hasilan-code/commands and .claude/commands alongside .pi/prompts when trusted", () => {
			const hcodeCmd = writeCommand(join(cwd, ".hasilan-code", "commands"), "deploy", "Deploy from hcode");
			writeCommand(join(cwd, ".pi", "prompts"), "review", "Review from pi");
			const claudeCmd = writeCommand(join(cwd, ".claude", "commands"), "triage", "Triage from claude");

			const trusted = loadPromptTemplates({
				cwd,
				agentDir,
				projectTrusted: true,
				promptPaths: [],
				includeDefaults: true,
			});
			expect(trusted.templates.map((t) => t.name).sort()).toEqual(["deploy", "review", "triage"]);
			expect(trusted.templates.find((t) => t.name === "deploy")?.filePath).toBe(hcodeCmd);
			expect(trusted.templates.find((t) => t.name === "triage")?.filePath).toBe(claudeCmd);

			const untrusted = loadPromptTemplates({
				cwd,
				agentDir,
				projectTrusted: false,
				promptPaths: [],
				includeDefaults: true,
			});
			expect(untrusted.templates).toEqual([]);
		});
	});

	describe("DefaultResourceLoader integration", () => {
		it("loads cross-harness rules, skills, and commands when trusted and gates them when untrusted", async () => {
			vi.stubEnv("HOME", homeDir);
			writeFileSync(join(cwd, "AGENTS.md"), "project agents");
			writeFileSync(join(cwd, "CLAUDE.md"), "project claude");
			mkdirSync(join(cwd, ".claude", "rules"), { recursive: true });
			writeFileSync(join(cwd, ".claude", "rules", "always.md"), "Always follow tests.");
			writeFileSync(join(cwd, ".claude", "rules", "dynamic.md"), "---\ncondition: TODO\n---\nResolve TODOs.\n");

			writeSkill(join(cwd, ".hasilan-code", "skills"), "win-skill", "hcode wins");
			writeSkill(join(cwd, ".claude", "skills"), "win-skill", "claude loses");
			writeSkill(join(cwd, ".codex", "skills"), "codex-skill", "codex skill");
			writeSkill(join(homeDir, ".claude", "skills"), "home-claude-skill", "home claude skill");

			writeCommand(join(cwd, ".hasilan-code", "commands"), "ship", "Ship command");
			writeCommand(join(cwd, ".claude", "commands"), "audit", "Audit command");

			const trustedLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }),
			});
			await trustedLoader.reload();

			expect(trustedLoader.getAgentsFiles().agentsFiles.map((f) => f.content)).toEqual([
				"project agents",
				"project claude",
				"Always follow tests.",
			]);
			const trustedSkills = new Map(trustedLoader.getSkills().skills.map((s) => [s.name, s]));
			expect(trustedSkills.get("win-skill")?.description).toBe("hcode wins");
			expect(trustedSkills.get("win-skill")?.sourceInfo.scope).toBe("project");
			expect(trustedSkills.get("codex-skill")?.sourceInfo.scope).toBe("project");
			expect(trustedSkills.get("home-claude-skill")?.sourceInfo.scope).toBe("user");
			expect(
				trustedLoader
					.getPrompts()
					.prompts.map((p) => p.name)
					.sort(),
			).toEqual(["audit", "ship"]);

			const untrustedLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
			});
			await untrustedLoader.reload();

			expect(untrustedLoader.getAgentsFiles().agentsFiles.map((f) => f.content)).toEqual([
				"project agents",
				"project claude",
			]);
			expect(untrustedLoader.getSkills().skills.map((s) => s.name)).toEqual(["home-claude-skill"]);
			expect(untrustedLoader.getPrompts().prompts).toEqual([]);
		});
	});
});
