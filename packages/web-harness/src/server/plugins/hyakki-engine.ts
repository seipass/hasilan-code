import { randomBytes } from "node:crypto";
import { type Static, Type } from "typebox";
import {
	findOwnedPathConflicts,
	normalizeOwnedPath,
	pathWithinOwned,
	SWARM_OBJECTIVE_MAX_LENGTH,
	type Swarm,
	type SwarmBoardNote,
	type SwarmCheck,
	type SwarmCheckScope,
	type SwarmEvent,
	type SwarmEventKind,
	type SwarmNoteKind,
	type SwarmReview,
	type SwarmReviewVerdict,
	type SwarmStart,
	type SwarmStatus,
	type SwarmTask,
	type SwarmTaskStatus,
	type WorkspaceSwarmStart,
} from "../../shared/swarm.ts";
import { captureWorktreeTreeWithScratchIndex } from "../checkpoint-capture-index.ts";
import { evaluateProjectPolicy, loadProjectPolicy } from "../project-policy.ts";
import { HarnessError, type SessionRegistry } from "../session-registry.ts";
import { runSwarmVerification } from "../swarm-verify.ts";
import {
	type AdmissionResult,
	type AgentRecord,
	isTerminalRunStatus,
	MANAGER_RESPONSIBILITY,
	type TeamActivityEvent,
	type TeamManager,
	type TeamToolExtension,
} from "../team-manager.ts";

const swarmTaskStatusSchema = Type.Union([
	Type.Literal("todo"),
	Type.Literal("in_progress"),
	Type.Literal("in_review"),
	Type.Literal("done"),
	Type.Literal("blocked"),
	Type.Literal("cancelled"),
]);

const swarmNoteKindSchema = Type.Union([
	Type.Literal("decision"),
	Type.Literal("finding"),
	Type.Literal("contract"),
	Type.Literal("blocker"),
	Type.Literal("handoff"),
]);

const swarmTaskPlanSchema = Type.Object({
	id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
	title: Type.String({ minLength: 1, maxLength: 240 }),
	description: Type.Optional(Type.String({ maxLength: 8192 })),
	dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 32 })),
	ownedPaths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 64 })),
	acceptanceCriteria: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 32 })),
	needsReview: Type.Optional(Type.Boolean()),
});

const swarmCheckPlanSchema = Type.Object({
	id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
	name: Type.String({ minLength: 1, maxLength: 160 }),
	command: Type.String({ minLength: 1, maxLength: 4096 }),
	watchPaths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 64 })),
});

const hyakkiToolSchemas = [
	Type.Object(
		{
			action: Type.Literal("swarm"),
			op: Type.Union([Type.Literal("complete"), Type.Literal("block")]),
			reason: Type.String({ minLength: 1, maxLength: 16384 }),
		},
		{ additionalProperties: false },
	),
	Type.Object({ action: Type.Literal("board"), op: Type.Literal("read") }, { additionalProperties: false }),
	Type.Object(
		{
			action: Type.Literal("board"),
			op: Type.Literal("plan"),
			tasks: Type.Optional(Type.Array(swarmTaskPlanSchema, { maxItems: 64 })),
			checks: Type.Optional(Type.Array(swarmCheckPlanSchema, { maxItems: 32 })),
			replace: Type.Optional(Type.Boolean()),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Literal("board"),
			op: Type.Literal("task"),
			taskId: Type.String({ minLength: 1, maxLength: 64 }),
			status: Type.Optional(swarmTaskStatusSchema),
			ownerAgentId: Type.Optional(Type.String({ minLength: 1 })),
			ownedPaths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 64 })),
			resultSummary: Type.Optional(Type.String({ maxLength: 4096 })),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Literal("board"),
			op: Type.Literal("post"),
			kind: swarmNoteKindSchema,
			title: Type.String({ minLength: 1, maxLength: 200 }),
			body: Type.String({ minLength: 1, maxLength: 8192 }),
			paths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 32 })),
			taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Literal("board"),
			op: Type.Literal("review"),
			taskId: Type.String({ minLength: 1, maxLength: 64 }),
			verdict: Type.Union([Type.Literal("approved"), Type.Literal("changes_requested")]),
			summary: Type.String({ minLength: 1, maxLength: 4096 }),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Literal("board"),
			op: Type.Literal("verify"),
			checkId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
			checkIds: Type.Optional(
				Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { minItems: 1, maxItems: 32 }),
			),
			all: Type.Optional(Type.Boolean()),
			force: Type.Optional(Type.Boolean()),
			name: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
			command: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
			timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 300000 })),
		},
		{ additionalProperties: false },
	),
] as const;

const hyakkiActionUnion = Type.Union([...hyakkiToolSchemas]);
type HyakkiToolParams = Static<typeof hyakkiActionUnion>;

const VERIFY_PARALLEL_CONCURRENCY = 4;
const MAX_INSPECTION_ONLY_STREAK = 3;

function summarizeToolOutcome(result: unknown): unknown {
	if (result === null || result === undefined) return undefined;
	if (typeof result !== "object") return typeof result === "string" ? result.slice(0, 512) : result;
	const rec = result as Record<string, unknown>;
	const details =
		typeof rec.details === "object" && rec.details !== null ? (rec.details as Record<string, unknown>) : rec;
	const summary: Record<string, unknown> = {};
	if ("status" in details) summary.status = details.status;
	if ("exitCode" in details) summary.exitCode = details.exitCode;
	if ("error" in details) summary.error = details.error;
	if (typeof details.check === "object" && details.check !== null && !Array.isArray(details.check)) {
		const check = details.check as Record<string, unknown>;
		summary.checkStatus = check.status;
		summary.checkExitCode = check.exitCode;
	}
	if (Array.isArray(details.checks)) {
		summary.checks = details.checks.map((entry) => {
			if (typeof entry !== "object" || entry === null) return entry;
			const c = entry as Record<string, unknown>;
			return { id: c.id, status: c.status, exitCode: c.exitCode };
		});
	}
	return Object.keys(summary).length > 0 ? summary : details;
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index]!);
		}
	});
	await Promise.all(workers);
	return results;
}

async function captureWorkspaceTreeHash(cwd: string, scope: string): Promise<string | undefined> {
	try {
		return (await captureWorktreeTreeWithScratchIndex(cwd, scope)).tree;
	} catch {
		// Non-Git workspaces skip tree-hash caching and checks.
		return undefined;
	}
}

/**
 * Hyakki-Yako (Swarm) orchestration & shared board engine owned by the `hyakki` plugin.
 * Hooks into TeamManager via TeamLifecycleExtension + TeamToolExtension and cleanly detaches on disposal.
 */
export class HyakkiEngine {
	private readonly teams: TeamManager;
	private readonly registry: SessionRegistry;
	private readonly timers = new Map<string, NodeJS.Timeout>();
	private readonly fingerprints = new Map<string, string>();
	private readonly inspectionStreaks = new Map<string, number>();
	private readonly runSwarmIds = new Map<string, string>();
	private readonly unregister: () => void;

	constructor(teams: TeamManager) {
		this.teams = teams;
		this.registry = teams.registry;
		const toolExtension: TeamToolExtension = {
			id: "hyakki",
			isEnabled: () => this.registry.swarmEnabled,
			descriptionSuffix:
				" In Hyakki-Yako, use action=board (plan, read, task, post, review, verify) to manage shared tasks with ownedPaths conflict guards, blackboard notes, independent reviews, and real command verification. Complete requires settled worktrees, completed/reviewed board tasks, and passing verification checks.",
			promptSnippetSuffix:
				" Use action=board in Hyakki-Yako to plan tasks with non-overlapping ownedPaths, post shared notes/contracts, record independent reviews, and execute verification checks.",
			promptGuidelines: [
				"In Hyakki-Yako, use action=board op=plan to declare tasks (with ownedPaths, dependsOn, acceptanceCriteria, needsReview) and verification checks, op=task to assign/update progress, op=post to share decisions/contracts/findings, op=review for independent non-author sign-off, and op=verify to execute real verification commands.",
			],
			schemas: hyakkiToolSchemas,
			actions: ["board", "swarm"],
			execute: (sessionId, params, signal) => this.executeToolAction(sessionId, params as HyakkiToolParams, signal),
		};

		this.unregister = teams.registerExtension({
			id: "hyakki",
			teamToolExtension: toolExtension,
			onInitializeWithinMutation: () => {
				// Adopt the latest historical objective without deleting other conversations.
				const adopted = new Set(
					this.registry.state.teams.filter((team) => team.scope === "workspace").map((team) => team.workspaceId),
				);
				for (const session of this.registry.state.sessions
					.filter((entry) => this.registry.runtimeSwarm(entry))
					.sort((a, b) => b.swarm!.createdAt.localeCompare(a.swarm!.createdAt))) {
					if (adopted.has(session.workspaceId)) continue;
					const agent = this.teams.agentForSession(session.sessionId);
					this.registry.state.teams.find((team) => team.teamId === agent.teamId)!.scope = "workspace";
					adopted.add(session.workspaceId);
				}
				// Reconcile orphaned in_progress tasks after crash/restart by recording a structured blocker note.
				for (const session of this.registry.state.sessions) {
					const swarm = session.swarm;
					if (!swarm) continue;
					const orphaned = (swarm.tasks ?? []).filter((task) => {
						if (task.status !== "in_progress") return false;
						if (!task.ownerAgentId) return true;
						const owner = this.registry.state.agents.find((agent) => agent.agentId === task.ownerAgentId);
						return !owner || !this.teams.currentRun(owner);
					});
					if (orphaned.length === 0) continue;
					const rootAgent = this.registry.state.agents.find((agent) => agent.sessionId === session.sessionId);
					const dirtyWorktrees = this.registry.state.sessions
						.filter((entry) => entry.parentSessionId === session.sessionId && entry.worktree?.status === "active")
						.map((entry) => {
							const child = this.registry.state.agents.find((agent) => agent.sessionId === entry.sessionId);
							return child ? `${child.name} (${child.agentId})` : entry.sessionId;
						});
					const now = new Date().toISOString();
					const taskLines = orphaned.map(
						(task) => `- ${task.id}: ${task.title}${task.ownerName ? ` [${task.ownerName}]` : ""}`,
					);
					const bodyParts = [
						"再起動時に実行中だったタスクを検出しました。継続前に状態と差分を確認してください。",
						"",
						"中断タスク:",
						...taskLines,
					];
					if (dirtyWorktrees.length > 0) {
						bodyParts.push("", `アクティブな作業ツリー: ${dirtyWorktrees.join(", ")}`);
					}
					const note: SwarmBoardNote = {
						id: `n${(swarm.notes?.length ?? 0) + 1}-${randomBytes(3).toString("hex")}`,
						kind: "blocker",
						authorAgentId: rootAgent?.agentId ?? "system",
						authorName: rootAgent?.name ?? "System",
						title: "再起動復旧: 中断タスクの確認",
						body: bodyParts.join("\n"),
						createdAt: now,
					};
					swarm.notes ??= [];
					swarm.notes.push(note);
					if (swarm.notes.length > 100) swarm.notes.splice(0, swarm.notes.length - 100);
					if (swarm.status === "active") {
						swarm.status = "paused";
						swarm.reason = "Restart recovery detected interrupted in_progress tasks";
					}
					swarm.updatedAt = now;
					this.recordSwarmEvent(
						swarm,
						"note",
						`再起動復旧: 中断タスク ${orphaned.map((task) => task.id).join(", ")} の確認ノートを記録`,
						rootAgent,
					);
				}
			},
			isRunObjectiveActive: (run) => {
				if (!this.registry.swarmEnabled || !run.swarmId) return true;
				const agent = this.teams.agentById(run.agentId);
				const team = this.registry.state.teams.find((entry) => entry.teamId === agent.teamId)!;
				const objective = this.registry.runtimeSwarm(
					this.registry.descriptor(this.teams.agentById(team.rootAgentId).sessionId),
				);
				return objective?.id === run.swarmId && objective.status === "active";
			},
			shouldHoldDelivery: (parent) => {
				const swarm = this.registry.runtimeSwarm(this.registry.descriptor(parent.sessionId));
				if (!swarm) return undefined;
				return swarm.status === "active" ? "allow" : "hold";
			},
			onRunCreated: (agent, run) => {
				const team = this.registry.state.teams.find((entry) => entry.teamId === agent.teamId);
				const objective =
					team?.scope === "workspace"
						? this.registry.runtimeSwarm(
								this.registry.descriptor(this.teams.agentById(team.rootAgentId).sessionId),
							)
						: undefined;
				if (objective?.status === "active") run.swarmId = objective.id;
				const swarm = this.registry.runtimeSwarm(this.registry.descriptor(agent.sessionId));
				if (swarm?.status === "active") this.runSwarmIds.set(run.runId, swarm.id);
			},
			onAssistantMessageEnd: (sessionId, _agent, run, message) => {
				const swarm = this.registry.runtimeSwarm(this.registry.descriptor(sessionId));
				if (swarm?.status !== "active" || this.runSwarmIds.get(run.runId) !== swarm.id) return false;
				if (!["error", "aborted", "length"].includes(message.stopReason)) return false;
				// Let agent-session finish bounded auto-retries on transient 429/5xx/overloaded errors.
				// Retry exhaustion still pauses the swarm in onRunSettling.
				if (message.stopReason === "error" && message.isRetryable) return false;
				this.updateSwarm(
					sessionId,
					"paused",
					message.errorMessage ??
						(message.stopReason === "length"
							? "Model output limit reached; start Hyakki-Yako explicitly to continue"
							: "Model request failed or was aborted"),
				);
				return true;
			},
			onRunSettling: ({ agent, run, status, error, stranded }) => {
				const swarm = this.registry.runtimeSwarm(this.registry.descriptor(agent.sessionId));
				if (swarm?.status !== "active" || this.runSwarmIds.get(run.runId) !== swarm.id) return;
				if (status !== "completed") {
					this.updateSwarm(agent.sessionId, "paused", error ?? "Run was aborted or did not complete");
					return;
				}
				if (
					stranded.length > 0 ||
					this.registry.state.agents.some(
						(child) => this.teams.isAncestor(agent.agentId, child) && this.teams.currentRun(child),
					)
				)
					return;
				const runTools = this.registry.toolCallsForRun(agent.sessionId, run.runId);
				const progressCalls: (typeof runTools)[number][] = [];
				let inspectionCalls = 0;
				for (const tool of runTools) {
					if (tool.status !== "success") continue;
					if (tool.name !== "team") {
						progressCalls.push(tool);
						continue;
					}
					const input = tool.input;
					if (
						input === null ||
						typeof input !== "object" ||
						!("action" in input) ||
						typeof input.action !== "string"
					) {
						continue;
					}
					if (["spawn", "workflow", "send", "profiles", "work", "handoff", "describe"].includes(input.action)) {
						progressCalls.push(tool);
					} else if (
						input.action === "board" &&
						"op" in input &&
						typeof input.op === "string" &&
						["plan", "task", "post", "review", "verify"].includes(input.op)
					) {
						progressCalls.push(tool);
					} else if (
						input.action === "result" ||
						input.action === "list" ||
						input.action === "wait" ||
						(input.action === "board" && "op" in input && input.op === "read")
					) {
						inspectionCalls++;
					}
				}
				if (progressCalls.length === 0) {
					if (inspectionCalls > 0) {
						const streak = (this.inspectionStreaks.get(swarm.id) ?? 0) + 1;
						this.inspectionStreaks.set(swarm.id, streak);
						if (streak <= MAX_INSPECTION_ONLY_STREAK) return;
					}
					this.updateSwarm(
						agent.sessionId,
						"paused",
						"Orchestration made no tool progress; start Hyakki-Yako explicitly to continue",
					);
					return;
				}
				this.inspectionStreaks.delete(swarm.id);
				const rootIndex = this.registry.state.runs.indexOf(run);
				const delegatedResults = this.registry.state.runs
					.filter(
						(childRun, index) =>
							index > rootIndex &&
							isTerminalRunStatus(childRun.status) &&
							this.teams.isAncestor(agent.agentId, this.teams.agentById(childRun.agentId)),
					)
					.map(({ task, status: childStatus, result: childResult, error: childError }) => ({
						task,
						status: childStatus,
						result: childResult,
						error: childError,
					}));
				// Ignore generated run/session IDs, but include real tool outcome summaries so re-running verify after a fix changes the fingerprint.
				const fingerprint = JSON.stringify({
					calls: progressCalls.map(({ name, input, status: toolStatus, result: toolResult }) => ({
						name,
						input,
						status: toolStatus,
						outcome: summarizeToolOutcome(toolResult),
					})),
					delegatedResults,
				});
				if (this.fingerprints.get(swarm.id) === fingerprint) {
					this.updateSwarm(agent.sessionId, "paused", "Orchestration repeated the same tool calls and results");
				} else {
					this.fingerprints.set(swarm.id, fingerprint);
				}
			},
			onRunCleanedUp: (runId) => {
				this.runSwarmIds.delete(runId);
			},
			onRunSettled: (agent, _run, status) => {
				if (status === "completed") this.scheduleSwarm(agent);
			},
			onStopSubtree: (sessionId, _target, options) => {
				const swarm = this.registry.runtimeSwarm(this.registry.descriptor(sessionId));
				if (swarm?.status === "active") {
					this.updateSwarm(sessionId, "paused", options.reason ?? "Stopped by user");
					return true;
				}
				return Boolean(swarm);
			},
			onTeamActivity: (event) => this.handleTeamActivity(event),
			getAgentOwnedPaths: (agent) => this.getAgentOwnedPaths(agent),
			onClose: () => this.clearTimers(),
		});
	}

	dispose(): void {
		this.clearTimers();
		this.fingerprints.clear();
		this.inspectionStreaks.clear();
		this.runSwarmIds.clear();
		this.unregister();
	}

	/** Return the active (or latest open) task ownedPaths for an agent, used for diff/adopt out-of-scope checks. */
	getAgentOwnedPaths(agent: AgentRecord): readonly string[] | undefined {
		const active = this.workspaceSwarm(agent);
		if (!active) return undefined;
		const ownedTasks = (active.swarm.tasks ?? []).filter(
			(task) => task.ownerAgentId === agent.agentId && task.ownedPaths?.length,
		);
		const inProgress = ownedTasks.find((task) => task.status === "in_progress");
		if (inProgress?.ownedPaths) return inProgress.ownedPaths;
		const latest = ownedTasks.filter((task) => task.status !== "cancelled").at(-1);
		return latest?.ownedPaths;
	}

	/** Return active in_progress task ownedPaths enforcement context for a worker session. */
	getWorkerOwnedPathsContext(sessionId: string):
		| {
				task: SwarmTask;
				ownedPaths: readonly string[];
				otherTasks: readonly SwarmTask[];
		  }
		| undefined {
		if (!this.registry.swarmEnabled) return undefined;
		const agent = this.registry.state.agents.find((entry) => entry.sessionId === sessionId);
		if (!agent || !agent.parentAgentId) return undefined;
		const active = this.workspaceSwarm(agent);
		if (!active || active.swarm.status !== "active" || agent.agentId === active.manager.agentId) return undefined;
		const tasks = active.swarm.tasks ?? [];
		const activeTask = tasks.find(
			(task) => task.ownerAgentId === agent.agentId && task.status === "in_progress" && task.ownedPaths?.length,
		);
		if (!activeTask?.ownedPaths?.length) return undefined;
		return {
			task: activeTask,
			ownedPaths: activeTask.ownedPaths,
			otherTasks: tasks.filter((task) => task.id !== activeTask.id && task.ownedPaths?.length),
		};
	}

	private clearTimers(): void {
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
	}

	private handleTeamActivity(event: TeamActivityEvent): AgentRecord | undefined {
		switch (event.kind) {
			case "worktree_synced": {
				const active = this.workspaceSwarm(event.caller ?? event.agent);
				if (active?.swarm.status !== "active") return undefined;
				this.recordSwarmEvent(
					active.swarm,
					"worktree",
					event.auto
						? `${event.agent.name} の作業ツリーを最新ワークスペースへ自動同期`
						: `${event.agent.name} の作業ツリーを最新へ同期`,
					event.caller ?? event.agent,
				);
				return event.auto ? undefined : active.manager;
			}
			case "worktree_discarded":
			case "worktree_restored": {
				if (!event.caller) return undefined;
				const active = this.workspaceSwarm(event.caller);
				if (active?.swarm.status !== "active") return undefined;
				this.recordSwarmEvent(
					active.swarm,
					"worktree",
					`${event.target.name} の変更を${event.kind === "worktree_discarded" ? "破棄" : "復元"}`,
					event.caller,
				);
				return active.manager;
			}
			case "worktree_adopted": {
				const active = this.workspaceSwarm(event.caller);
				if (active?.swarm.status !== "active") return undefined;
				if (event.changed) {
					const now = new Date().toISOString();
					for (const check of active.swarm.checks ?? []) {
						if (check.status !== "passed") continue;
						const affected =
							!check.watchPaths?.length ||
							!event.changedFiles?.length ||
							event.changedFiles.some((file) => pathWithinOwned(file, check.watchPaths!));
						if (!affected) continue;
						check.status = "pending";
						check.verifiedTreeHash = undefined;
						check.summary = "新たな変更を採用したため再検証が必要です";
						check.updatedAt = now;
					}
					this.recordSwarmEvent(
						active.swarm,
						"worktree",
						`${event.target.name} の変更をワークスペースへ採用`,
						event.caller,
					);
				}
				return active.manager;
			}
			case "agents_spawned": {
				const active = this.workspaceSwarm(event.parent);
				if (active?.swarm.status !== "active") return undefined;
				this.recordSwarmEvent(
					active.swarm,
					"task",
					`作業を割り当て: ${event.agents.map((agent) => agent.name).join(", ")}`,
					event.parent,
				);
				return undefined;
			}
			case "message_sent": {
				const active = this.workspaceSwarm(event.caller);
				if (active?.swarm.status !== "active") return undefined;
				const snippet = event.message.replace(/\s+/g, " ").trim().slice(0, 90);
				this.recordSwarmEvent(
					active.swarm,
					"message",
					`${event.caller.name} → ${event.recipient.name}: ${snippet}`,
					event.caller,
				);
				return undefined;
			}
			case "handoff": {
				const active = this.workspaceSwarm(event.caller);
				if (active?.swarm.status !== "active") return undefined;
				this.recordSwarmEvent(
					active.swarm,
					"handoff",
					`${event.caller.name} が ${event.target.name} へ引き継ぎ`,
					event.caller,
				);
				return undefined;
			}
		}
	}

	private workspaceSwarm(agent: AgentRecord): { manager: AgentRecord; swarm: Swarm } | undefined {
		if (!this.registry.swarmEnabled) return undefined;
		const team = this.registry.state.teams.find((entry) => entry.teamId === agent.teamId);
		if (!team) return undefined;
		const manager = this.teams.agentById(team.rootAgentId);
		const swarm = this.registry.runtimeSwarm(this.registry.descriptor(manager.sessionId));
		return swarm ? { manager, swarm } : undefined;
	}

	private recordSwarmEvent(
		swarm: Swarm,
		kind: SwarmEventKind,
		summary: string,
		actor?: AgentRecord,
		taskId?: string,
	): void {
		const trimmed = summary.trim().slice(0, 320);
		if (!trimmed) return;
		const now = new Date().toISOString();
		const event: SwarmEvent = {
			id: randomBytes(6).toString("hex"),
			kind,
			...(actor ? { actorAgentId: actor.agentId, actorName: actor.name } : {}),
			summary: trimmed,
			...(taskId ? { taskId } : {}),
			createdAt: now,
		};
		swarm.events ??= [];
		swarm.events.push(event);
		if (swarm.events.length > 120) swarm.events.splice(0, swarm.events.length - 120);
		swarm.updatedAt = now;
	}

	private assertSwarmTaskDag(tasks: readonly SwarmTask[]): void {
		const byId = new Map(tasks.map((task) => [task.id, task]));
		for (const task of tasks) {
			for (const dep of task.dependsOn ?? []) {
				if (dep === task.id) throw new HarnessError(`Task ${task.id} cannot depend on itself`, 400);
				if (!byId.has(dep)) throw new HarnessError(`Task ${task.id} depends on unknown task ${dep}`, 400);
			}
		}
		const state = new Map<string, 1 | 2>();
		const visit = (id: string) => {
			if (state.get(id) === 2) return;
			if (state.get(id) === 1) throw new HarnessError(`Dependency cycle detected involving task ${id}`, 400);
			state.set(id, 1);
			for (const dep of byId.get(id)?.dependsOn ?? []) visit(dep);
			state.set(id, 2);
		};
		for (const task of tasks) visit(task.id);
	}

	private updateSwarm(sessionId: string, status: SwarmStatus, reason?: string): void {
		const swarm = this.registry.runtimeSwarm(this.registry.descriptor(sessionId));
		if (!swarm) return;
		const previous = swarm.status;
		swarm.status = status;
		swarm.reason = reason;
		swarm.updatedAt = new Date().toISOString();
		if (status !== previous) {
			const kind: SwarmEventKind =
				status === "complete"
					? "completed"
					: status === "blocked"
						? "blocked"
						: status === "paused"
							? "paused"
							: "resumed";
			const label =
				status === "complete"
					? `完了: ${reason ?? ""}`
					: status === "blocked"
						? `判断待ち: ${reason ?? ""}`
						: status === "paused"
							? `一時停止${reason ? `: ${reason}` : ""}`
							: "スウォームを再開";
			this.recordSwarmEvent(swarm, kind, label.trim());
		}
		if (status !== "active") {
			clearTimeout(this.timers.get(sessionId));
			this.timers.delete(sessionId);
			this.fingerprints.delete(swarm.id);
			this.inspectionStreaks.delete(swarm.id);
		}
	}

	private scheduleSwarm(agent: AgentRecord): void {
		const swarm = this.registry.runtimeSwarm(this.registry.descriptor(agent.sessionId));
		if (
			swarm?.status !== "active" ||
			!this.teams.isAccepting ||
			this.teams.isFenced(agent.agentId) ||
			this.timers.has(agent.sessionId) ||
			this.registry.state.agents.some(
				(child) => this.teams.isAncestor(agent.agentId, child) && this.teams.currentRun(child),
			)
		)
			return;
		const swarmId = swarm.id;
		// As with Goal, user input and stop commands win before the next autonomous admission.
		this.timers.set(
			agent.sessionId,
			setTimeout(() => {
				this.timers.delete(agent.sessionId);
				void this.registry
					.mutate(async () => {
						const currentSwarm = this.registry.runtimeSwarm(this.registry.descriptor(agent.sessionId));
						if (
							!this.teams.isAccepting ||
							this.teams.isFenced(agent.agentId) ||
							currentSwarm?.id !== swarmId ||
							currentSwarm.status !== "active" ||
							this.teams.currentRun(agent) ||
							this.registry.state.agents.some(
								(child) => this.teams.isAncestor(agent.agentId, child) && this.teams.currentRun(child),
							)
						)
							return;
						const previous = this.teams.latestRun(agent);
						const run = this.teams.admitRunWithinMutation(
							agent,
							`Hyakki-Yako: ${currentSwarm.objective}`,
							"context",
						);
						for (const input of this.registry.state.pendingInput)
							if (input.runId === previous?.runId && input.status === "undelivered") {
								input.runId = run.runId;
								input.status = "pending";
								input.delivered = false;
							}
						await this.registry.persist();
						this.teams.enqueueAndPump(agent.teamId, run.runId);
						this.teams.notifyChanged(agent);
					})
					.catch((error: unknown) => {
						void this.registry.mutate(async () => {
							if (this.registry.runtimeSwarm(this.registry.descriptor(agent.sessionId))?.id !== swarmId) return;
							this.updateSwarm(
								agent.sessionId,
								"paused",
								error instanceof Error ? error.message : String(error),
							);
							await this.registry.persist();
							this.teams.notifyChanged(agent);
						});
					});
			}, 0),
		);
	}

	async startWorkspaceSwarm(
		workspaceId: string,
		input: WorkspaceSwarmStart,
	): Promise<AdmissionResult & { swarm: Swarm; sessionId: string }> {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		if (!input.objective.trim() || input.objective.trim().length > SWARM_OBJECTIVE_MAX_LENGTH)
			throw new HarnessError(`Swarm objective must contain 1..${SWARM_OBJECTIVE_MAX_LENGTH} characters`);
		const sessionId = await this.registry.mutate(async () => {
			this.registry.getWorkspaceRoot(workspaceId);
			const team = this.registry.state.teams.find(
				(entry) => entry.workspaceId === workspaceId && entry.scope === "workspace",
			);
			if (team) return this.teams.agentById(team.rootAgentId).sessionId;
			const session = input.sessionId
				? this.registry.descriptor(input.sessionId)
				: await this.registry.createWithinMutation({
						workspaceId,
						model: input.model,
						thinkingLevel: input.thinkingLevel,
					});
			if (session.workspaceId !== workspaceId || session.parentSessionId)
				throw new HarnessError("A workspace manager must be a root conversation in this workspace", 409);
			const root = this.teams.ensureRootWithinMutation(session.sessionId);
			if (
				this.registry.runtimeGoal(session)?.status === "active" ||
				this.registry.runtimeSwarm(session)?.status === "active" ||
				this.registry.state.agents.some(
					(agent) =>
						(agent.agentId === root.agentId || this.teams.isAncestor(root.agentId, agent)) &&
						this.teams.currentRun(agent),
				)
			)
				throw new HarnessError(
					"Start a workspace team only while the conversation and its subtree are idle and Goal is inactive",
					409,
				);
			await this.registry.assertModelReady(root.sessionId);
			this.registry.state.teams.find((entry) => entry.teamId === root.teamId)!.scope = "workspace";
			root.responsibility = MANAGER_RESPONSIBILITY;
			await this.registry.persist();
			this.teams.notifyChanged(root);
			return root.sessionId;
		});
		return { ...(await this.startSwarm(sessionId, { objective: input.objective })), sessionId };
	}

	async startSwarm(sessionId: string, input: SwarmStart): Promise<AdmissionResult & { swarm: Swarm }> {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		const objective = input.objective.trim();
		if (!objective || objective.length > SWARM_OBJECTIVE_MAX_LENGTH)
			throw new HarnessError(`Swarm objective must contain 1..${SWARM_OBJECTIVE_MAX_LENGTH} characters`);
		await this.teams.ensureRoot(sessionId);
		return this.registry.mutate(async () => {
			const agent = this.teams.agentForSession(sessionId);
			this.teams.assertOpen(agent);
			const descriptor = this.registry.descriptor(sessionId);
			if (agent.parentAgentId || descriptor.parentSessionId)
				throw new HarnessError("Swarm mode requires a root session", 409);
			if (this.registry.runtimeSwarm(descriptor)?.status === "active")
				throw new HarnessError("Stop the active Hyakki-Yako swarm before starting another", 409);
			if (this.registry.runtimeGoal(descriptor)?.status === "active")
				throw new HarnessError("Pause or drop the active Goal before starting a swarm", 409);
			if (
				this.registry.state.agents.some(
					(entry) =>
						(entry.agentId === agent.agentId || this.teams.isAncestor(agent.agentId, entry)) &&
						this.teams.currentRun(entry),
				)
			)
				throw new HarnessError("Start a swarm only while its entire subtree is idle", 409);
			await this.registry.assertModelReady(sessionId);
			const team = this.registry.state.teams.find((entry) => entry.teamId === agent.teamId)!;
			if (
				this.registry.state.teams.some(
					(entry) => entry.workspaceId === descriptor.workspaceId && entry.scope === "workspace" && entry !== team,
				)
			)
				throw new HarnessError(
					"This workspace already has a manager; start the objective through its workspace team",
					409,
				);
			team.scope = "workspace";
			agent.responsibility = MANAGER_RESPONSIBILITY;
			for (const member of this.registry.state.agents)
				if (member.parentAgentId === agent.agentId) member.responsibility ??= member.role;
			const run = this.teams.admitRunWithinMutation(agent, objective);
			const now = new Date().toISOString();
			descriptor.swarm = {
				id: randomBytes(8).toString("hex"),
				objective,
				createdAt: now,
				rootRunId: run.runId,
				updatedAt: now,
				status: "active",
			};
			this.recordSwarmEvent(descriptor.swarm, "started", `スウォーム開始: ${objective.slice(0, 140)}`, agent);
			this.runSwarmIds.set(run.runId, descriptor.swarm.id);
			run.swarmId = descriptor.swarm.id;
			await this.registry.persist();
			this.teams.enqueueAndPump(agent.teamId, run.runId);
			this.teams.notifyChanged(agent);
			return {
				runId: run.runId,
				disposition: run.status === "running" ? "started" : "queued",
				swarm: structuredClone(descriptor.swarm),
			};
		});
	}

	async continueSwarm(sessionId: string): Promise<AdmissionResult & { swarm: Swarm }> {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		return this.registry.mutate(async () => {
			const agent = this.teams.agentForSession(sessionId);
			this.teams.assertOpen(agent);
			const descriptor = this.registry.descriptor(sessionId);
			const swarm = descriptor.swarm;
			if (
				agent.parentAgentId ||
				descriptor.parentSessionId ||
				!swarm ||
				!["paused", "blocked"].includes(swarm.status)
			)
				throw new HarnessError("Only a paused or blocked Hyakki-Yako swarm can continue", 409);
			if (this.registry.runtimeGoal(descriptor)?.status === "active")
				throw new HarnessError("Pause the active Goal before continuing a swarm", 409);
			if (
				this.registry.state.agents.some(
					(entry) =>
						(entry.agentId === agent.agentId || this.teams.isAncestor(agent.agentId, entry)) &&
						this.teams.currentRun(entry),
				)
			)
				throw new HarnessError("Continue a swarm only while its entire subtree is idle", 409);
			await this.registry.assertModelReady(sessionId);
			this.updateSwarm(sessionId, "active");
			const run = this.teams.admitRunWithinMutation(agent, `Hyakki-Yako: ${swarm.objective}`, "context");
			for (const input of this.registry.state.pendingInput)
				if (input.sessionId === sessionId && input.status === "undelivered" && input.contextInjection) {
					input.runId = run.runId;
					input.status = "pending";
					input.delivered = false;
				}
			await this.registry.persist();
			this.teams.enqueueAndPump(agent.teamId, run.runId);
			this.teams.notifyChanged(agent);
			return {
				runId: run.runId,
				disposition: run.status === "running" ? "started" : "queued",
				swarm: structuredClone(swarm),
			};
		});
	}

	async pauseSwarm(sessionId: string): Promise<Swarm> {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		await this.registry.mutate(() => {
			const agent = this.teams.agentForSession(sessionId);
			const descriptor = this.registry.descriptor(sessionId);
			const swarm = this.registry.runtimeSwarm(descriptor);
			if (agent.parentAgentId || descriptor.parentSessionId || swarm?.status !== "active")
				throw new HarnessError("No active Hyakki-Yako swarm to pause", 409);
		});
		await this.teams.stopSubtree(sessionId, undefined, { reason: "Paused by user" });
		return structuredClone(this.registry.descriptor(sessionId).swarm!);
	}

	async boardRead(sessionId: string) {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		return this.registry.mutate(() => {
			const caller = this.teams.agentForSession(sessionId);
			const active = this.workspaceSwarm(caller);
			if (!active) throw new HarnessError("No Hyakki-Yako swarm exists for this team", 409);
			const { swarm } = active;
			return structuredClone({
				swarmId: swarm.id,
				objective: swarm.objective,
				status: swarm.status,
				...(swarm.reason ? { reason: swarm.reason } : {}),
				tasks: swarm.tasks ?? [],
				checks: swarm.checks ?? [],
				notes: swarm.notes ?? [],
				events: (swarm.events ?? []).slice(-25),
			});
		});
	}

	async boardPlan(
		sessionId: string,
		input: {
			tasks?: {
				id?: string;
				title: string;
				description?: string;
				dependsOn?: string[];
				ownedPaths?: string[];
				acceptanceCriteria?: string[];
				needsReview?: boolean;
			}[];
			checks?: { id?: string; name: string; command: string; watchPaths?: string[] }[];
			replace?: boolean;
		},
	) {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		return this.registry.mutate(async () => {
			const caller = this.teams.agentForSession(sessionId);
			const active = this.workspaceSwarm(caller);
			if (!active || active.swarm.status !== "active") throw new HarnessError("No active Hyakki-Yako swarm", 409);
			if (caller.agentId !== active.manager.agentId)
				throw new HarnessError("Only the workspace manager can plan swarm tasks and checks", 403);
			if (!input.tasks?.length && !input.checks?.length)
				throw new HarnessError("Board plan requires at least one task or check", 400);
			const { manager, swarm } = active;
			const now = new Date().toISOString();
			const existingTasks = input.replace
				? (swarm.tasks ?? []).filter((task) => task.status !== "todo")
				: [...(swarm.tasks ?? [])];
			const tasksById = new Map(existingTasks.map((task) => [task.id, { ...task }]));
			const nextTaskId = () => {
				let n = 1;
				while (tasksById.has(`t${n}`)) n++;
				return `t${n}`;
			};
			if (input.tasks) {
				for (const item of input.tasks) {
					const title = item.title.trim();
					if (!title) throw new HarnessError("Task title must not be empty", 400);
					let normalizedPaths: string[] | undefined;
					if (item.ownedPaths !== undefined) {
						try {
							normalizedPaths = [...new Set(item.ownedPaths.map((entry) => normalizeOwnedPath(entry)))];
						} catch (error) {
							throw new HarnessError(error instanceof Error ? error.message : String(error), 400);
						}
					}
					const id = item.id?.trim() || nextTaskId();
					const existing = tasksById.get(id);
					const updated: SwarmTask = existing
						? {
								...existing,
								title,
								...(item.description !== undefined
									? { description: item.description.trim() || undefined }
									: {}),
								...(item.dependsOn !== undefined ? { dependsOn: [...new Set(item.dependsOn)] } : {}),
								...(normalizedPaths !== undefined ? { ownedPaths: normalizedPaths } : {}),
								...(item.acceptanceCriteria !== undefined
									? {
											acceptanceCriteria: item.acceptanceCriteria
												.map((entry) => entry.trim())
												.filter(Boolean),
										}
									: {}),
								...(item.needsReview !== undefined ? { needsReview: item.needsReview } : {}),
								updatedAt: now,
							}
						: {
								id,
								title,
								...(item.description?.trim() ? { description: item.description.trim() } : {}),
								status: "todo",
								...(item.dependsOn?.length ? { dependsOn: [...new Set(item.dependsOn)] } : {}),
								...(normalizedPaths?.length ? { ownedPaths: normalizedPaths } : {}),
								...(item.acceptanceCriteria?.length
									? {
											acceptanceCriteria: item.acceptanceCriteria
												.map((entry) => entry.trim())
												.filter(Boolean),
										}
									: {}),
								needsReview: item.needsReview ?? true,
								updatedAt: now,
							};
					tasksById.set(id, updated);
				}
			}
			const nextTasks = [...tasksById.values()];
			this.assertSwarmTaskDag(nextTasks);
			const activeInProgress = nextTasks.filter((task) => task.status === "in_progress");
			for (let i = 0; i < activeInProgress.length; i++) {
				const currentTask = activeInProgress[i]!;
				const conflicts = findOwnedPathConflicts(currentTask.ownedPaths ?? [], activeInProgress.slice(i + 1));
				if (conflicts.length > 0) {
					const first = conflicts[0]!;
					throw new HarnessError(
						`Owned path conflict between active tasks ${currentTask.id} (${first.requestedPath}) and ${first.taskId} (${first.existingPath})`,
						409,
					);
				}
			}
			const dependsReachable = (fromId: string, targetId: string, visited = new Set<string>()): boolean => {
				if (fromId === targetId) return true;
				if (visited.has(fromId)) return false;
				visited.add(fromId);
				return (tasksById.get(fromId)?.dependsOn ?? []).some((dep) => dependsReachable(dep, targetId, visited));
			};
			const overlapWarnings: { taskA: string; taskB: string; pathA: string; pathB: string }[] = [];
			const openTasks = nextTasks.filter((task) => task.status !== "done" && task.status !== "cancelled");
			for (let i = 0; i < openTasks.length; i++) {
				const taskA = openTasks[i]!;
				if (!taskA.ownedPaths?.length) continue;
				for (let j = i + 1; j < openTasks.length; j++) {
					const taskB = openTasks[j]!;
					if (!taskB.ownedPaths?.length) continue;
					if (dependsReachable(taskA.id, taskB.id) || dependsReachable(taskB.id, taskA.id)) continue;
					for (const conflict of findOwnedPathConflicts(taskA.ownedPaths, [taskB])) {
						overlapWarnings.push({
							taskA: taskA.id,
							taskB: taskB.id,
							pathA: conflict.requestedPath,
							pathB: conflict.existingPath,
						});
					}
				}
			}
			const existingChecks = [...(swarm.checks ?? [])];
			const checksById = new Map(existingChecks.map((check) => [check.id, { ...check }]));
			const nextCheckId = () => {
				let n = 1;
				while (checksById.has(`c${n}`)) n++;
				return `c${n}`;
			};
			if (input.checks) {
				for (const item of input.checks) {
					const name = item.name.trim();
					const command = item.command.trim();
					if (!name || !command) throw new HarnessError("Check name and command must not be empty", 400);
					let watchPaths: string[] | undefined;
					if (item.watchPaths !== undefined) {
						try {
							watchPaths = [...new Set(item.watchPaths.map((entry) => normalizeOwnedPath(entry)))];
						} catch (error) {
							throw new HarnessError(error instanceof Error ? error.message : String(error), 400);
						}
					}
					const matchedByName = [...checksById.values()].find(
						(entry) => entry.name.toLowerCase() === name.toLowerCase(),
					);
					const id = item.id?.trim() || matchedByName?.id || nextCheckId();
					const existing = checksById.get(id);
					checksById.set(
						id,
						existing
							? {
									...existing,
									name,
									command,
									...(watchPaths !== undefined
										? { watchPaths: watchPaths.length ? watchPaths : undefined }
										: {}),
									...(existing.command !== command
										? {
												status: "pending",
												exitCode: undefined,
												summary: undefined,
												verifiedTreeHash: undefined,
												cwdScope: undefined,
											}
										: {}),
									updatedAt: now,
								}
							: {
									id,
									name,
									command,
									...(watchPaths?.length ? { watchPaths } : {}),
									status: "pending",
									updatedAt: now,
								},
					);
				}
			}
			swarm.tasks = nextTasks;
			swarm.checks = [...checksById.values()];
			this.recordSwarmEvent(
				swarm,
				"plan",
				`ボード計画を更新（タスク ${swarm.tasks.length}件・検証 ${swarm.checks.length}件）`,
				caller,
			);
			await this.registry.persist();
			this.teams.notifyChanged(manager);
			return structuredClone({
				tasks: swarm.tasks,
				checks: swarm.checks,
				...(overlapWarnings.length ? { overlapWarnings } : {}),
			});
		});
	}

	async boardUpdateTask(
		sessionId: string,
		input: {
			taskId: string;
			status?: SwarmTaskStatus;
			ownerAgentId?: string;
			ownedPaths?: string[];
			resultSummary?: string;
		},
		options?: { humanOverride?: boolean },
	): Promise<SwarmTask> {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		return this.registry.mutate(async () => {
			const caller = this.teams.agentForSession(sessionId);
			const active = this.workspaceSwarm(caller);
			if (!active || (!options?.humanOverride && active.swarm.status !== "active"))
				throw new HarnessError("No active Hyakki-Yako swarm", 409);
			const { manager, swarm } = active;
			const task = (swarm.tasks ?? []).find((entry) => entry.id === input.taskId);
			if (!task) throw new HarnessError(`Board task not found: ${input.taskId}`, 404);
			const isManager = options?.humanOverride || caller.agentId === manager.agentId;
			if (!isManager) {
				if (input.ownedPaths !== undefined)
					throw new HarnessError("Only the workspace manager can modify ownedPaths", 403);
				if (input.ownerAgentId !== undefined) {
					if (input.ownerAgentId !== caller.agentId || (task.ownerAgentId && task.ownerAgentId !== caller.agentId))
						throw new HarnessError("Specialists can only claim an unassigned task for themselves", 403);
				}
				if (task.ownerAgentId && task.ownerAgentId !== caller.agentId)
					throw new HarnessError("Only the task owner or manager can update this task", 403);
			}
			let nextOwnerAgentId = task.ownerAgentId;
			let nextOwnerName = task.ownerName;
			if (input.ownerAgentId !== undefined) {
				const owner = this.teams.agentById(input.ownerAgentId);
				this.teams.assertTarget(caller, owner);
				nextOwnerAgentId = owner.agentId;
				nextOwnerName = owner.name;
			}
			let nextOwnedPaths = task.ownedPaths;
			if (input.ownedPaths !== undefined) {
				try {
					nextOwnedPaths = [...new Set(input.ownedPaths.map((entry) => normalizeOwnedPath(entry)))];
				} catch (error) {
					throw new HarnessError(error instanceof Error ? error.message : String(error), 400);
				}
			}
			const nextStatus = input.status ?? task.status;
			if (nextStatus === "in_progress") {
				const unfinishedDeps = (task.dependsOn ?? []).filter((depId) => {
					const dep = (swarm.tasks ?? []).find((entry) => entry.id === depId);
					return dep && dep.status !== "done";
				});
				if (unfinishedDeps.length > 0)
					throw new HarnessError(
						`Task ${task.id} cannot start until dependencies finish: ${unfinishedDeps.join(", ")}`,
						409,
					);
				const otherActive = (swarm.tasks ?? []).filter(
					(entry) => entry.id !== task.id && entry.status === "in_progress",
				);
				const conflicts = findOwnedPathConflicts(nextOwnedPaths ?? [], otherActive);
				if (conflicts.length > 0) {
					const first = conflicts[0]!;
					throw new HarnessError(
						`Owned path conflict: ${first.requestedPath} overlaps active task ${first.taskId} (${first.existingPath}${first.ownerName ? `, owned by ${first.ownerName}` : ""})`,
						409,
					);
				}
			}
			if (nextStatus === "done" && task.needsReview && !options?.humanOverride) {
				const approved = (task.reviews ?? []).some(
					(review) => review.verdict === "approved" && review.reviewerAgentId !== nextOwnerAgentId,
				);
				if (!approved)
					throw new HarnessError(
						`Task ${task.id} requires independent approval via team action=board op=review before marking done`,
						409,
					);
			}
			task.ownerAgentId = nextOwnerAgentId;
			task.ownerName = nextOwnerName;
			task.ownedPaths = nextOwnedPaths;
			task.status = nextStatus;
			if (input.resultSummary !== undefined) task.resultSummary = input.resultSummary.trim() || undefined;
			task.updatedAt = new Date().toISOString();
			this.recordSwarmEvent(
				swarm,
				"task",
				`${task.id} (${task.title}) → ${task.status}${task.ownerName ? ` [${task.ownerName}]` : ""}`,
				caller,
				task.id,
			);
			await this.registry.persist();
			this.teams.notifyChanged(manager);
			return structuredClone(task);
		});
	}

	async boardPostNote(
		sessionId: string,
		input: { kind: SwarmNoteKind; title: string; body: string; paths?: string[]; taskId?: string },
	): Promise<SwarmBoardNote> {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		return this.registry.mutate(async () => {
			const caller = this.teams.agentForSession(sessionId);
			const active = this.workspaceSwarm(caller);
			if (!active || active.swarm.status !== "active") throw new HarnessError("No active Hyakki-Yako swarm", 409);
			const { manager, swarm } = active;
			const title = input.title.trim();
			const body = input.body.trim();
			if (!title || !body) throw new HarnessError("Board note requires non-empty title and body", 400);
			if (input.taskId && !(swarm.tasks ?? []).some((entry) => entry.id === input.taskId))
				throw new HarnessError(`Board task not found: ${input.taskId}`, 404);
			const paths = input.paths?.map((entry) => entry.trim()).filter(Boolean);
			const note: SwarmBoardNote = {
				id: `n${(swarm.notes?.length ?? 0) + 1}-${randomBytes(3).toString("hex")}`,
				kind: input.kind,
				authorAgentId: caller.agentId,
				authorName: caller.name,
				title,
				body,
				...(paths?.length ? { paths: [...new Set(paths)] } : {}),
				...(input.taskId ? { taskId: input.taskId } : {}),
				createdAt: new Date().toISOString(),
			};
			swarm.notes ??= [];
			swarm.notes.push(note);
			if (swarm.notes.length > 100) swarm.notes.splice(0, swarm.notes.length - 100);
			this.recordSwarmEvent(swarm, "note", `[${note.kind}] ${note.title}`, caller, note.taskId);
			await this.registry.persist();
			this.teams.notifyChanged(manager);
			return structuredClone(note);
		});
	}

	async boardReviewTask(
		sessionId: string,
		input: { taskId: string; verdict: SwarmReviewVerdict; summary: string },
	): Promise<{ task: SwarmTask; review: SwarmReview }> {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		return this.registry.mutate(async () => {
			const caller = this.teams.agentForSession(sessionId);
			const active = this.workspaceSwarm(caller);
			if (!active || active.swarm.status !== "active") throw new HarnessError("No active Hyakki-Yako swarm", 409);
			const { manager, swarm } = active;
			const task = (swarm.tasks ?? []).find((entry) => entry.id === input.taskId);
			if (!task) throw new HarnessError(`Board task not found: ${input.taskId}`, 404);
			if (task.ownerAgentId && task.ownerAgentId === caller.agentId)
				throw new HarnessError(
					"An agent cannot review or approve its own task; assign a different specialist or have the manager review it",
					403,
				);
			const summary = input.summary.trim();
			if (!summary) throw new HarnessError("Review requires a concrete summary", 400);
			const now = new Date().toISOString();
			const review: SwarmReview = {
				id: randomBytes(6).toString("hex"),
				reviewerAgentId: caller.agentId,
				reviewerName: caller.name,
				verdict: input.verdict,
				summary,
				createdAt: now,
			};
			task.reviews ??= [];
			task.reviews.push(review);
			task.status = input.verdict === "approved" ? "done" : "in_progress";
			task.updatedAt = now;
			this.recordSwarmEvent(
				swarm,
				"review",
				`${caller.name} が ${task.id} を${input.verdict === "approved" ? "承認" : "修正依頼"}: ${summary.slice(0, 120)}`,
				caller,
				task.id,
			);
			await this.registry.persist();
			this.teams.notifyChanged(manager);
			return structuredClone({ task, review });
		});
	}

	async boardVerify(
		sessionId: string,
		input: {
			checkId?: string;
			checkIds?: string[];
			all?: boolean;
			force?: boolean;
			name?: string;
			command?: string;
			timeoutMs?: number;
		},
		signal?: AbortSignal,
		options?: { humanOverride?: boolean },
	): Promise<{
		check: SwarmCheck;
		output: string;
		truncated: boolean;
		timedOut: boolean;
		cached: boolean;
		checks?: SwarmCheck[];
		results?: { check: SwarmCheck; output: string; truncated: boolean; timedOut: boolean; cached: boolean }[];
		cachedCount?: number;
	}> {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		if (!options?.humanOverride && !this.registry.activeTools(sessionId).includes("bash"))
			throw new HarnessError("Verification command execution requires bash tool permission", 403);
		const isBatch = Boolean(input.all || input.checkIds?.length);
		const preparedBatch = await this.registry.mutate(async () => {
			const caller = this.teams.agentForSession(sessionId);
			const active = this.workspaceSwarm(caller);
			if (!active || (!options?.humanOverride && active.swarm.status !== "active"))
				throw new HarnessError("No active Hyakki-Yako swarm", 409);
			const { manager, swarm } = active;
			swarm.checks ??= [];
			const cwd = this.registry.descriptor(sessionId).cwd;
			const cwdScope: SwarmCheckScope = caller.agentId === manager.agentId ? "workspace" : "worktree";
			const targets: SwarmCheck[] = [];
			if (input.all) {
				if (swarm.checks.length === 0) throw new HarnessError("No verification checks are registered", 404);
				targets.push(...swarm.checks);
			} else if (input.checkIds?.length) {
				for (const id of [...new Set(input.checkIds)]) {
					const found = swarm.checks.find((entry) => entry.id === id);
					if (!found) throw new HarnessError(`Verification check not found: ${id}`, 404);
					targets.push(found);
				}
			} else {
				let check = input.checkId ? swarm.checks.find((entry) => entry.id === input.checkId) : undefined;
				if (input.checkId && !check) throw new HarnessError(`Verification check not found: ${input.checkId}`, 404);
				if (!check) {
					const name = input.name?.trim();
					const command = input.command?.trim();
					if (!name || !command)
						throw new HarnessError("Provide an existing checkId or both name and command", 400);
					check = swarm.checks.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
					const now = new Date().toISOString();
					if (check) {
						if (check.command !== command) {
							check.status = "pending";
							check.verifiedTreeHash = undefined;
							check.cwdScope = undefined;
						}
						check.command = command;
						check.updatedAt = now;
					} else {
						let n = 1;
						while (swarm.checks.some((entry) => entry.id === `c${n}`)) n++;
						check = { id: `c${n}`, name, command, status: "pending", updatedAt: now };
						swarm.checks.push(check);
					}
					await this.registry.persist();
					this.teams.notifyChanged(manager);
				}
				targets.push(check);
			}
			return {
				swarmId: swarm.id,
				managerSessionId: manager.sessionId,
				callerAgentId: caller.agentId,
				callerName: caller.name,
				cwd,
				cwdScope,
				checks: targets.map((check) => ({
					checkId: check.id,
					checkName: check.name,
					command: check.command,
					snapshot: structuredClone(check),
				})),
			};
		});

		const policy = await loadProjectPolicy(preparedBatch.cwd);
		if (policy) {
			for (const item of preparedBatch.checks) {
				const decision = evaluateProjectPolicy(policy, {
					toolName: "bash",
					kind: "command",
					cwd: preparedBatch.cwd,
					command: item.command,
				});
				if (decision.decision === "deny") {
					throw new HarnessError(decision.reason, 403);
				}
			}
		}

		const currentTreeHash = await captureWorkspaceTreeHash(
			preparedBatch.cwd,
			`hyakki-verify-${preparedBatch.swarmId}`,
		);

		const runOutcomes = await mapWithConcurrency(preparedBatch.checks, VERIFY_PARALLEL_CONCURRENCY, async (item) => {
			const cacheHit =
				!input.force &&
				item.snapshot.status === "passed" &&
				Boolean(currentTreeHash) &&
				item.snapshot.verifiedTreeHash === currentTreeHash &&
				item.snapshot.cwdScope === preparedBatch.cwdScope;
			if (cacheHit) {
				return {
					item,
					cached: true,
					exitCode: item.snapshot.exitCode ?? 0,
					output: item.snapshot.summary ?? "OK (cached)",
					truncated: false,
					timedOut: false,
				};
			}
			const outcome = await runSwarmVerification(item.command, preparedBatch.cwd, {
				agentDir: this.teams.agentDir,
				timeoutMs: input.timeoutMs ?? 120_000,
				signal,
			});
			return { item, cached: false, ...outcome };
		});

		const persistedResults = await this.registry.mutate(async () => {
			const manager = this.teams.agentForSession(preparedBatch.managerSessionId);
			const swarm = this.registry.runtimeSwarm(this.registry.descriptor(manager.sessionId));
			const actor = this.registry.state.agents.find((entry) => entry.agentId === preparedBatch.callerAgentId);
			let mutated = false;
			const finalResults: {
				check: SwarmCheck;
				output: string;
				truncated: boolean;
				timedOut: boolean;
				cached: boolean;
			}[] = [];
			for (const entry of runOutcomes) {
				if (entry.cached) {
					finalResults.push({
						check: entry.item.snapshot,
						output: entry.output,
						truncated: false,
						timedOut: false,
						cached: true,
					});
					continue;
				}
				const check =
					swarm?.id === preparedBatch.swarmId
						? swarm.checks?.find((candidate) => candidate.id === entry.item.checkId)
						: undefined;
				const now = new Date().toISOString();
				const status = entry.exitCode === 0 && !entry.timedOut ? "passed" : "failed";
				const rawSummary = entry.output.length > 2000 ? entry.output.slice(-2000) : entry.output;
				const summary =
					`${entry.timedOut ? "[Timed out] " : ""}${rawSummary}`.trim() ||
					(status === "passed" ? "OK" : `exit ${entry.exitCode}`);
				const updated: SwarmCheck = check ?? {
					id: entry.item.checkId,
					name: entry.item.checkName,
					command: entry.item.command,
					status,
					updatedAt: now,
				};
				updated.status = status;
				updated.exitCode = entry.exitCode;
				updated.summary = summary;
				updated.runByAgentId = preparedBatch.callerAgentId;
				updated.runByName = preparedBatch.callerName;
				updated.cwdScope = preparedBatch.cwdScope;
				updated.verifiedTreeHash = status === "passed" ? currentTreeHash : undefined;
				updated.updatedAt = now;
				if (swarm && check) {
					this.recordSwarmEvent(
						swarm,
						"verify",
						`検証 ${check.name}: ${status === "passed" ? "合格" : `失敗 (exit ${entry.exitCode})`}`,
						actor,
					);
					mutated = true;
				}
				finalResults.push({
					check: structuredClone(updated),
					output: entry.output,
					truncated: entry.truncated,
					timedOut: entry.timedOut,
					cached: false,
				});
			}
			if (mutated) {
				await this.registry.persist();
				this.teams.notifyChanged(manager);
			}
			return finalResults;
		});

		const first = persistedResults[0]!;
		if (isBatch) {
			return {
				...first,
				checks: persistedResults.map((entry) => entry.check),
				results: persistedResults,
				cachedCount: persistedResults.filter((entry) => entry.cached).length,
			};
		}
		return first;
	}

	/** Human-in-the-loop task update endpoint supporting paused/blocked swarms. */
	async humanUpdateTask(
		sessionId: string,
		taskId: string,
		patch: { status?: SwarmTaskStatus; ownerAgentId?: string; resultSummary?: string },
	): Promise<{ task: SwarmTask }> {
		const task = await this.boardUpdateTask(sessionId, { taskId, ...patch }, { humanOverride: true });
		return { task };
	}

	/** Human-in-the-loop verification check re-run endpoint supporting paused/blocked swarms. */
	async humanRunCheck(
		sessionId: string,
		checkId: string,
		options: { force?: boolean },
		signal?: AbortSignal,
	): Promise<{ check: SwarmCheck; cached: boolean; output: string; truncated: boolean; timedOut: boolean }> {
		const result = await this.boardVerify(sessionId, { checkId, force: options.force }, signal, {
			humanOverride: true,
		});
		return {
			check: result.check,
			cached: result.cached,
			output: result.output,
			truncated: result.truncated,
			timedOut: result.timedOut,
		};
	}

	private async executeToolAction(
		sessionId: string,
		params: HyakkiToolParams,
		signal?: AbortSignal,
	): Promise<unknown> {
		if (!this.registry.swarmEnabled) throw new HarnessError("Hyakki-Yako plugin is disabled", 404);
		if (params.action === "board") {
			switch (params.op) {
				case "read":
					return this.boardRead(sessionId);
				case "plan":
					return this.boardPlan(sessionId, {
						tasks: params.tasks,
						checks: params.checks,
						replace: params.replace,
					});
				case "task":
					return this.boardUpdateTask(sessionId, {
						taskId: params.taskId,
						status: params.status,
						ownerAgentId: params.ownerAgentId,
						ownedPaths: params.ownedPaths,
						resultSummary: params.resultSummary,
					});
				case "post":
					return this.boardPostNote(sessionId, {
						kind: params.kind,
						title: params.title,
						body: params.body,
						paths: params.paths,
						taskId: params.taskId,
					});
				case "review":
					return this.boardReviewTask(sessionId, {
						taskId: params.taskId,
						verdict: params.verdict,
						summary: params.summary,
					});
				case "verify":
					return this.boardVerify(
						sessionId,
						{
							checkId: params.checkId,
							checkIds: params.checkIds,
							all: params.all,
							force: params.force,
							name: params.name,
							command: params.command,
							timeoutMs: params.timeoutMs,
						},
						signal,
					);
			}
		}
		if (params.op === "complete") {
			const preflight = await this.registry.mutate(() => {
				const swarm = this.registry.runtimeSwarm(this.registry.descriptor(sessionId));
				const agent = this.teams.agentForSession(sessionId);
				const current = this.teams.currentRun(agent);
				if (agent.parentAgentId || !swarm || !current)
					throw new HarnessError("No active Hyakki-Yako root run", 409);
				if (!params.reason.trim()) throw new HarnessError("Swarm completion or block requires a reason");
				if (swarm.status !== "active") throw new HarnessError("Hyakki-Yako is not active", 409);
				const descendants = this.registry.state.agents.filter((child) =>
					this.teams.isAncestor(agent.agentId, child),
				);
				if (descendants.some((child) => this.teams.currentRun(child)))
					throw new HarnessError("Await all delegated work before completing Hyakki-Yako", 409);
				const activeWorktrees = descendants
					.filter((child) => child.parentAgentId === agent.agentId)
					.flatMap((child) => {
						const worktree = this.registry.descriptor(child.sessionId).worktree;
						return worktree?.status === "active" ? [{ agentId: child.agentId, name: child.name, worktree }] : [];
					});
				return {
					swarmId: swarm.id,
					workspaceCwd: this.registry.descriptor(sessionId).cwd,
					activeWorktrees,
				};
			});
			const worktreeService = this.teams.agentWorktrees;
			const [dirtyChecks, currentWorkspaceTreeHash] = await Promise.all([
				worktreeService
					? Promise.all(
							preflight.activeWorktrees.map(async (entry) => ({
								...entry,
								changed: (await worktreeService.summary(entry.worktree)).changed,
							})),
						)
					: Promise.resolve([]),
				captureWorkspaceTreeHash(preflight.workspaceCwd, `hyakki-verify-${preflight.swarmId}`),
			]);
			const dirtyChild = dirtyChecks.find((entry) => entry.changed);
			if (dirtyChild) {
				throw new HarnessError(
					`Review and adopt or discard ${dirtyChild.name}'s isolated changes before completing Hyakki-Yako`,
					409,
				);
			}
			return this.registry.mutate(async () => {
				const swarm = this.registry.runtimeSwarm(this.registry.descriptor(sessionId));
				const agent = this.teams.agentForSession(sessionId);
				const current = this.teams.currentRun(agent);
				if (agent.parentAgentId || !swarm || !current)
					throw new HarnessError("No active Hyakki-Yako root run", 409);
				if (swarm.status !== "active" || swarm.id !== preflight.swarmId)
					throw new HarnessError("Hyakki-Yako is not active", 409);
				const descendants = this.registry.state.agents.filter((child) =>
					this.teams.isAncestor(agent.agentId, child),
				);
				if (descendants.some((child) => this.teams.currentRun(child)))
					throw new HarnessError("Await all delegated work before completing Hyakki-Yako", 409);
				const initial = this.registry.state.runs.findIndex((run) => run.runId === swarm.rootRunId);
				if (
					!this.registry.state.runs.some(
						(run, index) =>
							index > initial &&
							run.status === "completed" &&
							!run.handoffToRunId &&
							descendants.some((child) => child.agentId === run.agentId),
					)
				)
					throw new HarnessError("Hyakki-Yako completion requires successful delegated work", 409);
				const tasks = swarm.tasks ?? [];
				if (tasks.length > 0) {
					const unfinished = tasks.filter((task) => task.status !== "done" && task.status !== "cancelled");
					if (unfinished.length > 0)
						throw new HarnessError(
							`Complete or cancel all board tasks before completing Hyakki-Yako: ${unfinished.map((task) => `${task.id} (${task.status})`).join(", ")}`,
							409,
						);
					const unreviewed = tasks.filter(
						(task) =>
							task.status === "done" &&
							task.needsReview &&
							!(task.reviews ?? []).some(
								(review) => review.verdict === "approved" && review.reviewerAgentId !== task.ownerAgentId,
							),
					);
					if (unreviewed.length > 0)
						throw new HarnessError(
							`Tasks require independent approval before completing Hyakki-Yako: ${unreviewed.map((task) => task.id).join(", ")}`,
							409,
						);
				}
				const checks = swarm.checks ?? [];
				if (checks.length > 0) {
					const unpassed = checks.filter((check) => check.status !== "passed");
					if (unpassed.length > 0)
						throw new HarnessError(
							`Run and pass all verification checks before completing Hyakki-Yako: ${unpassed.map((check) => `${check.name} (${check.status})`).join(", ")}`,
							409,
						);
					const wrongScope = checks.filter((check) => check.cwdScope !== "workspace");
					if (wrongScope.length > 0)
						throw new HarnessError(
							`Verification checks must pass in the shared workspace before completing Hyakki-Yako: ${wrongScope.map((check) => `${check.name} (${check.cwdScope ?? "unknown"})`).join(", ")}`,
							409,
						);
					if (currentWorkspaceTreeHash) {
						const stale = checks.filter((check) => check.verifiedTreeHash !== currentWorkspaceTreeHash);
						if (stale.length > 0)
							throw new HarnessError(
								`Verification checks are stale for the current workspace tree; re-run before completing Hyakki-Yako: ${stale.map((check) => check.name).join(", ")}`,
								409,
							);
					}
				}
				this.updateSwarm(sessionId, "complete", params.reason.trim());
				await this.registry.persist();
				this.teams.notifyChanged(agent);
				return structuredClone(swarm);
			});
		}
		return this.registry.mutate(async () => {
			const swarm = this.registry.runtimeSwarm(this.registry.descriptor(sessionId));
			const agent = this.teams.agentForSession(sessionId);
			const current = this.teams.currentRun(agent);
			if (agent.parentAgentId || !swarm || !current) throw new HarnessError("No active Hyakki-Yako root run", 409);
			if (!params.reason.trim()) throw new HarnessError("Swarm completion or block requires a reason");
			// A plain user prompt to the root is not tagged with the swarm id but still speaks
			// for it. Blocking an already blocked swarm is a no-op rather than an error.
			if (swarm.status !== "active") {
				if (swarm.status === "blocked") return structuredClone(swarm);
				throw new HarnessError("Hyakki-Yako is not active", 409);
			}
			this.updateSwarm(sessionId, "blocked", params.reason.trim());
			await this.registry.persist();
			this.teams.notifyChanged(agent);
			return structuredClone(swarm);
		});
	}
}
