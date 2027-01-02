import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentMessage } from "@hasilan-code/pi-agent-core";
import {
	type AssistantMessage,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	InMemoryModelsStore,
	type ToolResultMessage,
} from "@hasilan-code/pi-ai";
import { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { FreehandBridge } from "../src/server/freehand/bridge.ts";
import {
	collectDescendantSessionIds,
	computeEntryCacheTotals,
	computeLastTurnCache,
	computeSessionTreeCost,
} from "../src/server/freehand/cost.ts";
import {
	appendFreehandMeter,
	buildFreehandSystemPrompt,
	formatFreehandMeter,
	freehandCacheColdMs,
} from "../src/server/freehand/prompt.ts";
import {
	FREEHAND_METER_CUSTOM_TYPE,
	FreehandTranscriptManager,
	repairToolPairs,
	safeFreehandSessionId,
} from "../src/server/freehand/transcript.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import { createExecutionRuntimeRegistry } from "../src/server/plugins/execution-runtime.ts";
import { freehandPlugin } from "../src/server/plugins/freehand.ts";
import { goalPlugin } from "../src/server/plugins/goal.ts";
import { GoalEngine } from "../src/server/plugins/goal-engine.ts";
import { createNativePiRuntimePlugin } from "../src/server/plugins/native-pi-runtime.ts";
import {
	type BuiltinPluginSpec,
	defineBuiltinPlugin,
	defineServerPlugin,
	loadServerProfile,
} from "../src/server/plugins/server-profile.ts";
import { SessionRegistry } from "../src/server/session-registry.ts";
import { TeamManager } from "../src/server/team-manager.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { FREEHAND_ID, GOAL_ID, NATIVE_PI_RUNTIME_ID } from "../src/shared/plugin-profile.ts";

const execFileAsync = promisify(execFile);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeTempDir(prefix = "hcode-freehand-"): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function makeAssistantMessage(
	content: AssistantMessage["content"],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "freehand-faux",
		model: "faux-1",
		usage: {
			input: 100,
			output: 50,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 150,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
		},
		stopReason: "stop",
		timestamp: 1000,
		...overrides,
	};
}

function makeToolResult(
	toolCallId: string,
	text: string,
	overrides: Partial<ToolResultMessage> = {},
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1001,
		...overrides,
	};
}

async function runCli(
	cliPath: string,
	args: string[],
	env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
	return execFileAsync(process.execPath, [cliPath, ...args], {
		env: { ...process.env, ...env },
		timeout: 15_000,
	});
}

async function createFullFixture(responses: FauxResponseStep[] = []) {
	const agentDir = await makeTempDir("hcode-fh-full-");
	const workspacePath = join(agentDir, "workspace");
	await mkdir(workspacePath, { recursive: true });

	const faux = fauxProvider({ provider: "freehand-faux", tokenSize: { min: 1, max: 1 } });
	faux.setResponses(responses);
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);

	const executionRuntimes = createExecutionRuntimeRegistry();
	executionRuntimes.register(createNativePiRuntimePlugin(() => modelRuntime));

	const builtins = new Map<string, BuiltinPluginSpec>([
		[
			NATIVE_PI_RUNTIME_ID,
			defineBuiltinPlugin({
				id: NATIVE_PI_RUNTIME_ID,
				locked: true,
				load: () =>
					defineServerPlugin({
						apiVersion: 2,
						locked: true,
						activate() {},
					}),
			}),
		],
		[
			GOAL_ID,
			defineBuiltinPlugin({
				id: GOAL_ID,
				hotReloadable: true,
				load: () => goalPlugin(),
			}),
		],
		[
			FREEHAND_ID,
			defineBuiltinPlugin({
				id: FREEHAND_ID,
				requires: [NATIVE_PI_RUNTIME_ID],
				hotReloadable: true,
				load: () => freehandPlugin(),
			}),
		],
	]);

	const profile = await loadServerProfile(agentDir, builtins, {
		initialServices(services) {
			services.provide(CORE_SERVICES.agentDir, agentDir);
			services.provide(CORE_SERVICES.executionRuntimes, executionRuntimes);
			services.provide(CORE_SERVICES.modelRuntime, modelRuntime);
		},
	});

	const registry = new SessionRegistry({
		agentDir,
		modelRuntime,
		workspaceFiles: new WorkspaceFiles(),
		executionRuntimes,
		getHarnessMode: (id) => profile.getHarnessMode(id),
		goalEnabled: () => profile.profile.activeIds.includes(GOAL_ID),
		customTools: (descriptor) => profile.toolsForSession(descriptor),
	});
	const teams = new TeamManager(registry, { getLimits: () => ({ maxConcurrentAgents: 4, maxDepth: 3 }) });
	profile.services.provide(CORE_SERVICES.registry, registry);
	profile.services.provide(CORE_SERVICES.teams, teams);

	await registry.initialize();
	await teams.initialize();

	const workspace = await registry.addWorkspace(workspacePath);
	const model = { provider: faux.getModel().provider, id: faux.getModel().id };
	const session = await registry.create({
		workspaceId: workspace.id,
		model,
		harnessMode: FREEHAND_ID,
	});
	await teams.ensureRoot(session.sessionId);

	cleanups.push(async () => {
		await profile.close();
		await teams.close();
		await registry.close();
	});

	return {
		agentDir,
		workspacePath,
		workspace,
		model,
		faux,
		profile,
		registry,
		teams,
		session,
	};
}

describe("Freehand transcript manager", () => {
	it("sanitizes session IDs safely without path traversal", () => {
		expect(safeFreehandSessionId("abc-123_def")).toBe("abc-123_def");
		const tricky = safeFreehandSessionId("../../etc/passwd");
		expect(tricky).not.toContain("/");
		expect(tricky).not.toContain("..");
		expect(tricky).not.toBe(safeFreehandSessionId("../other"));
	});

	it("repairs orphaned toolCall and toolResult pairs safely", () => {
		const orphanDropResult: AgentMessage[] = [
			{ role: "user", content: "hi", timestamp: 1 },
			makeAssistantMessage([
				{ type: "text", text: "running" },
				{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "echo 1" } },
				{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "echo 2" } },
			]),
			makeToolResult("c2", "two"),
		];
		const fixed1 = repairToolPairs(orphanDropResult);
		expect(fixed1).toHaveLength(3);
		const asst1 = fixed1[1] as AssistantMessage;
		const callIds = asst1.content.filter((p) => p.type === "toolCall").map((p) => p.id);
		expect(callIds).toEqual(["c2"]);

		const orphanToolResult: AgentMessage[] = [
			{ role: "user", content: "hi", timestamp: 1 },
			makeToolResult("missing-id", "output without call"),
		];
		const fixed2 = repairToolPairs(orphanToolResult);
		expect(fixed2).toHaveLength(2);
		expect(fixed2[1]?.role).toBe("user");
		expect((fixed2[1] as { content: string }).content).toContain("output without call");
	});

	it("applies direct edits, handles corrupt JSON gracefully, and resets", async () => {
		const agentDir = await makeTempDir();
		const manager = new FreehandTranscriptManager(agentDir);
		const sessionId = "sess-edit";
		const path = manager.getTranscriptPath(sessionId);

		const rawMessages: AgentMessage[] = [
			{ role: "user", content: "inspect repo", timestamp: 10 },
			makeAssistantMessage([{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "cat big.txt" } }]),
			makeToolResult("t1", "x".repeat(500)),
		];

		// Initial sync writes transcript.json outside workspace cwd.
		const t1 = await manager.prepareRequest(sessionId, rawMessages);
		expect(t1.messages).toHaveLength(3);
		expect(t1.entryCount).toBe(3);
		expect(t1.feedback).toBeUndefined();
		expect(existsSync(path)).toBe(true);

		// Directly drop toolResult (index 2) and insert a summary entry.
		const parsed = JSON.parse(await readFile(path, "utf8")) as {
			version: number;
			sessionId: string;
			note: string;
			entries: { index: number; role: string; content: string; toolCalls?: unknown[] }[];
		};
		parsed.entries = [parsed.entries[0]!, { index: 99, role: "user", content: "Summary: big.txt had 500 x chars" }];
		await writeFile(path, JSON.stringify(parsed, null, 2), "utf8");

		// New message arrives on turn 2.
		const nextRaw: AgentMessage[] = [
			...rawMessages,
			makeAssistantMessage([{ type: "text", text: "continuing" }], { timestamp: 20 }),
		];
		const t2 = await manager.prepareRequest(sessionId, nextRaw);
		expect(t2.feedback?.applied).toBe(true);
		expect(t2.messages).toHaveLength(3);
		expect((t2.messages[1] as { content: string }).content).toContain("Summary: big.txt");
		expect((t2.messages[2] as AssistantMessage).content[0]).toMatchObject({ type: "text", text: "continuing" });

		// Corrupt JSON keeps previous valid messages and surfaces error without clobbering the file.
		await writeFile(path, "{ broken json", "utf8");
		const t3 = await manager.prepareRequest(sessionId, nextRaw);
		expect(t3.feedback?.error).toContain("Invalid JSON");
		expect(t3.messages).toHaveLength(3);
		expect(await readFile(path, "utf8")).toBe("{ broken json");

		// Reset restores original raw messages.
		const resetResult = await manager.reset(sessionId);
		expect(resetResult.entryCount).toBe(4);
		const t4 = await manager.prepareRequest(sessionId, nextRaw);
		expect(t4.feedback).toBeUndefined();
		expect(t4.messages).toHaveLength(4);
	});

	it("rejects symlink transcript targets and symlink ancestor dirs on getInfo", async () => {
		const agentDir = await makeTempDir();
		const outside = join(agentDir, "outside.json");
		await writeFile(outside, "{}", "utf8");
		const sessionDir = join(agentDir, "freehand", "sessions", "sym-sess");
		await mkdir(sessionDir, { recursive: true });
		await symlink(outside, join(sessionDir, "transcript.json"));

		const manager = new FreehandTranscriptManager(agentDir);
		await expect(manager.prepareRequest("sym-sess", [{ role: "user", content: "hi", timestamp: 1 }])).rejects.toThrow(
			/symlink/i,
		);
		await expect(manager.getInfo("sym-sess")).rejects.toThrow(/symlink/i);

		const agentDir2 = await makeTempDir("hcode-fh-symdir-");
		const outsideDir = await makeTempDir("hcode-fh-out-");
		await mkdir(join(agentDir2, "freehand", "sessions"), { recursive: true });
		await symlink(outsideDir, join(agentDir2, "freehand", "sessions", "escaped"));
		const manager2 = new FreehandTranscriptManager(agentDir2);
		await expect(manager2.getInfo("escaped")).rejects.toThrow(/symlink/i);
	});

	it("prunes old tool results and drops ranges via helper APIs", async () => {
		const agentDir = await makeTempDir();
		const manager = new FreehandTranscriptManager(agentDir);
		const sessionId = "sess-prune";
		const messages: AgentMessage[] = [
			{ role: "user", content: "start", timestamp: 1 },
			makeAssistantMessage([{ type: "toolCall", id: "a1", name: "bash", arguments: { command: "echo long" } }]),
			makeToolResult("a1", "A".repeat(400)),
			makeAssistantMessage([{ type: "toolCall", id: "a2", name: "bash", arguments: { command: "echo keep" } }]),
			makeToolResult("a2", "B".repeat(400)),
		];
		await manager.prepareRequest(sessionId, messages);

		const pruned = await manager.prune(sessionId, 2);
		expect(pruned.prunedCount).toBe(1);
		expect(pruned.bytesSaved).toBeGreaterThan(300);

		const infoAfterPrune = await manager.getInfo(sessionId);
		expect(infoAfterPrune.edited).toBe(true);

		const applied = await manager.prepareRequest(sessionId, messages);
		expect(applied.feedback?.applied).toBe(true);
		const tr1 = applied.messages[2] as ToolResultMessage;
		expect((tr1.content[0] as { type: "text"; text: string }).text).toBe("[pruned: 400 chars]");
		const tr2 = applied.messages[4] as ToolResultMessage;
		expect((tr2.content[0] as { type: "text"; text: string }).text).toBe("B".repeat(400));

		const dropped = await manager.drop(sessionId, 1, 2, "Dropped first tool exchange");
		expect(dropped.removedCount).toBe(2);
		expect(dropped.remainingCount).toBe(4);
		const afterDrop = await manager.prepareRequest(sessionId, messages);
		expect(afterDrop.feedback?.applied).toBe(true);
		expect(afterDrop.messages).toHaveLength(4);
		expect((afterDrop.messages[1] as { content: string }).content).toBe("Dropped first tool exchange");
	});
});

describe("Freehand prompt & meter", () => {
	it("formats concise prompt and ephemeral meter without mutating input array", () => {
		const prompt = buildFreehandSystemPrompt("/tmp/work");
		expect(prompt).toContain("bash");
		expect(prompt).toContain("$HCODE_FREEHAND_TRANSCRIPT");
		expect(prompt).toContain("fh goal get | start");
		expect(prompt).toContain("fh agent spawn");
		expect(prompt).toContain("fh context info");
		expect(prompt).toContain("fh workspace list | use <path>");
		expect(prompt).toContain("Subagent completion notices");
		expect(prompt).toContain("overflows the context window");
		expect(prompt).toContain("Nothing else is prescribed.");
		expect(prompt).toContain("fh view <path>");
		expect(prompt).toContain("batch independent commands");
		const childPrompt = buildFreehandSystemPrompt("/tmp/work", { child: true });
		expect(childPrompt).not.toContain("fh goal");
		expect(childPrompt).toContain("freehand subagent");

		const meter = formatFreehandMeter({
			contextTokens: 12340,
			contextWindow: 200000,
			cumulativeCostUsd: 0.0123,
			elapsedMs: 14200,
			entryCount: 8,
			goalStatus: "active",
			runningSubagents: 2,
			feedback: { applied: true, entriesBefore: 10, entriesAfter: 8, charsDelta: -500 },
		});
		expect(meter).toContain("12,340 / 200,000 tokens (6.2%)");
		expect(meter).toContain("$0.0123");
		expect(meter).toContain("14.2s");
		expect(meter).toContain("entries: 8");
		expect(meter).toContain("goal: active");
		expect(meter).toContain("subagents: 2 running");
		expect(meter).toContain("10 -> 8 entries (-500 chars)");

		const base: AgentMessage[] = [{ role: "user", content: "hello", timestamp: 1 }];
		const withMeter = appendFreehandMeter(base, meter);
		expect(base).toHaveLength(1);
		expect(withMeter).toHaveLength(2);
		expect(withMeter[1]).toMatchObject({ role: "custom", customType: FREEHAND_METER_CUSTOM_TYPE, display: false });

		const updated = appendFreehandMeter(withMeter, "updated meter");
		expect(updated).toHaveLength(2);
	});
});

describe("Freehand bridge & plugin integration", () => {
	it("enforces bearer auth and cross-session isolation on the loopback bridge", async () => {
		const agentDir = await makeTempDir();
		const workspacePath = join(agentDir, "workspace");
		await mkdir(workspacePath, { recursive: true });
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const registry = new SessionRegistry({
			agentDir,
			modelRuntime,
			workspaceFiles: new WorkspaceFiles(),
			goalEnabled: true,
		});
		const teams = new TeamManager(registry);
		const goalEngine = new GoalEngine(teams);
		await registry.initialize();
		await teams.initialize();
		const workspace = await registry.addWorkspace(workspacePath);
		const sessionA = await registry.create({ workspaceId: workspace.id });
		const sessionB = await registry.create({ workspaceId: workspace.id });
		await teams.ensureRoot(sessionA.sessionId);
		await teams.ensureRoot(sessionB.sessionId);

		const transcripts = new FreehandTranscriptManager(agentDir);
		const bridge = new FreehandBridge({
			agentDir,
			transcripts,
			getRegistry: () => registry,
			getTeams: () => teams,
			getGoalEngine: () => goalEngine,
			getHarnessModes: () => undefined,
		});
		cleanups.push(async () => {
			await bridge.dispose();
			goalEngine.dispose();
			await teams.close();
			await registry.close();
		});

		const credsA = await bridge.issueSessionCredentials(sessionA.sessionId);
		const credsB = await bridge.issueSessionCredentials(sessionB.sessionId);

		// Help works locally without credentials.
		const help = await runCli(credsA.cliPath, ["help"], {
			HCODE_FREEHAND_URL: "",
			HCODE_FREEHAND_TOKEN: "",
		});
		expect(help.stdout).toContain("fh goal start");

		// Missing / invalid token returns 401.
		const unauth = await fetch(`${credsA.url}/goal`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ op: "get" }),
		});
		expect(unauth.status).toBe(401);
		const wrong = await fetch(`${credsA.url}/goal`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${"0".repeat(64)}`,
			},
			body: JSON.stringify({ op: "get" }),
		});
		expect(wrong.status).toBe(401);

		// Goal lifecycle scoped strictly to session A.
		const startA = await runCli(credsA.cliPath, ["goal", "start", "Ship Freehand"], {
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: credsA.token,
		});
		expect(JSON.parse(startA.stdout)).toMatchObject({ objective: "Ship Freehand", status: "active" });

		const getB = await runCli(credsB.cliPath, ["goal", "get"], {
			HCODE_FREEHAND_URL: credsB.url,
			HCODE_FREEHAND_TOKEN: credsB.token,
		});
		expect(JSON.parse(getB.stdout)).toBeNull();

		const completeA = await runCli(credsA.cliPath, ["goal", "complete", "All checks passed"], {
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: credsA.token,
		});
		expect(JSON.parse(completeA.stdout)).toMatchObject({ status: "complete", reason: "All checks passed" });

		// Cross-session agent cancel/result is rejected.
		const agentB = teams.agentForSession(sessionB.sessionId);
		const crossResult = await fetch(`${credsA.url}/agent`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${credsA.token}`,
			},
			body: JSON.stringify({ op: "result", agentId: agentB.agentId }),
		});
		expect(crossResult.status).toBe(403);

		// Context CLI operates strictly on session A's transcript.
		await transcripts.prepareRequest(sessionA.sessionId, [
			{ role: "user", content: "hello", timestamp: 1 },
			makeAssistantMessage([{ type: "toolCall", id: "p1", name: "bash", arguments: { command: "cat log" } }]),
			makeToolResult("p1", "Z".repeat(300)),
			{ role: "user", content: "next", timestamp: 2 },
		]);
		const infoA = await runCli(credsA.cliPath, ["context", "info"], {
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: credsA.token,
		});
		expect(JSON.parse(infoA.stdout)).toMatchObject({ entryCount: 4, edited: false });

		const pruneA = await runCli(credsA.cliPath, ["context", "prune", "--keep-last", "1"], {
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: credsA.token,
		});
		expect(JSON.parse(pruneA.stdout).prunedCount).toBe(1);

		const dropA = await runCli(credsA.cliPath, ["context", "drop", "0..0", "--summary", "Start note"], {
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: credsA.token,
		});
		expect(JSON.parse(dropA.stdout)).toMatchObject({ removedCount: 1, remainingCount: 4 });

		const resetA = await runCli(credsA.cliPath, ["context", "reset"], {
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: credsA.token,
		});
		expect(JSON.parse(resetA.stdout)).toMatchObject({ entryCount: 4 });

		// Bridge credentials live in a 0600 file; the CLI works with only the file path exported.
		expect(credsA.tokenPath).not.toContain(credsA.token);
		expect((await stat(credsA.tokenPath)).mode & 0o777).toBe(0o600);
		expect((await readFile(credsA.tokenPath, "utf8")).trim()).toBe(credsA.token);
		const viaFile = await runCli(credsA.cliPath, ["goal", "get"], {
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: "",
			HCODE_FREEHAND_TOKEN_FILE: credsA.tokenPath,
		});
		expect(JSON.parse(viaFile.stdout)).toMatchObject({ status: "complete" });
		const missingFile = await runCli(credsA.cliPath, ["goal", "get"], {
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: "",
			HCODE_FREEHAND_TOKEN_FILE: join(agentDir, "does-not-exist.token"),
		}).catch((error: { stderr?: string }) => ({ stderr: error?.stderr ?? String(error) }));
		expect(String((missingFile as { stderr?: string }).stderr)).toContain("HCODE_FREEHAND_TOKEN_FILE");

		// `fh view <path>` queues an image for the next request; bad files are rejected.
		const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
		await writeFile(join(workspacePath, "pic.png"), pngBytes);
		await writeFile(join(workspacePath, "notes.txt"), "not an image");
		const view = await runCli(credsA.cliPath, ["view", "pic.png"], {
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: credsA.token,
		});
		expect(JSON.parse(view.stdout)).toMatchObject({ queued: true, mimeType: "image/png", bytes: pngBytes.length });
		const pendingViews = bridge.takePendingViews(sessionA.sessionId);
		expect(pendingViews).toHaveLength(1);
		expect(pendingViews[0]).toMatchObject({ mimeType: "image/png", data: pngBytes.toString("base64") });
		expect(bridge.takePendingViews(sessionA.sessionId)).toHaveLength(0);
		const badView = await runCli(credsA.cliPath, ["view", "notes.txt"], {
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: credsA.token,
		}).catch((error: { stderr?: string }) => error);
		expect(String(badView.stderr)).toContain("Unsupported image");

		// Child sessions get fh minus goal commands.
		const childHelp = await runCli(credsA.cliPath, ["help"], {
			HCODE_FREEHAND_CHILD: "1",
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: credsA.token,
		});
		expect(childHelp.stdout).not.toContain("fh goal");
		expect(childHelp.stdout).toContain("fh view <path>");
		const childGoal = await runCli(credsA.cliPath, ["goal", "get"], {
			HCODE_FREEHAND_CHILD: "1",
			HCODE_FREEHAND_URL: credsA.url,
			HCODE_FREEHAND_TOKEN: credsA.token,
		}).catch((error: { stderr?: string; code?: number }) => error);
		expect(String(childGoal.stderr)).toContain("only available on the root session");
		expect(childGoal.code).toBe(2);

		// Revoking session A invalidates its token immediately and removes the credential file.
		await bridge.revokeSession(sessionA.sessionId);
		expect(existsSync(credsA.tokenPath)).toBe(false);
		const revoked = await fetch(`${credsA.url}/goal`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${credsA.token}`,
			},
			body: JSON.stringify({ op: "get" }),
		});
		expect(revoked.status).toBe(401);

		// Dispose removes CLI binary and closes server.
		await bridge.dispose();
		expect(existsSync(credsA.cliPath)).toBe(false);
	});

	it("supports hot-reload toggling of freehand plugin", async () => {
		const f = await createFullFixture();
		expect(f.profile.getHarnessMode(FREEHAND_ID)).toBeDefined();

		await f.profile.togglePlugin(FREEHAND_ID, false);
		expect(f.profile.getHarnessMode(FREEHAND_ID)).toBeUndefined();

		await f.profile.togglePlugin(FREEHAND_ID, true);
		expect(f.profile.getHarnessMode(FREEHAND_ID)).toBeDefined();
	});

	it("exposes only bash tool, suppresses defaults, disables compaction, keeps meter ephemeral, and drives fh CLI", async () => {
		const capturedTools: string[][] = [];
		const capturedPrompts: string[] = [];
		const capturedMessages: AgentMessage[][] = [];
		const childTools: string[][] = [];
		let rootStep = 0;

		const isChildRequest = (messages: AgentMessage[]) =>
			messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("Reply OK"));

		const f = await createFullFixture([
			// Use a single looping function? No, fauxProvider consumes one step per call, so provide enough slots.
			...Array.from(
				{ length: 8 },
				() => (context: Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0]) => {
					const msgs = context.messages as unknown as AgentMessage[];
					if (isChildRequest(msgs)) {
						childTools.push(
							getCurrentTools(context.messages)
								.map((t) => t.name)
								.sort(),
						);
						return fauxAssistantMessage("OK from helper");
					}
					const step = rootStep++;
					capturedTools.push(
						getCurrentTools(context.messages)
							.map((t) => t.name)
							.sort(),
					);
					capturedPrompts.push(getCurrentSystemPrompt(context.messages));
					capturedMessages.push(msgs);
					if (step === 0) {
						return fauxAssistantMessage(
							fauxToolCall("bash", {
								command:
									'fh context info && fh goal start "Verify Freehand" && fh goal get && fh agent spawn --name helper --role worker --task "Reply OK" && echo "TRANSCRIPT=$HCODE_FREEHAND_TRANSCRIPT" && echo "ENV_TOKEN=${HCODE_FREEHAND_TOKEN:-unset}|TOKEN_FILE_SET=${HCODE_FREEHAND_TOKEN_FILE:+yes}"',
							}),
							{ stopReason: "toolUse" },
						);
					}
					if (step === 1) {
						return fauxAssistantMessage(
							fauxToolCall("bash", {
								command: 'fh agent list && fh goal complete "Verified via bash"',
							}),
							{ stopReason: "toolUse" },
						);
					}
					return fauxAssistantMessage("Freehand done");
				},
			),
		]);

		// Plant an AGENTS.md in the workspace to verify exact-mode Freehand skips project_context injection.
		await writeFile(
			join(f.workspacePath, "AGENTS.md"),
			"# Secret project rules that should NOT be injected into Freehand\n",
		);

		const admission = await f.teams.prompt(f.session.sessionId, {
			text: "Run Freehand check",
			mode: "prompt",
		});
		// Wait for root run to settle.
		const waitSettlement = async (runId: string) => {
			for (let i = 0; i < 200; i++) {
				const run = f.teams.runById(runId);
				if (["completed", "failed", "cancelled", "interrupted"].includes(run.status)) return run;
				await new Promise((r) => setTimeout(r, 25));
			}
			throw new Error(`Timed out waiting for run ${runId}`);
		};
		const rootRun = await waitSettlement(admission.runId);
		expect(rootRun.status).toBe("completed");
		expect(rootRun.result).toBe("Freehand done");

		// Root session only ever saw ["bash"] — even while Goal was active!
		expect(capturedTools[0]).toEqual(["bash"]);
		expect(capturedTools[1]).toEqual(["bash"]);
		expect(capturedTools[2]).toEqual(["bash"]);

		// System prompt is exact minimal Freehand prompt with zero Pi scaffolding sections.
		expect(capturedPrompts[0]).toBe(buildFreehandSystemPrompt(f.workspace.path));
		expect(capturedPrompts[0]).toContain("Nothing else is prescribed.");
		expect(capturedPrompts[0]).not.toContain("<tools>");
		expect(capturedPrompts[0]).not.toContain("<rules>");
		expect(capturedPrompts[0]).not.toContain("<project_context>");
		expect(capturedPrompts[0]).not.toContain("<skills>");
		expect(capturedPrompts[0]).not.toContain("<cwd>");
		expect(capturedPrompts[0]).not.toContain("Additional tools may be available.");
		expect(capturedPrompts[0]).not.toContain("Secret project rules");
		expect(capturedPrompts[0]).not.toContain("Workspace team identity");

		// Runtime meter injected ephemerally on every turn (converted to user text for LLM), never persisted to JSONL.
		const extractUserTexts = (messages: readonly AgentMessage[]) =>
			messages
				.filter((m) => m.role === "user" || m.role === "custom")
				.map((m) => {
					const content = (m as { content: unknown }).content;
					if (typeof content === "string") return content;
					if (Array.isArray(content)) {
						return content
							.filter(
								(part): part is { type: string; text: string } =>
									part?.type === "text" && typeof part.text === "string",
							)
							.map((part) => part.text)
							.join("\n");
					}
					return "";
				});
		const turn0Texts = extractUserTexts(capturedMessages[0]!);
		expect(turn0Texts.some((t) => t.includes("[Freehand Meter]") && t.includes("goal: none"))).toBe(true);
		const turn1Texts = extractUserTexts(capturedMessages[1]!);
		expect(turn1Texts.some((t) => t.includes("[Freehand Meter]") && t.includes("goal: active"))).toBe(true);
		const turn2Texts = extractUserTexts(capturedMessages[2]!);
		expect(turn2Texts.some((t) => t.includes("[Freehand Meter]") && t.includes("goal: complete"))).toBe(true);
		const sessionDesc = f.registry.descriptor(f.session.sessionId);
		if (sessionDesc.path && existsSync(sessionDesc.path)) {
			const jsonl = readFileSync(sessionDesc.path, "utf8");
			expect(jsonl).not.toContain(FREEHAND_METER_CUSTOM_TYPE);
			expect(jsonl).not.toContain("[Freehand Meter]");
		}

		// The bash environment never carries the bridge token itself (it would leak through `env`/`ps e`).
		const bashResultText = capturedMessages[1]!
			.filter((m) => m.role === "toolResult")
			.map((m) => JSON.stringify(m.content))
			.join("\n");
		expect(bashResultText).toContain("ENV_TOKEN=unset|TOKEN_FILE_SET=yes");
		expect(bashResultText).not.toMatch(/[0-9a-f]{64}/);

		// Goal completed via `fh goal complete`.
		expect(sessionDesc.goal?.status).toBe("complete");
		expect(sessionDesc.goal?.reason).toBe("Verified via bash");

		// Spawned child inherited "freehand" mode.
		const childAgent = f.registry.state.agents.find((a) => a.name === "helper");
		expect(childAgent).toBeDefined();
		const childDesc = f.registry.descriptor(childAgent!.sessionId);
		expect(childDesc.harnessMode).toBe(FREEHAND_ID);
		const childRun = f.teams.latestRun(childAgent!);
		if (childRun) {
			await waitSettlement(childRun.runId);
		}
		expect(childTools[0]).toEqual(["bash"]);
	});

	it("supports fh agent wait/result/send/cancel, goal block/pause/drop, and direct bash edits to transcript.json", async () => {
		const capturedMessages: AgentMessage[][] = [];
		let rootStep = 0;

		const isChildRequest = (messages: AgentMessage[]) =>
			messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("Finish task"));

		const f = await createFullFixture([
			...Array.from(
				{ length: 8 },
				() => (context: Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0]) => {
					const msgs = context.messages as unknown as AgentMessage[];
					if (isChildRequest(msgs)) {
						return fauxAssistantMessage("Worker completed");
					}
					const step = rootStep++;
					capturedMessages.push(msgs);
					if (step === 0) {
						return fauxAssistantMessage(
							fauxToolCall("bash", {
								command: [
									"ID=$(fh agent spawn --name worker --role coder --task \"Finish task\" | node -e \"const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.agentId);\")",
									'fh agent wait "$ID" --timeout 10',
									'fh agent result "$ID"',
									'fh agent send "$ID" "Follow-up ping"',
									'fh agent cancel "$ID"',
									'fh goal start "Check transitions" && fh goal pause && fh goal drop',
									'fh goal start "Check block" && fh goal block "Need input"',
								].join(" && "),
							}),
							{ stopReason: "toolUse" },
						);
					}
					if (step === 1) {
						return fauxAssistantMessage(
							fauxToolCall("bash", {
								command:
									"node -e \"const fs=require('fs'),p=process.env.HCODE_FREEHAND_TRANSCRIPT;const d=JSON.parse(fs.readFileSync(p,'utf8'));d.entries.push({index:999,role:'user',content:'EDITED_VIA_BASH_MARKER'});fs.writeFileSync(p,JSON.stringify(d,null,2));\"",
							}),
							{ stopReason: "toolUse" },
						);
					}
					return fauxAssistantMessage("All CLI ops verified");
				},
			),
		]);

		const admission = await f.teams.prompt(f.session.sessionId, {
			text: "Exercise CLI and transcript edits",
			mode: "prompt",
		});
		let finalRun = f.teams.runById(admission.runId);
		for (let i = 0; i < 400; i++) {
			finalRun = f.teams.runById(admission.runId);
			if (["completed", "failed", "cancelled", "interrupted"].includes(finalRun.status)) break;
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(finalRun.status).toBe("completed");
		expect(finalRun.result).toBe("All CLI ops verified");

		const desc = f.registry.descriptor(f.session.sessionId);
		expect(desc.goal?.status).toBe("blocked");
		expect(desc.goal?.reason).toBe("Need input");

		const turn2Serialized = JSON.stringify(capturedMessages[2]);
		expect(turn2Serialized).toContain("EDITED_VIA_BASH_MARKER");
		expect(turn2Serialized).toContain("applied transcript edit:");
	});

	it("preserves Goal continuation prompt after Freehand prepareRequest and keeps bash tool locked", async () => {
		const capturedTools: string[][] = [];
		const capturedMessages: AgentMessage[][] = [];
		let step = 0;

		const f = await createFullFixture([
			...Array.from(
				{ length: 6 },
				() => (context: Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0]) => {
					const msgs = context.messages as unknown as AgentMessage[];
					capturedTools.push(
						getCurrentTools(context.messages)
							.map((t) => t.name)
							.sort(),
					);
					capturedMessages.push(msgs);
					const current = step++;
					if (current === 0) {
						// Turn 1: start a Goal via fh CLI and end turn with toolUse -> toolResult tail on continuation.
						return fauxAssistantMessage(
							fauxToolCall("bash", {
								command: 'fh goal start "Continue autonomously"',
							}),
							{ stopReason: "toolUse" },
						);
					}
					if (current === 1) {
						return fauxAssistantMessage("First round progress");
					}
					if (current === 2) {
						// Autonomous continuation turn! Complete the goal cleanly via fh CLI.
						return fauxAssistantMessage(
							fauxToolCall("bash", {
								command: 'fh goal complete "Continuation delivered"',
							}),
							{ stopReason: "toolUse" },
						);
					}
					return fauxAssistantMessage("Goal finished");
				},
			),
		]);

		const admission = await f.teams.prompt(f.session.sessionId, {
			text: "Start goal and verify continuation",
			mode: "prompt",
		});
		const waitRun = async (runId: string) => {
			for (let i = 0; i < 400; i++) {
				const run = f.teams.runById(runId);
				if (["completed", "failed", "cancelled", "interrupted"].includes(run.status)) return run;
				await new Promise((r) => setTimeout(r, 25));
			}
			throw new Error(`Timed out waiting for run ${runId}`);
		};
		await waitRun(admission.runId);
		// Wait for GoalEngine's autonomous continuation run to spawn and settle.
		let desc = f.registry.descriptor(f.session.sessionId);
		for (let i = 0; i < 400; i++) {
			desc = f.registry.descriptor(f.session.sessionId);
			if (desc.goal?.status === "complete") break;
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(desc.goal?.status).toBe("complete");
		expect(desc.goal?.reason).toBe("Continuation delivered");
		expect(capturedTools[2]).toEqual(["bash"]);
		const continuationTurnText = JSON.stringify(capturedMessages[2]);
		expect(continuationTurnText).toContain("Continue autonomously");
		expect(continuationTurnText).toContain("[Freehand Meter]");
	});

	it("always spawns freehand children with a reduced fh CLI and rejects --mode", async () => {
		const childTools: string[][] = [];
		const listOutputs: string[] = [];
		let rootStep = 0;

		const isChildRequest = (messages: AgentMessage[]) =>
			messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("Freehand child check"));

		const f = await createFullFixture([
			...Array.from(
				{ length: 8 },
				() => (context: Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0]) => {
					const msgs = context.messages as unknown as AgentMessage[];
					if (isChildRequest(msgs)) {
						childTools.push(
							getCurrentTools(context.messages)
								.map((t) => t.name)
								.sort(),
						);
						return fauxAssistantMessage("Freehand child ok");
					}
					const step = rootStep++;
					const tr = msgs.findLast((m) => m.role === "toolResult");
					if (tr?.role === "toolResult") {
						listOutputs.push(
							tr.content
								.filter((p): p is { type: "text"; text: string } => p.type === "text")
								.map((p) => p.text)
								.join("\n"),
						);
					}
					if (step === 0) {
						return fauxAssistantMessage(
							fauxToolCall("bash", {
								command:
									'fh agent spawn --name fh-child --role "code reviewer" --task "Freehand child check" && fh agent list',
							}),
							{ stopReason: "toolUse" },
						);
					}
					if (step === 1) {
						return fauxAssistantMessage(
							fauxToolCall("bash", {
								command: "fh agent spawn --name bad --role r --mode standard --task x",
							}),
							{ stopReason: "toolUse" },
						);
					}
					return fauxAssistantMessage("Done");
				},
			),
		]);

		const admission = await f.teams.prompt(f.session.sessionId, {
			text: "Spawn a freehand child",
			mode: "prompt",
		});
		for (let i = 0; i < 400; i++) {
			const run = f.teams.runById(admission.runId);
			if (["completed", "failed", "cancelled", "interrupted"].includes(run.status)) break;
			await new Promise((r) => setTimeout(r, 25));
		}

		const child = f.registry.state.agents.find((a) => a.name === "fh-child");
		expect(child).toBeDefined();
		const childDesc = f.registry.descriptor(child!.sessionId);
		expect(childDesc.harnessMode).toBe(FREEHAND_ID);
		expect(childDesc.tools).toEqual(["bash"]);
		const childRun = f.teams.latestRun(child!);
		for (let i = 0; i < 400; i++) {
			if (!childRun || ["completed", "failed", "cancelled", "interrupted"].includes(childRun.status)) break;
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(childTools[0]).toEqual(["bash"]);
		expect(listOutputs[0]).toContain('"role": "code reviewer"');
		// --mode is gone: the spawn CLI rejects it.
		expect(listOutputs[1]).toContain("Unknown flag for agent spawn: --mode");
	});

	it("completes bridge.dispose() promptly even while fh agent wait is in flight", async () => {
		const agentDir = await makeTempDir("hcode-fh-dispose-");
		const workspacePath = join(agentDir, "workspace");
		await mkdir(workspacePath, { recursive: true });
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const registry = new SessionRegistry({
			agentDir,
			modelRuntime,
			workspaceFiles: new WorkspaceFiles(),
			goalEnabled: false,
		});
		const teams = new TeamManager(registry);
		await registry.initialize();
		await teams.initialize();
		const workspace = await registry.addWorkspace(workspacePath);
		const rootSession = await registry.create({ workspaceId: workspace.id });
		const rootAgent = await teams.ensureRoot(rootSession.sessionId);
		const transcripts = new FreehandTranscriptManager(agentDir);
		let waitStarted!: () => void;
		const startedPromise = new Promise<void>((resolve) => {
			waitStarted = resolve;
		});
		let observedAborted = false;
		const fakeTeams = {
			...teams,
			wait: async (_sessionId: string, _agentIds: string[], _timeoutMs?: number, signal?: AbortSignal) => {
				waitStarted();
				return new Promise((_resolve, reject) => {
					const onAbort = () => {
						observedAborted = true;
						reject(new Error("aborted"));
					};
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
				});
			},
			agentForSession: (id: string) => teams.agentForSession(id),
		} as unknown as TeamManager;

		const bridge = new FreehandBridge({
			agentDir,
			transcripts,
			getRegistry: () => registry,
			getTeams: () => fakeTeams,
			getGoalEngine: () => undefined,
			getHarnessModes: () => undefined,
		});
		cleanups.push(async () => {
			await teams.close();
			await registry.close();
		});

		const creds = await bridge.issueSessionCredentials(rootSession.sessionId);
		const waitReq = fetch(`${creds.url}/agent`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${creds.token}`,
			},
			body: JSON.stringify({ op: "wait", agentIds: [rootAgent.agentId], timeoutMs: 300_000 }),
		}).catch(() => undefined);

		await startedPromise;
		const disposeStart = Date.now();
		await bridge.dispose();
		const disposeElapsed = Date.now() - disposeStart;
		await waitReq;

		expect(observedAborted).toBe(true);
		expect(disposeElapsed).toBeLessThan(2000);
	});
});

function baseMeterStats() {
	return {
		contextTokens: 100,
		contextWindow: 1000,
		cumulativeCostUsd: 0.1,
		elapsedMs: 1000,
		entryCount: 4,
		goalStatus: "active",
		runningSubagents: 0,
	};
}

describe("Freehand hardening utilities", () => {
	it("prices the whole session tree, including subagent sessions", () => {
		const registry = {
			state: {
				sessions: [
					{ sessionId: "root" },
					{ sessionId: "child", parentSessionId: "root" },
					{ sessionId: "grandchild", parentSessionId: "child" },
					{ sessionId: "unrelated" },
				],
			},
			getSessionUsageView(sessionId: string) {
				if (sessionId === "root") return { liveUsage: { snapshot: () => [{ cost: 1.5 }] } };
				if (sessionId === "child") return { liveUsage: { snapshot: () => [{ cost: 0.25 }] } };
				return { liveUsage: undefined };
			},
			getSessionEntries(sessionId: string) {
				if (sessionId === "grandchild") {
					return [
						{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.5 } } } },
						{ type: "message", message: { role: "user" } },
					];
				}
				return [];
			},
		};
		const result = computeSessionTreeCost(registry, "root", []);
		expect(result.totalUsd).toBeCloseTo(2.25, 5);
		expect(result.subagentUsd).toBeCloseTo(0.75, 5);
		expect(collectDescendantSessionIds(registry.state.sessions, "root").sort()).toEqual(["child", "grandchild"]);
		// Registry-less fallback keeps working from the visible messages.
		const fallback = computeSessionTreeCost(undefined, "root", [
			{ role: "assistant", usage: { cost: { total: 0.4 } } } as unknown as AgentMessage,
		]);
		expect(fallback.totalUsd).toBeCloseTo(0.4, 5);
		expect(fallback.subagentUsd).toBe(0);
	});

	it("shows the index range, subagent cost, cwd and context pressure in the meter", () => {
		const base = {
			contextTokens: 100,
			contextWindow: 1000,
			cumulativeCostUsd: 0.1,
			elapsedMs: 1000,
			entryCount: 12,
			cwd: "/repo",
			goalStatus: "active",
			runningSubagents: 0,
		};
		const meter = formatFreehandMeter(base);
		expect(meter).toContain("entries: 12 (0..11)");
		expect(meter).toContain("cwd: /repo");
		expect(meter).not.toContain("[Freehand Context]");
		expect(formatFreehandMeter({ ...base, subagentCostUsd: 0.02 })).toContain("(subagents $0.0200)");
		expect(formatFreehandMeter({ ...base, contextTokens: 750 })).toContain("75.0% of the window");
		expect(formatFreehandMeter({ ...base, contextTokens: 900 })).toContain("compact before the next request");
		expect(formatFreehandMeter({ ...base, turns: 7 })).toContain("turns: 7 | ");
		expect(formatFreehandMeter({ ...base, entryCount: 0 })).toContain("entries: 0 |");
	});

	it("rejects out-of-range drops, summarizes heavy entries, reports repairs and audits edits", async () => {
		const agentDir = await makeTempDir();
		const manager = new FreehandTranscriptManager(agentDir);
		const sessionId = "session-hardening";
		const messages: AgentMessage[] = [
			{ role: "user", content: "hello", timestamp: 1 },
			makeAssistantMessage([{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat big" } }]),
			makeToolResult("c1", "X".repeat(400)),
			{ role: "user", content: "next", timestamp: 2 },
		];
		await manager.prepareRequest(sessionId, messages);
		const info = await manager.getInfo(sessionId);
		expect(info.indexRange).toEqual([0, 3]);
		expect(info.heaviestEntries[0]).toMatchObject({ index: 2, role: "toolResult", chars: 400 });
		expect(info.heaviestEntries).toHaveLength(4);

		await expect(manager.drop(sessionId, 9, 10)).rejects.toThrow(/out of bounds/i);

		// Break a tool pair on disk: the repair is reported and written to the audit log.
		const filePath = manager.getTranscriptPath(sessionId);
		const parsed = JSON.parse(await readFile(filePath, "utf8"));
		parsed.entries = parsed.entries.filter((entry: { index: number }) => entry.index !== 2);
		await writeFile(filePath, JSON.stringify(parsed, null, 2));
		const prepared = await manager.prepareRequest(sessionId, messages);
		expect(prepared.feedback?.applied).toBe(true);
		expect(prepared.feedback?.repairs?.join(" ")).toContain("toolCall(s) without a toolResult");
		const editsLog = await readFile(join(agentDir, "freehand", "sessions", sessionId, "edits.log"), "utf8");
		expect(editsLog).toContain("edit applied:");
		expect(editsLog).toContain("repairs:");
	});

	it("reports prompt-cache hit rate and estimates the re-prefill cost of transcript edits", async () => {
		const cached = computeLastTurnCache([
			{ role: "user", content: "hi", timestamp: 1 } as unknown as AgentMessage,
			{
				role: "assistant",
				content: [{ type: "text", text: "hello" }],
				usage: {
					input: 2000,
					output: 100,
					cacheRead: 100000,
					cacheWrite: 8000,
					totalTokens: 110100,
					cost: { input: 0.006, output: 0.001, cacheRead: 0.03, cacheWrite: 0.024, total: 0.061 },
				},
			} as unknown as AgentMessage,
		]);
		expect(cached).toBeDefined();
		expect(cached!.hitRate).toBeCloseTo(100000 / 110000, 5);
		// cache reads at $0.3/M instead of $3/M: 100k tokens cost $0.03 instead of $0.30.
		expect(cached!.savedUsd).toBeCloseTo(0.27, 5);
		const meter = formatFreehandMeter({
			contextTokens: 100,
			contextWindow: 1000,
			cumulativeCostUsd: 0.061,
			elapsedMs: 1,
			entryCount: 2,
			goalStatus: "active",
			runningSubagents: 0,
			cache: cached,
		});
		expect(meter).toContain("cache: 90.9% hit (read 100k, write 8k, fresh 2k, saved $0.2700 net)");
		// Providers that report no cache tokens are labelled n/a instead of a misleading 0% hit rate.
		const uncached = computeLastTurnCache([
			{
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				usage: {
					input: 5000,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 5010,
					cost: { input: 0.015, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.016 },
				},
			} as unknown as AgentMessage,
		]);
		expect(uncached?.reported).toBe(false);
		expect(
			formatFreehandMeter({
				contextTokens: 100,
				contextWindow: 1000,
				cumulativeCostUsd: 0.016,
				elapsedMs: 1,
				entryCount: 1,
				goalStatus: "none",
				runningSubagents: 0,
				cache: uncached,
			}),
		).toContain("cache: n/a (provider reported no cache tokens; fresh 5k)");
		// Previous-turn hit rate, cold-cache hint and net savings (cache write premium subtracted).
		const twoTurns: AgentMessage[] = [
			{
				role: "assistant",
				content: [{ type: "text", text: "a" }],
				usage: {
					input: 0,
					output: 10,
					cacheRead: 9000,
					cacheWrite: 1000,
					totalTokens: 10010,
					cost: { input: 0, output: 0, cacheRead: 0.001, cacheWrite: 0, total: 0 },
				},
			} as unknown as AgentMessage,
			{
				role: "assistant",
				content: [{ type: "text", text: "b" }],
				usage: {
					input: 2000,
					output: 10,
					cacheRead: 20000,
					cacheWrite: 8000,
					totalTokens: 30010,
					cost: { input: 0.006, output: 0, cacheRead: 0.006, cacheWrite: 0.03, total: 0 },
				},
			} as unknown as AgentMessage,
		];
		const cache2 = computeLastTurnCache(twoTurns)!;
		expect(cache2.hitRate).toBeCloseTo(20000 / 30000, 5);
		expect(cache2.previousHitRate).toBeCloseTo(9000 / 10000, 5);
		// write premium: 8000 tokens * $3/M = $0.024 expected, paid $0.03 → $0.006 extra.
		// gross saved: 20000*token price ($0.06) - $0.006 paid; write premium $0.03 - $0.024 = $0.006.
		expect(cache2.savedUsd).toBeCloseTo(0.054, 6);
		expect(cache2.netSavedUsd).toBeCloseTo(0.048, 6);
		const cold = formatFreehandMeter({
			contextTokens: 100,
			contextWindow: 1000,
			cumulativeCostUsd: 0.1,
			elapsedMs: 1,
			entryCount: 4,
			goalStatus: "active",
			runningSubagents: 0,
			cache: cache2,
			cacheIdleMs: 12 * 60_000,
		});
		expect(cold).toContain("prev 90.0%");
		// 1h retention keeps the cache warm much longer than the 5m default.
		expect(freehandCacheColdMs({} as NodeJS.ProcessEnv)).toBe(5 * 60_000);
		expect(freehandCacheColdMs({ PI_CACHE_RETENTION: "long" } as NodeJS.ProcessEnv)).toBe(60 * 60_000);
		const warmLong = formatFreehandMeter({
			contextTokens: 100,
			contextWindow: 1000,
			cumulativeCostUsd: 0.1,
			elapsedMs: 1,
			entryCount: 4,
			goalStatus: "active",
			runningSubagents: 0,
			cache: cache2,
			cacheIdleMs: 12 * 60_000,
			cacheColdMs: freehandCacheColdMs({ PI_CACHE_RETENTION: "long" } as NodeJS.ProcessEnv),
		});
		expect(warmLong).not.toContain("likely cold");
		// Session-wide cache totals survive compaction because they come from persisted entries.
		const totals = computeEntryCacheTotals([
			{
				type: "message",
				message: { role: "assistant", usage: twoTurns[1] && (twoTurns[1] as { usage?: unknown }).usage },
			},
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "assistant", usage: (twoTurns[0] as { usage?: unknown }).usage } },
		]);
		expect(totals.turns).toBe(2);
		expect(totals.readTokens).toBe(20000 + 9000);
		expect(totals.writeTokens).toBe(8000 + 1000);
		expect(totals.netSavedUsd).toBeGreaterThan(0);
		expect(cold).toContain("likely cold after 12m idle");
		expect(cold).toContain("saved $");
		// Re-prefill estimate carries a dollar figure when the price is known.
		expect(
			formatFreehandMeter({
				...baseMeterStats(),
				cache: cache2,
				feedback: {
					applied: true,
					entriesBefore: 4,
					entriesAfter: 3,
					charsDelta: -100,
					invalidatedFrom: 1,
					rePrefillTokens: 2000,
				},
			}),
		).toContain("(~$0.0060)");

		// A middle edit invalidates the cached prefix; a tail-only edit does not.
		const agentDir = await makeTempDir();
		const manager = new FreehandTranscriptManager(agentDir);
		const sessionId = "session-cache";
		const messages: AgentMessage[] = [
			{ role: "user", content: "one", timestamp: 1 },
			makeAssistantMessage([{ type: "toolCall", id: "k1", name: "bash", arguments: { command: "ls" } }]),
			makeToolResult("k1", "Y".repeat(2000)),
			{ role: "user", content: "two", timestamp: 2 },
			{ role: "user", content: "three", timestamp: 3 },
		];
		await manager.prepareRequest(sessionId, messages);
		const filePath = manager.getTranscriptPath(sessionId);
		const midEdit = JSON.parse(await readFile(filePath, "utf8"));
		midEdit.entries = midEdit.entries.filter((entry: { index: number }) => entry.index !== 2);
		await writeFile(filePath, JSON.stringify(midEdit, null, 2));
		const appliedMid = await manager.prepareRequest(sessionId, messages);
		// Dropping the toolResult also strips its toolCall from entry 1, so the prefix diverges there.
		expect(appliedMid.feedback?.invalidatedFrom).toBe(1);
		expect(appliedMid.feedback?.repairs?.join(" ")).toContain("toolCall(s) without a toolResult");
		expect(appliedMid.feedback?.rePrefillTokens).toBeGreaterThan(0);
		expect(formatFreehandMeter({ ...baseMeterStats(), feedback: appliedMid.feedback })).toContain(
			"prefix cache invalidated from entry 1",
		);

		const tailEdit = JSON.parse(await readFile(filePath, "utf8"));
		tailEdit.entries = tailEdit.entries.slice(0, 3);
		await writeFile(filePath, JSON.stringify(tailEdit, null, 2));
		const appliedTail = await manager.prepareRequest(sessionId, messages);
		expect(appliedTail.feedback?.applied).toBe(true);
		expect(appliedTail.feedback?.invalidatedFrom).toBeNull();
		expect(formatFreehandMeter({ ...baseMeterStats(), feedback: appliedTail.feedback })).toContain(
			"prefix cache intact",
		);
	});

	it("labels a zero-cache turn as a miss (not n/a) when the session used cache earlier", () => {
		const cachedTurn = {
			role: "assistant",
			content: [{ type: "text", text: "a" }],
			usage: {
				input: 500,
				output: 10,
				cacheRead: 9000,
				cacheWrite: 0,
				totalTokens: 9510,
				cost: { input: 0.0001, output: 0, cacheRead: 0.0001, cacheWrite: 0, total: 0 },
			},
		} as unknown as AgentMessage;
		const missedTurn = {
			role: "assistant",
			content: [{ type: "text", text: "b" }],
			usage: {
				input: 12000,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 12010,
				cost: { input: 0.002, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} as unknown as AgentMessage;
		const stats = computeLastTurnCache([cachedTurn, missedTurn])!;
		expect(stats.reported).toBe(true);
		expect(stats.hitRate).toBe(0);
		expect(
			formatFreehandMeter({
				contextTokens: 100,
				contextWindow: 1000,
				cumulativeCostUsd: 0.1,
				elapsedMs: 1,
				entryCount: 2,
				goalStatus: "active",
				runningSubagents: 0,
				cache: stats,
			}),
		).toContain("cache: 0.0% hit (prev 94.7%)");
	});

	it("keeps on-disk transcript edits across a simulated restart", async () => {
		const agentDir = await makeTempDir();
		const sessionId = "session-restart";
		const messages: AgentMessage[] = [
			{ role: "user", content: "one", timestamp: 1 },
			makeAssistantMessage([{ type: "toolCall", id: "r1", name: "bash", arguments: { command: "ls" } }]),
			makeToolResult("r1", "X".repeat(2000)),
			{ role: "user", content: "two", timestamp: 2 },
		];
		const before = new FreehandTranscriptManager(agentDir);
		await before.prepareRequest(sessionId, messages);
		const filePath = before.getTranscriptPath(sessionId);
		const parsed = JSON.parse(await readFile(filePath, "utf8"));
		parsed.entries = parsed.entries.filter((entry: { index: number }) => entry.index !== 2);
		await writeFile(filePath, JSON.stringify(parsed, null, 2));

		// closeSession (what a harness restart does) keeps the files; only session deletion removes them.
		before.closeSession(sessionId);
		expect(existsSync(filePath)).toBe(true);

		// New manager == new process after a restart: in-memory state is gone, the file is not.
		const restarted = new FreehandTranscriptManager(agentDir);
		const result = await restarted.prepareRequest(sessionId, messages);
		expect(result.feedback?.applied).toBe(true);
		expect(JSON.stringify(result.messages)).not.toContain("XXXX");
		await restarted.cleanupSession(sessionId);
		expect(existsSync(filePath)).toBe(false);
	});

	it("prints per-group usage when a subcommand is missing", async () => {
		const cliPath = await (async () => {
			const agentDir = await makeTempDir();
			const transcripts = new FreehandTranscriptManager(agentDir);
			const bridge = new FreehandBridge({
				agentDir,
				transcripts,
				getRegistry: () => undefined,
				getTeams: () => undefined,
				getGoalEngine: () => undefined,
				getHarnessModes: () => undefined,
			});
			cleanups.push(() => bridge.dispose());
			const creds = await bridge.issueSessionCredentials("usage-session");
			return creds.cliPath;
		})();
		const result = await runCli(cliPath, ["context"], {}).catch((error: { stderr?: string; code?: number }) => error);
		expect(String(result.stderr)).toContain("Usage:");
		expect(String(result.stderr)).toContain("fh context drop <from>..<to>");
		expect(result.code).toBe(2);
		const help = await runCli(cliPath, ["help"], {});
		expect(help.stdout).toContain("fh workspace use <path>");
		expect(help.stdout).toContain("indexes from 'fh context info'");
	});

	it("lists workspaces and switches the bash working directory through fh workspace", async () => {
		let step = 0;
		const seen: AgentMessage[][] = [];
		const f = await createFullFixture(
			Array.from(
				{ length: 5 },
				() => (context: Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0]) => {
					seen.push(context.messages as unknown as AgentMessage[]);
					const current = step++;
					if (current === 0) {
						return fauxAssistantMessage(
							fauxToolCall("bash", { command: "mkdir -p sub && fh workspace use sub && pwd" }),
							{ stopReason: "toolUse" },
						);
					}
					if (current === 1) {
						return fauxAssistantMessage(fauxToolCall("bash", { command: "pwd && fh workspace list" }), {
							stopReason: "toolUse",
						});
					}
					if (current === 2) {
						return fauxAssistantMessage(
							fauxToolCall("bash", { command: "fh workspace use /definitely/not/a/dir-9d1c" }),
							{ stopReason: "toolUse" },
						);
					}
					return fauxAssistantMessage("workspace done");
				},
			),
		);
		const admission = await f.teams.prompt(f.session.sessionId, {
			text: "Check workspace switching",
			mode: "prompt",
		});
		for (let i = 0; i < 400; i++) {
			const run = f.teams.runById(admission.runId);
			if (["completed", "failed", "cancelled", "interrupted"].includes(run.status)) {
				expect(run.status).toBe("completed");
				break;
			}
			await new Promise((r) => setTimeout(r, 25));
		}
		const toolText = (index: number) =>
			seen[index]!.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");
		// `fh workspace use sub` reports the new cwd (the following bash call runs in it).
		const useResult = toolText(1);
		expect(useResult).toContain(join(f.workspacePath, "sub"));
		expect(useResult).toContain("previousCwd");
		// The next bash call starts in the new directory, and `fh workspace list` reports it.
		const nextCall = toolText(2);
		expect(nextCall).toContain(join(f.workspacePath, "sub"));
		expect(nextCall).toContain("workspaces");
		// A bad directory is rejected and does not move the working directory.
		expect(toolText(3)).toContain("Directory not found");
		const finalMeter = seen[3]!
			.filter((m) => m.role === "custom" || m.role === "user")
			.map((m) => JSON.stringify(m.content))
			.join("\n");
		expect(finalMeter).toContain(`cwd: ${join(f.workspacePath, "sub")}`);
	});
});
