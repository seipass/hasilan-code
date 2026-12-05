import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExternalAgentsService } from "../src/server/external-agents/store.ts";
import { SessionRegistry } from "../src/server/session-registry.ts";
import { SettingsService } from "../src/server/settings.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { CODEX_APP_SERVER_PROVIDER } from "../src/shared/external-agents.ts";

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
            inputModalities: ["text", "image"]
          }
        ],
        nextCursor: null
      }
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

	async function setupHarness(mode: "interactive" | "auto" | "hold_for_abort" = "interactive") {
		const root = await mkdtemp(join(tmpdir(), "codex-app-test-"));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		await writeFile(join(root, "mock-codex.mjs"), CODEX_MOCK_SCRIPT, "utf8");
		const logPath = join(root, "rpc.log.jsonl");
		process.env.MOCK_CODEX_LOG = logPath;
		process.env.MOCK_CODEX_MODE = mode;

		const { mkdir } = await import("node:fs/promises");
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

		const registry = new SessionRegistry({
			agentDir,
			workspaceFiles: files,
			externalAgents,
		});
		await registry.initialize();
		const ws = await registry.addWorkspace(workspaceDir);

		cleanups.push(async () => {
			await registry.close();
			await rm(root, { recursive: true, force: true });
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
		const settings = await SettingsService.open(agentDir, fakeRuntime, externalAgents);
		const catalog = settings.getModels();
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

		const { readFileSync } = await import("node:fs");
		const rpcLines = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		const turnStart = rpcLines.find((r) => r.method === "turn/start");
		expect(turnStart?.argv).toEqual(["app-server", "--stdio"]);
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
		const registry2 = new SessionRegistry({ agentDir, workspaceFiles: files2, externalAgents: externalAgents2 });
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

		const { readFileSync } = await import("node:fs");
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
});
