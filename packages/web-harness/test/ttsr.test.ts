import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	fauxThinking,
	InMemoryModelsStore,
} from "@hasilan-code/pi-ai";
import {
	AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import { createEffectScope, type PluginContext } from "../src/server/plugins/kernel.ts";
import { createTtsrExtension, TTSR_CUSTOM_MESSAGE_TYPE, ttsrPlugin } from "../src/server/plugins/ttsr.ts";
import { type ExecutionAdapter, SessionRegistry } from "../src/server/session-registry.ts";
import {
	loadTtsrRules,
	matchesTtsrGlob,
	parseTtsrRuleContent,
	TTSR_MAX_RULE_FILE_BYTES,
	TtsrSessionTracker,
} from "../src/server/ttsr-engine.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { TTSR_ID } from "../src/shared/plugin-profile.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("ttsr-engine frontmatter & discovery", () => {
	it("parses frontmatter with defaults, inline paths, and YAML list paths", () => {
		const inline = parseTtsrRuleContent(
			[
				"---",
				"name: no-any",
				'condition: "/\\bany\\b/i"',
				"scope: text",
				"interruptMode: rewind",
				"repeatMode: cooldown",
				"cooldownTurns: 2",
				'paths: ["packages/web-harness/**", "src/*.ts"]',
				"---",
				"Avoid using `any`.",
			].join("\n"),
			{ filePath: "/repo/.hasilan-code/rules/no-any.md", source: "project" },
		);
		expect(inline.diagnostic).toBeUndefined();
		expect(inline.rule).toBeDefined();
		expect(inline.rule?.name).toBe("no-any");
		expect(inline.rule?.scope).toBe("text");
		expect(inline.rule?.interruptMode).toBe("rewind");
		expect(inline.rule?.repeatMode).toBe("cooldown");
		expect(inline.rule?.cooldownTurns).toBe(2);
		expect(inline.rule?.paths).toEqual(["packages/web-harness/**", "src/*.ts"]);
		expect(inline.rule?.body).toBe("Avoid using `any`.");

		const yamlList = parseTtsrRuleContent(
			[
				"---",
				"condition: foo-bar",
				"paths:",
				"  - packages/agent/**",
				"  - packages/coding-agent/**",
				"---",
				"Body text",
			].join("\n"),
			{ filePath: "/repo/.claude/rules/foo-rule.md", source: "project" },
		);
		expect(yamlList.rule?.name).toBe("foo-rule");
		expect(yamlList.rule?.scope).toBe("all");
		expect(yamlList.rule?.interruptMode).toBe("rewind");
		expect(yamlList.rule?.repeatMode).toBe("once");
		expect(yamlList.rule?.cooldownTurns).toBe(3);
		expect(yamlList.rule?.paths).toEqual(["packages/agent/**", "packages/coding-agent/**"]);
	});

	it("skips regular rules without condition and reports invalid regex/size/symlink escape", async () => {
		const cwd = await makeTempDir("ttsr-cwd-");
		const agentDir = await makeTempDir("ttsr-agent-");
		const outsideDir = await makeTempDir("ttsr-outside-");

		const projectRules = join(cwd, ".hasilan-code", "rules");
		const claudeRules = join(cwd, ".claude", "rules");
		const ompRules = join(cwd, ".omp", "rules");
		const globalRules = join(agentDir, "rules");
		await mkdir(projectRules, { recursive: true });
		await mkdir(claudeRules, { recursive: true });
		await mkdir(ompRules, { recursive: true });
		await mkdir(globalRules, { recursive: true });

		await writeFile(join(projectRules, "normal.md"), "# Regular rule without frontmatter\n");
		await writeFile(join(projectRules, "no-cond.md"), "---\nname: plain\n---\nNo condition here.\n");
		await writeFile(join(projectRules, "bad-regex.md"), "---\ncondition: [unclosed\n---\nInvalid.\n");
		await writeFile(join(projectRules, "ok-project.md"), "---\ncondition: FORBIDDEN\n---\nDo not emit FORBIDDEN.\n");
		await writeFile(join(claudeRules, "ok-claude.md"), "---\ncondition: CLAUDE_TOKEN\n---\nClaude rule.\n");
		await writeFile(join(ompRules, "ok-omp.md"), "---\ncondition: OMP_TOKEN\n---\nOMP rule.\n");
		await writeFile(join(globalRules, "ok-global.md"), "---\ncondition: GLOBAL_TOKEN\n---\nGlobal rule.\n");
		await writeFile(
			join(projectRules, "huge.md"),
			`---\ncondition: HUGE\n---\n${"x".repeat(TTSR_MAX_RULE_FILE_BYTES + 16)}`,
		);

		const outsideRule = join(outsideDir, "escape.md");
		await writeFile(outsideRule, "---\ncondition: ESCAPE\n---\nShould be skipped.\n");
		await symlink(outsideRule, join(projectRules, "escape-link.md"));

		const loaded = loadTtsrRules({ cwd, agentDir });
		expect(loaded.rules.map((r) => r.name)).toEqual(["ok-project", "ok-claude", "ok-omp", "ok-global"]);
		expect(loaded.diagnostics.some((d) => d.filePath.includes("bad-regex.md"))).toBe(true);
		expect(loaded.diagnostics.some((d) => d.filePath.includes("huge.md"))).toBe(true);
		expect(loaded.diagnostics.some((d) => d.filePath.includes("escape-link.md"))).toBe(true);
	});
});

describe("TtsrSessionTracker", () => {
	it("filters by scope, matches across chunk boundaries, and respects once & cooldown", () => {
		const textRule = parseTtsrRuleContent(
			"---\nname: text-once\ncondition: secret-token\nscope: text\n---\nNo secrets.",
			{
				filePath: "/r/text-once.md",
				source: "project",
			},
		).rule!;
		const thinkingRule = parseTtsrRuleContent(
			"---\nname: think-cool\ncondition: bad-plan\nscope: thinking\nrepeatMode: cooldown\ncooldownTurns: 3\n---\nRethink.",
			{ filePath: "/r/think-cool.md", source: "project" },
		).rule!;
		const toolRule = parseTtsrRuleContent(
			'---\nname: tool-glob\ncondition: rm -rf\nscope: tool_args\npaths: ["packages/critical/**"]\n---\nDo not delete.',
			{ filePath: "/r/tool-glob.md", source: "project" },
		).rule!;

		expect(matchesTtsrGlob("/repo/packages/critical/index.ts", "packages/critical/**")).toBe(true);
		expect(matchesTtsrGlob("/repo/packages/other/index.ts", "packages/critical/**")).toBe(false);

		const tracker = new TtsrSessionTracker({
			rules: [textRule, thinkingRule, toolRule],
			cwd: "/repo/workspace",
		});

		// Turn 1: scope isolation & cross-delta matching
		tracker.startTurn();
		expect(tracker.consumeDelta("thinking", "secret-token")).toEqual([]);
		expect(tracker.consumeDelta("text", "secret-")).toEqual([]);
		expect(tracker.consumeDelta("text", "token")).toEqual([textRule]);

		// Thinking rule fires on turn 1
		expect(tracker.consumeDelta("thinking", "bad-plan")).toEqual([thinkingRule]);

		// Tool rule only matches when tool_args path matches glob
		expect(tracker.consumeDelta("tool_args", '{"path":"packages/other/a.ts","cmd":"rm -rf /"}')).toEqual([]);
		tracker.resetBuffers();
		expect(tracker.consumeDelta("tool_args", '{"path":"packages/critical/a.ts","cmd":"rm -rf /"}')).toEqual([
			toolRule,
		]);

		// Turn 2: once rule stays muted, cooldown rule stays muted (1 + 3 = 4)
		tracker.startTurn();
		expect(tracker.consumeDelta("text", "secret-token")).toEqual([]);
		expect(tracker.consumeDelta("thinking", "bad-plan")).toEqual([]);

		// Turn 3: still in cooldown
		tracker.startTurn();
		expect(tracker.consumeDelta("thinking", "bad-plan")).toEqual([]);

		// Turn 4: cooldown expired -> fires again; once rule still muted
		tracker.startTurn();
		expect(tracker.consumeDelta("text", "secret-token")).toEqual([]);
		expect(tracker.consumeDelta("thinking", "bad-plan")).toEqual([thinkingRule]);
	});
});

describe("TTSR mid-stream rewind integration & plugin lifecycle", () => {
	it("rewinds mid-stream via fauxProvider, discards partial output, and retries cleanly", async () => {
		const cwd = await makeTempDir("ttsr-int-cwd-");
		const agentDir = await makeTempDir("ttsr-int-agent-");
		await mkdir(join(cwd, ".hasilan-code", "rules"), { recursive: true });
		await writeFile(
			join(cwd, ".hasilan-code", "rules", "no-forbidden.md"),
			[
				"---",
				"name: no-forbidden",
				"condition: FORBIDDEN_WORD",
				"scope: text",
				"interruptMode: rewind",
				"repeatMode: once",
				"---",
				"Do not output FORBIDDEN_WORD. Use ALLOWED_WORD instead.",
			].join("\n"),
		);

		const faux = fauxProvider();
		const model = faux.getModel();
		let calls = 0;

		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider({
			...faux.provider,
			streamSimple: (_m, context, options) => {
				calls++;
				const stream = createAssistantMessageEventStream();
				const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
				void (async () => {
					await tick();
					const makeMsg = (text: string, stopReason: "stop" | "aborted" = "stop") => ({
						role: "assistant" as const,
						content: [{ type: "text" as const, text }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason,
						timestamp: Date.now(),
					});
					stream.push({ type: "start", partial: makeMsg("") });
					const chunks =
						calls === 1
							? ["Here is ", "FORBIDDEN_WORD", " trailing text"]
							: [
									context.messages.some(
										(m) =>
											m.role === "user" &&
											typeof m.content !== "string" &&
											m.content.some(
												(c) => c.type === "text" && c.text.includes("Use ALLOWED_WORD instead."),
											),
									)
										? "ALLOWED_WORD"
										: "MISSING_INJECTION",
								];
					let acc = "";
					for (const chunk of chunks) {
						await tick();
						if (options?.signal?.aborted) {
							stream.push({ type: "error", reason: "aborted", error: makeMsg(acc, "aborted") });
							return;
						}
						acc += chunk;
						stream.push({ type: "text_delta", contentIndex: 0, delta: chunk, partial: makeMsg(acc) });
					}
					await tick();
					if (options?.signal?.aborted) {
						stream.push({ type: "error", reason: "aborted", error: makeMsg(acc, "aborted") });
						return;
					}
					stream.push({ type: "done", reason: "stop", message: makeMsg(acc, "stop") });
				})();
				return stream;
			},
		});

		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			extensionFactories: [createTtsrExtension({ cwd, agentDir })],
		});
		await resourceLoader.reload();

		const sessionManager = SessionManager.inMemory(cwd);
		const settingsManager = SettingsManager.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRuntime,
			resourceLoader,
			sessionManager,
			settingsManager,
		});
		await session.bindExtensions({});
		expect(session).toBeInstanceOf(AgentSession);

		const rewoundEvents: Array<{ reason: string; attempt: number }> = [];
		session.subscribe((event) => {
			if (event.type === "stream_rewound") {
				rewoundEvents.push({ reason: event.reason, attempt: event.attempt });
			}
		});

		await session.prompt("Say the word");

		expect(calls).toBe(2);
		expect(rewoundEvents).toEqual([{ reason: "ttsr:no-forbidden", attempt: 1 }]);

		const assistants = session.state.messages.filter((m) => m.role === "assistant");
		expect(assistants).toHaveLength(1);
		expect(assistants[0].content).toEqual([{ type: "text", text: "ALLOWED_WORD" }]);

		const customInjections = session.state.messages.filter(
			(m) => m.role === "custom" && m.customType === TTSR_CUSTOM_MESSAGE_TYPE,
		);
		expect(customInjections).toHaveLength(1);

		session.dispose();
	});

	it("handles warn_after_turn without rewinding", async () => {
		const cwd = await makeTempDir("ttsr-warn-cwd-");
		const agentDir = await makeTempDir("ttsr-warn-agent-");
		await mkdir(join(cwd, ".hasilan-code", "rules"), { recursive: true });
		await writeFile(
			join(cwd, ".hasilan-code", "rules", "soft-warn.md"),
			[
				"---",
				"name: soft-warn",
				"condition: soft-trigger",
				"scope: thinking",
				"interruptMode: warn_after_turn",
				"---",
				"Consider checking edge cases next turn.",
			].join("\n"),
		);

		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage([fauxThinking("soft-trigger noted"), { type: "text", text: "All good." }]),
		]);
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);

		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			extensionFactories: [createTtsrExtension({ cwd, agentDir })],
		});
		await resourceLoader.reload();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: faux.getModel(),
			modelRuntime,
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
		});
		await session.bindExtensions({});

		const rewoundCount = { value: 0 };
		session.subscribe((event) => {
			if (event.type === "stream_rewound") rewoundCount.value++;
		});

		await session.prompt("Think about it");

		expect(rewoundCount.value).toBe(0);
		expect(faux.state.callCount).toBe(1);
		const warnings = session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === TTSR_CUSTOM_MESSAGE_TYPE);
		expect(warnings).toHaveLength(1);

		session.dispose();
	});

	it("activates ttsrPlugin, serves GET /api/ttsr/rules, and disposes cleanly via EffectScope", async () => {
		const cwd = await makeTempDir("ttsr-plugin-cwd-");
		const agentDir = await makeTempDir("ttsr-plugin-agent-");
		await mkdir(join(cwd, ".hasilan-code", "rules"), { recursive: true });
		await writeFile(join(cwd, ".hasilan-code", "rules", "demo.md"), "---\ncondition: DEMO\n---\nDemo rule.\n");

		const plugin = ttsrPlugin();
		const scope = createEffectScope();
		let piExtCount = 0;
		const apiHandlers: Array<
			(req: IncomingMessage, res: ServerResponse, url: URL, parts: string[]) => boolean | Promise<boolean>
		> = [];

		const ctx: PluginContext = {
			pluginId: TTSR_ID,
			agentDir,
			scope,
			config: {
				getSync: () => undefined,
				get: async () => undefined,
				set: async (value) => value,
				patch: async (partial) => partial,
				delete: async () => false,
			},
			secrets: {
				get: async () => undefined,
				set: async () => {},
				delete: async () => false,
				has: async () => false,
				keys: async () => [],
			},
			getService: (key) => {
				if (key === CORE_SERVICES.files) {
					return { getWorkspaceRoot: (id: string) => (id === "ws-1" ? cwd : "/missing") } as never;
				}
				return undefined;
			},
			requireService: () => {
				throw new Error("unexpected");
			},
			provideService: () => () => {},
			onServiceAvailable: () => () => {},
			registerTools: () => () => {},
			registerHarnessMode: () => () => {},
			registerPiExtension: () => {
				piExtCount++;
				return scope.onDispose(() => {
					piExtCount--;
				});
			},
			registerContext: () => () => {},
			registerHooks: () => () => {},
			registerProviders: () => () => {},
			registerApi: (handler) => {
				apiHandlers.push(handler);
				return scope.onDispose(() => {
					const idx = apiHandlers.indexOf(handler);
					if (idx !== -1) apiHandlers.splice(idx, 1);
				});
			},
			registerWebSocket: () => () => {},
			registerPanel: () => () => {},
			registerClientModule: () => () => {},
			registerTheme: () => () => {},
			registerSessionStorage: async () => () => {},
			registerActivityReporter: () => () => {},
			registerConfigHandler: () => () => {},
			onSessionClose: () => () => {},
		};

		await plugin.activate(ctx);
		expect(piExtCount).toBe(1);
		expect(apiHandlers).toHaveLength(1);

		let statusCode = 0;
		let body = "";
		const mockReq = { method: "GET" } as IncomingMessage;
		const mockRes = {
			writeHead: (code: number) => {
				statusCode = code;
				return mockRes;
			},
			end: (chunk?: string) => {
				body = chunk ?? "";
			},
			setHeader: () => mockRes,
		} as unknown as ServerResponse;

		const handled = await apiHandlers[0](
			mockReq,
			mockRes,
			new URL("http://localhost/api/ttsr/rules?workspaceId=ws-1"),
			["api", "ttsr", "rules"],
		);
		expect(handled).toBe(true);
		expect(statusCode).toBe(200);
		const parsed = JSON.parse(body) as { rules: Array<{ name: string; condition: string }> };
		expect(parsed.rules).toHaveLength(1);
		expect(parsed.rules[0].name).toBe("demo");
		expect(parsed.rules[0].condition).toBe("DEMO");

		await scope.dispose();
		expect(piExtCount).toBe(0);
		expect(apiHandlers).toHaveLength(0);
	});

	it("removes orphaned partial assistant messages from SessionRegistry live projection on stream_rewound", async () => {
		const cwd = await makeTempDir("ttsr-proj-cwd-");
		const agentDir = await makeTempDir("ttsr-proj-agent-");
		const listeners = new Set<(event: AgentSessionEvent) => void>();
		const emit = (event: AgentSessionEvent) => {
			for (const listener of listeners) listener(event);
		};

		let messagesAfterRewind: Array<{ role: string; partial?: boolean; content: unknown }> = [];
		const makeAssistant = (text: string, stopReason: "stop" | "aborted" = "stop") => ({
			role: "assistant" as const,
			content: [{ type: "text" as const, text }],
			api: "openai-responses" as const,
			provider: "openai",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			timestamp: Date.now(),
		});

		const files = new WorkspaceFiles();
		let createdSessionId = "";
		const registry = new SessionRegistry({
			agentDir,
			workspaceFiles: files,
			adapterFactory: async (_descriptor, manager): Promise<ExecutionAdapter> => ({
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				async prompt(text: string) {
					const userMessage = {
						role: "user" as const,
						content: [{ type: "text" as const, text }],
						timestamp: Date.now(),
					};
					manager.appendMessage(userMessage);
					emit({ type: "message_start", message: userMessage });
					emit({ type: "message_end", message: userMessage });

					// Attempt 1 starts streaming partial text then gets rewound.
					const partial = makeAssistant("FORBIDDEN partial");
					emit({ type: "message_start", message: partial });
					emit({
						type: "message_update",
						message: partial,
						assistantMessageEvent: {
							type: "text_delta",
							contentIndex: 0,
							delta: "FORBIDDEN partial",
							partial,
						},
					});
					const beforeRewind = registry.projection(createdSessionId).messages;
					expect(beforeRewind.some((m) => m.role === "assistant" && m.partial)).toBe(true);

					emit({ type: "stream_rewound", reason: "ttsr:no-forbidden", attempt: 1 });
					messagesAfterRewind = registry.projection(createdSessionId).messages.slice();

					// Attempt 2 completes cleanly.
					const finalAssistant = makeAssistant("Clean retry");
					manager.appendMessage(finalAssistant);
					emit({ type: "message_start", message: finalAssistant });
					emit({ type: "message_end", message: finalAssistant });
					emit({ type: "agent_settled", aborted: false });
				},
				async deliverInput() {},
				async injectContext() {
					return false;
				},
				async resumeContext() {},
				hasQueuedInput() {
					return false;
				},
				mutateQueuedInput() {
					return false;
				},
				async abort() {},
				async waitForIdle() {},
				clearQueue() {},
				getActiveToolNames() {
					return [];
				},
				async setModel() {},
				dispose() {
					listeners.clear();
				},
			}),
		});
		await registry.initialize();
		try {
			const workspace = await registry.addWorkspace(cwd);
			const descriptor = await registry.create({ workspaceId: workspace.id });
			createdSessionId = descriptor.sessionId;
			await registry.execute(createdSessionId, "run-1", "hi", new AbortController().signal);

			// Partial assistant message must be removed immediately upon stream_rewound.
			expect(messagesAfterRewind.filter((m) => m.role === "assistant")).toEqual([]);

			const finalMessages = registry.projection(createdSessionId).messages;
			const finalAssistants = finalMessages.filter((m) => m.role === "assistant");
			expect(finalAssistants).toHaveLength(1);
			expect(finalAssistants[0].partial).toBe(false);
			expect(finalAssistants[0].content).toEqual([{ type: "text", text: "Clean retry" }]);
		} finally {
			await registry.close();
		}
	});
});
