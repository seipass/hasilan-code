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

import { AntigravityChildWorkTracker } from "../src/server/external-agents/antigravity-child-work.ts";
import {
	antigravityCliTarget,
	checkAntigravityCliUpdate,
	parseAntigravityCliRelease,
} from "../src/server/external-agents/antigravity-cli-release.ts";
import {
	ANTIGRAVITY_EDIT_DIFF_OMITTED,
	buildAntigravityEditPatch,
	isAntigravitySnippetPatch,
} from "../src/server/external-agents/antigravity-edit-location.ts";
import {
	isAntigravityUsageSupportedVersion,
	parseAntigravityUsageOutput,
} from "../src/server/external-agents/antigravity-usage-limits.ts";

describe("Antigravity Usage Limits, Edit Location, Child Work & Release Checker", () => {
	it("parses agy usage --json output and checks minimum version 1.5.22", () => {
		expect(isAntigravityUsageSupportedVersion("1.5.21")).toBe(false);
		expect(isAntigravityUsageSupportedVersion("1.5.22")).toBe(true);
		expect(isAntigravityUsageSupportedVersion("1.5.29")).toBe(true);

		const stdout = JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini",
							buckets: [
								{
									id: "b1",
									window: "5h",
									remaining_fraction: 0.72,
									reset_time: "2026-12-13T10:00:00Z",
								},
								{
									id: "b2",
									window: "weekly",
									remaining_fraction: 1.0,
									reset_time: "1970-01-01T00:00:00Z",
								},
							],
						},
					],
				},
			},
		});

		const res = parseAntigravityUsageOutput(stdout, "2026-12-13T03:00:00Z", "dev@example.com");
		expect(res.available).toBe(true);
		if (res.available) {
			expect(res.accountEmail).toBe("dev@example.com");
			expect(res.windows).toEqual([
				{
					id: "b1",
					kind: "session",
					label: "Gemini · 5-hour",
					usedPercent: 28,
					resetsAt: "2026-12-13T10:00:00.000Z",
					windowDurationMins: 300,
				},
				{
					id: "b2",
					kind: "weekly",
					label: "Gemini · Weekly",
					usedPercent: 0,
					windowDurationMins: 10080,
				},
			]);
		}
	});

	it("builds line-numbered unified diffs from pre-edit snapshots and handles multi-chunk line shifts", () => {
		const preEdit = ["line 1", "line 2", "const a = 1;", "line 4", "line 5", "const b = 2;", "line 7"].join("\n");

		const patch = buildAntigravityEditPatch({
			path: "src/app.ts",
			rawInput: {
				replacement_chunks: [
					{
						target_content: "const a = 1;",
						replacement_content: "const a = 10;\nconst a2 = 20;",
						start_line: 1,
						end_line: 4,
					},
					{
						target_content: "const b = 2;",
						replacement_content: "const b = 200;",
						start_line: 5,
						end_line: 7,
					},
				],
			},
			readPreEditFile: () => preEdit,
		});

		expect(typeof patch).toBe("string");
		if (typeof patch === "string") {
			expect(isAntigravitySnippetPatch(patch)).toBe(false);
			expect(patch).toContain("@@ -3,1 +3,2 @@");
			expect(patch).toContain("@@ -6,1 +7,1 @@");
			expect(patch).toContain("-const a = 1;");
			expect(patch).toContain("+const a2 = 20;");
		}

		// Without pre-edit snapshot, falls back to snippet patch
		const snippet = buildAntigravityEditPatch({
			path: "src/app.ts",
			rawInput: { TargetContent: "const a = 1;", ReplacementContent: "const a = 2;" },
		});
		expect(typeof snippet).toBe("string");
		if (typeof snippet === "string") {
			expect(isAntigravitySnippetPatch(snippet)).toBe(true);
		}

		// Mixed placed + unplaced is omitted
		const mixed = buildAntigravityEditPatch({
			path: "src/app.ts",
			rawInput: {
				ReplacementChunks: [
					{ TargetContent: "const a = 1;", ReplacementContent: "const a = 2;" },
					{ TargetContent: "not in file", ReplacementContent: "still not in file" },
				],
			},
			readPreEditFile: () => preEdit,
		});
		expect(mixed).toBe(ANTIGRAVITY_EDIT_DIFF_OMITTED);
	});

	it("tracks live Antigravity Swarm/subagent child sessions and emits delegation/state events", () => {
		const tracker = new AntigravityChildWorkTracker();
		const startEvents = tracker.observeToolCall({
			parentSessionId: "parent-1",
			toolCallId: "tc-sub-1",
			toolName: "subagent",
			update: {
				title: "Running invoke_subagent",
				status: "in_progress",
				rawInput: {
					name: "researcher",
					model: "gemini-3.8-flash",
					prompt: "Audit external-agents",
				},
			},
		});
		expect(startEvents.some((e) => e.type === "delegation")).toBe(true);
		expect(startEvents.some((e) => e.type === "state" && e.status === "running")).toBe(true);

		const endEvents = tracker.observeToolCall({
			parentSessionId: "parent-1",
			toolCallId: "tc-sub-1",
			toolName: "subagent",
			update: {
				status: "completed",
				rawOutput: {
					sessionId: "child-real-99",
					summary: "All checks green",
				},
			},
		});
		expect(endEvents).toEqual([
			{
				type: "state",
				childSessionId: "child-real-99",
				parentSessionId: "parent-1",
				status: "completed",
				result: "All checks green",
				title: "researcher (gemini-3.8-flash)",
			},
		]);
		expect(tracker.getSnapshot()).toHaveLength(1);
		expect(tracker.getSnapshot()[0]?.childSessionId).toBe("child-real-99");
	});

	it("validates Antigravity CLI release manifests and detects updates", async () => {
		expect(antigravityCliTarget("linux", "x64")).toBe("linux_amd64");
		expect(antigravityCliTarget("darwin", "arm64")).toBe("darwin_arm64");
		expect(antigravityCliTarget("linux", "x64", true)).toBe("linux_amd64_musl");

		const validManifest = {
			version: "1.6.0",
			url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-12345/linux-x64/cli_linux_x64.tar.gz",
			sha512: "a".repeat(128),
		};
		expect(parseAntigravityCliRelease(validManifest, "linux", "x64")?.version).toBe("1.6.0");
		expect(
			parseAntigravityCliRelease({ ...validManifest, url: "https://evil.example.com/cli.tar.gz" }, "linux", "x64"),
		).toBeNull();

		const update = await checkAntigravityCliUpdate({
			currentVersion: "1.5.29",
			platform: "linux",
			arch: "x64",
			fetchImpl: (async () =>
				new Response(JSON.stringify(validManifest), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				})) as typeof fetch,
		});
		expect(update.updateAvailable).toBe(true);
		expect(update.latestVersion).toBe("1.6.0");
	});
});
