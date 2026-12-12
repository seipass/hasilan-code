import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureWorktreeTreeWithScratchIndex } from "../src/server/checkpoint-capture-index.ts";
import { coalesceLiveEvents, LiveStreamBudget } from "../src/server/events.ts";
import { AcpRuntimeCoordinator } from "../src/server/external-agents/acp-coordinator.ts";
import { extractAcpSubagentSessionEvent } from "../src/server/external-agents/acp-subagents.ts";
import { revertCodexThreadAfterTurn } from "../src/server/external-agents/codex-revert.ts";
import { normalizeCodexUsageLimits } from "../src/server/external-agents/codex-usage-limits.ts";
import { LearnedModelOptionsCache } from "../src/server/external-agents/learned-model-options.ts";
import { McpOverAcpBridge } from "../src/server/external-agents/mcp-over-acp-bridge.ts";
import { parseUnifiedCgroupPath } from "../src/server/external-agents/process-tree.ts";
import { assessProviderCompatibility } from "../src/server/external-agents/provider-compatibility.ts";
import { JsonRpcReplayTransport } from "../src/server/external-agents/replay-harness.ts";
import { hydrateCachedProvider, ProviderStatusCacheStore } from "../src/server/external-agents/status-cache.ts";
import { decideProviderSessionTransition } from "../src/server/external-agents/transition-policy.ts";
import { applyLoginShellEnvironment, parseCapturedEnvOutput, scrubExternalAgentEnv } from "../src/server/login-env.ts";
import { acquireProfile } from "../src/server/profile-lock.ts";
import { reconcileOrphanedRuntimeState } from "../src/server/runtime-recovery.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true });
	}
});

describe("T3 Code adoptions", () => {
	it("parses Linux unified cgroup v2 paths cleanly", () => {
		expect(parseUnifiedCgroupPath("0::/user.slice/user-1000.slice/session-1.scope\n")).toBe(
			"/user.slice/user-1000.slice/session-1.scope",
		);
		expect(parseUnifiedCgroupPath("1:name=systemd:/init.scope\n")).toBeUndefined();
	});

	it("hydrates login shell env (__MISE_DIFF, fnm multishell dedup) and scrubs AppImage LD_LIBRARY_PATH", () => {
		const captured = parseCapturedEnvOutput(
			"noise__HASILAN_ENV_START__PATH=/opt/mise/bin:/fnm/new/bin\0__MISE_DIFF=abc\0FNM_MULTISHELL_PATH=/fnm/new\0JAVA_HOME=/opt/jdk\0__HASILAN_ENV_END__",
		);
		const env: NodeJS.ProcessEnv = {
			PATH: "/fnm/old/bin:/usr/bin",
			FNM_MULTISHELL_PATH: "/fnm/old",
		};
		applyLoginShellEnvironment(env, captured, "linux");
		expect(env.PATH).toContain("/opt/mise/bin");
		expect(env.PATH).not.toContain("/fnm/old/bin");
		expect(env.__MISE_DIFF).toBe("abc");
		expect(env.FNM_MULTISHELL_PATH).toBe("/fnm/new");
		expect(env.JAVA_HOME).toBe("/opt/jdk");

		const scrubbed = scrubExternalAgentEnv({
			APPDIR: "/tmp/.mount_hCode",
			APPIMAGE: "/opt/hCode.AppImage",
			LD_LIBRARY_PATH: "/tmp/.mount_hCode/usr/lib:/usr/local/lib",
			HOME: "/home/user",
		});
		expect(scrubbed.APPDIR).toBeUndefined();
		expect(scrubbed.APPIMAGE).toBeUndefined();
		expect(scrubbed.LD_LIBRARY_PATH).toBe("/usr/local/lib");
		expect(scrubbed.HOME).toBe("/home/user");
	});

	it("enforces SQLite exclusive ownership lock in acquireProfile", async () => {
		const dir = await makeTempDir("hasilan-lock-");
		const release = await acquireProfile(dir);
		try {
			await expect(acquireProfile(dir)).rejects.toThrow(/既に起動しています/);
		} finally {
			await release();
		}
		// Can re-acquire cleanly after release
		const release2 = await acquireProfile(dir);
		await release2();
	});

	it("enforces LiveStreamBudget limits and coalesces consecutive streaming updates", () => {
		const budget = new LiveStreamBudget({ maxItems: 2, maxBytes: 100 });
		expect(budget.tryAcquire(60)).toBe(true);
		expect(budget.tryAcquire(50)).toBe(false);
		expect(budget.tryAcquire(40)).toBe(true);
		expect(budget.tryAcquire(1)).toBe(false);
		budget.release(60);
		expect(budget.tryAcquire(30)).toBe(true);

		const coalesced = coalesceLiveEvents([
			{ type: "msg", id: "1", streaming: true, text: "a" },
			{ type: "msg", id: "1", streaming: true, text: "ab" },
			{ type: "tool", id: "t1", streaming: false },
			{ type: "msg", id: "1", streaming: true, text: "abc" },
		]);
		expect(coalesced.map((e) => e.text ?? e.type)).toEqual(["ab", "tool", "abc"]);
	});

	it("coordinates foreground startups vs background probes, live revisions, and URL auth TTL", async () => {
		const coordinator = new AcpRuntimeCoordinator();
		const order: string[] = [];

		let releaseFg!: () => void;
		const fgPromise = coordinator.withForegroundStartup("opencode", async () => {
			order.push("fg:start");
			await new Promise<void>((r) => {
				releaseFg = r;
			});
			order.push("fg:end");
		});
		const bgPromise = coordinator.runBackgroundProbe("opencode", async () => {
			order.push("bg:run");
			return "ok";
		});

		await Promise.resolve();
		expect(coordinator.isForegroundStarting("opencode")).toBe(true);
		releaseFg();
		await Promise.all([fgPromise, bgPromise]);
		expect(order).toEqual(["fg:start", "fg:end", "bg:run"]);

		const rev1 = coordinator.setLiveConfiguration("opencode", { slashCommands: ["/plan"] });
		const rev2 = coordinator.setLiveConfiguration("opencode", { slashCommands: ["/plan", "/review"] });
		expect(coordinator.clearLiveConfigurationIfRevision("opencode", rev1)).toBe(false);
		expect(coordinator.clearLiveConfigurationIfRevision("opencode", rev2)).toBe(true);

		const action = coordinator.registerUrlAuthAction("opencode", "https://example.com/auth", 60_000);
		expect(coordinator.consumeUrlAuthAction(action.id)?.url).toBe("https://example.com/auth");
		expect(coordinator.consumeUrlAuthAction(action.id)).toBeUndefined();
	});

	it("persists per-model learned options scoped by binding hash and agent version", async () => {
		const dir = await makeTempDir("hasilan-learned-");
		const cache = new LearnedModelOptionsCache(dir);
		const binding = {
			source: "registry",
			agentId: "opencode",
			commandPath: "/usr/local/bin/opencode",
			commandArgs: ["acp"],
		};
		await cache.recordModelOptions(binding, "0.12.0", {
			modelId: "claude-sonnet",
			thoughtLevels: ["low", "high"],
		});

		const reloaded = new LearnedModelOptionsCache(dir);
		await reloaded.load();
		expect(reloaded.getForModel(binding, "0.12.0", "claude-sonnet")?.thoughtLevels).toEqual(["low", "high"]);
		// Different agent version invalidates cache automatically
		expect(reloaded.getForModel(binding, "0.13.0", "claude-sonnet")).toBeUndefined();
	});

	it("decides provider session transitions deterministically", () => {
		const base = {
			driver: "codex",
			continuationKey: "codex-default",
			instanceId: "inst-1",
			modelId: "gpt-5",
			runtimeMode: "approval",
			workspace: "/repo",
		};
		expect(decideProviderSessionTransition({ current: base, target: { ...base, available: true } })).toEqual({
			type: "reuse",
		});
		expect(
			decideProviderSessionTransition({
				current: base,
				target: { ...base, modelId: "gpt-5-mini", available: true },
				selectionTransition: { type: "apply_on_next_turn" },
			}),
		).toEqual({ type: "switch_model_in_session" });
		expect(
			decideProviderSessionTransition({
				current: base,
				target: { ...base, runtimeMode: "full-access", available: true },
			}),
		).toEqual({ type: "restart_and_resume" });
		expect(
			decideProviderSessionTransition({
				current: base,
				target: { ...base, driver: "acp", available: true },
			}),
		).toEqual({ type: "create_with_handoff" });
		expect(decideProviderSessionTransition({ current: base, target: { ...base, available: false } }).type).toBe(
			"reject",
		);
	});

	it("reverts Codex threads idempotently via deterministic replay transport and detects cursor loops", async () => {
		const replay = new JsonRpcReplayTransport([
			{
				kind: "expect_outbound",
				method: "thread/turns/list",
				result: { turns: [{ id: "t1" }, { id: "t2" }], nextCursor: "c2" },
			},
			{
				kind: "expect_outbound",
				method: "thread/turns/list",
				result: { turns: [{ id: "t3" }, { id: "t4" }] },
			},
			{
				kind: "expect_outbound",
				method: "thread/revert",
				matchParams: (p) => (p as Record<string, unknown>).numTurns === 2,
				result: { ok: true },
			},
		]);
		const result = await revertCodexThreadAfterTurn(replay, "thr-1", "t2");
		expect(result).toEqual({ revertedTurns: 2, keptTurnId: "t2" });
		expect(replay.remainingSteps).toBe(0);

		const loopReplay = new JsonRpcReplayTransport([
			{
				kind: "expect_outbound",
				method: "thread/turns/list",
				result: { turns: [{ id: "t1" }], nextCursor: "same" },
			},
			{
				kind: "expect_outbound",
				method: "thread/turns/list",
				result: { turns: [{ id: "t2" }], nextCursor: "same" },
			},
		]);
		await expect(revertCodexThreadAfterTurn(loopReplay, "thr-1", "t1")).rejects.toThrow(/repeated pagination cursor/);
	});

	it("normalizes Codex usage limits and filters non-codex limitIds", () => {
		const normalized = normalizeCodexUsageLimits({
			limitId: "codex",
			planType: "pro",
			primary: { usedPercent: 42.34, resetsAt: 1_800_000_000 },
			secondary: { usedPercent: 85, windowDurationMins: 7 * 24 * 60 },
			individualLimit: { remainingPercent: 25, resetsAt: 1_800_100_000 },
		});
		expect(normalized?.windows).toHaveLength(3);
		expect(normalized?.windows[0]).toMatchObject({ id: "primary", kind: "session", usedPercent: 42.3 });
		expect(normalized?.windows[1]).toMatchObject({ id: "secondary", kind: "weekly", usedPercent: 85 });
		expect(normalized?.windows[2]).toMatchObject({ id: "individual", kind: "monthly", usedPercent: 75 });
		expect(normalizeCodexUsageLimits({ limitId: "gpt-4o-special", primary: { usedPercent: 10 } })).toBeUndefined();
	});

	it("bridges MCP-over-ACP requests with session tracking and clean disconnect", async () => {
		const calls: Array<{ method: string; sessionId: string | null }> = [];
		const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
			const headers = (init?.headers ?? {}) as Record<string, string>;
			calls.push({ method: init?.method ?? "GET", sessionId: headers["mcp-session-id"] ?? null });
			return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
				status: 200,
				headers: { "content-type": "application/json", "mcp-session-id": "sess-xyz" },
			});
		}) as typeof fetch;

		const bridge = new McpOverAcpBridge([{ name: "local-mcp", url: "http://127.0.0.1:9999/mcp" }], fakeFetch);
		const connected = (await bridge.handleRequest("mcp/connect", { name: "local-mcp" })) as {
			connectionId: string;
		};
		const initRes = await bridge.handleRequest("mcp/message", {
			connectionId: connected.connectionId,
			message: { jsonrpc: "2.0", id: 1, method: "initialize" },
		});
		expect(initRes).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } });
		await bridge.handleRequest("mcp/disconnect", { connectionId: connected.connectionId });
		expect(bridge.connectionCount).toBe(0);
		expect(calls).toEqual([
			{ method: "POST", sessionId: null },
			{ method: "DELETE", sessionId: "sess-xyz" },
		]);
	});

	it("assesses provider semver compatibility and hydrates provider status cache safely", async () => {
		expect(assessProviderCompatibility("codex", "codex-cli 0.35.2").status).toBe("supported");
		expect(assessProviderCompatibility("codex", "0.22.0").status).toBe("graceful");
		expect(assessProviderCompatibility("codex", "0.10.0").status).toBe("unsupported");

		const dir = await makeTempDir("hasilan-status-");
		const store = new ProviderStatusCacheStore(dir);
		await store.write({
			instanceId: "codex-main",
			driver: "codex",
			enabled: true,
			installed: true,
			version: "0.35.0",
			status: "ready",
			models: [{ slug: "gpt-5" }, { slug: "deleted-custom", isCustom: true }],
		});
		const cached = await store.read("codex-main");
		const hydrated = hydrateCachedProvider(cached, {
			instanceId: "codex-main",
			driver: "codex",
			enabled: true,
			installed: false,
			status: "unknown",
			models: [{ slug: "current-custom", isCustom: true }],
		});
		expect(hydrated.status).toBe("ready");
		expect(hydrated.models.map((m) => m.slug)).toEqual(["current-custom", "gpt-5"]);
	});

	it("decodes ACP v2 subagent_update and session_message events", () => {
		expect(
			extractAcpSubagentSessionEvent("parent-1", {
				sessionUpdate: "subagent_update",
				sessionId: "child-1",
				title: "Research",
				state: { state: "running" },
			}),
		).toMatchObject({ type: "state", childSessionId: "child-1", status: "running", title: "Research" });

		expect(
			extractAcpSubagentSessionEvent("child-1", {
				sessionUpdate: "session_message",
				messageId: "msg-1",
				senderSessionId: "parent-1",
				recipientSessionId: "child-1",
				content: [{ type: "text", text: "Audit tests" }],
			}),
		).toEqual({
			type: "delegation",
			childSessionId: "child-1",
			parentSessionId: "parent-1",
			delegationId: "msg-1",
			prompt: "Audit tests",
		});
	});

	it("reconciles orphaned ephemeral pending surfaces on startup recovery", async () => {
		const dir = await makeTempDir("hasilan-recover-");
		const surfaceDir = join(dir, "web-harness", "surfaces");
		await mkdir(surfaceDir, { recursive: true });
		const file = join(surfaceDir, "s1.json");
		await writeFile(file, JSON.stringify({ id: "s1", status: "pending", ephemeral: true }), "utf8");
		const summary = await reconcileOrphanedRuntimeState(dir);
		expect(summary).toEqual({ scannedFiles: 1, reconciledSurfaces: 1, errors: 0 });
		const updated = JSON.parse(await readFile(file, "utf8")) as { status: string };
		expect(updated.status).toBe("cancelled");
	});

	it("captures worktree trees using a reusable scratch Git checkpoint index", async () => {
		const repo = await makeTempDir("hasilan-ckpt-");
		execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
		await writeFile(join(repo, "hello.txt"), "world\n", "utf8");
		const first = await captureWorktreeTreeWithScratchIndex(repo, "thread-1");
		expect(first.tree).toMatch(/^[0-9a-f]{40}$/);
		expect(first.reusedIndex).toBe(false);

		const second = await captureWorktreeTreeWithScratchIndex(repo, "thread-1");
		expect(second.tree).toBe(first.tree);
		expect(second.reusedIndex).toBe(true);
	});
});
