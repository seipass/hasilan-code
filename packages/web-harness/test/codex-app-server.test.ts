import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { registerExternalApprovalSurfaceHandler } from "../src/server/external-agents/approval-surface.ts";
import { ExternalAgentsService, mapThinkingLevelToCodexEffort } from "../src/server/external-agents/store.ts";
import { ModelCatalogService } from "../src/server/model-catalog.ts";
import { registerActionPlanSurfaceHandler } from "../src/server/plugins/action-plan.ts";
import { createExecutionRuntimeRegistry } from "../src/server/plugins/execution-runtime.ts";
import { registerExternalAgentRuntimes } from "../src/server/plugins/external-agents.ts";
import { createNativePiRuntimePlugin } from "../src/server/plugins/native-pi-runtime.ts";
import { fileSessionStorage } from "../src/server/plugins/session-storage.ts";
import { type RegistryOptions, SessionRegistry } from "../src/server/session-registry.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { acpProviderId, CODEX_APP_SERVER_PROVIDER } from "../src/shared/external-agents.ts";

function createExternalRegistry(options: RegistryOptions & { externalAgents: ExternalAgentsService }): SessionRegistry {
	const { externalAgents, ...rest } = options;
	const executionRuntimes = createExecutionRuntimeRegistry();
	executionRuntimes.register(createNativePiRuntimePlugin(() => rest.modelRuntime));
	registerExternalAgentRuntimes(executionRuntimes, externalAgents);
	const registry = new SessionRegistry({ ...rest, executionRuntimes });
	registerExternalApprovalSurfaceHandler(registry.surfaces);
	registerActionPlanSurfaceHandler(registry.surfaces);
	return registry;
}

const CODEX_MOCK_SCRIPT = `
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.MOCK_CODEX_LOG;
const mode = process.env.MOCK_CODEX_MODE || "interactive";
const threadCounterStart = Number(process.env.MOCK_CODEX_START_COUNT || "1");
let threadCount = threadCounterStart;
let currentThreadId = null;
let currentTurnId = null;
let aborted = false;

function record(entry) {
  if (logPath) {
    const prev = (() => { try { return readFileSync(logPath, "utf8"); } catch { return ""; } })();
    writeFileSync(logPath, prev + JSON.stringify(entry) + "\\n");
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

let nextServerReqId = 9000;
const serverPending = new Map();

function askServer(method, params) {
  const id = nextServerReqId++;
  return new Promise((resolve) => {
    serverPending.set(id, resolve);
    send({ id, method, params });
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if ("id" in msg && !msg.method) {
    const resolve = serverPending.get(msg.id);
    if (resolve) {
      serverPending.delete(msg.id);
      resolve(msg.result);
    }
    return;
  }
  record({ argv: process.argv.slice(2), method: msg.method, params: msg.params });

  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock-codex/0.171.0" } });
    return;
  }
  if (msg.method === "model/list") {
    send({
      id: msg.id,
      result: {
        data: [
          {
            id: "gpt-5.3-codex",
            model: "gpt-5.3-codex",
            displayName: "GPT-5.3 Codex",
            description: "Codex coding model",
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [
              { reasoningEffort: "low", description: "Fast" },
              { reasoningEffort: "medium", description: "Balanced" },
              { reasoningEffort: "high", description: "Deep" },
              { reasoningEffort: "xhigh", description: "Max" }
            ],
            serviceTiers: [
              { id: "default", name: "Standard" },
              { id: "fast", name: "Fast", description: "Priority speed" }
            ],
            defaultServiceTier: "default",
            inputModalities: ["text", "image"]
          }
        ],
        nextCursor: null
      }
    });
    return;
  }
  if (msg.method === "skills/list") {
    send({
      id: msg.id,
      result: {
        data: [
          {
            cwd: msg.params?.cwds?.[0] || process.cwd(),
            skills: [
              {
                name: "security-audit",
                description: "Audit code for security issues",
                path: "/skills/security-audit/SKILL.md",
                enabled: true
              }
            ]
          }
        ]
      }
    });
    return;
  }
  if (msg.method === "account/read") {
    send({
      id: msg.id,
      result: {
        account: { type: "chatgpt", email: "dev@example.com" }
      }
    });
    return;
  }
  if (msg.method === "review/start") {
    currentTurnId = "turn_review_" + Date.now();
    send({ id: msg.id, result: { turn: { id: currentTurnId, items: [], status: "inProgress" }, reviewThreadId: currentThreadId } });
    send({
      method: "item/completed",
      params: {
        threadId: currentThreadId,
        turnId: currentTurnId,
        item: { id: "rev_enter", type: "enteredReviewMode", review: JSON.stringify(msg.params?.target) }
      }
    });
    send({
      method: "item/completed",
      params: {
        threadId: currentThreadId,
        turnId: currentTurnId,
        item: { id: "rev_exit", type: "exitedReviewMode", review: "LGTM: no issues found" }
      }
    });
    send({
      method: "turn/completed",
      params: { threadId: currentThreadId, turn: { id: currentTurnId, items: [], status: "completed", error: null } }
    });
    return;
  }
  if (msg.method === "thread/start") {
    currentThreadId = "thr_" + (threadCount++);
    send({
      id: msg.id,
      result: {
        approvalPolicy: msg.params?.approvalPolicy || "on-request",
        approvalsReviewer: "user",
        cwd: msg.params?.cwd || process.cwd(),
        model: msg.params?.model || "gpt-5.3-codex",
        modelProvider: "openai",
        sandbox: { type: "workspaceWrite" },
        thread: { id: currentThreadId }
      }
    });
    return;
  }
  if (msg.method === "thread/resume") {
    currentThreadId = msg.params?.threadId || "thr_resumed";
    send({
      id: msg.id,
      result: {
        approvalPolicy: msg.params?.approvalPolicy || "on-request",
        approvalsReviewer: "user",
        cwd: msg.params?.cwd || process.cwd(),
        model: msg.params?.model || "gpt-5.3-codex",
        modelProvider: "openai",
        sandbox: { type: "workspaceWrite" },
        thread: { id: currentThreadId }
      }
    });
    return;
  }
  if (msg.method === "thread/compact/start") {
    const compactTurnId = "turn_compact_" + Date.now();
    send({ id: msg.id, result: {} });
    send({
      method: "turn/started",
      params: { threadId: msg.params?.threadId || currentThreadId, turn: { id: compactTurnId, items: [], status: "inProgress", error: null } }
    });
    send({
      method: "item/started",
      params: {
        threadId: msg.params?.threadId || currentThreadId,
        turnId: compactTurnId,
        item: { id: "compact_1", type: "contextCompaction" }
      }
    });
    if (mode === "compact_fail") {
      send({
        method: "turn/completed",
        params: {
          threadId: msg.params?.threadId || currentThreadId,
          turn: { id: compactTurnId, items: [], status: "failed", error: { message: "Compaction failed upstream" } }
        }
      });
      return;
    }
    send({
      method: "item/completed",
      params: {
        threadId: msg.params?.threadId || currentThreadId,
        turnId: compactTurnId,
        item: { id: "compact_1", type: "contextCompaction" }
      }
    });
    send({
      method: "thread/compacted",
      params: { threadId: msg.params?.threadId || currentThreadId, turnId: compactTurnId }
    });
    send({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: msg.params?.threadId || currentThreadId,
        turnId: compactTurnId,
        tokenUsage: {
          modelContextWindow: 200000,
          last: {
            inputTokens: 40,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 40
          },
          total: {
            inputTokens: 160,
            cachedInputTokens: 20,
            cacheWriteInputTokens: 0,
            outputTokens: 35,
            reasoningOutputTokens: 10,
            totalTokens: 195
          }
        }
      }
    });
    send({
      method: "turn/completed",
      params: { threadId: msg.params?.threadId || currentThreadId, turn: { id: compactTurnId, items: [], status: "completed", error: null } }
    });
    return;
  }
  if (msg.method === "turn/steer") {
    send({ id: msg.id, result: { turnId: currentTurnId } });
    send({
      method: "item/agentMessage/delta",
      params: { threadId: currentThreadId, turnId: currentTurnId, itemId: "msg_1", delta: " [steered]" }
    });
    return;
  }
  if (msg.method === "turn/interrupt") {
    aborted = true;
    send({ id: msg.id, result: {} });
    send({
      method: "turn/completed",
      params: { threadId: currentThreadId, turn: { id: currentTurnId, items: [], status: "interrupted", error: null } }
    });
    return;
  }
  if (msg.method === "turn/start") {
    aborted = false;
    currentTurnId = "turn_" + Date.now();
    send({ id: msg.id, result: { turn: { id: currentTurnId, items: [], status: "inProgress" } } });

    send({
      method: "item/started",
      params: {
        threadId: currentThreadId,
        turnId: currentTurnId,
        item: { id: "reason_1", type: "reasoning", summary: [], content: [] }
      }
    });
    send({
      method: "item/reasoning/summaryTextDelta",
      params: { threadId: currentThreadId, turnId: currentTurnId, itemId: "reason_1", summaryIndex: 0, delta: "Checking files" }
    });

    if (mode === "hold_for_abort") {
      await askServer("item/commandExecution/requestApproval", {
        threadId: currentThreadId,
        turnId: currentTurnId,
        itemId: "cmd_hold",
        startedAtMs: Date.now(),
        command: "sleep 10",
        cwd: msg.params?.cwd || process.cwd(),
        reason: "Need to wait"
      });
      return;
    }

    if (mode === "parity") {
      send({
        method: "model/rerouted",
        params: { threadId: currentThreadId, turnId: currentTurnId, fromModel: "gpt-5.3-codex", toModel: "gpt-5.4-codex", reason: "highRiskCyberActivity" }
      });
      send({
        method: "item/plan/delta",
        params: { threadId: currentThreadId, turnId: currentTurnId, itemId: "plan_1", delta: "Step 1: Inspect\\n" }
      });
      send({
        method: "item/completed",
        params: { threadId: currentThreadId, turnId: currentTurnId, item: { id: "plan_1", type: "plan", text: "Step 1: Inspect\\nStep 2: Fix" } }
      });
      send({
        method: "item/started",
        params: { threadId: currentThreadId, turnId: currentTurnId, item: { id: "collab_1", type: "collabAgentToolCall", tool: "spawnAgent", status: "inProgress", prompt: "Inspect tests", model: "gpt-5.3-codex", senderThreadId: currentThreadId, receiverThreadIds: [], agentsStates: {} } }
      });
      send({
        method: "item/completed",
        params: { threadId: currentThreadId, turnId: currentTurnId, item: { id: "collab_1", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", prompt: "Inspect tests", model: "gpt-5.3-codex", senderThreadId: currentThreadId, receiverThreadIds: ["thr_sub_1"], agentsStates: {} } }
      });
      const fileApproval = await askServer("item/fileChange/requestApproval", {
        threadId: currentThreadId,
        turnId: currentTurnId,
        itemId: "fc_1",
        grantRoot: msg.params?.cwd || process.cwd(),
        reason: "Apply edit"
      });
      record({ fileApproval });
      const elicitation = await askServer("mcpServer/elicitation/request", {
        threadId: currentThreadId,
        turnId: currentTurnId,
        serverName: "github-mcp",
        environmentId: null,
        mode: "form",
        _meta: null,
        message: "Provide PR options",
        requestedSchema: {
          type: "object",
          properties: {
            draft: { type: "boolean", title: "Draft PR" },
            reviewers: { type: "integer", title: "Reviewer count" }
          }
        }
      });
      record({ elicitation });
      send({
        method: "item/agentMessage/delta",
        params: { threadId: currentThreadId, turnId: currentTurnId, itemId: "msg_p1", delta: "Parity Codex done" }
      });
      send({
        method: "turn/completed",
        params: { threadId: currentThreadId, turn: { id: currentTurnId, items: [], status: "completed", error: null } }
      });
      return;
    }

    send({
      method: "item/started",
      params: {
        threadId: currentThreadId,
        turnId: currentTurnId,
        item: {
          id: "cmd_1",
          type: "commandExecution",
          command: "echo hi",
          commandActions: [],
          cwd: msg.params?.cwd || process.cwd(),
          status: "inProgress"
        }
      }
    });

    const cmdApproval = await askServer("item/commandExecution/requestApproval", {
      threadId: currentThreadId,
      turnId: currentTurnId,
      itemId: "cmd_1",
      startedAtMs: Date.now(),
      command: "echo hi",
      cwd: msg.params?.cwd || process.cwd(),
      reason: "Print greeting"
    });
    record({ cmdApproval });

    if (aborted) return;

    send({
      method: "item/commandExecution/outputDelta",
      params: { threadId: currentThreadId, turnId: currentTurnId, itemId: "cmd_1", delta: "hi\\n" }
    });
    send({
      method: "item/completed",
      params: {
        threadId: currentThreadId,
        turnId: currentTurnId,
        item: {
          id: "cmd_1",
          type: "commandExecution",
          command: "echo hi",
          commandActions: [],
          cwd: msg.params?.cwd || process.cwd(),
          status: cmdApproval?.decision === "decline" ? "declined" : "completed",
          exitCode: cmdApproval?.decision === "decline" ? 1 : 0,
          durationMs: 12,
          aggregatedOutput: "hi\\n"
        }
      }
    });

    if (mode === "interactive" && msg.params?.approvalPolicy !== "never") {
      const userInput = await askServer("item/tool/requestUserInput", {
        threadId: currentThreadId,
        turnId: currentTurnId,
        itemId: "input_1",
        isBlocking: true,
        questions: [
          {
            id: "env",
            header: "Environment",
            question: "Target environment?",
            options: [
              { label: "staging", description: "Safe check" },
              { label: "prod", description: "Production" }
            ]
          },
          {
            id: "token",
            header: "API Token",
            question: "Secret token?",
            isSecret: true
          }
        ]
      });
      record({ userInput });
    }

    send({
      method: "item/started",
      params: {
        threadId: currentThreadId,
        turnId: currentTurnId,
        item: { id: "msg_1", type: "agentMessage", text: "" }
      }
    });
    send({
      method: "item/agentMessage/delta",
      params: { threadId: currentThreadId, turnId: currentTurnId, itemId: "msg_1", delta: "Done on " + currentThreadId }
    });
    send({
      method: "item/completed",
      params: {
        threadId: currentThreadId,
        turnId: currentTurnId,
        item: { id: "msg_1", type: "agentMessage", text: "Done on " + currentThreadId }
      }
    });
    send({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: currentThreadId,
        turnId: currentTurnId,
        tokenUsage: {
          modelContextWindow: 200000,
          last: {
            inputTokens: 120,
            cachedInputTokens: 20,
            cacheWriteInputTokens: 0,
            outputTokens: 35,
            reasoningOutputTokens: 10,
            totalTokens: 155
          },
          total: {
            inputTokens: 120,
            cachedInputTokens: 20,
            cacheWriteInputTokens: 0,
            outputTokens: 35,
            reasoningOutputTokens: 10,
            totalTokens: 155
          }
        }
      }
    });
    send({
      method: "turn/completed",
      params: { threadId: currentThreadId, turn: { id: currentTurnId, items: [], status: "completed", error: null } }
    });
    return;
  }
  if ("id" in msg) {
    send({ id: msg.id, error: { code: -32601, message: "Method not implemented: " + msg.method } });
  }
});
`;

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 6_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const val = fn();
		if (val) return val;
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await new Promise((r) => setTimeout(r, 20));
	}
}

describe("Codex App Server integration", () => {
	const cleanups: (() => Promise<void>)[] = [];

	afterEach(async () => {
		delete process.env.MOCK_CODEX_LOG;
		delete process.env.MOCK_CODEX_MODE;
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function setupHarness(
		mode: "interactive" | "auto" | "hold_for_abort" | "compact_fail" | "parity" = "interactive",
	) {
		const root = await mkdtemp(join(tmpdir(), "codex-app-test-"));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		await writeFile(join(root, "mock-codex.mjs"), CODEX_MOCK_SCRIPT, "utf8");
		const logPath = join(root, "rpc.log.jsonl");
		process.env.MOCK_CODEX_LOG = logPath;
		process.env.MOCK_CODEX_MODE = mode;

		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceDir, { recursive: true });

		const files = new WorkspaceFiles();
		const externalAgents = await ExternalAgentsService.open(agentDir);
		const commandPath = process.execPath;
		await externalAgents.updateCodex({
			enabled: true,
			command: commandPath,
			args: [join(root, "mock-codex.mjs")],
			sandbox: "workspace-write",
			defaultApprovalMode: mode === "auto" ? "auto" : "ask",
		});

		const registry = createExternalRegistry({
			agentDir,
			workspaceFiles: files,
			externalAgents,
		});
		await registry.initialize();
		const ws = await registry.addWorkspace(workspaceDir);

		cleanups.push(async () => {
			await registry.close();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		});

		return { root, agentDir, workspaceDir, logPath, files, externalAgents, registry, ws };
	}

	it("probes codex app-server, discovers models, runs interactive approvals/questions, persists and resumes thread", async () => {
		const { agentDir, workspaceDir, logPath, externalAgents, registry, ws } = await setupHarness("interactive");

		const probe = await externalAgents.probe({ runtime: "codex-app-server" }, workspaceDir);
		expect(probe.ok).toBe(true);
		expect(probe.models?.some((m) => m.id === "gpt-5.3-codex")).toBe(true);

		const fakeRuntime = {
			getProviders: () => [],
			getModels: () => [],
			getModelsOfType: () => [],
			hasConfiguredAuth: () => false,
			saveApiKey: async () => undefined,
		};
		const modelCatalog = new ModelCatalogService(fakeRuntime);
		modelCatalog.registerContributor({ getEntries: () => externalAgents.toCatalogEntries() });
		const catalog = modelCatalog.getModels();
		const codexProvider = catalog.providers.find((p) => p.id === CODEX_APP_SERVER_PROVIDER);
		expect(codexProvider?.configured).toBe(true);
		expect(codexProvider?.runtime).toBe("codex-app-server");
		expect(catalog.models.some((m) => m.provider === CODEX_APP_SERVER_PROVIDER && m.id === "gpt-5.3-codex")).toBe(
			true,
		);

		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-5.3-codex" },
			thinkingLevel: "high",
		});
		expect(created.approvalMode).toBe("ask");

		const execPromise = registry.execute(created.sessionId, "run-1", "Run check", new AbortController().signal);

		// 1. Wait for command approval surface card
		const cmdSurface = await waitFor(() =>
			registry.surfaces
				.list(created.sessionId)
				.find((s) => s.kind === "external_approval" && s.requestKind === "command" && s.status === "pending"),
		);
		if (cmdSurface.kind !== "external_approval") throw new Error("Expected external_approval");
		expect(cmdSurface.command).toBe("echo hi");
		registry.surfaces.handleAction(created.sessionId, cmdSurface.surfaceId, {
			type: "respond_external_approval",
			choiceId: "acceptForSession",
		});

		// 2. Wait for user_input card with secret field
		const inputSurface = await waitFor(() =>
			registry.surfaces
				.list(created.sessionId)
				.find((s) => s.kind === "external_approval" && s.requestKind === "user_input" && s.status === "pending"),
		);
		if (inputSurface.kind !== "external_approval") throw new Error("Expected user_input surface");
		registry.surfaces.handleAction(created.sessionId, inputSurface.surfaceId, {
			type: "submit_external_input",
			answers: { env: ["staging"], token: ["super-secret-xyz"] },
		});

		const outcome = await execPromise;
		expect(outcome.aborted).toBe(false);
		expect(outcome.error).toBeUndefined();
		expect(outcome.result).toContain("Done on thr_1");

		// Secret value must be masked in persisted surface state while real answer reached mock Codex!
		const settledInput = registry.surfaces.get(created.sessionId, inputSurface.surfaceId);
		if (settledInput?.kind !== "external_approval") throw new Error("Missing settled input surface");
		expect(settledInput.answers?.env).toEqual(["staging"]);
		expect(settledInput.answers?.token).toEqual(["***"]);

		const snap = registry.get(created.sessionId);
		expect(snap.externalThreadId).toBe("thr_1");
		expect(snap.contextUsage?.tokens).toBe(155);
		expect(snap.contextUsage?.contextWindow).toBe(200000);
		expect(snap.toolCalls.some((t) => t.name === "bash" && t.status === "success")).toBe(true);

		const rpcLines = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		const turnStart = rpcLines.find((r) => r.method === "turn/start");
		expect(turnStart?.argv).toEqual(["app-server", "-c", "thread_unload_delay_secs=0", "--stdio"]);
		expect((turnStart?.params as Record<string, unknown>)?.effort).toBe("high");
		const userInputEntry = rpcLines.find((r) => "userInput" in r);
		expect(
			(userInputEntry?.userInput as { answers?: Record<string, { answers: string[] }> })?.answers?.token,
		).toEqual({
			answers: ["super-secret-xyz"],
		});

		// Reload SessionRegistry from disk and verify thread/resume is called cleanly
		await registry.close();
		const externalAgents2 = await ExternalAgentsService.open(agentDir);
		const files2 = new WorkspaceFiles();
		const registry2 = createExternalRegistry({ agentDir, workspaceFiles: files2, externalAgents: externalAgents2 });
		await registry2.initialize();
		try {
			const restored = registry2.get(created.sessionId);
			expect(restored.externalThreadId).toBe("thr_1");
			expect(restored.materialized).toBe(true);
			expect(restored.messages.some((m) => m.role === "assistant")).toBe(true);
			await registry2.setApprovalMode(created.sessionId, "auto");
			const resumedTurn = await registry2.execute(
				created.sessionId,
				"run-2",
				"Resume check",
				new AbortController().signal,
			);
			expect(resumedTurn.error).toBeUndefined();
			expect(resumedTurn.result).toContain("Done on thr_1");
			const updatedLog = readFileSync(logPath, "utf8");
			expect(updatedLog).toContain('"thread/resume"');
		} finally {
			await registry2.close();
		}
	});

	it("auto-approves requests when approvalMode is auto without creating pending approval cards", async () => {
		const { logPath, registry, ws } = await setupHarness("auto");
		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-5.3-codex" },
			approvalMode: "auto",
		});

		const outcome = await registry.execute(created.sessionId, "run-auto", "Run auto", new AbortController().signal);
		expect(outcome.error).toBeUndefined();
		expect(outcome.result).toContain("Done on thr_1");
		expect(registry.surfaces.list(created.sessionId).filter((s) => s.kind === "external_approval")).toHaveLength(0);

		const rpcLines = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		const approvalEntry = rpcLines.find((r) => "cmdApproval" in r);
		expect((approvalEntry?.cmdApproval as { decision?: string })?.decision).toBe("accept");
	});

	it("interrupts active turn and cancels pending approval card on abort", async () => {
		const { registry, ws } = await setupHarness("hold_for_abort");
		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-5.3-codex" },
		});
		const ac = new AbortController();
		const execPromise = registry.execute(created.sessionId, "run-abort", "Wait", ac.signal);

		const card = await waitFor(() =>
			registry.surfaces
				.list(created.sessionId)
				.find((s) => s.kind === "external_approval" && s.status === "pending"),
		);
		ac.abort();
		const outcome = await execPromise;
		expect(outcome.aborted).toBe(true);

		const updated = registry.surfaces.get(created.sessionId, card.surfaceId);
		expect(updated?.kind === "external_approval" ? updated.status : undefined).toBe("cancelled");
	});

	it("auto-discovers real Codex models without Codex Default, merges models_cache windows, and hands off context across runtime switches", async () => {
		const root = await mkdtemp(join(tmpdir(), "codex-handoff-test-"));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		const codexHome = join(root, "codex-home");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceDir, { recursive: true });
		await mkdir(codexHome, { recursive: true });
		await writeFile(join(root, "mock-codex.mjs"), CODEX_MOCK_SCRIPT, "utf8");
		await writeFile(
			join(root, "mock-acp.mjs"),
			`
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = process.env.MOCK_ACP_HANDOFF_LOG;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (logPath) {
    const prev = (() => { try { return readFileSync(logPath, "utf8"); } catch { return ""; } })();
    writeFileSync(logPath, prev + JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-handoff-1" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-handoff-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP continued cleanly" } } } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
			"utf8",
		);
		await writeFile(
			join(codexHome, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-5.3-codex",
						display_name: "GPT-5.3 Codex",
						visibility: "list",
						context_window: 500_000,
						priority: 1,
						default_reasoning_level: "low",
						supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
						input_modalities: ["text", "image"],
					},
				],
			}),
			"utf8",
		);
		const codexLogPath = join(root, "codex-handoff.jsonl");
		const acpLogPath = join(root, "acp-handoff.jsonl");
		process.env.MOCK_CODEX_LOG = codexLogPath;
		process.env.MOCK_CODEX_MODE = "auto";
		process.env.MOCK_ACP_HANDOFF_LOG = acpLogPath;

		const files = new WorkspaceFiles();
		const externalAgents = await ExternalAgentsService.open(agentDir, { codexHome });

		cleanups.push(async () => {
			delete process.env.MOCK_ACP_HANDOFF_LOG;
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		});

		// Default disabled config must not emit synthetic "Codex Default"
		expect(externalAgents.getConfig().codex.models.some((m) => m.id === "default")).toBe(false);

		// Enabling Codex via updateCodex auto-discovers models from mock app-server and preserves models_cache contextWindow
		const updated = await externalAgents.updateCodex(
			{
				enabled: true,
				command: process.execPath,
				args: [join(root, "mock-codex.mjs")],
				defaultApprovalMode: "auto",
			},
			{ cwd: workspaceDir },
		);
		expect(updated.codex.models).toHaveLength(1);
		expect(updated.codex.models[0]).toMatchObject({
			id: "gpt-5.3-codex",
			name: "GPT-5.3 Codex",
			isDefault: true,
			defaultThinkingLevel: "medium",
			contextWindow: 500_000,
		});

		await externalAgents.upsertAcpAgent({
			id: "handoff-acp",
			name: "Handoff ACP",
			enabled: true,
			command: process.execPath,
			args: [join(root, "mock-acp.mjs")],
			defaultApprovalMode: "auto",
		});

		// Seed a Pi native session transcript with large prior context usage and legacy "default" migration check
		const storage = fileSessionStorage(agentDir);
		const manager = SessionManager.create(workspaceDir, storage.sessionsDirectory, { id: "sess-pi-origin" });
		manager.appendMessage({
			role: "user",
			content: "Build auth service",
			timestamp: Date.now() - 20_000,
		});
		manager.appendMessage({
			role: "assistant",
			content: [
				{ type: "text", text: "Implemented JWT middleware in auth.ts." },
				{ type: "toolCall", id: "tc-pi-1", name: "edit", arguments: { path: "auth.ts" } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 42_000,
				output: 1_500,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 43_500,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now() - 10_000,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-pi-1",
			toolName: "edit",
			content: [{ type: "text", text: "Updated auth.ts" }],
			isError: false,
			timestamp: Date.now() - 5_000,
		});
		await files.register(workspaceDir, "ws-handoff");
		await storage.writeState(
			JSON.stringify({
				schemaVersion: 1,
				workspaces: [{ id: "ws-handoff", path: workspaceDir }],
				sessions: [
					{
						sessionId: "sess-pi-origin",
						workspaceId: "ws-handoff",
						cwd: workspaceDir,
						path: manager.getSessionFile(),
						materialized: true,
						model: { provider: "anthropic", id: "claude-sonnet-4-5" },
						availability: "ready",
					},
					{
						sessionId: "sess-legacy-codex",
						workspaceId: "ws-handoff",
						cwd: workspaceDir,
						materialized: false,
						model: { provider: CODEX_APP_SERVER_PROVIDER, id: "default" },
						availability: "ready",
					},
				],
				teams: [],
				agents: [],
				runs: [],
				pendingInput: [],
			}),
		);

		const fakeRuntime = {
			getProviders: () => [],
			getModels: () => [],
			getModelsOfType: () => [],
			hasConfiguredAuth: () => false,
			saveApiKey: async () => undefined,
			getModel: (provider: string, id: string) =>
				provider === "anthropic"
					? {
							id,
							name: id,
							provider,
							api: "anthropic-messages" as const,
							baseUrl: "https://api.anthropic.com",
							reasoning: true,
							input: ["text"] as ("text" | "image")[],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200_000,
							maxTokens: 8192,
						}
					: undefined,
		};
		const registry = createExternalRegistry({
			agentDir,
			workspaceFiles: files,
			externalAgents,
			modelRuntime: fakeRuntime as unknown as import("@hasilan-code/pi-coding-agent").ModelRuntime,
		});
		await registry.initialize();
		cleanups.push(() => registry.close());

		// Legacy "default" Codex model id must auto-migrate on initialize
		expect(registry.get("sess-legacy-codex").model?.id).toBe("gpt-5.3-codex");

		// Switch native Pi session to Codex App Server -> context usage must reset from 43,500 to compact handoff size & 500k window
		await registry.setModel("sess-pi-origin", { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-5.3-codex" });
		const preTurnSnap = registry.get("sess-pi-origin");
		expect(preTurnSnap.externalThreadId).toBeUndefined();
		expect(preTurnSnap.contextUsage?.contextWindow).toBe(500_000);
		expect(preTurnSnap.contextUsage?.tokens ?? 0).toBeLessThan(1_000);
		expect(preTurnSnap.contextBreakdown?.autoCompactThreshold).toBeGreaterThan(96_000);

		// Turn 1 on Codex receives prior history handoff while persisted user message remains clean
		const codexTurn1 = await registry.execute(
			"sess-pi-origin",
			"run-c1",
			"Add tests for auth.ts",
			new AbortController().signal,
		);
		expect(codexTurn1.error).toBeUndefined();
		expect(codexTurn1.result).toContain("Done on thr_1");

		// Turn 2 on same Codex thread must NOT repeat <prior_conversation_handoff>
		const codexTurn2 = await registry.execute(
			"sess-pi-origin",
			"run-c2",
			"Check edge cases",
			new AbortController().signal,
		);
		expect(codexTurn2.error).toBeUndefined();

		const codexTurns = readFileSync(codexLogPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: { input?: Array<{ text?: string }> } })
			.filter((r) => r.method === "turn/start");
		expect(codexTurns).toHaveLength(2);
		const firstInputText = codexTurns[0].params?.input?.[0]?.text ?? "";
		expect(firstInputText).toContain("<prior_conversation_handoff>");
		expect(firstInputText).toContain("Build auth service");
		expect(firstInputText).toContain("Updated auth.ts");
		expect(firstInputText).toContain("Add tests for auth.ts");
		expect(codexTurns[1].params?.input?.[0]?.text).toBe("Check edge cases");

		const afterCodexSnap = registry.get("sess-pi-origin");
		const codexUserMsg = afterCodexSnap.messages.find(
			(m) => m.role === "user" && JSON.stringify(m.content).includes("Add tests for auth.ts"),
		);
		expect(JSON.stringify(codexUserMsg?.content)).not.toContain("<prior_conversation_handoff>");

		// Switch Codex -> ACP -> ACP receives handoff containing both earlier Pi and Codex turns
		await registry.setModel("sess-pi-origin", { provider: acpProviderId("handoff-acp"), id: "default" });
		const acpTurn = await registry.execute(
			"sess-pi-origin",
			"run-a1",
			"Summarize all work done so far",
			new AbortController().signal,
		);
		expect(acpTurn.error).toBeUndefined();
		expect(acpTurn.result).toBe("ACP continued cleanly");

		const acpPromptCall = readFileSync(acpLogPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: { prompt?: Array<{ text?: string }> } })
			.find((r) => r.method === "session/prompt");
		const acpPromptText = acpPromptCall?.params?.prompt?.[0]?.text ?? "";
		expect(acpPromptText).toContain("<prior_conversation_handoff>");
		expect(acpPromptText).toContain("Build auth service");
		expect(acpPromptText).toContain("Done on thr_1");
		expect(acpPromptText).toContain("Summarize all work done so far");
	});

	it("compacts Codex App Server threads via thread/compact/start and updates contextUsage", async () => {
		const { agentDir, logPath, registry, ws } = await setupHarness("auto");
		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-5.3-codex" },
			approvalMode: "auto",
		});

		// Reject compact before any Codex thread exists.
		await expect(registry.compact(created.sessionId)).rejects.toThrow("Codex スレッドがまだ開始されていません");

		// Run one turn to create thr_1 with 155 tokens.
		const turn = await registry.execute(created.sessionId, "run-c1", "First turn", new AbortController().signal);
		expect(turn.error).toBeUndefined();
		expect(registry.get(created.sessionId).contextUsage?.tokens).toBe(155);

		const compactResult = await registry.compact(created.sessionId);
		expect(compactResult).toEqual({
			tokensBefore: 155,
			tokensAfter: 40,
			freedTokens: 115,
			summary: "",
		});
		const afterSnap = registry.get(created.sessionId);
		expect(afterSnap.contextUsage?.tokens).toBe(40);
		expect((afterSnap.activity.compaction as { type?: string } | undefined)?.type).toBe("compaction_end");

		const rpcLines = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
		expect(
			rpcLines.some((entry) => entry.method === "thread/compact/start" && entry.params?.threadId === "thr_1"),
		).toBe(true);

		// Restart registry and verify compact resumes thr_1 before calling thread/compact/start.
		await registry.close();
		const externalAgents2 = await ExternalAgentsService.open(agentDir);
		const files2 = new WorkspaceFiles();
		const registry2 = createExternalRegistry({ agentDir, workspaceFiles: files2, externalAgents: externalAgents2 });
		await registry2.initialize();
		try {
			const resumedCompact = await registry2.compact(created.sessionId);
			expect(resumedCompact.tokensAfter).toBe(40);
			const updatedLog = readFileSync(logPath, "utf8");
			expect(updatedLog).toContain('"thread/resume"');
		} finally {
			await registry2.close();
		}
	});

	it("surfaces Codex App Server compaction failure cleanly without leaving compaction stuck", async () => {
		const { registry, ws } = await setupHarness("compact_fail");
		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-5.3-codex" },
			approvalMode: "auto",
		});
		const turn = await registry.execute(
			created.sessionId,
			"run-cf1",
			"Turn before fail",
			new AbortController().signal,
		);
		expect(turn.error).toBeUndefined();

		await expect(registry.compact(created.sessionId)).rejects.toThrow("Compaction failed upstream");
		const snap = registry.get(created.sessionId);
		expect((snap.activity.compaction as { type?: string } | undefined)?.type).toBe("compaction_end");
	});

	it("supports Codex skills, @mentions confinement, /review, /plan, serviceTier, auto-edits, elicitation, collab completion, and model/rerouted", async () => {
		const { root, workspaceDir, logPath, externalAgents, registry, ws } = await setupHarness("parity");
		await writeFile(join(workspaceDir, "app.ts"), "export const x = 1;\n", "utf8");
		await writeFile(join(root, "outside.txt"), "SECRET", "utf8");

		const probe = await externalAgents.probe({ runtime: "codex-app-server", save: true }, workspaceDir);
		expect(probe.ok).toBe(true);
		expect(probe.accountEmail).toBe("dev@example.com");
		expect(probe.commands?.map((c) => c.name)).toEqual(["review", "plan", "security-audit"]);
		expect(probe.models?.[0]?.serviceTiers?.map((t) => t.id)).toEqual(["default", "fast"]);

		const catalog = externalAgents.toCatalogEntries();
		const codexCmdNames = catalog.providers
			.find((p) => p.id === CODEX_APP_SERVER_PROVIDER)
			?.commands?.map((c) => c.name);
		expect(codexCmdNames).toEqual(["review", "plan", "security-audit"]);

		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-5.3-codex" },
			approvalMode: "auto-edits",
			serviceTier: "fast",
		});
		expect(created.approvalMode).toBe("auto-edits");
		expect(created.serviceTier).toBe("fast");
		expect(registry.projection(created.sessionId).availableCommands?.map((c) => c.name)).toEqual([
			"review",
			"plan",
			"security-audit",
		]);

		// Turn 1: /security-audit skill + @app.ts + escaped @../outside.txt + auto-edits fileChange + MCP elicitation + collabAgentToolCall + model/rerouted
		const exec1 = registry.execute(
			created.sessionId,
			"run-p1",
			"/security-audit check @app.ts and @../outside.txt",
			new AbortController().signal,
		);

		// Wait for MCP elicitation form card (fileChange was auto-approved under auto-edits!)
		const elicitCard = await waitFor(() =>
			registry.surfaces
				.list(created.sessionId)
				.find((s) => s.kind === "external_approval" && s.requestKind === "user_input" && s.status === "pending"),
		);
		if (elicitCard.kind !== "external_approval") throw new Error("Expected elicitation surface");
		expect(elicitCard.title).toContain("github-mcp");
		registry.surfaces.handleAction(created.sessionId, elicitCard.surfaceId, {
			type: "submit_external_input",
			answers: { draft: ["true"], reviewers: ["2"] },
		});

		const outcome1 = await exec1;
		expect(outcome1.error).toBeUndefined();
		expect(outcome1.result).toBe("Parity Codex done");

		const snap1 = registry.get(created.sessionId);
		expect(snap1.model?.id).toBe("gpt-5.4-codex"); // model/rerouted applied
		expect(snap1.toolCalls.some((t) => t.name === "spawnAgent" && t.status === "success")).toBe(true);

		// Turn 2: /review branch main -> invokes review/start RPC and captures exitedReviewMode output
		const outcome2 = await registry.execute(
			created.sessionId,
			"run-p2",
			"/review branch main",
			new AbortController().signal,
		);
		expect(outcome2.error).toBeUndefined();
		expect(outcome2.result).toBe("LGTM: no issues found");

		// Turn 3: /plan design auth -> uses readOnly sandboxPolicy
		await registry.setServiceTier(created.sessionId, "default");
		const exec3 = registry.execute(created.sessionId, "run-p3", "/plan design auth", new AbortController().signal);
		const elicitCard3 = await waitFor(() =>
			registry.surfaces
				.list(created.sessionId)
				.find(
					(s) =>
						s.kind === "external_approval" &&
						s.requestKind === "user_input" &&
						s.status === "pending" &&
						s.surfaceId !== elicitCard.surfaceId,
				),
		);
		registry.surfaces.handleAction(created.sessionId, elicitCard3.surfaceId, {
			type: "submit_external_input",
			answers: { draft: ["false"], reviewers: ["1"] },
		});
		const outcome3 = await exec3;
		expect(outcome3.error).toBeUndefined();

		const rpcLines = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		const threadStart = rpcLines.find((r) => r.method === "thread/start");
		expect((threadStart?.params as Record<string, unknown>)?.serviceTier).toBe("fast");

		const turnStarts = rpcLines.filter((r) => r.method === "turn/start");
		expect(turnStarts).toHaveLength(2);
		const firstTurnParams = turnStarts[0].params as { input?: Array<Record<string, unknown>>; serviceTier?: string };
		expect(firstTurnParams.serviceTier).toBe("fast");
		expect(firstTurnParams.input?.some((i) => i.type === "skill" && i.name === "security-audit")).toBe(true);
		const mentionItems = (firstTurnParams.input ?? []).filter((i) => i.type === "mention");
		expect(mentionItems).toHaveLength(1);
		expect(mentionItems[0]?.name).toBe("app.ts");
		expect(JSON.stringify(mentionItems)).not.toContain("outside.txt");

		const fileApproval = rpcLines.find((r) => "fileApproval" in r)?.fileApproval as { decision?: string };
		expect(fileApproval?.decision).toBe("accept");

		const elicitation = rpcLines.find((r) => "elicitation" in r)?.elicitation as {
			action?: string;
			content?: Record<string, unknown>;
		};
		expect(elicitation).toEqual({
			action: "accept",
			content: { draft: true, reviewers: 2 },
			_meta: null,
		});

		const reviewCall = rpcLines.find((r) => r.method === "review/start");
		expect(reviewCall?.params).toMatchObject({
			threadId: "thr_1",
			target: { type: "baseBranch", branch: "main" },
			delivery: "inline",
		});

		const planTurnParams = turnStarts[1].params as {
			sandboxPolicy?: { type?: string };
			serviceTier?: string;
		};
		expect(planTurnParams.sandboxPolicy).toEqual({ type: "readOnly" });
		expect(planTurnParams.serviceTier).toBe("default");
	});

	it("preserves max effort, keeps skills/accountEmail on updateCodex, handles explicit null serviceTier, counts changed files, and settles abort/EOF cleanly", async () => {
		expect(mapThinkingLevelToCodexEffort("max")).toBe("max");
		expect(mapThinkingLevelToCodexEffort("xhigh")).toBe("xhigh");
		expect(mapThinkingLevelToCodexEffort("off")).toBe("none");

		const root = await mkdtemp(join(tmpdir(), "codex-regressions-"));
		cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceDir, { recursive: true });

		const mockPath = join(root, "codex-edge-mock.mjs");
		const logPath = join(root, "rpc.jsonl");
		await writeFile(
			mockPath,
			`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = ${JSON.stringify(logPath)};
const mode = process.env.EDGE_MODE || "normal";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let threadCount = 0;
let currentTurnId = null;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "edge-codex/1.0" } });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start") {
    threadCount += 1;
    send({ id: msg.id, result: { thread: { id: "thr_" + threadCount } } });
    return;
  }
  if (msg.method === "turn/start") {
    currentTurnId = "turn_" + Date.now();
    send({ id: msg.id, result: { turn: { id: currentTurnId, items: [], status: "inProgress" } } });
    if (mode === "eof_zero") {
      send({ method: "item/agentMessage/delta", params: { itemId: "m1", delta: "partial " } });
      setTimeout(() => process.exit(0), 30);
      return;
    }
    if (mode === "fail_interrupt") {
      send({
        method: "turn/plan/updated",
        params: { explanation: "Plan", plan: [{ step: "Step 1", status: "in_progress" }] },
      });
      send({ id: 9001, method: "item/commandExecution/requestApproval", params: { command: "echo hi" } });
      return;
    }
    send({
      method: "item/started",
      params: { item: { id: "fc1", type: "fileChange", changes: [] } },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          id: "fc1",
          type: "fileChange",
          status: "completed",
          changes: [{ path: "src/a.ts", diff: "@@ -1 +1 @@\\n-old\\n+new\\n" }],
        },
      },
    });
    send({ method: "item/agentMessage/delta", params: { itemId: "m1", delta: "done" } });
    send({ method: "turn/completed", params: { turn: { id: currentTurnId, items: [], status: "completed", error: null } } });
    return;
  }
  if (msg.method === "turn/interrupt") {
    send({ id: msg.id, error: { code: -32000, message: "interrupt failed" } });
    return;
  }
  if ("id" in msg) send({ id: msg.id, result: {} });
});
`,
			"utf8",
		);

		const externalAgents = await ExternalAgentsService.open(agentDir);
		await externalAgents.updateCodex({
			enabled: true,
			command: process.execPath,
			args: [mockPath],
			sandbox: "workspace-write",
			defaultApprovalMode: "ask",
			models: [
				{
					id: "gpt-6-luna",
					name: "GPT-6 Luna",
					isDefault: true,
					thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
					defaultThinkingLevel: "medium",
					serviceTiers: [{ id: "fast", name: "Fast" }],
					defaultServiceTier: "fast",
					contextWindow: 256_000,
				},
			],
		});
		await externalAgents.recordCodexModels([], {
			skills: [{ name: "audit", description: "Audit code", source: "codex-skill" }],
			accountEmail: "user@example.com",
		});

		// Updating sandbox/approvalMode must preserve skills & accountEmail.
		const updated = await externalAgents.updateCodex({ sandbox: "read-only", defaultApprovalMode: "auto-edits" });
		expect(updated.codex.accountEmail).toBe("user@example.com");
		expect(updated.codex.skills?.map((s) => s.name)).toEqual(["audit"]);

		const files = new WorkspaceFiles();
		const ws = await files.register(workspaceDir);
		const registry = createExternalRegistry({
			agentDir,
			workspaceFiles: files,
			externalAgents,
		});
		await registry.initialize();

		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-6-luna" },
			thinkingLevel: "max",
		});
		expect(created.serviceTier).toBe("fast");

		// Explicitly clearing serviceTier back to "標準" (null) must persist null and transmit null on wire.
		await registry.setServiceTier(created.sessionId, null);
		expect(registry.projection(created.sessionId).serviceTier).toBeNull();

		const outcome = await registry.execute(created.sessionId, "r1", "edit file", new AbortController().signal);
		expect(outcome.error).toBeUndefined();
		expect(registry.changedFileCount(created.sessionId)).toBe(1);

		const rpcLines = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
		expect(rpcLines.some((r) => r.method === "initialized")).toBe(true);
		const turnStart = rpcLines.find((r) => r.method === "turn/start");
		expect(turnStart?.params?.effort).toBe("max");
		expect(turnStart?.params?.serviceTier).toBeNull();

		// Unexpected EOF with exit code 0 mid-turn must surface as an error, not silent success.
		process.env.EDGE_MODE = "eof_zero";
		try {
			const sEof = await registry.create({
				workspaceId: ws.id,
				model: { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-6-luna" },
			});
			const eofOutcome = await registry.execute(sEof.sessionId, "r_eof", "hello", new AbortController().signal);
			expect(eofOutcome.aborted).toBe(false);
			expect(eofOutcome.error).toBeTruthy();
		} finally {
			delete process.env.EDGE_MODE;
		}

		// Failed turn/interrupt must still settle turn and cancel pending approval card even with an active external plan.
		process.env.EDGE_MODE = "fail_interrupt";
		try {
			const sAbort = await registry.create({
				workspaceId: ws.id,
				model: { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-6-luna" },
			});
			const abortController = new AbortController();
			const execPromise = registry.execute(sAbort.sessionId, "r_abort", "run", abortController.signal);
			// Wait until both external plan and pending external approval appear
			for (let i = 0; i < 60; i++) {
				const surfaces = registry.surfaces.list(sAbort.sessionId);
				if (surfaces.some((s) => s.kind === "external_approval" && s.status === "pending")) break;
				await new Promise((r) => setTimeout(r, 25));
			}
			abortController.abort();
			const abortOutcome = await execPromise;
			expect(abortOutcome.aborted).toBe(true);
			const settledSurfaces = registry.surfaces.list(sAbort.sessionId);
			const approval = settledSurfaces.find((s) => s.kind === "external_approval");
			expect(approval?.kind === "external_approval" && approval.status).toBe("cancelled");
		} finally {
			delete process.env.EDGE_MODE;
		}

		await registry.close();
	}, 20_000);
});
