import { describe, expect, it } from "vitest";
import { parseComposerCommand, resolveComposerCommands } from "../src/client/slash-command.ts";
import { SWARM_OBJECTIVE_MAX_LENGTH } from "../src/shared/swarm.ts";

describe("shared composer slash commands", () => {
	it("preserves ordinary text, embedded slashes and multiline prompts verbatim", () => {
		for (const text of ["  ordinary message\n", "Use /canvas for the design", "https://example.com/a", "some/path"]) {
			expect(parseComposerCommand(text)).toEqual({ kind: "prompt", text });
		}
	});

	it.each(["canvas", "chat"])("recognizes local /%s without a session or model", (kind) => {
		expect(parseComposerCommand(` \n/${kind}\n `)).toEqual({ kind });
		expect(() => parseComposerCommand(`/${kind} unexpected`)).toThrow("引数");
	});

	it("requires a bounded Hyakki objective and preserves its internal formatting", () => {
		expect(parseComposerCommand(" /hyakki  Implement authentication\nthen review it  ")).toEqual({
			kind: "hyakki",
			objective: "Implement authentication\nthen review it",
		});
		expect(() => parseComposerCommand("/hyakki\n ")).toThrow("使い方");
		expect(parseComposerCommand(`/hyakki ${"a".repeat(SWARM_OBJECTIVE_MAX_LENGTH)}`).kind).toBe("hyakki");
		expect(() => parseComposerCommand(`/hyakki ${"a".repeat(SWARM_OBJECTIVE_MAX_LENGTH + 1)}`)).toThrow("文字以内");
	});

	it("creates goals with shorthand and explicit create", () => {
		expect(parseComposerCommand("/goal Deliver the feature")).toEqual({
			kind: "goal",
			action: { op: "create", objective: "Deliver the feature" },
		});
		expect(parseComposerCommand("/goal create Deliver\nwith review")).toEqual({
			kind: "goal",
			action: { op: "create", objective: "Deliver\nwith review" },
		});
		expect(parseComposerCommand("/goal create pause")).toEqual({
			kind: "goal",
			action: { op: "create", objective: "pause" },
		});
	});

	it("routes continue, pause, stop, resume, and status to the existing swarm and goal rather than creating new objectives", () => {
		expect(parseComposerCommand("/hyakki continue")).toEqual({ kind: "hyakki-continue" });
		expect(parseComposerCommand("/hyakki resume")).toEqual({ kind: "hyakki-continue" });
		expect(parseComposerCommand("/hyakki pause")).toEqual({ kind: "hyakki-pause" });
		expect(parseComposerCommand("/hyakki stop")).toEqual({ kind: "hyakki-pause" });
		expect(parseComposerCommand("/hyakki status")).toEqual({ kind: "hyakki-status" });
		expect(parseComposerCommand("/goal continue")).toEqual({ kind: "goal", action: { op: "resume" } });
		expect(() => parseComposerCommand("/goal continue extra")).toThrow("使い方");
	});

	it.each(["pause", "resume", "drop", "status"])("routes goal lifecycle %s without creating another goal", (op) => {
		expect(parseComposerCommand(`/goal ${op}`)).toEqual({
			kind: "goal",
			action: { op: op === "status" ? "get" : op },
		});
	});

	it("uses status for bare /goal", () => {
		expect(parseComposerCommand("/goal")).toEqual({ kind: "goal", action: { op: "get" } });
	});

	it.each(["/goal --budget 5000 objective", "/goal create --budget 1 objective", "/goal resume --budget 9000"])(
		"rejects removed leading budget syntax: %s",
		(text) => {
			expect(() => parseComposerCommand(text)).toThrow("使い方");
		},
	);

	it("keeps command-like text inside an objective as user content", () => {
		expect(parseComposerCommand("/goal Remove --budget from the API")).toEqual({
			kind: "goal",
			action: { op: "create", objective: "Remove --budget from the API" },
		});
	});

	it.each([
		"/goal create",
		"/goal --budget 20",
		"/goal pause extra",
		"/goal drop --budget 2",
		"/goal status extra",
		"/goal resume unexpected",
		"/goal resume --budget 2 extra",
		"/goal --unknown 2 objective",
	])("rejects malformed goal syntax %s", (text) => {
		expect(() => parseComposerCommand(text)).toThrow();
	});

	it("enforces the existing goal objective limit", () => {
		expect(() => parseComposerCommand(`/goal ${"a".repeat(1024 * 1024 + 1)}`)).toThrow("文字以内");
	});

	it("parses /plan, /split, and /pr commands", () => {
		expect(parseComposerCommand("/plan Add rate limiting to the API")).toEqual({
			kind: "plan",
			task: "Add rate limiting to the API",
		});
		expect(() => parseComposerCommand("/plan   ")).toThrow("使い方");
		expect(parseComposerCommand("/split Fix mobile footer")).toEqual({
			kind: "split",
			task: "Fix mobile footer",
		});
		expect(() => parseComposerCommand("/split   ")).toThrow("使い方");
		expect(parseComposerCommand("/pr")).toEqual({ kind: "pr" });
		expect(parseComposerCommand("/pr Add checkout promo")).toEqual({
			kind: "pr",
			title: "Add checkout promo",
		});
	});

	it.each(["/unknown objective", "/canvas-extra", "/Hyakki objective", "/", "/goal/status"])(
		"reports unknown slash input %s instead of sending it to a model",
		(text) => {
			expect(() => parseComposerCommand(text)).toThrow("不明なコマンド");
		},
	);

	it("parses /compact and external Codex/ACP commands cleanly", () => {
		expect(parseComposerCommand("/compact")).toEqual({ kind: "compact" });
		expect(parseComposerCommand("/compact keep test output")).toEqual({
			kind: "compact",
			instructions: "keep test output",
		});
		expect(parseComposerCommand("/compact", { externalRuntime: "codex-app-server" })).toEqual({ kind: "compact" });
		expect(parseComposerCommand("/review branch main", { externalRuntime: "codex-app-server" })).toEqual({
			kind: "prompt",
			text: "/review branch main",
		});
		expect(parseComposerCommand("/plan add caching", { externalRuntime: "codex-app-server" })).toEqual({
			kind: "prompt",
			text: "/plan add caching",
		});
		expect(
			parseComposerCommand("/my-skill fix lint", {
				externalRuntime: "codex-app-server",
				externalCommands: ["my-skill"],
			}),
		).toEqual({
			kind: "prompt",
			text: "/my-skill fix lint",
		});
		expect(() => parseComposerCommand("/hyakki do it", { externalRuntime: "codex-app-server" })).toThrow(
			"利用できません",
		);
		expect(parseComposerCommand("/goal ship", { externalRuntime: "codex-app-server" })).toEqual({
			kind: "goal",
			action: { op: "create", objective: "ship" },
		});
		expect(parseComposerCommand("/goal ship", { externalRuntime: "acp" })).toEqual({
			kind: "goal",
			action: { op: "create", objective: "ship" },
		});
		expect(parseComposerCommand("/goal pause", { externalRuntime: "acp" })).toEqual({
			kind: "goal",
			action: { op: "pause" },
		});
		expect(() => parseComposerCommand("/unknown-cmd", { externalRuntime: "codex-app-server" })).toThrow(
			"不明なコマンド",
		);
		expect(parseComposerCommand("/custom-acp arg", { externalRuntime: "acp" })).toEqual({
			kind: "prompt",
			text: "/custom-acp arg",
		});
	});

	it("keeps resolveComposerCommands and parseComposerCommand aligned and prioritizes ACP commands on collision", () => {
		const acpCommands = [
			{ name: "goal", description: "ACP goal", source: "acp" as const },
			{ name: "split", description: "ACP split", source: "acp" as const },
			{ name: "plan", description: "ACP plan", source: "acp" as const },
			{ name: "review", description: "ACP review", inputHint: "[path]", source: "acp" as const },
		];

		// When ACP advertises /goal or /split, ACP takes precedence in both picker and execution.
		// Non-colliding Hasilan commands (e.g. /pr, /chat, /canvas) remain owned by Hasilan.
		const collidingCtx = {
			externalRuntime: "acp" as const,
			externalCommands: acpCommands,
			plugins: { goal: true, swarm: true, canvas: true },
		};
		const resolvedColliding = resolveComposerCommands(collidingCtx);
		expect(resolvedColliding.filter((e) => e.command === "/goal")).toHaveLength(1);
		expect(resolvedColliding.find((e) => e.command === "/goal")?.badge).toBe("ACP");
		expect(resolvedColliding.find((e) => e.command === "/split")?.badge).toBe("ACP");
		expect(resolvedColliding.find((e) => e.command === "/pr")?.badge).toBeUndefined();
		expect(resolvedColliding.find((e) => e.command === "/pr")?.icon).toBe("gitPr");
		expect(resolvedColliding.find((e) => e.command === "/plan")?.badge).toBe("ACP");
		expect(resolvedColliding.find((e) => e.command === "/review")?.requiresArg).toBe(true);
		expect(parseComposerCommand("/goal ship", collidingCtx)).toEqual({
			kind: "prompt",
			text: "/goal ship",
		});
		expect(parseComposerCommand("/split branch work", collidingCtx)).toEqual({
			kind: "prompt",
			text: "/split branch work",
		});
		expect(parseComposerCommand("/pr ship it", collidingCtx)).toEqual({
			kind: "pr",
			title: "ship it",
		});

		// When ACP does NOT advertise /goal, Hasilan owns /goal (when goal plugin is enabled).
		const nonCollidingCtx = {
			externalRuntime: "acp" as const,
			externalCommands: [{ name: "review", description: "ACP review", source: "acp" as const }],
			plugins: { goal: true, swarm: true, canvas: false },
		};
		const resolvedNonColliding = resolveComposerCommands(nonCollidingCtx);
		expect(resolvedNonColliding.find((e) => e.command === "/goal")?.badge).toBeUndefined();
		expect(resolvedNonColliding.find((e) => e.command === "/goal")?.icon).toBe("gauge");
		expect(resolvedNonColliding.find((e) => e.command === "/canvas")).toBeUndefined();
		expect(parseComposerCommand("/goal ship", nonCollidingCtx)).toEqual({
			kind: "goal",
			action: { op: "create", objective: "ship" },
		});

		// Codex skills also take precedence on collision, matching ACP behavior.
		const codexCollidingCtx = {
			externalRuntime: "codex-app-server" as const,
			externalCommands: [{ name: "goal", description: "Custom Codex goal skill", source: "codex-skill" as const }],
			plugins: { goal: true, swarm: true, canvas: true },
		};
		const resolvedCodex = resolveComposerCommands(codexCollidingCtx);
		expect(resolvedCodex.filter((e) => e.command === "/goal")).toHaveLength(1);
		expect(resolvedCodex.find((e) => e.command === "/goal")?.badge).toBe("Skill");
		expect(parseComposerCommand("/goal ship", codexCollidingCtx)).toEqual({
			kind: "prompt",
			text: "/goal ship",
		});
	});
});
