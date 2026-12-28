import type { Api, Model } from "@hasilan-code/pi-ai";
import type { BeforeAgentStartEvent, SessionManager } from "@hasilan-code/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	type HarnessModeSetupContext,
	type HarnessSystemPromptPolicy,
	suppressesDefaultPromptGuidelines,
} from "../src/server/plugins/harness-mode.ts";
import type { SessionDescriptor } from "../src/server/session-registry.ts";
import {
	applyBeforeAgentStartPromptPolicy,
	MINIMAL_SYSTEM_PROMPT_POLICY,
	resolveAppendSystemPrompt,
	resolveResourceLoaderPromptFlags,
	resolveSystemPromptPolicy,
	STANDARD_SYSTEM_PROMPT_POLICY,
} from "../src/server/system-prompt-policy.ts";

function makeSetupCtx(overrides?: Partial<SessionDescriptor>): HarnessModeSetupContext {
	const descriptor: SessionDescriptor = {
		sessionId: "sess-1",
		workspaceId: "ws-1",
		cwd: "/tmp/project",
		path: "/tmp/agent/sessions/sess-1.jsonl",
		materialized: true,
		availability: "ready",
		...overrides,
	};
	return {
		agentDir: "/tmp/agent",
		descriptor,
		manager: {} as SessionManager,
		model: { id: "gpt-5.4", provider: "openai" } as Model<Api>,
		runtimeGoal: () => undefined,
		runtimeSwarm: () => undefined,
	};
}

function makeBeforeAgentStartEvent(): BeforeAgentStartEvent {
	return {
		type: "before_agent_start",
		messageType: "user",
		prompt: "hello",
		systemPrompt: "",
		systemPromptOptions: {
			cwd: "/tmp/project",
			selectedTools: ["write", "bash", "read"],
			hiddenTools: [],
			toolSnippets: {},
			toolGuidelines: {},
			promptGuidelines: [],
			appendSystemPrompt: "",
			sections: {},
			contextFiles: [{ path: "/tmp/project/AGENTS.md", content: "project rules" }],
			skills: [
				{
					name: "demo",
					description: "demo skill",
					filePath: "/tmp/project/skills/demo/SKILL.md",
					baseDir: "/tmp/project/skills/demo",
					sourceInfo: {
						path: "/tmp/project/skills/demo/SKILL.md",
						source: "local",
						scope: "project",
						origin: "top-level",
					},
					disableModelInvocation: false,
				},
			],
		},
	};
}

describe("system-prompt-policy", () => {
	it("resolves standard, minimal, and custom mode policies uniformly", () => {
		expect(resolveSystemPromptPolicy(false)).toBe(STANDARD_SYSTEM_PROMPT_POLICY);
		expect(resolveSystemPromptPolicy(true)).toBe(MINIMAL_SYSTEM_PROMPT_POLICY);

		const exactPolicy: HarnessSystemPromptPolicy = {
			kind: "exact",
			build: (ctx) => `Exact prompt for ${ctx.descriptor.cwd}`,
		};
		expect(resolveSystemPromptPolicy(false, { promptPolicy: exactPolicy })).toBe(exactPolicy);
		expect(suppressesDefaultPromptGuidelines(exactPolicy)).toBe(true);
		expect(suppressesDefaultPromptGuidelines(STANDARD_SYSTEM_PROMPT_POLICY)).toBe(false);
		expect(suppressesDefaultPromptGuidelines({ kind: "structured", includeDefaultGuidelines: false })).toBe(true);
	});

	it("skips context/skills/prompts/themes disk loading for exact policies", () => {
		expect(resolveResourceLoaderPromptFlags({ kind: "exact", build: () => "minimal" })).toEqual({
			noContextFiles: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		expect(
			resolveResourceLoaderPromptFlags({
				kind: "structured",
				includeProjectContext: false,
				includeSkills: false,
			}),
		).toEqual({
			noContextFiles: true,
			noSkills: true,
			noPromptTemplates: false,
			noThemes: false,
		});
		expect(resolveResourceLoaderPromptFlags(STANDARD_SYSTEM_PROMPT_POLICY)).toEqual({
			noContextFiles: false,
			noSkills: false,
			noPromptTemplates: false,
			noThemes: false,
		});
	});

	it("builds an exact forced system prompt and appends role/systemPrompt only when present", () => {
		const policy: HarnessSystemPromptPolicy = {
			kind: "exact",
			build: (ctx) => `Working directory: ${ctx.descriptor.cwd}`,
		};
		const plainCtx = makeSetupCtx();
		expect(resolveAppendSystemPrompt(plainCtx.descriptor, policy, plainCtx)).toEqual([]);
		const plainResult = applyBeforeAgentStartPromptPolicy(makeBeforeAgentStartEvent(), "gpt-5.4", policy, plainCtx, {
			bare: false,
			collectPluginGuidelines: () => ["should not be called"],
		});
		expect(plainResult).toEqual({ systemPrompt: "Working directory: /tmp/project" });

		const roleCtx = makeSetupCtx({ role: "reviewer", systemPrompt: "Focus on security." });
		const roleResult = applyBeforeAgentStartPromptPolicy(makeBeforeAgentStartEvent(), "gpt-5.4", policy, roleCtx, {
			bare: false,
			collectPluginGuidelines: () => [],
		});
		expect(roleResult).toEqual({
			systemPrompt: "Working directory: /tmp/project\n\nAgent role: reviewer\n\nFocus on security.",
		});
	});

	it("configures structured policies with deterministic sorted tools and optional suppression", () => {
		const policy: HarnessSystemPromptPolicy = {
			kind: "structured",
			preamble: "Custom structured preamble.",
			includeDefaultGuidelines: false,
			includeProjectContext: false,
			includeSkills: false,
			addendum: (ctx) => `Mode note for ${ctx.descriptor.workspaceId}`,
		};
		const setupCtx = makeSetupCtx({ role: "builder" });
		expect(resolveAppendSystemPrompt(setupCtx.descriptor, policy, setupCtx)).toEqual([
			"Agent role: builder",
			"Mode note for ws-1",
		]);

		const event = makeBeforeAgentStartEvent();
		const result = applyBeforeAgentStartPromptPolicy(event, "gpt-5.4", policy, setupCtx, {
			bare: false,
			collectPluginGuidelines: () => ["plugin guideline"],
		});
		expect(result).toBeUndefined();
		expect(event.systemPromptOptions.defaultPreamble).toBe("Custom structured preamble.");
		expect(event.systemPromptOptions.includeDocumentation).toBe(false);
		expect(event.systemPromptOptions.contextFiles).toEqual([]);
		expect(event.systemPromptOptions.skills).toEqual([]);
		expect(event.systemPromptOptions.promptGuidelines).toEqual([]);
		expect(event.systemPromptOptions.selectedTools).toEqual(["bash", "read", "write"]);
	});

	it("includes model and plugin guidelines for standard structured policy", () => {
		const event = makeBeforeAgentStartEvent();
		const setupCtx = makeSetupCtx();
		const result = applyBeforeAgentStartPromptPolicy(event, "gpt-5.4", STANDARD_SYSTEM_PROMPT_POLICY, setupCtx, {
			bare: false,
			collectPluginGuidelines: () => ["custom plugin guideline"],
		});
		expect(result).toBeUndefined();
		expect(event.systemPromptOptions.promptGuidelines).toContain("custom plugin guideline");
		expect(
			event.systemPromptOptions.promptGuidelines.some((rule) =>
				rule.includes("inspect the relevant implementation"),
			),
		).toBe(true);
		expect(event.systemPromptOptions.contextFiles).toHaveLength(1);
		expect(event.systemPromptOptions.skills).toHaveLength(1);
	});
});
