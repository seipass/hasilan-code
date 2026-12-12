import { describe, expect, it } from "vitest";
import {
	AntigravityUpdateStepsTracker,
	annotateAntigravityPermissionChoices,
	boundAntigravityToolText,
	buildAcpClientCapabilities,
	buildAntigravitySessionNewMeta,
	extractAntigravityElicitationForm,
	extractAntigravityToolFields,
	extractAntigravityUserInputPrompt,
	isAntigravityAgent,
	isAntigravitySessionModeSupported,
	isAntigravityToolCallError,
	isAntigravityUserInputRequest,
	makeAntigravityUserInputResponse,
	resolveLegacyAntigravityModelFamily,
} from "../src/server/external-agents/antigravity-acp.ts";
import {
	buildCodexAppServerArgs,
	describeCodexMcpElicitation,
	extractCodexMcpToolSurfaceSummary,
	toCodexMcpElicitationResponse,
} from "../src/server/external-agents/codex-compat.ts";

describe("Antigravity ACP deep compatibility", () => {
	it("detects Antigravity agents by id or agentInfo name", () => {
		expect(isAntigravityAgent("antigravity-acp")).toBe(true);
		expect(isAntigravityAgent("agy")).toBe(true);
		expect(isAntigravityAgent("custom", "Antigravity CLI")).toBe(true);
		expect(isAntigravityAgent("codex", "Codex")).toBe(false);
		expect(isAntigravityAgent("opencode", "OpenCode")).toBe(false);
	});

	it("disables fs.writeTextFile and terminal capabilities for Antigravity to preserve native diff edits and sandboxed shell", () => {
		const agyCaps = buildAcpClientCapabilities(true);
		expect(agyCaps.fs).toEqual({ readTextFile: false, writeTextFile: false });
		expect(agyCaps.terminal).toBe(false);

		const stdCaps = buildAcpClientCapabilities(false);
		expect(stdCaps.fs).toEqual({ readTextFile: true, writeTextFile: true });
		expect(stdCaps.terminal).toBe(true);
	});

	it("injects _meta.antigravity.systemPrompt.append on session/new only when advertised", () => {
		const supportedInit = {
			agentCapabilities: {
				_meta: { antigravity: { systemPrompt: { append: true } } },
			},
		};
		expect(buildAntigravitySessionNewMeta(supportedInit, "Follow repo conventions")).toEqual({
			antigravity: { systemPrompt: { append: "Follow repo conventions" } },
		});
		expect(buildAntigravitySessionNewMeta({ agentCapabilities: {} }, "Follow repo conventions")).toBeUndefined();
		expect(buildAntigravitySessionNewMeta(supportedInit, "   ")).toBeUndefined();
	});

	it("maps legacy Antigravity 1.3 model IDs to their listed 1.4+ base family", () => {
		const listed = ["gemini-3.8-flash", "gemini-3.8-pro", "claude-sonnet-4"];
		expect(resolveLegacyAntigravityModelFamily(listed, "gemini-3.8-flash-high")).toBe("gemini-3.8-flash");
		expect(resolveLegacyAntigravityModelFamily(listed, "gemini-3.8-flash")).toBeUndefined();
		expect(resolveLegacyAntigravityModelFamily(listed, "unknown-model")).toBeUndefined();
	});

	it("blocks unsupported Antigravity session modes like yolo and auto_edit", () => {
		const modes = [{ id: "default" }, { id: "plan" }];
		expect(isAntigravitySessionModeSupported("default", modes)).toBe(true);
		expect(isAntigravitySessionModeSupported("plan", modes)).toBe(true);
		expect(isAntigravitySessionModeSupported("yolo", modes)).toBe(false);
		expect(isAntigravitySessionModeSupported("auto_edit", modes)).toBe(false);
		expect(isAntigravitySessionModeSupported("auto", modes)).toBe(false);
		expect(isAntigravitySessionModeSupported("auto", [{ id: "default" }, { id: "auto" }])).toBe(true);
	});

	it("routes interaction_* permission requests as native user input questions and maps responses", () => {
		const req = {
			toolCall: {
				toolCallId: "interaction_42",
				title: "Deploy target?",
				rawInput: { question: "Which environment should I deploy to?" },
			},
			options: [
				{ optionId: "opt_staging", name: "Staging", description: "Safe preview" },
				{ optionId: "opt_prod", name: "Production", description: "Live users" },
			],
		};
		expect(isAntigravityUserInputRequest(req)).toBe(true);
		const prompt = extractAntigravityUserInputPrompt(req);
		expect(prompt).toBeDefined();
		expect(prompt?.question.id).toBe("interaction_42");
		expect(prompt?.question.question).toBe("Which environment should I deploy to?");
		expect(prompt?.question.options).toEqual([
			{ label: "Staging", description: "Safe preview" },
			{ label: "Production", description: "Live users" },
		]);

		expect(makeAntigravityUserInputResponse(prompt!, { interaction_42: ["Production"] })).toEqual({
			outcome: { outcome: "selected", optionId: "opt_prod" },
		});
		expect(makeAntigravityUserInputResponse(prompt!, {})).toEqual({
			outcome: { outcome: "cancelled" },
		});
	});

	it("annotates allow_always choices with agy.security.warning metadata", () => {
		const rawOptions = [
			{ optionId: "once", name: "Allow once", kind: "allow_once" },
			{
				optionId: "always",
				name: "Always allow",
				kind: "allow_always",
				_meta: {
					"agy.security.warning": {
						title: "Shell access",
						message: "Allows arbitrary shell commands in this workspace.",
					},
				},
			},
		];
		const choices = [
			{ id: "once", label: "Allow once", kind: "allow_once" as const },
			{ id: "always", label: "Always allow", kind: "allow_always" as const },
		];
		const annotated = annotateAntigravityPermissionChoices(rawOptions, choices);
		expect(annotated.choices[0]?.label).toBe("Allow once");
		expect(annotated.choices[1]?.label).toBe("Always allow (注意)");
		expect(annotated.warnings).toEqual(["Shell access: Allows arbitrary shell commands in this workspace."]);
	});

	it("parses Antigravity ask_question elicitation forms with numeric qN order and qN_other folding", () => {
		const schema = {
			type: "object",
			properties: {
				q10: {
					type: "array",
					title: "Frameworks",
					items: { type: "string", enum: ["react", "vue"] },
				},
				q10_other: { type: "string", title: "Other" },
				q2: {
					type: "string",
					title: "Language",
					oneOf: [
						{ const: "ts", title: "TypeScript" },
						{ const: "py", title: "Python" },
					],
				},
				q2_other: { type: "string", title: "Other" },
				q1: {
					type: "string",
					title: "Goal",
					description: "What is your main goal?",
					enum: ["speed", "quality"],
				},
			},
		};

		const parsed = extractAntigravityElicitationForm(schema, "Fallback");
		expect(parsed).toBeDefined();
		expect(parsed?.questions.map((q) => q.id)).toEqual(["q1", "q2", "q10"]);
		expect(parsed?.questions[0]?.question).toBe("What is your main goal?");
		expect(parsed?.questions[1]?.question).toBe("Language");
		expect(parsed?.questions[1]?.isOther).toBe(true);
		expect(parsed?.questions[2]?.isOther).toBe(true);

		const response = parsed?.respond({
			q1: ["quality"],
			q2: ["Rust"],
			q10: ["react", "Svelte"],
		});
		expect(response).toEqual({
			action: "accept",
			content: {
				q1: "quality",
				q2_other: "Rust",
				q10: ["react"],
				q10_other: "Svelte",
			},
		});
	});

	it("converts Run update_steps tool calls into ACP plan entries and suppresses raw updates", () => {
		const tracker = new AntigravityUpdateStepsTracker();
		const first = tracker.process({
			sessionUpdate: "tool_call",
			toolCallId: "tc_plan_1",
			title: "Run update_steps",
			kind: "other",
			rawInput: {
				steps: [
					{ title: "Inspect repo", status: "done" },
					{ title: "Run tests", status: "in_progress" },
				],
			},
		});
		expect(first.handled).toBe(true);
		if (first.handled) {
			expect(first.planEntries).toEqual([
				{ content: "Inspect repo", priority: "medium", status: "completed" },
				{ content: "Run tests", priority: "medium", status: "in_progress" },
			]);
		}

		const completion = tracker.process({
			sessionUpdate: "tool_call_update",
			toolCallId: "tc_plan_1",
			status: "completed",
		});
		expect(completion.handled).toBe(true);

		const normalTool = tracker.process({
			sessionUpdate: "tool_call",
			toolCallId: "tc_other",
			title: "Run command",
			kind: "execute",
		});
		expect(normalTool.handled).toBe(false);
	});

	it("extracts native Antigravity tool fields, Swarm names, and flags non-zero exitCode as error", () => {
		const fields = extractAntigravityToolFields({
			kind: "execute",
			title: "Running swarm",
			rawInput: {
				CommandLine: "npm test",
				WorkingDirectory: "/repo",
				TargetFile: "/repo/src/index.ts",
			},
			rawOutput: {
				combinedOutput: "FAIL src/index.test.ts",
				exitCode: 1,
			},
		});
		expect(fields.command).toBe("npm test");
		expect(fields.cwd).toBe("/repo");
		expect(fields.path).toBe("/repo/src/index.ts");
		expect(fields.combinedOutput).toBe("FAIL src/index.test.ts");
		expect(fields.exitCode).toBe(1);
		expect(fields.normalizedToolName).toBe("swarm");

		expect(isAntigravityToolCallError("completed", "execute", 1)).toBe(true);
		expect(isAntigravityToolCallError("completed", "execute", 0)).toBe(false);
		expect(isAntigravityToolCallError("failed", "edit", undefined)).toBe(true);

		const bounded = boundAntigravityToolText("a".repeat(100), 40);
		expect(bounded.length).toBeLessThanOrEqual(40);
		expect(bounded.startsWith("...[truncated]\n")).toBe(true);
	});
});

describe("Codex App Server deep compatibility", () => {
	it("builds app-server args with thread_unload_delay_secs=0 respecting --strict-config", () => {
		expect(buildCodexAppServerArgs([])).toEqual(["app-server", "-c", "thread_unload_delay_secs=0", "--stdio"]);
		expect(buildCodexAppServerArgs(["--strict-config"], "0.150.0")).toEqual([
			"--strict-config",
			"app-server",
			"--stdio",
		]);
		expect(buildCodexAppServerArgs(["--strict-config"], "0.154.0")).toEqual([
			"--strict-config",
			"app-server",
			"-c",
			"thread_unload_delay_secs=0",
			"--stdio",
		]);
		expect(buildCodexAppServerArgs(["-c", "thread_unload_delay_secs=30"])).toEqual([
			"-c",
			"thread_unload_delay_secs=30",
			"app-server",
			"--stdio",
		]);
	});

	it("describes MCP elicitation appName and persistence choices and maps responses cleanly", () => {
		const params = {
			serverName: "mcp_connector_1",
			message: "Allow ChatGPT to use Linear?",
			_meta: {
				persist: ["session", "always"],
			},
			requestedSchema: {
				type: "object",
				properties: {
					persist: {
						type: "string",
						enum: ["once", "session", "always"],
						enumNames: ["Once", "Allow for session", "Always allow"],
					},
				},
				required: ["persist"],
			},
		};

		const desc = describeCodexMcpElicitation(params);
		expect(desc.appName).toBe("Linear");
		expect(desc.isPersistenceOnlyForm).toBe(true);
		expect(desc.choices.map((c) => c.id)).toEqual([
			"accept",
			"acceptForSession",
			"acceptAlways",
			"decline",
			"cancel",
		]);

		expect(toCodexMcpElicitationResponse(params, "accept")).toEqual({
			action: "accept",
			content: { persist: "once" },
			_meta: null,
		});
		expect(toCodexMcpElicitationResponse(params, "acceptForSession")).toEqual({
			action: "accept",
			content: { persist: "session" },
			_meta: { persist: "session" },
		});
		expect(toCodexMcpElicitationResponse(params, "acceptAlways")).toEqual({
			action: "accept",
			content: { persist: "always" },
			_meta: { persist: "always" },
		});
	});

	it("extracts Codex mcpToolCall codex/toolSurface summaries", () => {
		expect(
			extractCodexMcpToolSurfaceSummary({
				result: {
					_meta: {
						"codex/toolSurface": {
							kind: "browserUse",
							screenshot: { pageUrl: "https://example.com/dashboard" },
						},
					},
				},
			}),
		).toBe("Browser: https://example.com/dashboard");

		expect(
			extractCodexMcpToolSurfaceSummary({
				result: {
					_meta: {
						"codex/toolSurface": {
							kind: "computerUse",
							app: { displayName: "Google Chrome" },
						},
					},
				},
			}),
		).toBe("App: Google Chrome");
	});
});
