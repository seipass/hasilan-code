import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	InMemoryModelsStore,
} from "@hasilan-code/pi-ai";
import { ModelRuntime, type ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { AgentWorktrees } from "../src/server/agent-worktrees.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import { hyakkiPlugin } from "../src/server/plugins/hyakki.ts";
import { HyakkiEngine } from "../src/server/plugins/hyakki-engine.ts";
import {
	createEffectScope,
	createPluginServiceRegistry,
	type PluginApi,
	type PluginContext,
} from "../src/server/plugins/kernel.ts";
import type { AgentLifecycleHooks } from "../src/server/plugins/session.ts";
import { SessionRegistry } from "../src/server/session-registry.ts";
import { runSwarmVerification } from "../src/server/swarm-verify.ts";
import { TeamManager } from "../src/server/team-manager.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

async function createFixture(options: { withGit?: boolean; maxConcurrentAgents?: number; skipHyakki?: boolean } = {}) {
	const root = await mkdtemp(join(tmpdir(), "hasilan-hyakki-perf-"));
	const workspacePath = join(root, "workspace");
	await mkdir(workspacePath);
	if (options.withGit) {
		git(workspacePath, "init", "-q");
		await writeFile(join(workspacePath, "README.md"), "initial\n");
	}
	const faux = fauxProvider({ provider: "hyakki-perf-faux", tokenSize: { min: 1, max: 1 } });
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const agentWorktrees = options.withGit ? new AgentWorktrees(root) : undefined;
	let teams: TeamManager;
	const registry = new SessionRegistry({
		agentDir: root,
		swarmEnabled: true,
		modelRuntime,
		workspaceFiles: new WorkspaceFiles(),
		isolatedFiles: options.withGit ? new WorkspaceFiles() : undefined,
		agentWorktrees,
		customTools: (descriptor) => [teams.createTool(descriptor.sessionId) as unknown as ToolDefinition],
	});
	teams = new TeamManager(registry, {
		agentDir: root,
		agentWorktrees,
		getLimits: () => ({ maxConcurrentAgents: options.maxConcurrentAgents ?? 4, maxDepth: 3 }),
	});
	const hyakki = options.skipHyakki ? undefined : new HyakkiEngine(teams);
	await registry.initialize();
	await teams.initialize();
	const workspace = await registry.addWorkspace(workspacePath);
	const model = { provider: faux.getModel().provider, id: faux.getModel().id };
	const session = await registry.create({ workspaceId: workspace.id, model });
	await teams.ensureRoot(session.sessionId);
	cleanups.push(async () => {
		hyakki?.dispose();
		await teams.close();
		await registry.close();
		await rm(root, { recursive: true, force: true });
	});
	return { root, workspacePath, faux, modelRuntime, registry, teams, hyakki: hyakki!, workspace, session };
}

async function idle(registry: SessionRegistry, sessionId: string) {
	await expect.poll(() => registry.get(sessionId).currentRun, { timeout: 10_000 }).toBeUndefined();
}

async function mountHyakkiPlugin(fixture: { root: string; registry: SessionRegistry; teams: TeamManager }): Promise<{
	hooks: AgentLifecycleHooks[];
	apiHandlers: PluginApi[];
	engine: HyakkiEngine;
	dispose: () => Promise<void>;
}> {
	const hooks: AgentLifecycleHooks[] = [];
	const apiHandlers: PluginApi[] = [];
	const scope = createEffectScope();
	const services = createPluginServiceRegistry();
	const noop = () => () => undefined;
	services.provide(CORE_SERVICES.registry, fixture.registry);
	services.provide(CORE_SERVICES.teams, fixture.teams);
	const ctx: PluginContext = {
		pluginId: "hyakki",
		agentDir: fixture.root,
		scope,
		config: {
			get: async () => undefined,
			getSync: () => undefined,
			set: async (value) => value,
			patch: async (value) => value,
			delete: async () => false,
		},
		secrets: {
			get: async () => undefined,
			has: async () => false,
			keys: async () => [],
			set: async () => undefined,
			delete: async () => false,
		},
		provideService: (key, value) => services.provide(key, value),
		getService: (key) => services.get(key),
		requireService: (key) => {
			const value = services.get(key);
			if (value === undefined) throw new Error(`Missing service: ${String(key)}`);
			return value;
		},
		onServiceAvailable: (key, listener) => services.onAvailable(key, listener),
		registerTools: noop,
		registerPiExtension: noop,
		registerContext: noop,
		registerHarnessMode: noop,
		registerHooks: (h) => {
			hooks.push(h);
			return () => {
				const idx = hooks.indexOf(h);
				if (idx !== -1) hooks.splice(idx, 1);
			};
		},
		registerApi: (handler) => {
			apiHandlers.push(handler);
			return () => {
				const idx = apiHandlers.indexOf(handler);
				if (idx !== -1) apiHandlers.splice(idx, 1);
			};
		},
		registerWebSocket: noop,
		registerConfigHandler: noop,
		registerPanel: noop,
		registerClientModule: noop,
		registerTheme: noop,
		registerSessionStorage: async () => () => undefined,
		registerProviders: noop,
		registerActivityReporter: noop,
		onSessionClose: noop,
	};
	await hyakkiPlugin().activate(ctx);
	const engine = services.get(CORE_SERVICES.hyakkiEngine)!;
	return { hooks, apiHandlers, engine, dispose: async () => scope.dispose() };
}

async function startPluginHttpServer(
	apiHandlers: PluginApi[],
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
		for (const handler of apiHandlers) {
			if (await handler(req, res, url, parts)) return;
		}
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "Not found" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Failed to bind test HTTP server");
	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

describe("Phase 3-3 Hyakki-Yako performance, enforcement, caching, and human intervention", () => {
	it("enforces ownedPaths in beforeToolCall hook and blocks mutating tools outside task scope", async () => {
		const f = await createFixture({ withGit: true, skipHyakki: true });
		const mounted = await mountHyakkiPlugin(f);
		cleanups.push(mounted.dispose);
		const managerId = f.session.sessionId;
		const releaseRoot = Promise.withResolvers<void>();
		cleanups.push(async () => releaseRoot.resolve());
		f.faux.setResponses(
			Array.from({ length: 8 }, () => async (context) => {
				const sys = getCurrentSystemPrompt(context.messages);
				if (sys.includes("Agent role: worker-a") || sys.includes("Agent role: worker-b")) {
					return fauxAssistantMessage("ready");
				}
				await releaseRoot.promise;
				return fauxAssistantMessage("done");
			}),
		);

		await mounted.engine.startSwarm(managerId, { objective: "Test ownedPaths enforcement" });
		await expect.poll(() => f.registry.get(managerId).currentRun?.status).toBe("running");

		const spawned = await f.teams.spawn(managerId, [
			{ name: "worker-a", responsibility: "Owns api", task: "Edit api" },
			{ name: "worker-b", responsibility: "Owns ui", task: "Edit ui" },
		]);
		const workerA = spawned.agents.find((entry) => entry.name === "worker-a")!;
		const workerB = spawned.agents.find((entry) => entry.name === "worker-b")!;
		await idle(f.registry, workerA.sessionId);
		await idle(f.registry, workerB.sessionId);

		await mounted.engine.boardPlan(managerId, {
			tasks: [
				{ id: "t1", title: "API task", ownedPaths: ["src/api/**"], needsReview: false },
				{ id: "t2", title: "UI task", ownedPaths: ["src/ui/**"], needsReview: false },
			],
		});
		await mounted.engine.boardUpdateTask(managerId, {
			taskId: "t1",
			ownerAgentId: workerA.agentId,
			status: "in_progress",
		});
		await mounted.engine.boardUpdateTask(managerId, {
			taskId: "t2",
			ownerAgentId: workerB.agentId,
			status: "in_progress",
		});

		const hook = mounted.hooks[0]!.beforeToolCall!;
		const descA = f.registry.descriptor(workerA.sessionId);
		const toolSessionA = {
			sessionId: descA.sessionId,
			workspaceId: descA.workspaceId,
			parentSessionId: descA.parentSessionId,
			cwd: descA.cwd,
		};

		// Allowed write inside src/api/**
		expect(
			await hook({ session: toolSessionA, toolName: "write", args: { path: "src/api/routes.ts", content: "x" } }),
		).toBeUndefined();
		// Allowed read-only lsp hover outside ownedPaths
		expect(
			await hook({ session: toolSessionA, toolName: "lsp", args: { action: "hover", path: "src/ui/App.tsx" } }),
		).toBeUndefined();
		// Blocked edit targeting worker-b's path
		const blockedUi = await hook({
			session: toolSessionA,
			toolName: "edit",
			args: { path: "src/ui/App.tsx" },
		});
		expect(blockedUi?.block).toBe(true);
		expect(blockedUi?.reason).toContain("src/ui/App.tsx");
		expect(blockedUi?.reason).toContain("t2");
		expect(blockedUi?.reason).toContain("worker-b");
		// Blocked mutating lsp code_actions(apply: true)
		const blockedLsp = await hook({
			session: toolSessionA,
			toolName: "lsp",
			args: { action: "code_actions", apply: true, path: "src/other.ts" },
		});
		expect(blockedLsp?.block).toBe(true);
		// Blocked path escaping workspace root
		const blockedEscape = await hook({
			session: toolSessionA,
			toolName: "write",
			args: { path: "../escape.ts", content: "x" },
		});
		expect(blockedEscape?.block).toBe(true);

		releaseRoot.resolve();
		await idle(f.registry, managerId);
	}, 20_000);

	it("preserves head 4 KiB + tail 12 KiB in verification logs", async () => {
		const root = await mkdtemp(join(tmpdir(), "hasilan-verify-head-tail-"));
		cleanups.push(async () => rm(root, { recursive: true, force: true }));
		const result = await runSwarmVerification(
			`node -e "process.stdout.write('HEAD_ERROR_LINE\\n' + 'x'.repeat(24000) + '\\nTAIL_SUMMARY_LINE\\n')"`,
			root,
			{ timeoutMs: 10_000 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.truncated).toBe(true);
		expect(result.output).toContain("HEAD_ERROR_LINE");
		expect(result.output).toContain("...[output truncated]...");
		expect(result.output).toContain("TAIL_SUMMARY_LINE");
	});

	it("supports workspace vs worktree scope, tree-hash cache, parallel all verify, watchPaths invalidation, and denyCommands", async () => {
		const f = await createFixture({ withGit: true });
		const managerId = f.session.sessionId;
		const managerTool = f.teams.createTool(managerId);
		const ctx = {} as Parameters<typeof managerTool.execute>[4];
		const releaseRoot = Promise.withResolvers<void>();
		cleanups.push(async () => releaseRoot.resolve());

		f.faux.setResponses(
			Array.from({ length: 10 }, () => async (context) => {
				const sys = getCurrentSystemPrompt(context.messages);
				if (sys.includes("Agent role: coder")) {
					const coderSession = f.registry.state.sessions.find((entry) => entry.role === "coder")!;
					await mkdir(join(coderSession.cwd, "src", "api"), { recursive: true });
					await writeFile(join(coderSession.cwd, "src", "api", "index.ts"), "export const ok = true;\n");
					return fauxAssistantMessage("done");
				}
				await releaseRoot.promise;
				return fauxAssistantMessage("idle");
			}),
		);

		await f.hyakki.startSwarm(managerId, { objective: "Test verify gates and cache" });
		await expect.poll(() => f.registry.get(managerId).currentRun?.status).toBe("running");

		const spawned = await f.teams.spawn(managerId, [
			{ name: "coder", responsibility: "API edits", task: "Write src/api/index.ts" },
		]);
		const coder = spawned.agents[0]!;
		await idle(f.registry, coder.sessionId);

		const counterFile = join(f.root, "verify-count.txt");
		const counterScript = join(f.root, "count.mjs");
		await writeFile(counterFile, "0");
		await writeFile(
			counterScript,
			`import { readFileSync, writeFileSync } from "node:fs";\nconst p = ${JSON.stringify(counterFile)};\nconst n = Number(readFileSync(p, "utf8")) + 1;\nwriteFileSync(p, String(n));\nconsole.log("run " + n);\n`,
		);
		await f.hyakki.boardPlan(managerId, {
			checks: [
				{
					id: "c-api",
					name: "api-check",
					command: `node "${counterScript}"`,
					watchPaths: ["src/api/**"],
				},
				{
					id: "c-ui",
					name: "ui-check",
					command: `node -e "console.log('ui ok')"`,
					watchPaths: ["src/ui/**"],
				},
				{
					id: "c-bad",
					name: "denied-check",
					command: "rm -rf /tmp/never-runs",
				},
			],
		});

		// Policy denyCommands blocks verification execution before spawning shell.
		await mkdir(join(f.workspacePath, ".hasilan-code"), { recursive: true });
		await writeFile(
			join(f.workspacePath, ".hasilan-code", "policy.json"),
			JSON.stringify({ denyCommands: ["rm -rf *"] }),
		);
		await expect(f.hyakki.boardVerify(managerId, { checkId: "c-bad" })).rejects.toMatchObject({ statusCode: 403 });
		await rm(join(f.workspacePath, ".hasilan-code"), { recursive: true, force: true });

		// Worker verification records cwdScope = "worktree".
		const wtVerify = await f.hyakki.boardVerify(coder.sessionId, { checkId: "c-ui" });
		expect(wtVerify.check.cwdScope).toBe("worktree");
		expect(wtVerify.check.status).toBe("passed");

		// Parallel verify of c-api and c-ui from workspace; c-api runs once, c-ui runs in workspace.
		const parallel = await f.hyakki.boardVerify(managerId, { checkIds: ["c-api", "c-ui"] });
		expect(parallel.checks?.every((entry) => entry.status === "passed" && entry.cwdScope === "workspace")).toBe(true);
		expect(parallel.checks?.every((entry) => Boolean(entry.verifiedTreeHash))).toBe(true);

		// Second call with unchanged tree hits cache (cached: true) without re-executing c-api.
		const cachedRun = await f.hyakki.boardVerify(managerId, { checkId: "c-api" });
		expect(cachedRun.cached).toBe(true);
		expect(cachedRun.output).toContain("run 1");

		// Adopting coder's changes under src/api/invalidates c-api, but keeps c-ui (watchPaths: src/ui/**) passed!
		const adopted = await f.teams.agentWork(coder.sessionId, "adopt", managerId);
		expect(adopted).toMatchObject({ changed: true, changedFiles: ["src/api/index.ts"] });
		const boardAfterAdopt = await f.hyakki.boardRead(managerId);
		expect(boardAfterAdopt.checks.find((entry) => entry.id === "c-api")?.status).toBe("pending");
		expect(boardAfterAdopt.checks.find((entry) => entry.id === "c-ui")?.status).toBe("passed");

		// Remove c-bad or pass all checks in workspace before completing.
		await f.hyakki.boardVerify(managerId, { all: true, force: true });
		// Modify workspace after passing checks -> complete rejects because tree hash is stale!
		await writeFile(join(f.workspacePath, "README.md"), "modified after verify\n");
		await expect(
			managerTool.execute(
				"stale-complete",
				{ action: "swarm", op: "complete", reason: "Trying with stale check" },
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow("stale");

		// Re-run all checks on current tree -> complete succeeds!
		await f.hyakki.boardVerify(managerId, { all: true });
		const completed = await managerTool.execute(
			"fresh-complete",
			{ action: "swarm", op: "complete", reason: "All workspace checks fresh" },
			undefined,
			undefined,
			ctx,
		);
		expect(completed.details).toMatchObject({ status: "complete" });
		releaseRoot.resolve();
		await idle(f.registry, managerId);
	}, 30_000);

	it("allows up to 3 read-only inspection turns and respects verify outcome changes in stall fingerprint", async () => {
		const f = await createFixture({ withGit: true });
		const managerId = f.session.sessionId;
		const marker = join(f.root, "pass-flag.txt");

		// Turn 1-3: board read only (should NOT pause on turns 1..3, pauses on turn 4 if repeated).
		let turn = 0;
		f.faux.setResponses(
			Array.from({ length: 12 }, () => () => {
				turn++;
				if (turn <= 3) {
					return fauxAssistantMessage(fauxToolCall("team", { action: "board", op: "read" }), {
						stopReason: "toolUse",
					});
				}
				if (turn === 4) {
					return fauxAssistantMessage("Read turn 1 done");
				}
				if (turn === 5) {
					return fauxAssistantMessage(fauxToolCall("team", { action: "board", op: "read" }), {
						stopReason: "toolUse",
					});
				}
				if (turn === 6) {
					return fauxAssistantMessage("Read turn 2 done");
				}
				return fauxAssistantMessage("Done");
			}),
		);

		await f.hyakki.startSwarm(managerId, { objective: "Test read-only streak tolerance" });
		await expect
			.poll(() => f.registry.get(managerId).swarm?.events?.some((ev) => ev.kind === "started"), { timeout: 10_000 })
			.toBe(true);
		await expect.poll(() => f.registry.get(managerId).swarm?.status, { timeout: 10_000 }).toBe("paused");
		// Should have run past the first inspection turn without pausing immediately.
		expect(turn).toBeGreaterThanOrEqual(4);

		// Now test outcome-aware repeat fingerprint: verify fails (exitCode 1), then passes (exitCode 0) -> no false pause.
		const f2 = await createFixture({ withGit: true });
		const m2 = f2.session.sessionId;
		const markerScript = join(f2.root, "check-marker.mjs");
		await writeFile(
			markerScript,
			`import { existsSync } from "node:fs";\nprocess.exit(existsSync(${JSON.stringify(marker)}) ? 0 : 1);\n`,
		);
		let verifyCall = 0;
		f2.faux.setResponses([
			() =>
				fauxAssistantMessage(
					fauxToolCall("team", {
						action: "board",
						op: "verify",
						name: "flaky-then-fixed",
						command: `node "${markerScript}"`,
					}),
					{ stopReason: "toolUse" },
				),
			async () => {
				verifyCall++;
				await writeFile(marker, "ok");
				return fauxAssistantMessage("First verify failed, fixed marker");
			},
			() =>
				fauxAssistantMessage(
					fauxToolCall("team", {
						action: "board",
						op: "verify",
						name: "flaky-then-fixed",
						command: `node "${markerScript}"`,
					}),
					{ stopReason: "toolUse" },
				),
			() => {
				verifyCall++;
				return fauxAssistantMessage("Second verify passed");
			},
			() => fauxAssistantMessage("No more tool calls -> pause"),
		]);
		await f2.hyakki.startSwarm(m2, { objective: "Verify outcome fingerprint" });
		await expect.poll(() => f2.registry.get(m2).swarm?.status, { timeout: 10_000 }).toBe("paused");
		// Both verify turns executed; pause reason was NOT "repeated the same tool calls and results"!
		expect(verifyCall).toBe(2);
		expect(f2.registry.get(m2).swarm?.reason).not.toContain("repeated");
	}, 20_000);

	it("preserves >1500-char workflow upstream output and validates outputSchema with one retry", async () => {
		const f = await createFixture();
		const managerId = f.session.sessionId;
		const longText = `LONG_START_${"A".repeat(2500)}_LONG_END`;
		let consumerPrompt = "";
		let structuredAttempts = 0;
		let managerCalledWorkflow = false;
		f.faux.setResponses(
			Array.from({ length: 12 }, () => (context) => {
				const sys = getCurrentSystemPrompt(context.messages);
				if (sys.includes("Agent role: producer")) {
					return fauxAssistantMessage(longText);
				}
				if (sys.includes("Agent role: consumer")) {
					consumerPrompt = JSON.stringify(context.messages);
					structuredAttempts++;
					if (structuredAttempts === 1) {
						return fauxAssistantMessage("not valid json");
					}
					return fauxAssistantMessage('```json\n{"summary":"ok","count":3}\n```');
				}
				if (!managerCalledWorkflow) {
					managerCalledWorkflow = true;
					return fauxAssistantMessage(
						fauxToolCall("team", {
							action: "workflow",
							tasks: [
								{ name: "producer", task: "Produce long text" },
								{
									name: "consumer",
									dependsOn: ["producer"],
									task: "Summarize",
									outputSchema: {
										type: "object",
										properties: { summary: { type: "string" }, count: { type: "number" } },
										required: ["summary", "count"],
									},
								},
							],
						}),
						{ stopReason: "toolUse" },
					);
				}
				return fauxAssistantMessage("Manager finished workflow");
			}),
		);

		await f.teams.prompt(managerId, { text: "run workflow", mode: "prompt" });
		await idle(f.registry, managerId);

		expect(consumerPrompt).toContain("LONG_START_");
		expect(consumerPrompt).toContain("LONG_END");
		expect(structuredAttempts).toBe(2);
		const producerAgent = f.registry.state.agents.find((entry) => entry.name === "producer")!;
		const consumerAgent = f.registry.state.agents.find((entry) => entry.name === "consumer")!;
		const consumerRun = f.registry.state.runs.find((run) => run.agentId === consumerAgent.agentId)!;
		expect(consumerRun.status).toBe("completed");
		expect(consumerRun.structuredResult).toEqual({ summary: "ok", count: 3 });

		// Snapshot bounds run.result to 400 chars while full result stays in RunRecord.
		const snap = f.teams.snapshot(f.workspace.id);
		const producerRun = f.registry.state.runs.find((run) => run.agentId === producerAgent.agentId)!;
		const producerSnap = snap.runs.find((run) => run.runId === producerRun.runId);
		expect(producerRun.result?.length ?? 0).toBeGreaterThan(2500);
		expect(producerSnap?.result?.length ?? 0).toBeLessThanOrEqual(450);
	}, 20_000);

	it("reconciles orphaned in_progress tasks into a structured blocker note on restart", async () => {
		const f = await createFixture({ withGit: true });
		const managerId = f.session.sessionId;
		const release = Promise.withResolvers<void>();
		cleanups.push(async () => release.resolve());
		f.faux.setResponses([
			async () => {
				await release.promise;
				return fauxAssistantMessage("holding");
			},
		]);
		await f.hyakki.startSwarm(managerId, { objective: "Restart recovery test" });
		await expect.poll(() => f.registry.get(managerId).currentRun?.status).toBe("running");
		await f.hyakki.boardPlan(managerId, {
			tasks: [{ id: "t-orphan", title: "Interrupted feature", needsReview: false }],
		});
		await f.hyakki.boardUpdateTask(managerId, { taskId: "t-orphan", status: "in_progress" });
		await f.registry.persist();
		release.resolve();

		const restored = new SessionRegistry({
			agentDir: f.root,
			swarmEnabled: true,
			workspaceFiles: new WorkspaceFiles(),
			isolatedFiles: new WorkspaceFiles(),
			agentWorktrees: new AgentWorktrees(f.root),
			modelRuntime: f.modelRuntime,
		});
		await restored.initialize();
		const restoredTeams = new TeamManager(restored);
		const restoredHyakki = new HyakkiEngine(restoredTeams);
		await restoredTeams.initialize();
		const swarm = restored.get(managerId).swarm;
		expect(swarm?.status).toBe("paused");
		const recoveryNote = swarm?.notes?.find((note) => note.kind === "blocker" && note.title.includes("再起動復旧"));
		expect(recoveryNote).toBeDefined();
		expect(recoveryNote?.body).toContain("t-orphan");
		expect(recoveryNote?.body).toContain("Interrupted feature");
		restoredHyakki.dispose();
		await restoredTeams.close();
		await restored.close();
	}, 20_000);

	it("serves human intervention HTTP routes for worktrees, tasks, and checks", async () => {
		const f = await createFixture({ withGit: true, skipHyakki: true });
		const mounted = await mountHyakkiPlugin(f);
		cleanups.push(mounted.dispose);
		const http = await startPluginHttpServer(mounted.apiHandlers);
		cleanups.push(http.close);

		const managerId = f.session.sessionId;
		const releaseRoot = Promise.withResolvers<void>();
		cleanups.push(async () => releaseRoot.resolve());
		f.faux.setResponses(
			Array.from({ length: 6 }, () => async (context) => {
				const sys = getCurrentSystemPrompt(context.messages);
				if (sys.includes("Agent role: coder")) {
					const coderSession = f.registry.state.sessions.find((entry) => entry.role === "coder")!;
					await writeFile(join(coderSession.cwd, "outside.txt"), "oops\n");
					return fauxAssistantMessage("wrote outside");
				}
				await releaseRoot.promise;
				return fauxAssistantMessage("idle");
			}),
		);

		await mounted.engine.startSwarm(managerId, { objective: "Human intervention routes test" });
		await expect.poll(() => f.registry.get(managerId).currentRun?.status).toBe("running");

		const spawned = await f.teams.spawn(managerId, [
			{ name: "coder", responsibility: "API only", task: "Edit file" },
		]);
		const coder = spawned.agents[0]!;
		await idle(f.registry, coder.sessionId);

		await mounted.engine.boardPlan(managerId, {
			tasks: [{ id: "t1", title: "API", ownedPaths: ["src/api/**"], needsReview: false }],
			checks: [{ id: "c1", name: "quick", command: `node -e "process.exit(0)"` }],
		});
		await mounted.engine.boardUpdateTask(managerId, { taskId: "t1", ownerAgentId: coder.agentId, status: "blocked" });

		// PATCH /api/hyakki/:sessionId/tasks/:taskId
		const patchRes = await fetch(`${http.baseUrl}/api/hyakki/${managerId}/tasks/t1`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ status: "todo", resultSummary: "Unblocked by human" }),
		});
		expect(patchRes.status).toBe(200);
		expect(await patchRes.json()).toMatchObject({
			task: { id: "t1", status: "todo", resultSummary: "Unblocked by human" },
		});

		// POST /api/hyakki/:sessionId/checks/:checkId/run
		const checkRes = await fetch(`${http.baseUrl}/api/hyakki/${managerId}/checks/c1/run`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ force: true }),
		});
		expect(checkRes.status).toBe(200);
		expect(await checkRes.json()).toMatchObject({
			cached: false,
			check: { id: "c1", status: "passed", cwdScope: "workspace" },
		});

		// POST /api/hyakki/:sessionId/worktrees/:agentId/adopt reports outOfScopeFiles
		const adoptRes = await fetch(`${http.baseUrl}/api/hyakki/${managerId}/worktrees/${coder.agentId}/adopt`, {
			method: "POST",
		});
		expect(adoptRes.status).toBe(200);
		expect(await adoptRes.json()).toMatchObject({
			agentId: coder.agentId,
			adopted: true,
			changed: true,
			outOfScopeFiles: ["outside.txt"],
		});

		// POST /api/hyakki/:sessionId/worktrees/:agentId/sync
		const syncRes = await fetch(`${http.baseUrl}/api/hyakki/${managerId}/worktrees/${coder.agentId}/sync`, {
			method: "POST",
		});
		expect(syncRes.status).toBe(200);
		expect(await syncRes.json()).toMatchObject({ agentId: coder.agentId, synced: true });

		// POST /api/hyakki/:sessionId/worktrees/:agentId/discard
		const discardRes = await fetch(`${http.baseUrl}/api/hyakki/${managerId}/worktrees/${coder.agentId}/discard`, {
			method: "POST",
		});
		expect(discardRes.status).toBe(200);
		expect(await discardRes.json()).toMatchObject({ agentId: coder.agentId, discarded: true, status: "discarded" });

		releaseRoot.resolve();
		await idle(f.registry, managerId);
	}, 25_000);
});
