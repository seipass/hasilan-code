import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExternalAgentsService } from "../src/server/external-agents/store.ts";
import { SessionRegistry } from "../src/server/session-registry.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { acpProviderId } from "../src/shared/external-agents.ts";

const ACP_MOCK_SCRIPT = `
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.MOCK_ACP_LOG;
const approvalModeTest = process.env.MOCK_ACP_MODE || "interactive";
let nextReqId = 5000;
const pending = new Map();
let activeSessionId = null;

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
    send({ id: msg.id, result: { sessionId: activeSessionId } });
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
        update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "Write output file", kind: "edit", status: "pending" }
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

	async function setupAcpHarness(mode: "interactive" | "security" | "auto" = "interactive") {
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
		expect(snap.toolCalls.some((t) => t.name === "edit" && t.status === "success")).toBe(true);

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
		const registry2 = new SessionRegistry({ agentDir, workspaceFiles: files2, externalAgents: externalAgents2 });
		await registry2.initialize();
		try {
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
});
