import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, InMemoryModelsStore } from "@hasilan-code/pi-ai";
import { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { buildExternalContextHandoff, ExternalTurnSession } from "../src/server/external-agents/message-builder.ts";
import { createExecutionRuntimeRegistry } from "../src/server/plugins/execution-runtime.ts";
import { createNativePiRuntimePlugin } from "../src/server/plugins/native-pi-runtime.ts";
import { type ExecutionAdapter, SessionRegistry } from "../src/server/session-registry.ts";
import { TeamManager } from "../src/server/team-manager.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";

describe("mid-thread provider switching across runtime boundaries", () => {
	it("preserves conversation history and hands off prior turns when switching Native Pi -> external -> Native Pi", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-switch-agent-"));
		const workspaceDir = await mkdtemp(join(tmpdir(), "hcode-switch-ws-"));
		const faux = fauxProvider();
		const nativeModel = faux.getModel();
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({ [nativeModel.provider]: { type: "api_key", key: "faux-key" } }),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);

		const capturedHandoffs: string[] = [];
		const runtimes = createExecutionRuntimeRegistry();
		runtimes.register(createNativePiRuntimePlugin(() => modelRuntime));
		runtimes.register({
			id: "mock-external",
			priority: 10,
			matchesProvider: (provider) => provider === "mock-ext",
			isExternal: true,
			assertSelectable: () => {},
			async createAdapter(ctx): Promise<ExecutionAdapter> {
				const listeners = new Set<(event: Parameters<Parameters<ExecutionAdapter["subscribe"]>[0]>[0]) => void>();
				let disposed = false;
				return {
					subscribe(listener) {
						listeners.add(listener);
						return () => listeners.delete(listener);
					},
					async prompt(text) {
						if (disposed) throw new Error("Disposed");
						const handoff = buildExternalContextHandoff(ctx.manager);
						if (handoff) capturedHandoffs.push(handoff);
						const turn = new ExternalTurnSession({
							emit: (event) => {
								for (const l of listeners) l(event);
							},
							manager: ctx.manager,
							provider: "mock-ext",
							modelId: ctx.descriptor.model?.id ?? "ext-1",
							api: "acp",
						});
						turn.beginUserPrompt(text, []);
						turn.appendTextDelta("main", "Implemented by external runtime.");
						turn.settle({ aborted: false });
					},
					async deliverInput() {},
					async injectContext() {
						return false;
					},
					async resumeContext() {},
					hasQueuedInput: () => false,
					mutateQueuedInput: () => false,
					async abort() {},
					async waitForIdle() {},
					clearQueue: () => {},
					getActiveToolNames: () => [],
					getActiveToolSchemas: () => [],
					getCompactionLimits: () => ({ reserveTokens: 0 }),
					getContextUsage: () => undefined,
					async compact() {
						return { tokensBefore: 0, tokensAfter: 0, freedTokens: 0, summary: "" };
					},
					getThinkingLevel: () => "off",
					setThinkingLevel: () => {},
					async setModel() {},
					dispose() {
						disposed = true;
					},
				};
			},
		});

		const registry = new SessionRegistry({
			agentDir,
			workspaceFiles: new WorkspaceFiles(),
			modelRuntime,
			executionRuntimes: runtimes,
		});

		const teams = new TeamManager(registry, { agentDir });

		try {
			await registry.initialize();
			const workspace = await registry.addWorkspace(workspaceDir);
			const session = await registry.create({
				workspaceId: workspace.id,
				model: { provider: nativeModel.provider, id: nativeModel.id },
			});
			await teams.ensureRoot(session.sessionId);

			const waitIdle = async () => {
				const deadline = Date.now() + 8_000;
				while (Date.now() < deadline) {
					if (!registry.get(session.sessionId).currentRun) return;
					await new Promise((resolve) => setTimeout(resolve, 25));
				}
				throw new Error("Timed out waiting for session idle");
			};

			// Turn 1: Native Pi designs the feature
			faux.setResponses([fauxAssistantMessage("Design plan: add retry backoff to HTTP client.")]);
			await teams.prompt(session.sessionId, { text: "Design retry backoff", mode: "prompt" });
			await waitIdle();

			// Switch mid-thread to external runtime
			await registry.setModel(session.sessionId, { provider: "mock-ext", id: "ext-1" });

			// Turn 2: External runtime receives prior Turn 1 context via handoff
			await teams.prompt(session.sessionId, { text: "Now implement the plan", mode: "prompt" });
			await waitIdle();

			expect(capturedHandoffs.length).toBe(1);
			expect(capturedHandoffs[0]).toContain("Design retry backoff");
			expect(capturedHandoffs[0]).toContain("Design plan: add retry backoff to HTTP client.");

			// Switch back to Native Pi mid-thread
			await registry.setModel(session.sessionId, { provider: nativeModel.provider, id: nativeModel.id });

			// Turn 3: Native Pi continues with the unified history including Turn 2
			faux.setResponses([fauxAssistantMessage("Reviewed external implementation.")]);
			await teams.prompt(session.sessionId, { text: "Review what was implemented", mode: "prompt" });
			await waitIdle();

			const page = registry.page(session.sessionId);
			const assistantTexts = page.messages
				.filter((m) => m.role === "assistant")
				.map((m) => JSON.stringify(m.content));
			expect(assistantTexts.length).toBe(3);
			expect(assistantTexts[0]).toContain("Design plan: add retry backoff to HTTP client.");
			expect(assistantTexts[1]).toContain("Implemented by external runtime.");
			expect(assistantTexts[2]).toContain("Reviewed external implementation.");
		} finally {
			await teams.close();
			await registry.close();
			await rm(agentDir, { recursive: true, force: true });
			await rm(workspaceDir, { recursive: true, force: true });
		}
	});
});
