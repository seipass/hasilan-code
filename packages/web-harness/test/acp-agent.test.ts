import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { registerExternalApprovalSurfaceHandler } from "../src/server/external-agents/approval-surface.ts";
import {
	buildElicitationResponseContent,
	ExternalTurnSession,
	parseAcpAuthMethods,
	parseAcpSessionDiscovery,
	parseElicitationSchema,
} from "../src/server/external-agents/message-builder.ts";
import { ExternalAgentsService } from "../src/server/external-agents/store.ts";
import { registerActionPlanSurfaceHandler } from "../src/server/plugins/action-plan.ts";
import { createExecutionRuntimeRegistry } from "../src/server/plugins/execution-runtime.ts";
import { registerExternalAgentRuntimes } from "../src/server/plugins/external-agents.ts";
import { GoalEngine } from "../src/server/plugins/goal-engine.ts";
import { createNativePiRuntimePlugin } from "../src/server/plugins/native-pi-runtime.ts";
import { createSplitSessionForRegistry } from "../src/server/plugins/session-split.ts";
import { importSessionForRegistry } from "../src/server/session-import/registry-ops.ts";
import { type RegistryOptions, SessionRegistry } from "../src/server/session-registry.ts";
import { TeamManager } from "../src/server/team-manager.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { attachmentPrompt } from "../src/shared/attachments.ts";
import { acpProviderId } from "../src/shared/external-agents.ts";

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

const ACP_MOCK_SCRIPT = `
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.MOCK_ACP_LOG;
const approvalModeTest = process.env.MOCK_ACP_MODE || "interactive";
let nextReqId = 5000;
const pending = new Map();
let activeSessionId = null;

let configOptionsState = [
  {
    id: "model",
    category: "model",
    name: "Model",
    type: "select",
    currentValue: "alpha-fast",
    options: [
      { value: "alpha-fast", name: "Alpha Fast" },
      { value: "beta-pro", name: "Beta Pro", description: "Best coding" }
    ]
  },
  {
    id: "effort",
    category: "thought_level",
    name: "Reasoning Effort",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" }
    ]
  }
];

function record(entry) {
  if (logPath) {
    const prev = (() => { try { return readFileSync(logPath, "utf8"); } catch { return ""; } })();
    writeFileSync(logPath, prev + JSON.stringify(entry) + "\\n");
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
}

function callClient(method, params) {
  const id = nextReqId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send({ id, method, params });
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if ("id" in msg && !msg.method) {
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve("error" in msg ? { __error: msg.error } : { __result: msg.result });
    }
    return;
  }
  record({ method: msg.method, params: msg.params });

  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-acp", title: "Mock ACP Agent", version: "1.2.3" },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true } }
      }
    });
    return;
  }
  if (msg.method === "session/new") {
    activeSessionId = "acp-sess-1";
    if (approvalModeTest === "discovery") {
      send({ id: msg.id, result: { sessionId: activeSessionId, configOptions: configOptionsState } });
      send({
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "init", description: "Initialize project" },
              { name: "review", description: "Review changes", input: { hint: "[target]" } }
            ]
          }
        }
      });
    } else {
      send({ id: msg.id, result: { sessionId: activeSessionId } });
    }
    return;
  }
  if (msg.method === "session/set_config_option") {
    configOptionsState = configOptionsState.map((opt) =>
      opt.id === msg.params.configId ? { ...opt, currentValue: msg.params.value } : opt
    );
    send({ id: msg.id, result: { configOptions: configOptionsState } });
    return;
  }
  if (msg.method === "session/load") {
    activeSessionId = msg.params.sessionId;
    // Replay old message during session/load to test replay suppression!
    send({
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAYED_OLD" } }
      }
    });
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/cancel") {
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning edit" } } }
    });

    if (approvalModeTest === "discovery") {
      send({
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed ACP discovery turn" } } }
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (approvalModeTest === "security") {
      const outsideRead = await callClient("fs/read_text_file", { sessionId: sid, path: "../secret.txt" });
      const symlinkRead = await callClient("fs/read_text_file", { sessionId: sid, path: "escape-link.txt" });
      const insideWrite = await callClient("fs/write_text_file", { sessionId: sid, path: "hello.txt", content: "alpha\\nbeta\\ngamma" });
      const insideRead = await callClient("fs/read_text_file", { sessionId: sid, path: "hello.txt", line: 2, limit: 1 });
      const termCreate = await callClient("terminal/create", { sessionId: sid, command: process.execPath, args: ["-e", "console.log('term-ok')"] });
      const termId = termCreate.__result?.terminalId;
      const waitRes = await callClient("terminal/wait_for_exit", { sessionId: sid, terminalId: termId });
      const outRes = await callClient("terminal/output", { sessionId: sid, terminalId: termId });
      await callClient("terminal/release", { sessionId: sid, terminalId: termId });

      record({
        securityChecks: {
          outsideError: outsideRead.__error?.code,
          symlinkError: symlinkRead.__error?.code,
          insideWriteOk: !insideWrite.__error,
          insideReadContent: insideRead.__result?.content,
          termExitCode: waitRes.__result?.exitCode,
          termOutput: outRes.__result?.output
        }
      });

      send({
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Security verified" } } }
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "Write output file", kind: "edit", status: "pending", rawInput: {} }
      }
    });

    const perm1 = await callClient("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "tc_1", title: "Write output file", kind: "edit", locations: [{ path: "out.txt" }] },
      options: [
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject", name: "Reject", kind: "reject_once" }
      ]
    });
    record({ perm1: perm1.__result });

    // Second matching permission request should automatically reuse allow_always!
    const perm2 = await callClient("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "tc_2", title: "Write output file", kind: "edit", locations: [{ path: "out.txt" }] },
      options: [
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" }
      ]
    });
    record({ perm2: perm2.__result });

    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_1",
          status: "completed",
          rawInput: { filePath: "out.txt" },
          content: [{ type: "diff", path: "out.txt", oldText: "old", newText: "new" }]
        }
      }
    });
    send({
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed ACP task" } } }
    });
    send({
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 420, size: 100000 } }
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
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

describe("ACP (Agent Client Protocol) integration", () => {
	const cleanups: (() => Promise<void>)[] = [];

	afterEach(async () => {
		delete process.env.MOCK_ACP_LOG;
		delete process.env.MOCK_ACP_MODE;
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function setupAcpHarness(mode: "interactive" | "security" | "auto" | "discovery" = "interactive") {
		const root = await mkdtemp(join(tmpdir(), "acp-agent-test-"));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceDir, { recursive: true });
		await writeFile(join(root, "mock-acp.mjs"), ACP_MOCK_SCRIPT, "utf8");
		await writeFile(join(root, "secret.txt"), "TOP_SECRET", "utf8");
		await symlink(join(root, "secret.txt"), join(workspaceDir, "escape-link.txt"));

		const logPath = join(root, "acp.log.jsonl");
		process.env.MOCK_ACP_LOG = logPath;
		process.env.MOCK_ACP_MODE = mode;

		const files = new WorkspaceFiles();
		const externalAgents = await ExternalAgentsService.open(agentDir);
		await externalAgents.upsertAcpAgent({
			id: "mock-acp",
			name: "Mock ACP Agent",
			enabled: true,
			command: process.execPath,
			args: [join(root, "mock-acp.mjs")],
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

		return { root, agentDir, workspaceDir, logPath, externalAgents, registry, ws };
	}

	it("probes ACP agent, handles permission cards with allow_always caching, and suppresses replay on session/load", async () => {
		const { agentDir, workspaceDir, logPath, externalAgents, registry, ws } = await setupAcpHarness("interactive");

		const probe = await externalAgents.probe({ runtime: "acp", id: "mock-acp" }, workspaceDir);
		expect(probe.ok).toBe(true);
		expect(probe.agentName).toBe("Mock ACP Agent");
		expect(probe.capabilities).toContain("loadSession");

		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: acpProviderId("mock-acp"), id: "default" },
		});

		const execPromise = registry.execute(created.sessionId, "run-1", "Run ACP", new AbortController().signal);
		const card = await waitFor(() =>
			registry.surfaces
				.list(created.sessionId)
				.find((s) => s.kind === "external_approval" && s.status === "pending"),
		);
		if (card.kind !== "external_approval") throw new Error("Expected external_approval card");
		expect(card.runtime).toBe("acp");
		expect(card.paths).toContain("out.txt");

		// Select allow_always so second permission prompt skips UI prompt automatically
		registry.surfaces.handleAction(created.sessionId, card.surfaceId, {
			type: "respond_external_approval",
			choiceId: "always",
		});

		const outcome = await execPromise;
		expect(outcome.error).toBeUndefined();
		expect(outcome.result).toBe("Completed ACP task");

		const snap = registry.get(created.sessionId);
		expect(snap.externalThreadId).toBe("acp-sess-1");
		expect(snap.contextUsage?.tokens).toBe(420);
		const editTool = snap.toolCalls.find((t) => t.name === "edit" && t.status === "success");
		expect(editTool).toBeDefined();
		expect((editTool?.input as Record<string, unknown> | undefined)?.path).toBe("out.txt");
		const assistantMsg = snap.messages.find((m) => m.role === "assistant");
		expect(assistantMsg?.usage?.input).toBe(420);
		expect(typeof assistantMsg?.durationMs).toBe("number");
		expect((assistantMsg?.durationMs ?? -1) >= 0).toBe(true);
		expect(snap.usage?.reduce((sum, item) => sum + item.input, 0)).toBe(420);

		const logLines = (await readFile(logPath, "utf8"))
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		const p1 = logLines.find((e) => "perm1" in e)?.perm1 as { outcome?: { outcome?: string; optionId?: string } };
		const p2 = logLines.find((e) => "perm2" in e)?.perm2 as { outcome?: { outcome?: string; optionId?: string } };
		expect(p1?.outcome).toEqual({ outcome: "selected", optionId: "always" });
		expect(p2?.outcome).toEqual({ outcome: "selected", optionId: "always" });
		expect(registry.surfaces.list(created.sessionId).filter((s) => s.kind === "external_approval")).toHaveLength(1);

		// Restart registry and switch to auto-approval for Turn 2 -> verifies session/load is sent cleanly and replay does NOT corrupt transcript!
		await registry.close();
		const externalAgents2 = await ExternalAgentsService.open(agentDir);
		const files2 = new WorkspaceFiles();
		const registry2 = createExternalRegistry({ agentDir, workspaceFiles: files2, externalAgents: externalAgents2 });
		await registry2.initialize();
		try {
			const reloadedBeforeTurn2 = registry2.get(created.sessionId);
			const reloadedEdit = reloadedBeforeTurn2.toolCalls.find((t) => t.callId === "tc_1");
			expect((reloadedEdit?.input as Record<string, unknown> | undefined)?.path).toBe("out.txt");
			const reloadedAssistant = reloadedBeforeTurn2.messages.find((m) => m.role === "assistant");
			expect(reloadedAssistant?.usage?.input).toBe(420);
			expect(typeof reloadedAssistant?.durationMs).toBe("number");

			await registry2.setApprovalMode(created.sessionId, "auto");
			const exec2 = await registry2.execute(created.sessionId, "run-2", "Turn 2", new AbortController().signal);
			expect(exec2.error).toBeUndefined();
			const snap2 = registry2.get(created.sessionId);
			expect(JSON.stringify(snap2.messages)).not.toContain("REPLAYED_OLD");
			const updatedLog = await readFile(logPath, "utf8");
			expect(updatedLog).toContain("session/load");
		} finally {
			await registry2.close();
		}
	});

	it("enforces workspace confinement on fs/read_text_file & fs/write_text_file and runs ACP terminal tools", async () => {
		const { workspaceDir, logPath, registry, ws } = await setupAcpHarness("security");
		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: acpProviderId("mock-acp"), id: "default" },
		});

		const outcome = await registry.execute(
			created.sessionId,
			"run-sec",
			"Check fs & terminal",
			new AbortController().signal,
		);
		expect(outcome.error).toBeUndefined();
		expect(outcome.result).toBe("Security verified");

		const logLines = (await readFile(logPath, "utf8"))
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		const sec = logLines.find((e) => "securityChecks" in e)?.securityChecks as Record<string, unknown>;
		expect(sec.outsideError).toBe(-32001);
		expect(sec.symlinkError).toBe(-32001);
		expect(sec.insideWriteOk).toBe(true);
		expect(sec.insideReadContent).toBe("beta");
		expect(sec.termExitCode).toBe(0);
		expect(String(sec.termOutput)).toContain("term-ok");
		expect(await readFile(join(workspaceDir, "hello.txt"), "utf8")).toBe("alpha\nbeta\ngamma");
	});

	it("validates ACP agent CRUD rules", async () => {
		const { externalAgents } = await setupAcpHarness("interactive");
		await externalAgents.deleteAcpAgent("mock-acp");
		expect(externalAgents.getConfig().acp).toHaveLength(0);
		await expect(
			externalAgents.upsertAcpAgent({
				id: "INVALID SPACE",
				name: "Bad",
				enabled: true,
				command: "echo",
				args: [],
				defaultApprovalMode: "ask",
			}),
		).rejects.toThrow();
	});

	it("discovers ACP models, thinking levels, and slash commands via probe and switches via session/set_config_option", async () => {
		const { root, workspaceDir, logPath, registry, ws, externalAgents } = await setupAcpHarness("discovery");
		const providerId = acpProviderId("mock-acp");

		const probe = await externalAgents.probe(
			{
				runtime: "acp",
				id: "mock-acp",
				command: process.execPath,
				args: [join(root, "mock-acp.mjs")],
				save: true,
			},
			workspaceDir,
		);
		expect(probe.ok).toBe(true);
		expect(probe.models?.map((m) => m.id)).toEqual(["alpha-fast", "beta-pro"]);
		expect(probe.models?.[0]).toMatchObject({
			id: "alpha-fast",
			isDefault: true,
			defaultThinkingLevel: "medium",
			thinkingLevels: ["low", "medium", "high"],
		});
		expect(probe.commands).toEqual([
			{ name: "init", description: "Initialize project", source: "acp" },
			{ name: "review", description: "Review changes", inputHint: "[target]", source: "acp" },
		]);

		const persistedAgent = externalAgents.getAcpAgent("mock-acp");
		expect(persistedAgent?.modelConfigId).toBe("model");
		expect(persistedAgent?.thoughtConfigId).toBe("effort");
		expect(persistedAgent?.commands).toHaveLength(2);

		const catalog = externalAgents.toCatalogEntries();
		expect(catalog.models.map((m) => m.id)).toEqual(["alpha-fast", "beta-pro"]);
		expect(catalog.providers.find((p) => p.id === providerId)?.commands).toEqual(probe.commands);

		// Legacy "default" resolves automatically to the server's default ACP model and thinking level.
		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: providerId, id: "default" },
		});
		expect(created.model).toEqual({ provider: providerId, id: "alpha-fast" });
		expect(created.thinkingLevel).toBe("medium");
		expect(registry.projection(created.sessionId).availableCommands).toEqual(probe.commands);

		await registry.setModel(created.sessionId, { provider: providerId, id: "beta-pro" });
		const outcome = await registry.execute(
			created.sessionId,
			"run-disc-1",
			"/review src/",
			new AbortController().signal,
		);
		expect(outcome.error).toBeUndefined();
		expect(outcome.result).toBe("Completed ACP discovery turn");

		// Live session switches model and thinking level over session/set_config_option.
		await registry.setThinkingLevel(created.sessionId, "high");
		await registry.setModel(created.sessionId, { provider: providerId, id: "alpha-fast" });
		expect(registry.get(created.sessionId).thinkingLevel).toBe("high");
		expect(registry.get(created.sessionId).model).toEqual({ provider: providerId, id: "alpha-fast" });

		// Wait briefly for fire-and-forget thinking request to flush through mock stdio log.
		await new Promise((r) => setTimeout(r, 100));

		const logLines = (await readFile(logPath, "utf8"))
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });

		expect(
			logLines.some(
				(e) =>
					e.method === "session/set_config_option" &&
					e.params?.configId === "model" &&
					e.params?.value === "beta-pro",
			),
		).toBe(true);
		expect(
			logLines.some(
				(e) =>
					e.method === "session/set_config_option" &&
					e.params?.configId === "effort" &&
					e.params?.value === "high",
			),
		).toBe(true);
		expect(
			logLines.some(
				(e) =>
					e.method === "session/set_config_option" &&
					e.params?.configId === "model" &&
					e.params?.value === "alpha-fast",
			),
		).toBe(true);
		expect(
			logLines.some(
				(e) =>
					e.method === "session/prompt" &&
					Array.isArray(e.params?.prompt) &&
					JSON.stringify(e.params.prompt).includes("/review src/"),
			),
		).toBe(true);
	});

	it("auto-refreshes unprobed ACP agents without failing when another ACP binary crashes, and embeds confined @mentions as ACP resource blocks", async () => {
		const { workspaceDir, logPath, registry, ws, externalAgents } = await setupAcpHarness("discovery");
		const providerId = acpProviderId("mock-acp");

		// Register a broken ACP binary alongside mock-acp to ensure refreshAcpAgents isolates failures.
		await externalAgents.upsertAcpAgent({
			id: "broken-acp",
			name: "Broken ACP",
			enabled: true,
			command: process.execPath,
			args: ["-e", "process.exit(1)"],
			defaultApprovalMode: "ask",
		});

		expect(externalAgents.hasAcpPendingDiscovery()).toBe(true);
		await externalAgents.refreshAcpAgents(workspaceDir, { timeoutMs: 4_000 });
		expect(externalAgents.hasAcpPendingDiscovery()).toBe(false);

		const catalog = externalAgents.toCatalogEntries();
		expect(catalog.models.filter((m) => m.provider === providerId).map((m) => m.id)).toEqual([
			"alpha-fast",
			"beta-pro",
		]);
		expect(catalog.providers.find((p) => p.id === providerId)?.commands?.map((c) => c.name)).toEqual([
			"init",
			"review",
		]);

		// Write an in-workspace file and send @mentions including an out-of-workspace traversal and symlink escape.
		await writeFile(join(workspaceDir, "notes.md"), "# Spec\nHello ACP\n", "utf8");
		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: providerId, id: "alpha-fast" },
		});
		const outcome = await registry.execute(
			created.sessionId,
			"run-mention",
			"Check @notes.md, @../secret.txt and @escape-link.txt",
			new AbortController().signal,
		);
		expect(outcome.error).toBeUndefined();

		const logLines = (await readFile(logPath, "utf8"))
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
		const promptEntry = logLines.find((e) => e.method === "session/prompt");
		const blocks = Array.isArray(promptEntry?.params?.prompt)
			? (promptEntry.params.prompt as Array<Record<string, unknown>>)
			: [];
		const resourceBlocks = blocks.filter((b) => b.type === "resource" || b.type === "resource_link");
		expect(resourceBlocks).toHaveLength(1);
		expect(resourceBlocks[0]).toMatchObject({
			type: "resource",
			resource: {
				mimeType: "text/markdown",
				text: "# Spec\nHello ACP\n",
			},
		});
		expect(JSON.stringify(resourceBlocks)).not.toContain("TOP_SECRET");
		expect(JSON.stringify(resourceBlocks)).not.toContain("secret.txt");
		expect(JSON.stringify(resourceBlocks)).not.toContain("escape-link.txt");
	});

	it("derives per-model thinkingLevels from configOptions + availableModels variants and preserves wire thought values", () => {
		const discovery = parseAcpSessionDiscovery(
			{
				configOptions: [
					{
						id: "model",
						category: "model",
						currentValue: "family-a",
						options: [
							{ value: "family-a", name: "Family A" },
							{ value: "family-b", name: "Family B" },
							{ value: "plain-c", name: "Plain C" },
						],
					},
					{
						id: "thinking_level",
						category: "thought_level",
						currentValue: "high",
						options: [
							{ value: "low", name: "Low" },
							{ value: "high", name: "High" },
							{ value: "extra_high", name: "Extra High" },
						],
					},
				],
				models: {
					currentModelId: "family-a-high",
					availableModels: [
						{ modelId: "family-a-low", name: "Family A (Low)" },
						{ modelId: "family-a-high", name: "Family A (High)" },
						{ modelId: "family-a-extra_high", name: "Family A (Extra High)" },
						{ modelId: "family-b-low", name: "Family B (Low)" },
						{ modelId: "family-b-medium", name: "Family B (Medium)" },
						{ modelId: "plain-c", name: "Plain C" },
					],
				},
			},
			{ supportsImages: true, contextWindow: 1_048_576 },
		);

		expect(discovery.thoughtConfigId).toBe("thinking_level");
		expect(discovery.thoughtValueMap).toEqual({ low: "low", high: "high", xhigh: "extra_high" });
		expect(discovery.models).toEqual([
			{
				id: "family-a",
				name: "Family A",
				isDefault: true,
				thinkingLevels: ["low", "high", "xhigh"],
				defaultThinkingLevel: "high",
				contextWindow: 1_048_576,
				input: ["text", "image"],
			},
			{
				id: "family-b",
				name: "Family B",
				thinkingLevels: ["low", "medium"],
				defaultThinkingLevel: "medium",
				contextWindow: 1_048_576,
				input: ["text", "image"],
			},
			{
				id: "plain-c",
				name: "Plain C",
				thinkingLevels: ["off"],
				contextWindow: 1_048_576,
				input: ["text", "image"],
			},
		]);
	});

	it("supports ACP session modes, extra configOptions, session/resume, auto-edits, authenticate, session_info_update, and /compact", async () => {
		const root = await mkdtemp(join(tmpdir(), "acp-parity-test-"));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceDir, { recursive: true });
		const logPath = join(root, "parity.jsonl");
		const authFlagPath = join(root, "authed.flag");
		const scriptPath = join(root, "parity-acp.mjs");
		await writeFile(
			scriptPath,
			`
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.PARITY_LOG;
const authFlag = process.env.PARITY_AUTH_FLAG;
let nextReqId = 7000;
const pending = new Map();
let authed = existsSync(authFlag);
let configOptions = [
  { id: "model", category: "model", name: "Model", type: "select", currentValue: "m-1", options: [{ value: "m-1", name: "Model 1" }, { value: "m-2", name: "Model 2" }] },
  { id: "mode", category: "mode", name: "Mode", type: "select", currentValue: "code", options: [{ value: "code", name: "Code" }, { value: "plan", name: "Plan" }, { value: "ask", name: "Ask" }] },
  { id: "web_search", name: "Web Search", type: "boolean", currentValue: false },
  { id: "verbosity", name: "Verbosity", type: "select", currentValue: "normal", options: [{ value: "concise", name: "Concise" }, { value: "normal", name: "Normal" }] }
];

function record(entry) {
  appendFileSync(logPath, JSON.stringify(entry) + "\\n");
}
function send(msg) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
function callClient(method, params) {
  const id = nextReqId++;
  return new Promise((resolve) => { pending.set(id, resolve); send({ id, method, params }); });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if ("id" in msg && !msg.method) {
    const r = pending.get(msg.id);
    if (r) { pending.delete(msg.id); r(msg.result); }
    return;
  }
  record({ method: msg.method, params: msg.params });

  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "parity-acp", title: "Parity ACP", version: "2.0.0" },
        agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } },
        authMethods: [{ id: "oauth-login", name: "OAuth Login", description: "Sign in via OAuth" }]
      }
    });
    return;
  }
  if (msg.method === "authenticate") {
    authed = true;
    writeFileSync(authFlag, "ok");
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/new") {
    if (!authed) {
      send({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    send({ id: msg.id, result: { sessionId: "parity-sess-1", configOptions } });
    send({
      method: "session/update",
      params: {
        sessionId: "parity-sess-1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "compact", description: "Compact session" }]
        }
      }
    });
    return;
  }
  if (msg.method === "session/resume") {
    send({ id: msg.id, result: { configOptions } });
    send({
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "compact", description: "Compact session" }]
        }
      }
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    configOptions = configOptions.map((opt) => opt.id === msg.params.configId ? { ...opt, currentValue: msg.params.value } : opt);
    send({ id: msg.id, result: { configOptions } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const promptText = msg.params.prompt?.[0]?.text || "";
    if (promptText.startsWith("/compact")) {
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 120, size: 100000 } } });
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted" } } } });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "session_info_update", title: "Parity Session Title" } } });
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } } });
    const editPerm = await callClient("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "e1", title: "Edit app.ts", kind: "edit", locations: [{ path: "app.ts" }] },
      options: [{ optionId: "allow_edit", name: "Allow", kind: "allow_once" }]
    });
    record({ editPerm });
    const execPerm = await callClient("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "x1", title: "Run build", kind: "execute", rawInput: { command: "npm test" } },
      options: [{ optionId: "allow_exec", name: "Allow", kind: "allow_once" }]
    });
    record({ execPerm });
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 500, size: 100000 } } });
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Parity turn done" } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ id: msg.id, error: { code: -32601, message: "Not implemented" } });
});
`,
			"utf8",
		);

		const files = new WorkspaceFiles();
		const externalAgents = await ExternalAgentsService.open(agentDir);
		await externalAgents.upsertAcpAgent({
			id: "parity-acp",
			name: "Parity ACP",
			enabled: true,
			command: process.execPath,
			args: [scriptPath],
			env: { PARITY_LOG: logPath, PARITY_AUTH_FLAG: authFlagPath },
			defaultApprovalMode: "auto-edits",
		});

		const registry = createExternalRegistry({ agentDir, workspaceFiles: files, externalAgents });
		await registry.initialize();
		const ws = await registry.addWorkspace(workspaceDir);
		cleanups.push(async () => {
			await registry.close();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		});

		// 1. Probe before auth -> detects authRequired & authMethods
		const unauthed = await externalAgents.probe({ runtime: "acp", id: "parity-acp", save: true }, workspaceDir);
		expect(unauthed.ok).toBe(true);
		expect(unauthed.authRequired).toBe(true);
		expect(unauthed.authMethods).toEqual([
			{ id: "oauth-login", name: "OAuth Login", description: "Sign in via OAuth" },
		]);

		// 2. Authenticate via authenticateAcpAgent -> clears authRequired and discovers modes & extra configOptions
		const authed = await externalAgents.authenticateAcpAgent("parity-acp", "oauth-login", workspaceDir);
		expect(authed.ok).toBe(true);
		expect(authed.authRequired).toBeFalsy();
		expect(authed.modes?.map((m) => m.id)).toEqual(["code", "plan", "ask"]);
		expect(authed.defaultModeId).toBe("code");
		expect(authed.configOptions).toEqual([
			{ id: "web_search", name: "Web Search", type: "boolean", currentValue: false },
			{
				id: "verbosity",
				name: "Verbosity",
				type: "select",
				currentValue: "normal",
				options: [
					{ value: "concise", name: "Concise" },
					{ value: "normal", name: "Normal" },
				],
			},
		]);

		// 3. Create session with auto-edits, toggle mode & configOptions before/after connect
		const providerId = acpProviderId("parity-acp");
		const created = await registry.create({ workspaceId: ws.id, model: { provider: providerId, id: "m-1" } });
		expect(created.approvalMode).toBe("auto-edits");
		expect(created.externalMode).toBe("code");

		await registry.setExternalMode(created.sessionId, "ask");
		await registry.setConfigOption(created.sessionId, "web_search", true);
		await registry.setConfigOption(created.sessionId, "verbosity", "concise");

		// Execute turn: edit permission auto-approved, execute permission prompts UI card
		const execPromise = registry.execute(created.sessionId, "run-p1", "Do work", new AbortController().signal);
		const execCard = await waitFor(() =>
			registry.surfaces
				.list(created.sessionId)
				.find((s) => s.kind === "external_approval" && s.status === "pending"),
		);
		if (execCard.kind !== "external_approval") throw new Error("Expected external_approval card");
		expect(execCard.requestKind).toBe("command");
		expect(execCard.command).toBe("npm test");
		registry.surfaces.handleAction(created.sessionId, execCard.surfaceId, {
			type: "respond_external_approval",
			choiceId: "allow_exec",
		});

		const outcome = await execPromise;
		expect(outcome.error).toBeUndefined();
		expect(outcome.result).toBe("Parity turn done");

		const snap = registry.get(created.sessionId);
		expect(snap.title).toBe("Parity Session Title");
		expect(snap.externalMode).toBe("plan"); // updated by current_mode_update
		expect(snap.externalConfigOptions?.find((o) => o.id === "web_search")?.currentValue).toBe(true);
		expect(snap.externalConfigOptions?.find((o) => o.id === "verbosity")?.currentValue).toBe("concise");
		expect(snap.contextUsage?.tokens).toBe(500);

		// 4. ACP does not expose a native compact RPC; registry.compact rejects cleanly while /compact can still be sent as a prompt.
		await expect(registry.compact(created.sessionId)).rejects.toThrow("圧縮に対応していません");
		const compactPrompt = await registry.execute(
			created.sessionId,
			"run-p1-compact",
			"/compact",
			new AbortController().signal,
		);
		expect(compactPrompt.error).toBeUndefined();
		expect(registry.get(created.sessionId).contextUsage?.tokens).toBe(120);

		// 5. Restart registry and verify session/resume is used (loadSession was false, sessionCapabilities.resume was present)
		await registry.close();
		const externalAgents2 = await ExternalAgentsService.open(agentDir);
		const files2 = new WorkspaceFiles();
		const registry2 = createExternalRegistry({ agentDir, workspaceFiles: files2, externalAgents: externalAgents2 });
		await registry2.initialize();
		try {
			await registry2.setApprovalMode(created.sessionId, "auto");
			const resumedOutcome = await registry2.execute(
				created.sessionId,
				"run-p2",
				"Resumed turn",
				new AbortController().signal,
			);
			expect(resumedOutcome.error).toBeUndefined();
			const logText = await readFile(logPath, "utf8");
			expect(logText).toContain('"session/resume"');
			expect(logText).toContain('"authenticate"');
			expect(logText).toContain('"optionId":"allow_edit"');
		} finally {
			await registry2.close();
		}
	});

	it("runs Hasilan Goal mode across turns on ACP agents and completes via [GOAL_COMPLETE]", async () => {
		const root = await mkdtemp(join(tmpdir(), "acp-goal-test-"));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceDir, { recursive: true });
		const logPath = join(root, "goal.jsonl");
		const scriptPath = join(root, "goal-acp.mjs");
		await writeFile(
			scriptPath,
			`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.GOAL_ACP_LOG;
let turn = 0;
function send(msg) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "goal-acp-sess-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    turn += 1;
    const sid = msg.params.sessionId;
    if (turn === 1) {
      send({
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "t-step-1",
            kind: "execute",
            title: "Run check",
            status: "completed",
            rawInput: { command: "echo step1" },
            content: [{ type: "content", content: { type: "text", text: "step1 ok" } }]
          }
        }
      });
      send({
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished step 1; continuing verification." } }
        }
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All checks passed.\\n[GOAL_COMPLETE] Port verified cleanly" }
        }
      }
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ id: msg.id, result: {} });
});
`,
			"utf8",
		);

		const files = new WorkspaceFiles();
		const externalAgents = await ExternalAgentsService.open(agentDir);
		await externalAgents.upsertAcpAgent({
			id: "goal-acp",
			name: "Goal ACP",
			enabled: true,
			command: process.execPath,
			args: [scriptPath],
			env: { GOAL_ACP_LOG: logPath },
			defaultApprovalMode: "auto",
		});

		const registry = createExternalRegistry({ agentDir, workspaceFiles: files, externalAgents });
		const teams = new TeamManager(registry, { getLimits: () => ({ maxConcurrentAgents: 4, maxDepth: 2 }) });
		const goalEngine = new GoalEngine(teams);
		await registry.initialize();
		await teams.initialize();
		const ws = await registry.addWorkspace(workspaceDir);
		cleanups.push(async () => {
			goalEngine.dispose();
			await teams.close();
			await registry.close();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		});

		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: acpProviderId("goal-acp"), id: "default" },
		});

		const started = await goalEngine.goal(created.sessionId, { op: "create", objective: "Port app cleanly" });
		expect(started?.status).toBe("active");

		await waitFor(() => {
			const snap = registry.get(created.sessionId);
			return !snap.currentRun && snap.goal?.status === "complete" ? snap : false;
		}, 10_000);

		const finalSnap = registry.get(created.sessionId);
		expect(finalSnap.goal?.status).toBe("complete");
		expect(finalSnap.goal?.reason).toBe("Port verified cleanly");

		const prompts = (await readFile(logPath, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: Array<{ text?: string }> } })
			.filter((entry) => entry.method === "session/prompt")
			.map((entry) => entry.params?.prompt?.[0]?.text ?? "");
		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toContain("Port app cleanly");
		expect(prompts[0]).toContain("[GOAL_COMPLETE]");
		expect(prompts[0]).not.toMatch(/^\/goal\b/);
		expect(prompts[1]).toContain("Continue pursuing the active goal");
	});

	it("supports elicitation (form & url), plan surface, multimodal content, MCP forwarding, and prompt usage/stopReason", async () => {
		const root = await mkdtemp(join(tmpdir(), "acp-full-proto-"));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(workspaceDir, ".hasilan-code", "attachments"), { recursive: true });
		const audioHash = "a".repeat(64);
		const audioRelPath = `.hasilan-code/attachments/${audioHash}-clip.wav`;
		const audioBytes = Buffer.from("RIFFfakeaudio");
		await writeFile(join(workspaceDir, audioRelPath), audioBytes);
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					localStdio: { command: "node", args: ["server.js"], env: { FOO: "bar" } },
					httpSrv: { type: "http", url: "https://mcp.example.com/rpc", headers: { Authorization: "Bearer x" } },
					sseSrv: { type: "sse", url: "https://mcp.example.com/sse" },
					disabledSrv: { command: "node", args: ["off.js"], enabled: false },
				},
			}),
			"utf8",
		);
		await writeFile(
			join(workspaceDir, ".hasilan-code", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					wsStdio: { command: "npx", args: ["-y", "demo-mcp"] },
				},
			}),
			"utf8",
		);

		const logPath = join(root, "proto.log.jsonl");
		const scriptPath = join(root, "proto-acp.mjs");
		await writeFile(
			scriptPath,
			`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = process.env.PROTO_ACP_LOG;
let nextId = 9000;
const pending = new Map();
function send(msg) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
function callClient(method, params) {
  const id = nextId++;
  return new Promise((resolve) => { pending.set(id, resolve); send({ id, method, params }); });
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if ("id" in msg && !msg.method) {
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg.result ?? { __error: msg.error }); }
    return;
  }
  appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "proto-acp", title: "Proto ACP", version: "1.0.0" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
        },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "proto-s1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "plan",
          entries: [
            { content: "Inspect repository", status: "completed", priority: "high" },
            { content: "Ask user for config", status: "in_progress", priority: "medium" },
          ],
        },
      },
    });
    const formRes = await callClient("elicitation/create", {
      sessionId: sid,
      mode: "form",
      message: "Configure deployment",
      requestedSchema: {
        type: "object",
        properties: {
          env: { type: "string", title: "Environment", enum: ["staging", "prod"] },
          replicas: { type: "integer", title: "Replicas" },
          dryRun: { type: "boolean", title: "Dry Run" },
        },
        required: ["env"],
      },
    });
    appendFileSync(logPath, JSON.stringify({ formRes }) + "\\n");
    const urlRes = await callClient("elicitation/create", {
      sessionId: sid,
      mode: "url",
      message: "Complete OAuth in browser",
      url: "https://example.com/oauth",
      elicitationId: "el-url-1",
    });
    appendFileSync(logPath, JSON.stringify({ urlRes }) + "\\n");
    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "image",
            mimeType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          },
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "resource_link", uri: "file:///tmp/report.md", name: "report.md" },
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done with elicitation." } },
      },
    });
    send({
      id: msg.id,
      result: {
        stopReason: "max_tokens",
        usage: {
          inputTokens: 1200,
          outputTokens: 350,
          thoughtTokens: 100,
          cachedReadTokens: 200,
          cachedWriteTokens: 50,
          totalTokens: 1900,
        },
      },
    });
    return;
  }
  send({ id: msg.id, result: {} });
});
`,
			"utf8",
		);

		const files = new WorkspaceFiles();
		const externalAgents = await ExternalAgentsService.open(agentDir);
		await externalAgents.upsertAcpAgent({
			id: "proto-acp",
			name: "Proto ACP",
			enabled: true,
			command: process.execPath,
			args: [scriptPath],
			env: { PROTO_ACP_LOG: logPath },
			defaultApprovalMode: "auto",
		});

		const registry = createExternalRegistry({ agentDir, workspaceFiles: files, externalAgents });
		await registry.initialize();
		const ws = await registry.addWorkspace(workspaceDir);
		cleanups.push(async () => {
			await registry.close();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		});

		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: acpProviderId("proto-acp"), id: "default" },
		});

		const audioPrompt = attachmentPrompt("Transcribe and deploy", [
			{
				name: "clip.wav",
				path: audioRelPath,
				mimeType: "audio/wav",
				size: audioBytes.length,
				revision: audioHash,
			},
		]);
		const execPromise = registry.execute(created.sessionId, "run-proto", audioPrompt, new AbortController().signal);

		const formCard = await waitFor(() =>
			registry.surfaces
				.list(created.sessionId)
				.find((s) => s.kind === "external_approval" && s.requestKind === "user_input" && s.status === "pending"),
		);
		if (formCard.kind !== "external_approval") throw new Error("Expected form elicitation card");
		const midPlan = registry.surfaces.list(created.sessionId).find((s) => s.kind === "action_plan");
		expect(midPlan).toBeDefined();
		if (midPlan?.kind === "action_plan") {
			expect(midPlan.steps).toHaveLength(2);
			expect(midPlan.steps[0]?.status).toBe("completed");
			expect(midPlan.steps[1]?.status).toBe("active");
		}
		expect(formCard.questions?.map((q) => q.id)).toEqual(["env", "replicas", "dryRun"]);
		registry.surfaces.handleAction(created.sessionId, formCard.surfaceId, {
			type: "submit_external_input",
			answers: { env: ["prod"], replicas: ["3"], dryRun: ["true"] },
		});

		const urlCard = await waitFor(() =>
			registry.surfaces
				.list(created.sessionId)
				.find((s) => s.kind === "external_approval" && s.requestKind === "permission" && s.status === "pending"),
		);
		if (urlCard.kind !== "external_approval") throw new Error("Expected url elicitation card");
		expect(urlCard.reason).toBe("https://example.com/oauth");
		registry.surfaces.handleAction(created.sessionId, urlCard.surfaceId, {
			type: "respond_external_approval",
			choiceId: "accept",
		});

		const outcome = await execPromise;
		expect(outcome.error).toBeUndefined();

		const snap = registry.get(created.sessionId);
		const planSurface = snap.surfaces?.find((s) => s.kind === "action_plan");
		expect(planSurface).toBeDefined();
		if (planSurface?.kind === "action_plan") {
			expect(planSurface.steps).toHaveLength(2);
			expect(planSurface.steps[0]?.status).toBe("completed");
			expect(planSurface.steps[1]?.status).toBe("completed");
		}
		const assistant = snap.messages.find((m) => m.role === "assistant");
		const blocks = Array.isArray(assistant?.content) ? (assistant.content as Array<Record<string, unknown>>) : [];
		const textJoined = blocks
			.filter((b) => b.type === "text" && typeof b.text === "string")
			.map((b) => String(b.text))
			.join("");
		expect(blocks.some((b) => b.type === "image" && b.mimeType === "image/png")).toBe(true);
		expect(textJoined).toContain("[report.md](file:///tmp/report.md)");
		expect(textJoined).toContain("Done with elicitation.");
		expect(assistant?.usage?.input).toBe(1200);
		expect(assistant?.usage?.output).toBe(450);
		expect(assistant?.usage?.cacheRead).toBe(200);
		expect(assistant?.usage?.cacheWrite).toBe(50);

		const logEntries = (await readFile(logPath, "utf8"))
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		const sessionNew = logEntries.find((e) => e.method === "session/new")?.params as {
			mcpServers?: Array<{ name?: string; type?: string }>;
		};
		const mcpNames = (sessionNew?.mcpServers ?? []).map((s) => s.name);
		expect(mcpNames).toContain("localStdio");
		expect(mcpNames).toContain("wsStdio");
		expect(mcpNames).toContain("httpSrv");
		expect(mcpNames).not.toContain("sseSrv");
		expect(mcpNames).not.toContain("disabledSrv");

		const promptCall = logEntries.find((e) => e.method === "session/prompt")?.params as {
			prompt?: Array<{ type?: string; mimeType?: string }>;
		};
		expect(promptCall?.prompt?.some((b) => b.type === "audio" && b.mimeType === "audio/wav")).toBe(true);
		expect(logEntries.find((e) => "formRes" in e)?.formRes).toEqual({
			action: "accept",
			content: { env: "prod", replicas: 3, dryRun: true },
		});
		expect(logEntries.find((e) => "urlRes" in e)?.urlRes).toEqual({ action: "accept" });
	});

	it("supports session/steer, session/fork, session/delete, session/close, session/list, and terminal-auth", async () => {
		const root = await mkdtemp(join(tmpdir(), "acp-lifecycle-"));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceDir, { recursive: true });

		const logPath = join(root, "lifecycle.log.jsonl");
		const authMarkerPath = join(root, "authed.txt");
		const scriptPath = join(root, "lifecycle-acp.mjs");
		await writeFile(
			scriptPath,
			`
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--do-terminal-login")) {
  writeFileSync(process.env.AUTH_MARKER_PATH, "ok");
  process.exit(0);
}
const logPath = process.env.LIFECYCLE_ACP_LOG;
const authMarker = process.env.AUTH_MARKER_PATH;
function send(msg) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
let promptResolve = null;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "lifecycle-acp", title: "Lifecycle ACP", version: "2.0.0" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { fork: {}, close: {}, delete: {}, list: {}, resume: {} },
          _meta: { steering: { supported: true } },
        },
        authMethods: [
          {
            id: "term-login",
            name: "Terminal Login",
            description: "Run login CLI",
            _meta: { "terminal-auth": { command: process.execPath, args: [process.argv[1], "--do-terminal-login"], label: "CLI Login" } },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    if (!existsSync(authMarker)) {
      send({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    send({ id: msg.id, result: { sessionId: "life-s1" } });
    return;
  }
  if (msg.method === "session/list") {
    send({
      id: msg.id,
      result: {
        sessions: [
          { sessionId: "life-s1", cwd: msg.params.cwd, title: "First Session", updatedAt: "2026-12-06T00:00:00Z" },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/fork") {
    send({ id: msg.id, result: { sessionId: "life-s1-fork" } });
    return;
  }
  if (msg.method === "session/delete" || msg.method === "session/close") {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working..." } } },
    });
    promptResolve = () => {
      send({
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " Steered!" } } },
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    };
    return;
  }
  if (msg.method === "session/steer") {
    send({ id: msg.id, result: { outcome: "steered" } });
    if (promptResolve) { const fn = promptResolve; promptResolve = null; fn(); }
    return;
  }
  send({ id: msg.id, result: {} });
});
`,
			"utf8",
		);

		const files = new WorkspaceFiles();
		const externalAgents = await ExternalAgentsService.open(agentDir);
		await externalAgents.upsertAcpAgent({
			id: "lifecycle-acp",
			name: "Lifecycle ACP",
			enabled: true,
			command: process.execPath,
			args: [scriptPath],
			env: { LIFECYCLE_ACP_LOG: logPath, AUTH_MARKER_PATH: authMarkerPath },
			defaultApprovalMode: "auto",
		});

		const probeBefore = await externalAgents.probe({ runtime: "acp", id: "lifecycle-acp", save: true }, workspaceDir);
		expect(probeBefore.ok).toBe(true);
		expect(probeBefore.authRequired).toBe(true);
		expect(probeBefore.capabilities).toEqual(expect.arrayContaining(["fork", "close", "delete", "list", "steering"]));
		expect(probeBefore.authMethods?.[0]).toMatchObject({
			id: "term-login",
			type: "terminal",
			command: process.execPath,
		});

		const authResult = await externalAgents.authenticateAcpAgent("lifecycle-acp", "term-login", workspaceDir);
		expect(authResult.ok).toBe(true);
		expect(authResult.authRequired).toBeUndefined();

		const listed = await externalAgents.listAcpSessions("lifecycle-acp", workspaceDir);
		expect(listed.supported).toBe(true);
		expect(listed.sessions).toEqual([
			{ sessionId: "life-s1", cwd: workspaceDir, title: "First Session", updatedAt: "2026-12-06T00:00:00Z" },
		]);

		const registry = createExternalRegistry({ agentDir, workspaceFiles: files, externalAgents });
		await registry.initialize();
		const ws = await registry.addWorkspace(workspaceDir);
		cleanups.push(async () => {
			await registry.close();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		});

		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: acpProviderId("lifecycle-acp"), id: "default" },
		});

		const execPromise = registry.execute(
			created.sessionId,
			"run-life",
			"Start long task",
			new AbortController().signal,
		);
		await waitFor(() => {
			const snap = registry.get(created.sessionId);
			return snap.messages.some(
				(m) =>
					m.role === "assistant" &&
					Array.isArray(m.content) &&
					m.content.some(
						(b) =>
							typeof b === "object" &&
							b !== null &&
							(b as { type?: unknown }).type === "text" &&
							typeof (b as { text?: unknown }).text === "string" &&
							(b as { text: string }).text.includes("Working..."),
					),
			);
		});

		await registry.deliver(created.sessionId, "Change direction now", "steer", "in-steer-1");
		const outcome = await execPromise;
		expect(outcome.error).toBeUndefined();
		expect(outcome.result).toContain("Steered!");

		// Queue follow-ups and test edit / delete / sendNow through BaseExternalAdapter
		const exec2 = registry.execute(created.sessionId, "run-life-2", "Second long task", new AbortController().signal);
		await waitFor(() => {
			const snap = registry.get(created.sessionId);
			return snap.messages.filter((m) => m.role === "assistant").length >= 2;
		});
		await registry.deliver(created.sessionId, "Queued 1", "followUp", "q-1");
		await registry.deliver(created.sessionId, "Queued 2", "followUp", "q-2");
		expect(registry.hasQueuedInput(created.sessionId, "q-1")).toBe(true);
		expect(registry.mutateQueuedInput(created.sessionId, "q-1", { type: "edit", text: "Queued 1 edited" })).toBe(
			true,
		);
		expect(registry.mutateQueuedInput(created.sessionId, "q-2", { type: "delete" })).toBe(true);
		expect(registry.hasQueuedInput(created.sessionId, "q-2")).toBe(false);
		expect(registry.mutateQueuedInput(created.sessionId, "q-1", { type: "sendNow" })).toBe(true);
		const outcome2 = await exec2;
		expect(outcome2.error).toBeUndefined();
		expect(outcome2.result).toContain("Steered!");

		const split = await createSplitSessionForRegistry(registry, created.sessionId, {
			title: "Forked branch",
			branchName: "fork-branch",
		});
		expect(split.externalThreadId).toBe("life-s1-fork");

		await registry.deleteSession(created.sessionId);
		// Give dispose's best-effort session/close a moment to flush to the log.
		await new Promise((r) => setTimeout(r, 100));

		const methods = (await readFile(logPath, "utf8"))
			.trim()
			.split("\n")
			.map((l) => (JSON.parse(l) as { method?: string }).method);
		expect(methods).toContain("session/steer");
		expect(methods).toContain("session/fork");
		expect(methods).toContain("session/delete");
		expect(methods).toContain("session/close");
	}, 15_000);

	it("preserves and updates per-model thinkingLevels when ACP agent declares thoughtConfigId", async () => {
		const root = await mkdtemp(join(tmpdir(), "acp-thought-levels-"));
		const agentDir = join(root, "agent");
		await mkdir(agentDir, { recursive: true });
		cleanups.push(async () => {
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		});

		const externalAgents = await ExternalAgentsService.open(agentDir);
		await externalAgents.upsertAcpAgent({
			id: "opencode-like",
			name: "OpenCode Like",
			enabled: true,
			command: process.execPath,
			args: ["-e", "process.exit(0)"],
			defaultApprovalMode: "ask",
		});

		// Simulate an initial probe where thoughtConfigId="effort" was discovered but current model had no effort levels.
		await externalAgents.recordAcpDiscovery("opencode-like", {
			models: [
				{ id: "openai/gpt-6-luna", name: "GPT-6 Luna" },
				{ id: "mistral/small", name: "Mistral Small" },
			],
			modelConfigId: "model",
			thoughtConfigId: "effort",
			commands: [{ name: "init", description: "init", source: "acp" }],
		});

		const provider = acpProviderId("opencode-like");
		// Fallback exposes selectable reasoning levels whenever thoughtConfigId is present.
		expect(externalAgents.getModelInfo(provider, "openai/gpt-6-luna")?.thinkingLevels).toEqual([
			"off",
			"low",
			"medium",
			"high",
		]);
		expect(
			externalAgents
				.toCatalogEntries()
				.models.find((entry) => entry.provider === provider && entry.id === "openai/gpt-6-luna")?.thinkingLevels,
		).toEqual(["off", "low", "medium", "high"]);
		expect(externalAgents.hasAcpPendingDiscovery(0)).toBe(true);

		// Per-model config_option_update records exact effort levels for that model without touching others.
		await externalAgents.recordAcpDiscovery("opencode-like", {
			thoughtConfigId: "effort",
			modelThinkingUpdate: {
				modelId: "openai/gpt-6-luna",
				thinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"],
				defaultThinkingLevel: "medium",
			},
		});
		expect(externalAgents.getModelInfo(provider, "openai/gpt-6-luna")?.thinkingLevels).toEqual([
			"off",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		expect(externalAgents.hasAcpPendingDiscovery(0)).toBe(false);

		// A subsequent session/new discovery without thinkingLevels must NOT wipe previously learned thinkingLevels.
		await externalAgents.recordAcpDiscovery("opencode-like", {
			models: [
				{ id: "openai/gpt-6-luna", name: "GPT-6 Luna" },
				{ id: "mistral/small", name: "Mistral Small" },
			],
			thoughtConfigId: "effort",
		});
		expect(externalAgents.getModelInfo(provider, "openai/gpt-6-luna")?.thinkingLevels).toEqual([
			"off",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
	});

	it("preserves thoughtConfigId on empty config update, sends off from default, settles cancelled tools, preserves env & empty commands, and supports external importSession", async () => {
		// 1. Unit checks: message-builder guards, elicitation parsing, terminal-auth env, reasoning_effort id.
		const disc = parseAcpSessionDiscovery({
			configOptions: [
				{
					id: "reasoning_effort",
					currentValue: "default",
					options: [
						{ value: "none", name: "None" },
						{ value: "low", name: "Low" },
						{ value: "high", name: "High" },
						{ value: "default", name: "Default" },
					],
				},
			],
		});
		expect(disc.thoughtConfigId).toBe("reasoning_effort");
		expect(disc.thoughtValueMap).toEqual({ off: "none", low: "low", high: "high" });

		const authMethods = parseAcpAuthMethods({
			authMethods: [
				{
					id: "term",
					name: "Terminal Login",
					_meta: { "terminal-auth": { command: "my-cli", args: ["login"], env: { FOO: "bar" } } },
				},
			],
		});
		expect(authMethods[0]?.env).toEqual({ FOO: "bar" });

		const elic = parseElicitationSchema({
			properties: {
				count: { type: "integer" },
				ratio: { type: "number" },
				tags: { type: "array", default: ["a", "b"] },
			},
			required: ["count", "ratio"],
		});
		expect(elic.fields.find((f) => f.question.id === "count")?.question.required).toBe(true);
		expect(elic.fields.find((f) => f.question.id === "tags")?.question.required).toBe(false);
		const coerced = buildElicitationResponseContent(elic.fields, elic.required, {
			count: ["3abc"],
			ratio: [""],
		});
		expect(coerced).toEqual({ tags: ["a", "b"] });

		const memMgr = SessionManager.inMemory("/tmp");
		const emitted: string[] = [];
		const turn = new ExternalTurnSession({
			emit: (ev) => emitted.push(ev.type),
			manager: memMgr,
			provider: "acp:test",
			modelId: "m1",
			api: "acp",
		});
		turn.beginUserPrompt("hi");
		turn.startTool("t1", "bash", { command: "ls" });
		turn.endTool("t1", "bash", { text: "ok" }, false);
		const countAfterFirstEnd = emitted.filter((t) => t === "tool_execution_end").length;
		turn.endTool("t1", "bash", { text: "dup" }, false);
		expect(emitted.filter((t) => t === "tool_execution_end").length).toBe(countAfterFirstEnd);
		turn.settle({ aborted: false });
		const countAtSettle = emitted.length;
		turn.appendTextDelta("k", "late delta");
		turn.startTool("t2", "read", {});
		expect(emitted.length).toBe(countAtSettle);

		// 2. Store & Adapter integration: empty {} response on set_mode/set_config_option, default->off, cancelled tool, env preservation, commands: [], importSession.
		const root = await mkdtemp(join(tmpdir(), "acp-regressions-"));
		cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceDir, { recursive: true });

		const mockScript = join(root, "mock-acp-reg.mjs");
		const logPath = join(root, "acp-reg.jsonl");
		await writeFile(
			mockScript,
			`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = ${JSON.stringify(logPath)};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      id: msg.id,
      result: {
        sessionId: "sess_reg_1",
        configOptions: [
          { id: "model", category: "model", currentValue: "m-alpha", options: [{ value: "m-alpha", name: "Alpha" }] },
          { id: "mode", category: "mode", currentValue: "build", options: [{ value: "build", name: "Build" }, { value: "plan", name: "Plan" }] },
          {
            id: "effort",
            category: "thought_level",
            currentValue: "default",
            options: [
              { value: "none", name: "None" },
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
              { value: "default", name: "Default" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    // Deliberately return empty {} (valid ACP ack without configOptions array).
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      method: "session/update",
      params: {
        sessionId: "sess_reg_1",
        update: { sessionUpdate: "tool_call", toolCallId: "tc_cancel", kind: "execute", title: "Run", status: "in_progress" },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "sess_reg_1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc_cancel", status: "cancelled" },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "sess_reg_1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
      },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if ("id" in msg) send({ id: msg.id, result: {} });
});
`,
			"utf8",
		);

		const externalAgents = await ExternalAgentsService.open(agentDir);
		await externalAgents.upsertAcpAgent({
			id: "reg-acp",
			name: "Reg ACP",
			enabled: true,
			command: process.execPath,
			args: [mockScript],
			env: { SECRET_API_KEY: "keep-me" },
			defaultApprovalMode: "ask",
		});

		// Placeholder models only -> assertReady must allow real model IDs before discovery completes.
		expect(() => externalAgents.assertReady(acpProviderId("reg-acp"), "m-alpha")).not.toThrow();

		// Updating without env must preserve existing env.
		const afterEdit = await externalAgents.upsertAcpAgent({
			id: "reg-acp",
			name: "Reg ACP Renamed",
			enabled: true,
			command: process.execPath,
			args: [mockScript],
			defaultApprovalMode: "auto-edits",
		});
		expect(afterEdit.acp[0]?.env).toEqual({ SECRET_API_KEY: "keep-me" });

		// Recording empty commands array must stop infinite re-probe loop.
		await externalAgents.recordAcpDiscovery("reg-acp", {
			models: [{ id: "m-alpha", name: "Alpha", thinkingLevels: ["off", "low", "high"] }],
			thoughtConfigId: "effort",
			commands: [],
			markProbed: true,
		});
		expect(externalAgents.getAcpAgent("reg-acp")?.commands).toEqual([]);
		expect(externalAgents.hasAcpPendingDiscovery(0)).toBe(false);

		const files = new WorkspaceFiles();
		const ws = await files.register(workspaceDir);
		const registry = createExternalRegistry({
			agentDir,
			workspaceFiles: files,
			externalAgents,
		});
		await registry.initialize();

		// Explicit "off" selected on session creation must transmit "none" even when server default is "default".
		const created = await registry.create({
			workspaceId: ws.id,
			model: { provider: acpProviderId("reg-acp"), id: "m-alpha" },
			thinkingLevel: "off",
		});
		const outcome = await registry.execute(created.sessionId, "r1", "hello", new AbortController().signal);
		expect(outcome.error).toBeUndefined();

		// Cancelled tool_call_update must settle as error, not remain running.
		const toolCall = registry.projection(created.sessionId).toolCalls.find((t) => t.callId === "tc_cancel");
		expect(toolCall?.status).toBe("error");

		// Switching mode (returns {}) must NOT wipe thoughtConfigId; subsequent setThinkingLevel("high") must still send RPC.
		await registry.setExternalMode(created.sessionId, "plan");
		await registry.setThinkingLevel(created.sessionId, "high");

		const rpcCalls = (await readFile(logPath, "utf8"))
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
		const effortCalls = rpcCalls.filter(
			(c) => c.method === "session/set_config_option" && c.params?.configId === "effort",
		);
		expect(effortCalls.map((c) => c.params?.value)).toEqual(["none", "high"]);

		// importSession must accept external ACP models without throwing "Model not found".
		const imported = await importSessionForRegistry(
			registry,
			ws.id,
			{
				source: "codex",
				sourceSessionId: "ext-import-1",
				title: "Imported",
				cwd: workspaceDir,
				messages: [{ role: "user", text: "hi", timestamp: Date.now() }],
				warnings: [],
			},
			"rev-1",
			{ provider: acpProviderId("reg-acp"), id: "m-alpha" },
			"low",
		);
		expect(imported.model).toEqual({ provider: acpProviderId("reg-acp"), id: "m-alpha" });
		expect(imported.approvalMode).toBe("auto-edits");

		await registry.close();
	}, 20_000);

	it("handles agy-acp-style thought_level without off, non-thinking orchestrator models, and re-probe after command fix", async () => {
		const root = await mkdtemp(join(tmpdir(), "acp-agy-thinking-"));
		cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceDir, { recursive: true });

		const mockScript = join(root, "mock-agy-acp.mjs");
		const logPath = join(root, "agy-acp.jsonl");
		await writeFile(
			mockScript,
			`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = ${JSON.stringify(logPath)};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let currentModel = "gemini-4-neon";
let currentThought = "high";
const levelsByModel = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "claude-sonnet-5-5": ["low", "medium", "high"],
  "gemini-pro-orchestrator-neon": null,
};
function configOptions() {
  const opts = [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      ],
    },
  ];
  const levels = levelsByModel[currentModel];
  if (levels) {
    if (!levels.includes(currentThought)) currentThought = "high";
    opts.push({
      id: "thought_level",
      category: "thought_level",
      type: "select",
      currentValue: currentThought,
      options: levels.map((v) => ({ value: v, name: v })),
    });
  }
  opts.push({
    id: "mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }],
  });
  return opts;
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      id: msg.id,
      result: {
        sessionId: "agy_sess_1",
        models: {
          currentModelId: "gemini-4-neon-high",
          availableModels: [
            { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
            { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
            { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
            { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
            { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
            { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
          ],
        },
        configOptions: configOptions(),
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") {
      currentModel = msg.params.value;
      send({ id: msg.id, result: { configOptions: configOptions() } });
      return;
    }
    if (msg.params?.configId === "thought_level") {
      const levels = levelsByModel[currentModel] ?? [];
      if (!levels.includes(msg.params.value)) {
        send({ id: msg.id, error: { code: -32602, message: "Unsupported thinking level: " + msg.params.value } });
        return;
      }
      currentThought = msg.params.value;
      send({ id: msg.id, result: { configOptions: configOptions() } });
      return;
    }
    send({ id: msg.id, result: { configOptions: configOptions() } });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      method: "session/update",
      params: { sessionId: "agy_sess_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if ("id" in msg) send({ id: msg.id, result: {} });
});
`,
			"utf8",
		);

		const externalAgents = await ExternalAgentsService.open(agentDir);
		// 1. Register with a broken command first and trigger a failed refresh attempt.
		await externalAgents.upsertAcpAgent({
			id: "agy-like",
			name: "AGY Like",
			enabled: true,
			command: process.execPath,
			args: ["-e", "process.exit(1)"],
			defaultApprovalMode: "ask",
		});
		await externalAgents.refreshAcpAgents(workspaceDir, { ids: ["agy-like"], timeoutMs: 5_000 });
		expect(externalAgents.getAcpAgent("agy-like")?.models[0]?.id).toBe("default");

		// 2. Fix command immediately -> throttle must be cleared so refreshAcpAgents discovers real models right away.
		await externalAgents.upsertAcpAgent({
			id: "agy-like",
			name: "AGY Like",
			enabled: true,
			command: process.execPath,
			args: [mockScript],
			defaultApprovalMode: "ask",
		});
		const probe = await externalAgents.refreshAcpAgent("agy-like", workspaceDir, { force: true, timeoutMs: 10_000 });
		expect(probe?.ok).toBe(true);

		const provider = acpProviderId("agy-like");
		expect(externalAgents.getModelInfo(provider, "gemini-4-neon")?.thinkingLevels).toEqual([
			"low",
			"medium",
			"high",
			"xhigh",
		]);
		expect(externalAgents.getModelInfo(provider, "claude-sonnet-5-5")?.thinkingLevels).toEqual([
			"low",
			"medium",
			"high",
		]);
		// Non-variant orchestrator model must stay ["off"] instead of getting synthetic default levels.
		expect(externalAgents.getModelInfo(provider, "gemini-pro-orchestrator-neon")?.thinkingLevels).toEqual(["off"]);

		// 3. Boot session without explicit thinkingLevel -> syncs to server default "high", never sends unsupported "off".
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
			model: { provider, id: "gemini-4-neon" },
		});
		const turn1 = await registry.execute(created.sessionId, "r1", "hello", new AbortController().signal);
		expect(turn1.error).toBeUndefined();
		expect(registry.projection(created.sessionId).thinkingLevel).toBe("high");
		expect(registry.projection(created.sessionId).availableThinkingLevels).toEqual([
			"low",
			"medium",
			"high",
			"xhigh",
		]);

		// 4. Switch to orchestrator (no thought_level) -> availableThinkingLevels becomes ["off"] and thinkingLevel becomes "off".
		await registry.setModel(created.sessionId, { provider, id: "gemini-pro-orchestrator-neon" });
		expect(registry.projection(created.sessionId).availableThinkingLevels).toEqual(["off"]);
		expect(registry.projection(created.sessionId).thinkingLevel).toBe("off");

		// 5. Switch back to claude-sonnet-5-5 -> thinking levels restore to server default ("high") and setThinkingLevel("low") works.
		await registry.setModel(created.sessionId, { provider, id: "claude-sonnet-5-5" });
		expect(registry.projection(created.sessionId).availableThinkingLevels).toEqual(["low", "medium", "high"]);
		expect(registry.projection(created.sessionId).thinkingLevel).toBe("high");
		await registry.setThinkingLevel(created.sessionId, "low");
		expect(registry.projection(created.sessionId).thinkingLevel).toBe("low");

		const rpcCalls = (await readFile(logPath, "utf8"))
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
		const thoughtCalls = rpcCalls.filter(
			(c) => c.method === "session/set_config_option" && c.params?.configId === "thought_level",
		);
		expect(thoughtCalls.some((c) => c.params?.value === "off")).toBe(false);
		expect(thoughtCalls.at(-1)?.params?.value).toBe("low");

		await registry.close();
	}, 20_000);
});
