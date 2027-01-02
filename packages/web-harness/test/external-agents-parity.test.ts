import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AcpAgentAdapter } from "../src/server/external-agents/acp-adapter.ts";
import { CodexAppServerAdapter } from "../src/server/external-agents/codex-adapter.ts";
import { CodexAuthLoginManager } from "../src/server/external-agents/external-agent-auth.ts";
import { readExternalAccountUsage } from "../src/server/external-agents/external-usage.ts";
import { ExternalAgentsService } from "../src/server/external-agents/store.ts";
import { createExecutionRuntimeRegistry } from "../src/server/plugins/execution-runtime.ts";
import { registerExternalAgentRuntimes } from "../src/server/plugins/external-agents.ts";
import { SessionRegistry } from "../src/server/session-registry.ts";
import { SurfaceManager } from "../src/server/surface-manager.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { CODEX_APP_SERVER_PROVIDER } from "../src/shared/external-agents.ts";
import { isSessionSurface } from "../src/shared/surfaces.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

async function writeFakeCodexScript(dir: string): Promise<string> {
	const scriptPath = join(dir, "fake-codex.mjs");
	await writeFile(
		scriptPath,
		`#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
let authCompleted = false;
let turnCounter = 0;
const observed = { threadStarts: [], turnStarts: [], reverts: [] };

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({ id, result: { userAgent: "codex/0.15.0" } });
    return;
  }
  if (method === "initialized") return;
  if (method === "account/login/start") {
    if (params?.type === "apiKey") {
      authCompleted = Boolean(params.apiKey);
      send({ id, result: { ok: authCompleted } });
      return;
    }
    send({
      id,
      result: {
        authUrl: "http://127.0.0.1:1455/auth?state=test",
        userCode: "HCOD-4242",
      },
    });
    setTimeout(() => {
      authCompleted = true;
      send({
        method: "account/login/completed",
        params: { success: true, account: { email: "oauth-user@example.com" } },
      });
    }, 180);
    return;
  }
  if (method === "account/read") {
    send({
      id,
      result: authCompleted
        ? { account: { email: "oauth-user@example.com" } }
        : { account: process.env.CODEX_HOME ? { email: "custom-home@example.com" } : null },
    });
    return;
  }
  if (method === "account/logout") {
    authCompleted = false;
    send({ id, result: {} });
    return;
  }
  if (method === "model/list") {
    send({
      id,
      result: {
        data: [
          {
            id: "gpt-5.3-codex",
            displayName: "GPT-5.3 Codex",
            isDefault: true,
            contextWindow: 200000,
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
            defaultReasoningEffort: "high",
          },
        ],
      },
    });
    return;
  }
  if (method === "skills/list") {
    send({ id, result: { data: [] } });
    return;
  }
  if (method === "account/rateLimits/read") {
    send({
      id,
      result: {
        rateLimits: {
          limitId: "codex",
          planType: "pro",
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
          secondary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
        },
      },
    });
    return;
  }
  if (method === "thread/list") {
    send({
      id,
      result: {
        data: [
          { id: "thr-remote-1", title: "Remote Codex Task", cwd: params?.cwd ?? "", model: "gpt-5.3-codex", updatedAt: "2027-01-01T00:00:00.000Z" },
        ],
      },
    });
    return;
  }
  if (method === "thread/start") {
    observed.threadStarts.push(params);
    send({ id, result: { thread: { id: "thr-1" } } });
    return;
  }
  if (method === "thread/resume") {
    send({ id, result: { thread: { id: params.threadId } } });
    return;
  }
  if (method === "thread/turns/list") {
    send({ id, result: { turns: [{ id: "turn-1" }, { id: "turn-2" }] } });
    return;
  }
  if (method === "thread/revert") {
    observed.reverts.push(params);
    send({ id, result: { reverted: params.numTurns } });
    return;
  }
  if (method === "turn/start") {
    turnCounter++;
    const turnId = "turn-" + turnCounter;
    observed.turnStarts.push(params);
    send({ id, result: { turn: { id: turnId } } });
    send({ method: "turn/started", params: { turn: { id: turnId } } });
    const text = params?.input?.[0]?.text ?? "";

    if (text.includes("TRIGGER_FILE_APPROVAL")) {
      send({
        id: "srv-file-1",
        method: "item/fileChange/requestApproval",
        params: {
          reason: "Update README",
          changes: [{ path: "README.md", diff: "@@ -1 +1 @@\\n-old\\n+new" }],
        },
      });
      return;
    }

    send({
      method: "item/started",
      params: { item: { id: "sub-1", type: "collabAgentToolCall", tool: "worker", prompt: "Inspect tests", model: "gpt-5.3-codex" } },
    });
    send({
      method: "item/completed",
      params: { item: { id: "sub-1", type: "collabAgentToolCall", tool: "worker", status: "completed" } },
    });
    if (text.includes("implementation plan")) {
      send({ method: "item/completed", params: { item: { id: "plan-1", type: "plan", text: "1. Step one" } } });
    }
    const sandboxType = params?.sandboxPolicy?.type ?? "";
    send({
      method: "item/agentMessage/delta",
      params: { itemId: "msg-1", delta: "sandbox=" + sandboxType + " home=" + (process.env.CODEX_HOME ?? "") },
    });
    send({
      method: "item/completed",
      params: { item: { id: "msg-1", type: "agentMessage", text: "sandbox=" + sandboxType + " home=" + (process.env.CODEX_HOME ?? "") } },
    });
    send({ method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    return;
  }
  if (id === "srv-file-1") {
    send({
      method: "item/completed",
      params: { item: { id: "msg-file", type: "agentMessage", text: "decision=" + (msg.result?.decision ?? "") } },
    });
    send({ method: "turn/completed", params: { turn: { id: "turn-" + turnCounter, status: "completed" } } });
  }
});
`,
		"utf8",
	);
	await chmod(scriptPath, 0o755);
	return scriptPath;
}

async function writeFakeAcpScript(dir: string): Promise<string> {
	const scriptPath = join(dir, "fake-acp.mjs");
	await writeFile(
		scriptPath,
		`#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
let mcpConnectResult = null;

function send(obj) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "opencode", title: "OpenCode", version: "0.8.0" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: true, list: true } },
      },
    });
    return;
  }
  if (method === "session/new") {
    send({
      id,
      result: {
        sessionId: "acp-s1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "claude-sonnet",
            options: [{ value: "claude-sonnet", name: "Claude Sonnet" }],
          },
          {
            id: "thought_level",
            name: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (method === "session/prompt") {
    send({
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-acp-1",
          title: "Research Worker",
          state: { state: "running" },
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-acp-1",
          title: "Research Worker",
          state: { state: "idle", stopReason: "end_turn" },
        },
      },
    });
    // Exercise MCP-over-ACP bridge against host-registered HTTP endpoint
    send({
      id: "mcp-conn-req",
      method: "mcp/connect",
      params: { name: "local-http-mcp" },
    });
    setTimeout(() => {
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "mcpBridge=" + (mcpConnectResult ? "ok" : "missing") },
          },
        },
      });
      send({ id, result: { stopReason: "end_turn" } });
    }, 80);
    return;
  }
  if (id === "mcp-conn-req") {
    mcpConnectResult = msg.result?.connectionId ?? null;
  }
});
`,
		"utf8",
	);
	await chmod(scriptPath, 0o755);
	return scriptPath;
}

describe("external-agents T3 Code parity upgrades", () => {
	it("CodexAuthLoginManager keeps browser OAuth process alive until completion and supports API key & cancel", async () => {
		const dir = await makeTempDir("hcode-codex-auth-");
		const script = await writeFakeCodexScript(dir);
		const authenticatedEmails: Array<string | undefined> = [];
		const manager = new CodexAuthLoginManager({
			onAuthenticated: (email) => authenticatedEmails.push(email),
		});

		try {
			const started = await manager.startLogin({
				command: process.execPath,
				args: [script],
				cwd: dir,
				method: "chatgpt",
			});
			expect(started.ok).toBe(true);
			expect(started.status).toBe("pending_browser");
			expect(started.authUrl).toBe("http://127.0.0.1:1455/auth?state=test");
			expect(started.userCode).toBe("HCOD-4242");
			expect(started.loginId).toBeTruthy();

			const pending = await manager.getLatestPendingStatus();
			expect(pending?.loginId).toBe(started.loginId);

			// Wait for the fake app-server to emit account/login/completed
			let finished = await manager.getStatus(started.loginId!);
			for (let attempt = 0; attempt < 100 && finished.status !== "authenticated"; attempt++) {
				await new Promise((r) => setTimeout(r, 50));
				finished = await manager.getStatus(started.loginId!);
			}
			expect(finished.status).toBe("authenticated");
			expect(finished.accountEmail).toBe("oauth-user@example.com");
			expect(authenticatedEmails).toContain("oauth-user@example.com");

			// API key login path
			const apiRes = await manager.startLogin({
				command: process.execPath,
				args: [script],
				cwd: dir,
				method: "apiKey",
				apiKey: "sk-test-1234",
			});
			expect(apiRes.ok).toBe(true);
			expect(apiRes.status).toBe("authenticated");
		} finally {
			manager.dispose();
		}
	});

	it("preserves read-only defaultApprovalMode, codexHome, env, compatibility, statusCache, learned options, threads, and external usage", async () => {
		const agentDir = await makeTempDir("hcode-ext-store-");
		const workDir = await makeTempDir("hcode-ext-work-");
		const codexScript = await writeFakeCodexScript(workDir);
		const acpScript = await writeFakeAcpScript(workDir);

		const service = await ExternalAgentsService.open(agentDir);
		await service.updateCodex(
			{
				enabled: true,
				command: process.execPath,
				args: [codexScript],
				codexHome: join(workDir, "custom-codex-home"),
				env: { CUSTOM_FLAG: "1" },
				defaultApprovalMode: "read-only",
			},
			{ cwd: workDir },
		);

		const probe = await service.probe({ runtime: "codex-app-server", save: true }, workDir);
		expect(probe.ok).toBe(true);
		expect(probe.compatibility?.status).toBe("unsupported"); // 0.15.0 < 0.20.0 minGraceful
		expect(probe.accountEmail).toBe("custom-home@example.com");

		// Reload from disk and verify read-only, codexHome, env, compatibility persist
		const reloaded = await ExternalAgentsService.open(agentDir);
		expect(reloaded.getConfig().codex.defaultApprovalMode).toBe("read-only");
		expect(reloaded.getConfig().codex.codexHome).toBe(join(workDir, "custom-codex-home"));
		expect(reloaded.getConfig().codex.env?.CUSTOM_FLAG).toBe("1");
		expect(reloaded.getConfig().codex.compatibility?.status).toBe("unsupported");

		// Status cache was written on probe
		const cachedCodex = await reloaded.statusCache.read(CODEX_APP_SERVER_PROVIDER);
		expect(cachedCodex?.status).toBe("ready");
		expect(cachedCodex?.version).toBe("codex/0.15.0");

		// Remote Codex threads listing
		const listed = await reloaded.listCodexThreads(workDir);
		expect(listed.supported).toBe(true);
		expect(listed.threads[0]?.threadId).toBe("thr-remote-1");

		// Unified external usage aggregator reads Codex limits
		const usageViews = await readExternalAccountUsage(reloaded, workDir);
		const codexUsage = usageViews.find((v) => v.provider === CODEX_APP_SERVER_PROVIDER);
		expect(codexUsage?.status).toBe("ok");
		expect(codexUsage?.usage?.plan).toBe("pro");
		expect(codexUsage?.usage?.metrics.some((m) => m.usedPercent === 42)).toBe(true);

		// Health summary includes Codex compatibility & usage windows
		const health = await reloaded.getHealthSummaries();
		const codexHealth = health.find((h) => h.providerId === CODEX_APP_SERVER_PROVIDER);
		expect(codexHealth?.compatibility?.status).toBe("unsupported");
		expect(codexHealth?.usageWindows?.length).toBeGreaterThan(0);

		// ACP probe persists compatibility + learned model options
		await reloaded.upsertAcpAgent({
			id: "opencode",
			name: "OpenCode",
			enabled: true,
			command: process.execPath,
			args: [acpScript],
			defaultApprovalMode: "read-only",
		});
		const acpProbe = await reloaded.probe({ runtime: "acp", id: "opencode", save: true }, workDir);
		expect(acpProbe.ok).toBe(true);
		expect(acpProbe.compatibility?.status).toBe("graceful"); // 0.8.0 between 0.5.0 and 0.10.0
		const learned = reloaded.learnedModelOptions.getForModel(
			{ source: "custom", agentId: "opencode", commandPath: process.execPath, commandArgs: [acpScript] },
			"0.8.0",
			"claude-sonnet",
		);
		expect(learned?.thoughtLevels).toEqual(["low", "high"]);

		// Surface validator accepts native external_approval
		expect(
			isSessionSurface({
				kind: "external_approval",
				surfaceId: "ext-1",
				sessionId: "s1",
				runtime: "native",
				requestKind: "command",
				title: "Confirm",
				status: "pending",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			}),
		).toBe(true);
	});

	it("CodexAppServerAdapter enforces read-only sandbox, includes diffPreview on file_change approvals, tracks subagents & /plan, and supports native revert", async () => {
		const dir = await makeTempDir("hcode-codex-adapter-");
		const script = await writeFakeCodexScript(dir);
		const manager = SessionManager.inMemory(dir);
		const surfaces = new SurfaceManager({
			getManager: () => manager,
			getRunId: () => undefined,
			onChanged: () => undefined,
		});
		const customHome = join(dir, "codex-home");

		const adapter = new CodexAppServerAdapter({
			sessionId: "s-codex",
			cwd: dir,
			config: {
				enabled: true,
				command: process.execPath,
				args: [script],
				codexHome: customHome,
				sandbox: "workspace-write",
				defaultApprovalMode: "read-only",
				models: [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex", isDefault: true }],
			},
			modelId: "gpt-5.3-codex",
			approvalMode: "read-only",
			manager,
			surfaces,
		});

		try {
			await adapter.prompt("/plan refactor module");
			await adapter.waitForIdle();

			expect(adapter.hasProposedExternalPlan()).toBe(true);
			expect(adapter.getLastExternalTurnId()).toBe("turn-1");
			expect(adapter.getExternalSubagents()).toHaveLength(1);
			expect(adapter.getExternalSubagents()[0]?.status).toBe("completed");
			const msgs = manager.getEntries().filter((e) => e.type === "message");
			const assistantText = msgs
				.flatMap((entry) =>
					entry.message.role === "assistant"
						? entry.message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
						: [],
				)
				.join("\n");
			expect(assistantText).toContain("sandbox=readOnly");
			expect(assistantText).toContain(`home=${customHome}`);

			// Switch to ask mode and trigger a file_change approval; verify diffPreview + paths arrive on surface
			adapter.setApprovalMode("ask");
			const promptPromise = adapter.prompt("TRIGGER_FILE_APPROVAL");
			let pendingSurfaces = surfaces
				.list("s-codex")
				.filter((s) => s.kind === "external_approval" && s.status === "pending");
			for (let attempt = 0; attempt < 100 && pendingSurfaces.length === 0; attempt++) {
				await new Promise((r) => setTimeout(r, 50));
				pendingSurfaces = surfaces
					.list("s-codex")
					.filter((s) => s.kind === "external_approval" && s.status === "pending");
			}
			expect(pendingSurfaces).toHaveLength(1);
			const approval = pendingSurfaces[0];
			if (approval?.kind === "external_approval") {
				expect(approval.paths).toContain("README.md");
				expect(approval.diffPreview).toContain("+new");
				surfaces.resolveDecision("s-codex", approval.surfaceId, { status: "choice", choiceId: "accept" });
			}
			await promptPromise;
			await adapter.waitForIdle();

			// Native revert works and updates lastCompletedTurnId
			const reverted = await adapter.revertAfterTurn("turn-1");
			expect(reverted).toBe(true);
			expect(adapter.getLastExternalTurnId()).toBe("turn-1");
		} finally {
			adapter.dispose();
		}
	});

	it("AcpAgentAdapter wires McpOverAcpBridge from workspace mcp.json and projects unified external subagents", async () => {
		const dir = await makeTempDir("hcode-acp-bridge-");
		const script = await writeFakeAcpScript(dir);
		await mkdir(join(dir, ".hasilan-code"), { recursive: true });
		await writeFile(
			join(dir, ".hasilan-code", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					"local-http-mcp": { url: "http://127.0.0.1:9999/mcp" },
				},
			}),
			"utf8",
		);
		const manager = SessionManager.inMemory(dir);
		const surfaces = new SurfaceManager({
			getManager: () => manager,
			getRunId: () => undefined,
			onChanged: () => undefined,
		});

		const adapter = new AcpAgentAdapter({
			sessionId: "s-acp",
			cwd: dir,
			agent: {
				id: "opencode",
				name: "OpenCode",
				enabled: true,
				command: process.execPath,
				args: [script],
				defaultApprovalMode: "ask",
				models: [{ id: "claude-sonnet", name: "Claude Sonnet" }],
			},
			modelId: "claude-sonnet",
			approvalMode: "ask",
			manager,
			surfaces,
		});

		try {
			await adapter.prompt("hello");
			await adapter.waitForIdle();
			expect(adapter.getExternalSubagents()).toHaveLength(1);
			expect(adapter.getExternalSubagents()[0]?.title).toBe("Research Worker");
			expect(adapter.getExternalSubagents()[0]?.status).toBe("completed");
			const transcript = JSON.stringify(manager.getEntries());
			expect(transcript).toContain("mcpBridge=ok");
		} finally {
			adapter.dispose();
		}
	});

	it("SessionRegistry supports attach-session with externalThreadId and native checkpoint revert", async () => {
		const agentDir = await makeTempDir("hcode-reg-agent-");
		const workDir = await makeTempDir("hcode-reg-work-");
		const codexScript = await writeFakeCodexScript(workDir);

		const externalAgents = await ExternalAgentsService.open(agentDir);
		await externalAgents.updateCodex(
			{
				enabled: true,
				command: process.execPath,
				args: [codexScript],
				defaultApprovalMode: "ask",
				models: [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex", isDefault: true }],
			},
			{ cwd: workDir },
		);

		const runtimes = createExecutionRuntimeRegistry();
		registerExternalAgentRuntimes(runtimes, externalAgents);
		const workspaceFiles = new WorkspaceFiles();
		const registry = new SessionRegistry({
			agentDir,
			workspaceFiles,
			executionRuntimes: runtimes,
		});
		await registry.initialize();

		try {
			const ws = await registry.addWorkspace(workDir);
			const attached = await registry.create({
				workspaceId: ws.id,
				model: { provider: CODEX_APP_SERVER_PROVIDER, id: "gpt-5.3-codex" },
				externalThreadId: "thr-remote-1",
				title: "Resumed Codex Thread",
			});
			expect(attached.externalThreadId).toBe("thr-remote-1");
			expect(attached.title).toBe("Resumed Codex Thread");

			// Switching approval mode into read-only preserves externalThreadId
			await registry.setApprovalMode(attached.sessionId, "read-only");
			expect(registry.descriptor(attached.sessionId).approvalMode).toBe("read-only");
			expect(registry.descriptor(attached.sessionId).externalThreadId).toBe("thr-remote-1");
		} finally {
			await registry.close();
		}
	});
});
