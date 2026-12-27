import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxThinking,
	fauxToolCall,
	getCurrentSystemPrompt,
	InMemoryModelsStore,
} from "@hasilan-code/pi-ai";
import { ModelRuntime, type ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { createHttpHost, HttpError } from "../src/server/http-host.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import { goalPlugin } from "../src/server/plugins/goal.ts";
import { GoalEngine } from "../src/server/plugins/goal-engine.ts";
import { defineBuiltinPlugin, loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { HarnessError, SessionRegistry } from "../src/server/session-registry.ts";
import { TeamManager } from "../src/server/team-manager.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(responses: FauxResponseStep[] = [], limit = 4, goalEnabled = true) {
	const root = await mkdtemp(join(tmpdir(), "hasilan-goal-"));
	const workspacePath = join(root, "workspace");
	await mkdir(workspacePath);
	const faux = fauxProvider({ provider: "goal-faux", tokenSize: { min: 1, max: 1 } });
	faux.setResponses(responses);
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	let teams: TeamManager;
	let goalEngine: GoalEngine;
	const held = new Map<number, { release: () => void; done: Promise<void> }>();
	const started = new Set<number>();
	const abortGoals: string[] = [];
	const progressParameters = Type.Object({ step: Type.Integer(), hold: Type.Optional(Type.Boolean()) });
	const registry = new SessionRegistry({
		agentDir: root,
		goalEnabled,
		modelRuntime,
		workspaceFiles: new WorkspaceFiles(),
		customTools: (descriptor) =>
			[
				teams.createTool(descriptor.sessionId),
				...(goalEnabled ? [goalEngine.createGoalTool(descriptor.sessionId)] : []),
				{
					name: "progress",
					label: "Deterministic progress",
					description: "Record deterministic progress; optionally wait until released or cancelled.",
					parameters: progressParameters,
					execute: async (_id, params, signal) => {
						if (params.hold) {
							const gate = Promise.withResolvers<void>();
							held.set(params.step, { release: gate.resolve, done: gate.promise });
							started.add(params.step);
							const abort = () => gate.resolve();
							signal?.addEventListener("abort", abort, { once: true });
							try {
								if (!signal?.aborted) await gate.promise;
								if (signal?.aborted) {
									const state = JSON.parse(readFileSync(join(root, "web-harness", "state.json"), "utf8")) as {
										sessions: { goal?: { status: string } }[];
									};
									abortGoals.push(state.sessions.find((session) => session.goal)?.goal?.status ?? "none");
								}
							} finally {
								signal?.removeEventListener("abort", abort);
							}
						}
						return { content: [{ type: "text", text: `step ${params.step}` }], details: { step: params.step } };
					},
				} satisfies ToolDefinition<typeof progressParameters>,
			] as unknown as ToolDefinition[],
	});
	teams = new TeamManager(registry, { getLimits: () => ({ maxConcurrentAgents: limit, maxDepth: 3 }) });
	goalEngine = new GoalEngine(teams);
	await registry.initialize();
	await teams.initialize();
	const workspace = await registry.addWorkspace(workspacePath);
	const model = { provider: faux.getModel().provider, id: faux.getModel().id };
	const session = await registry.create({
		workspaceId: workspace.id,
		model,
		tools: ["goal", "progress", "team"],
		systemPrompt: "Preserve this custom SYSTEM instruction.",
	});
	await teams.ensureRoot(session.sessionId);
	cleanups.push(async () => {
		goalEngine.dispose();
		await teams.close();
		await registry.close();
		await rm(root, { recursive: true, force: true });
	});
	return {
		root,
		workspace,
		session,
		registry,
		teams,
		goalEngine,
		faux,
		held,
		started,
		abortGoals,
		modelRuntime,
		model,
	};
}

const complete = () =>
	fauxAssistantMessage(fauxToolCall("goal", { op: "complete", reason: "Objective verified" }), {
		stopReason: "toolUse",
	});
const progress = (step: number, hold = false) =>
	fauxAssistantMessage(fauxToolCall("progress", { step, hold }), { stopReason: "toolUse" });

async function idle(registry: SessionRegistry, sessionId: string) {
	await expect.poll(() => registry.get(sessionId).currentRun, { timeout: 10000 }).toBeUndefined();
}

describe("Goal mode production SDK boundaries", () => {
	it("leaves saved goals out of execution when the plugin is disabled", async () => {
		const f = await fixture(
			[
				(context) => {
					expect(JSON.stringify(context.messages)).not.toContain("Saved goal objective");
					return fauxAssistantMessage("ordinary response");
				},
			],
			4,
			false,
		);
		const id = f.session.sessionId;
		const now = new Date().toISOString();
		const goal = {
			id: "0123456789abcdef",
			objective: "Saved goal objective",
			status: "active",
			createdAt: now,
			updatedAt: now,
		} as const;
		f.registry.descriptor(id).goal = { ...goal };
		await f.teams.prompt(id, { text: "ordinary request", mode: "prompt" });
		await idle(f.registry, id);
		expect(f.faux.state.callCount).toBe(1);
		expect(f.registry.descriptor(id).goal).toEqual(goal);
		await expect(f.goalEngine.goal(id, { op: "get" })).rejects.toThrow("Goal plugin is disabled");
	});
	it("leaves ordinary sessions at one successful run", async () => {
		const f = await fixture([fauxAssistantMessage("ordinary response")]);
		await f.teams.prompt(f.session.sessionId, { text: "ordinary request", mode: "prompt" });
		await idle(f.registry, f.session.sessionId);
		expect(f.faux.state.callCount).toBe(1);
		expect(f.registry.get(f.session.sessionId).goal).toBeUndefined();
	});

	it("keeps a single ephemeral runtime snapshot at the request tail with a stable prefix and persists completion for reload", async () => {
		const requests: string[][] = [];
		const f = await fixture([
			(context) => {
				requests.push(context.messages.map((message) => JSON.stringify(message)));
				return progress(1);
			},
			(context) => {
				requests.push(context.messages.map((message) => JSON.stringify(message)));
				return complete();
			},
			(context) => {
				requests.push(context.messages.map((message) => JSON.stringify(message)));
				return fauxAssistantMessage("Verified");
			},
		]);
		await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Cache-stable work" });
		await idle(f.registry, f.session.sessionId);
		expect(requests).toHaveLength(3);
		expect(requests[1].slice(0, requests[0].length - 1)).toEqual(requests[0].slice(0, -1));
		expect(requests[0].filter((message) => message.includes("Goal mode: "))).toHaveLength(1);
		expect(requests[1].filter((message) => message.includes("Goal mode: "))).toHaveLength(1);
		const snapshots = requests[2].filter((message) => message.includes("Goal mode: "));
		expect(snapshots).toHaveLength(1);
		expect(snapshots.at(-1)).toContain('\\"status\\":\\"complete\\"');
		expect(f.registry.get(f.session.sessionId).goal?.status).toBe("complete");
		expect(f.registry.get(f.session.sessionId).usage?.reduce((sum, row) => sum + row.responses, 0)).toBe(3);
		const restored = new SessionRegistry({ agentDir: f.root, workspaceFiles: new WorkspaceFiles() });
		await restored.initialize();
		expect(restored.get(f.session.sessionId).usage).toEqual(f.registry.get(f.session.sessionId).usage);
		await restored.close();
	});

	it("performs two autonomous rounds and ends only through the production goal tool", async () => {
		const requests: string[] = [];
		const f = await fixture([
			(context) => {
				requests.push(JSON.stringify(context.messages));
				expect(getCurrentSystemPrompt(context.messages)).toContain("Preserve this custom SYSTEM instruction.");
				return fauxAssistantMessage("The objective is complete (prose is not authority)");
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return progress(1);
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("First autonomous round made progress");
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return complete();
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("Final wrap-up");
			},
		]);
		const goal = await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Verify the objective" });
		await expect.poll(() => f.registry.get(f.session.sessionId).goal?.status, { timeout: 10000 }).toBe("complete");
		await idle(f.registry, f.session.sessionId);
		const snapshot = f.registry.get(f.session.sessionId);
		expect(f.registry.state.runs).toHaveLength(3);
		expect(f.faux.state.callCount).toBe(5);
		expect(snapshot.goal).toMatchObject({ id: goal?.id, reason: "Objective verified", status: "complete" });
		expect(snapshot.toolCalls.find((tool) => tool.name === "goal")).toMatchObject({
			status: "success",
			input: { op: "complete", reason: "Objective verified" },
		});
		expect(
			requests.every((request) => request.includes("Goal mode: ") && request.includes(goal?.id ?? "missing")),
		).toBe(true);
		expect(requests.at(-1)).toContain('\\"status\\":\\"complete\\"');
		expect(snapshot.messages.filter((message) => message.role === "user")).toHaveLength(1);
		expect(snapshot.messages.some((message) => JSON.stringify(message).includes("harness-goal-continuation"))).toBe(
			false,
		);
		const restored = new SessionRegistry({ agentDir: f.root, workspaceFiles: new WorkspaceFiles() });
		await restored.initialize();
		expect(restored.get(f.session.sessionId).goal).toEqual(snapshot.goal);
		expect(
			restored
				.get(f.session.sessionId)
				.messages.some((message) => JSON.stringify(message).includes("harness-goal-continuation")),
		).toBe(false);
		await restored.close();
	});

	it("pauses goals after an autonomous round without tool progress", async () => {
		const f = await fixture([fauxAssistantMessage("First prose"), fauxAssistantMessage("More prose")]);
		await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Keep working" });
		await expect.poll(() => f.registry.get(f.session.sessionId).goal?.status).toBe("paused");
		await idle(f.registry, f.session.sessionId);
		expect(f.registry.get(f.session.sessionId).goal?.reason).toContain("no tool progress");
		expect(f.faux.state.callCount).toBe(2);
		expect(f.registry.state.runs).toHaveLength(2);
	});

	it("pauses identical autonomous tool-call/result rounds", async () => {
		const f = await fixture([
			fauxAssistantMessage("Start"),
			progress(1),
			fauxAssistantMessage("Round one"),
			progress(1),
			fauxAssistantMessage("Round two"),
		]);
		await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Avoid repeating work" });
		await expect.poll(() => f.registry.get(f.session.sessionId).goal?.status).toBe("paused");
		await idle(f.registry, f.session.sessionId);
		expect(f.registry.get(f.session.sessionId).goal?.reason).toContain("repeated");
		expect(f.faux.state.callCount).toBe(5);
	});

	it("continues across provider output and reasoning until explicitly completed without Goal usage accounting", async () => {
		const requests: string[] = [];
		const f = await fixture([
			fauxAssistantMessage([fauxThinking("reasoning tokens"), { type: "text", text: "output tokens" }]),
			progress(1),
			fauxAssistantMessage("Continue pursuing the objective"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return complete();
			},
			fauxAssistantMessage("Wrap-up"),
		]);
		await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Continue working" });
		await expect.poll(() => f.registry.get(f.session.sessionId).goal?.status).toBe("complete");
		await idle(f.registry, f.session.sessionId);
		const goal = f.registry.get(f.session.sessionId).goal;
		expect(goal).not.toHaveProperty("tokensUsed");
		expect(goal).not.toHaveProperty("tokenBudget");
		expect(f.faux.state.callCount).toBe(5);
		expect(f.registry.state.runs).toHaveLength(3);
		expect(requests[0]).not.toContain("budget-limited");
		expect(requests[0]).not.toContain("tokenBudget");
		expect(requests[0]).not.toContain("tokensUsed");
	});

	it.each(["error", "aborted", "length"] as const)(
		"pauses on terminal non-retryable model %s without retrying",
		async (stopReason) => {
			const f = await fixture([
				fauxAssistantMessage("interrupted", {
					stopReason,
					errorMessage: stopReason === "error" ? "invalid_api_key" : undefined,
				}),
			]);
			await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Do not retry terminal failures" });
			await expect.poll(() => f.registry.get(f.session.sessionId).goal?.status).toBe("paused");
			await idle(f.registry, f.session.sessionId);
			expect(f.faux.state.callCount).toBe(1);
		},
	);

	it("retries transient overloaded_error during an active goal without pausing", async () => {
		const f = await fixture([
			fauxAssistantMessage("transient failure", { stopReason: "error", errorMessage: "overloaded_error" }),
			complete(),
			fauxAssistantMessage("Recovered and completed"),
		]);
		await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Recover from transient error" });
		await expect.poll(() => f.registry.get(f.session.sessionId).goal?.status, { timeout: 15000 }).toBe("complete");
		await idle(f.registry, f.session.sessionId);
		expect(f.faux.state.callCount).toBe(3);
	});

	it("blocks with a tool reason and resumes only by user command", async () => {
		const f = await fixture([
			fauxAssistantMessage(fauxToolCall("goal", { op: "block", reason: "Need repository access" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Please grant access"),
		]);
		await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Read repository" });
		await idle(f.registry, f.session.sessionId);
		expect(f.registry.get(f.session.sessionId).goal).toMatchObject({
			status: "blocked",
			reason: "Need repository access",
		});
		f.faux.setResponses([complete(), fauxAssistantMessage("Rejected completion outside active mode")]);
		await f.teams.prompt(f.session.sessionId, { text: "Try to complete without resuming", mode: "prompt" });
		await idle(f.registry, f.session.sessionId);
		expect(f.registry.get(f.session.sessionId).toolCalls.findLast((tool) => tool.name === "goal")).toMatchObject({
			status: "error",
		});
		expect(f.registry.get(f.session.sessionId).goal?.status).toBe("blocked");
		f.faux.setResponses([complete(), fauxAssistantMessage("Access granted")]);
		await f.goalEngine.goal(f.session.sessionId, { op: "resume" });
		await expect.poll(() => f.registry.get(f.session.sessionId).goal?.status).toBe("complete");
		await idle(f.registry, f.session.sessionId);
	});

	it("retains limit-one team permits and sourced child results before finishing the goal", async () => {
		const requests: string[] = [];
		const f = await fixture(
			[
				progress(1, true),
				progress(2, true),
				fauxAssistantMessage("First child result"),
				progress(3, true),
				fauxAssistantMessage("Second child result"),
				(context) => {
					requests.push(JSON.stringify(context.messages));
					return complete();
				},
				fauxAssistantMessage("Integrated both child results"),
			],
			1,
		);
		await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Integrate child results" });
		await expect.poll(() => f.started.has(1)).toBe(true);
		const children = (
			await f.teams.spawn(f.session.sessionId, [
				{ name: "first", task: "First child", tools: ["progress"] },
				{ name: "second", task: "Second child", tools: ["progress"] },
			])
		).agents;
		expect(children.map((child) => child.status)).toEqual(["queued", "queued"]);
		const waiting = f.teams.wait(
			f.session.sessionId,
			children.map((child) => child.agentId),
			10000,
		);
		await expect.poll(() => f.started.has(2)).toBe(true);
		expect(f.registry.get(f.session.sessionId).currentRun?.status).toBe("waiting");
		f.held.get(2)?.release();
		await expect.poll(() => f.started.has(3)).toBe(true);
		f.held.get(3)?.release();
		expect((await waiting).runs.map((run) => run.status)).toEqual(["completed", "completed"]);
		expect(f.registry.get(f.session.sessionId).currentRun?.status).toBe("running");
		f.held.get(1)?.release();
		await expect.poll(() => f.registry.get(f.session.sessionId).goal?.status).toBe("complete");
		await idle(f.registry, f.session.sessionId);
		expect(requests[0]).toContain("First child result");
		expect(requests[0]).toContain("Second child result");
		expect(f.registry.get(f.session.sessionId).messages.filter((message) => message.contextInjection)).toHaveLength(
			2,
		);
		expect(f.registry.get(f.session.sessionId).messages.filter((message) => message.role === "user")).toHaveLength(1);
		expect(f.registry.state.runs).toHaveLength(3);
	});

	it("durably pauses before cancelling the root subtree and can drop then create a distinct goal", async () => {
		const f = await fixture([progress(1, true), progress(2, true)]);
		await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Long running goal" });
		await expect.poll(() => f.started.has(1)).toBe(true);
		const child = (
			await f.teams.spawn(f.session.sessionId, [{ name: "child", task: "child task", tools: ["progress"] }])
		).agents[0];
		await expect.poll(() => f.started.has(2)).toBe(true);
		await f.teams.stop(f.session.sessionId);
		expect(f.registry.get(f.session.sessionId).goal?.status).toBe("paused");
		expect(f.abortGoals).toEqual(["paused", "paused"]);
		expect(f.registry.get(child.sessionId).latestRun?.status).toBe("cancelled");
		expect(f.registry.get(f.session.sessionId).pendingInput).toHaveLength(0);
		expect(f.registry.state.runs).toHaveLength(2);
		const oldId = f.registry.get(f.session.sessionId).goal?.id;
		await f.goalEngine.goal(f.session.sessionId, { op: "drop" });
		expect(f.registry.get(f.session.sessionId).goal?.status).toBe("dropped");
		f.faux.setResponses([complete(), fauxAssistantMessage("done")]);
		const next = await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "New goal" });
		expect(next?.id).not.toBe(oldId);
		await expect.poll(() => f.registry.get(f.session.sessionId).goal?.status).toBe("complete");
		await idle(f.registry, f.session.sessionId);
	});

	it("keeps user follow-up inputs ahead of autonomous continuation", async () => {
		const userRequests: string[] = [];
		const f = await fixture([
			progress(1, true),
			fauxAssistantMessage("Original turn"),
			(context) => {
				userRequests.push(JSON.stringify(context.messages));
				return complete();
			},
			fauxAssistantMessage("User follow-up handled"),
		]);
		await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Follow user guidance" });
		await expect.poll(() => f.started.has(1)).toBe(true);
		await f.teams.prompt(f.session.sessionId, { text: "Prioritize my correction", mode: "followUp" });
		f.held.get(1)?.release();
		await expect.poll(() => f.registry.get(f.session.sessionId).goal?.status).toBe("complete");
		await idle(f.registry, f.session.sessionId);
		expect(userRequests[0]).toContain("Prioritize my correction");
		expect(f.registry.state.runs).toHaveLength(1);
		expect(f.registry.get(f.session.sessionId).pendingInput).toHaveLength(0);
	});

	it("rejects illegal transitions, child goals, busy starts, and missing model/auth before activating", async () => {
		const f = await fixture([progress(1, true)]);
		await expect(f.goalEngine.goal(f.session.sessionId, { op: "resume" })).rejects.toMatchObject({ statusCode: 409 });
		await expect(f.goalEngine.goal(f.session.sessionId, { op: "pause" })).rejects.toMatchObject({ statusCode: 409 });
		await expect(f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "  " })).rejects.toMatchObject({
			statusCode: 400,
		});
		const missing = await f.registry.create({ workspaceId: f.workspace.id });
		await expect(f.goalEngine.goal(missing.sessionId, { op: "create", objective: "No model" })).rejects.toMatchObject(
			{
				statusCode: 400,
			},
		);
		expect(f.registry.get(missing.sessionId).goal).toBeUndefined();
		const unavailable = fauxProvider({ provider: "goal-faux-no-auth" });
		f.modelRuntime.registerNativeProvider({
			...unavailable.provider,
			auth: { apiKey: { name: "Unavailable test credential", resolve: async () => undefined } },
		});
		const noAuth = await f.registry.create({
			workspaceId: f.workspace.id,
			model: { provider: unavailable.getModel().provider, id: unavailable.getModel().id },
		});
		await expect(f.goalEngine.goal(noAuth.sessionId, { op: "create", objective: "No auth" })).rejects.toMatchObject({
			statusCode: 400,
		});
		expect(f.registry.get(noAuth.sessionId).goal).toBeUndefined();
		await f.teams.prompt(f.session.sessionId, { text: "ordinary active run", mode: "prompt" });
		await expect.poll(() => f.started.has(1)).toBe(true);
		await expect(f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "busy" })).rejects.toMatchObject({
			statusCode: 409,
		});
		const child = (await f.teams.spawn(f.session.sessionId, [{ name: "queued child", task: "work" }])).agents[0];
		await expect(f.goalEngine.goal(child.sessionId, { op: "create", objective: "child" })).rejects.toMatchObject({
			statusCode: 409,
		});
		await f.teams.stop(f.session.sessionId);
	});

	it("restores active goals paused without constructing an adapter or paying for automatic replay", async () => {
		const f = await fixture([progress(1, true)]);
		await f.goalEngine.goal(f.session.sessionId, { op: "create", objective: "Restart safely" });
		await expect.poll(() => f.started.has(1)).toBe(true);
		await f.registry.persist();
		const restored = new SessionRegistry({
			agentDir: f.root,
			workspaceFiles: new WorkspaceFiles(),
			modelRuntime: f.modelRuntime,
		});
		await restored.initialize();
		const restoredTeams = new TeamManager(restored);
		await restoredTeams.initialize();
		expect(restored.get(f.session.sessionId).goal).toMatchObject({
			status: "paused",
			objective: "Restart safely",
		});
		expect(restored.get(f.session.sessionId).latestRun?.status).toBe("interrupted");
		expect(f.faux.state.callCount).toBe(1);
		await restoredTeams.close();
		await restored.close();
	});

	it.each(["active", "paused", "blocked", "budget-limited"])(
		"discards obsolete persisted limits and usage from %s goals and resumes without arguments",
		async (status) => {
			const f = await fixture();
			const statePath = join(f.root, "web-harness", "state.json");
			const state = JSON.parse(await readFile(statePath, "utf8"));
			state.sessions[0].tools = ["goal"];
			state.sessions[0].goal = {
				id: "saved-goal",
				objective: "Finish saved work",
				status,
				tokenBudget: 1,
				tokensUsed: 100000,
				createdAt: "saved",
				updatedAt: "saved",
			};
			await writeFile(statePath, JSON.stringify(state));
			const restored = new SessionRegistry({
				agentDir: f.root,
				workspaceFiles: new WorkspaceFiles(),
				modelRuntime: f.modelRuntime,
				customTools: (descriptor) =>
					[restoredGoalEngine.createGoalTool(descriptor.sessionId)] as unknown as ToolDefinition[],
			});
			const restoredTeams = new TeamManager(restored);
			const restoredGoalEngine = new GoalEngine(restoredTeams);
			await restored.initialize();
			await restoredTeams.initialize();
			const goal = restored.get(f.session.sessionId).goal;
			expect(goal).toMatchObject({
				id: "saved-goal",
				status: status === "blocked" ? "blocked" : "paused",
			});
			expect(goal).not.toHaveProperty("tokenBudget");
			expect(goal).not.toHaveProperty("tokensUsed");
			const saved = JSON.parse(await readFile(statePath, "utf8")).sessions[0].goal;
			expect(saved).toEqual(goal);
			f.faux.setResponses([complete(), fauxAssistantMessage("Saved work completed")]);
			await restoredGoalEngine.goal(f.session.sessionId, { op: "resume" });
			await expect.poll(() => restored.get(f.session.sessionId).goal?.status).toBe("complete");
			await idle(restored, f.session.sessionId);
			expect(f.faux.state.callCount).toBe(2);
			restoredGoalEngine.dispose();
			await restoredTeams.close();
			await restored.close();
		},
	);

	it("rejects corrupt persisted goal state without overwriting it", async () => {
		const f = await fixture();
		const statePath = join(f.root, "web-harness", "state.json");
		const state = JSON.parse(await readFile(statePath, "utf8"));
		state.sessions[0].goal = {
			id: "bad",
			objective: "bad",
			status: "invalid",
			createdAt: "now",
			updatedAt: "now",
		};
		const bytes = JSON.stringify(state);
		await writeFile(statePath, bytes);
		const restored = new SessionRegistry({ agentDir: f.root, workspaceFiles: new WorkspaceFiles() });
		await expect(restored.initialize()).rejects.toThrow("Invalid session goal state");
		expect(await readFile(statePath, "utf8")).toBe(bytes);
	});

	it("validates authenticated HTTP goal commands and returns Goal or null", async () => {
		const f = await fixture([progress(1, true)]);
		const goal = await loadServerProfile(
			f.root,
			new Map([["goal", defineBuiltinPlugin({ id: "goal", load: () => goalPlugin() })]]),
			{
				initialServices(services) {
					services.provide(CORE_SERVICES.teams, f.teams);
				},
			},
		);
		const host = createHttpHost({
			port: 0,
			handleApi: async (request, response, url) => {
				try {
					return await goal.handleApi(request, response, url, url.pathname.split("/").filter(Boolean));
				} catch (error) {
					if (error instanceof HarnessError) throw new HttpError(error.statusCode, error.message);
					throw error;
				}
			},
		});
		const launch = await host.listen();
		cleanups.push(() => host.close());
		const auth = await fetch(launch.launchUrl, { redirect: "manual" });
		const cookie = auth.headers.get("set-cookie")?.split(";")[0] ?? "";
		const url = `${launch.origin}/api/sessions/${f.session.sessionId}/goal`;
		expect(await (await fetch(url, { headers: { cookie } })).json()).toBeNull();
		const post = (body: unknown) =>
			fetch(url, {
				method: "POST",
				headers: { cookie, origin: launch.origin, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		expect((await post({ op: "create", objective: "HTTP work", tokenBudget: 1000 })).status).toBe(400);
		expect((await post({ op: "resume", tokenBudget: 1000 })).status).toBe(400);
		expect((await post({ op: "create", objective: "HTTP work", tokensUsed: 0 })).status).toBe(400);
		const created = await post({ op: "create", objective: "HTTP work" });
		expect(created.status).toBe(200);
		expect(await created.json()).toMatchObject({ status: "active", objective: "HTTP work" });
		await expect.poll(() => f.started.has(1)).toBe(true);
		expect((await post({ op: "resume" })).status).toBe(409);
		expect(await (await post({ op: "pause" })).json()).toMatchObject({ status: "paused" });
		expect(await (await post({ op: "drop" })).json()).toMatchObject({ status: "dropped" });
	});
});
