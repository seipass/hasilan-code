import { randomBytes } from "node:crypto";
import { type AssistantMessage, isRetryableAssistantError } from "@hasilan-code/pi-ai";
import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { type Static, Type } from "typebox";
import { isExternalProvider } from "../../shared/external-agents.ts";
import type { Goal, GoalAction, GoalStatus } from "../../shared/goals.ts";
import { HarnessError, type SessionRegistry } from "../session-registry.ts";
import type { AgentRecord, RunRecord, RunStatus, TeamManager } from "../team-manager.ts";

export const goalParameters = Type.Union([
	Type.Object({ op: Type.Literal("get") }, { additionalProperties: false }),
	Type.Object(
		{ op: Type.Literal("complete"), reason: Type.String({ minLength: 1, maxLength: 16384 }) },
		{ additionalProperties: false },
	),
	Type.Object(
		{ op: Type.Literal("block"), reason: Type.String({ minLength: 1, maxLength: 16384 }) },
		{ additionalProperties: false },
	),
]);

function parseExternalGoalDirective(
	result: string | undefined,
): { status: "complete" | "blocked"; reason: string } | undefined {
	if (!result) return undefined;
	const lines = result
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const lastLine = lines.at(-1);
	if (!lastLine) return undefined;
	const cleaned = lastLine.replace(/^(?:`+|\*\*|\*|_)+|(?:`+|\*\*|\*|_)+$/g, "").trim();
	const match = /^\[GOAL_(COMPLETE|BLOCKED)\](?:\s*[:-]?\s*(.*))?$/i.exec(cleaned);
	if (!match) return undefined;
	const status = match[1].toUpperCase() === "COMPLETE" ? "complete" : "blocked";
	const reason = match[2]?.trim() || (status === "complete" ? "Goal completed" : "Blocked awaiting user input");
	return { status, reason };
}

/**
 * Autonomous Goal execution engine owned by the `goal` plugin.
 * Hooks into TeamManager via TeamLifecycleExtension and cleanly detaches on disposal.
 */
export class GoalEngine {
	private readonly teams: TeamManager;
	private readonly registry: SessionRegistry;
	private readonly timers = new Map<string, NodeJS.Timeout>();
	private readonly autonomousRuns = new Set<string>();
	private readonly fingerprints = new Map<string, string>();
	private readonly runGoalIds = new Map<string, string>();
	private readonly unregister: () => void;

	constructor(teams: TeamManager) {
		this.teams = teams;
		this.registry = teams.registry;
		this.unregister = teams.registerExtension({
			id: "goal",
			onRunCreated: (agent, run) => {
				const goal = this.registry.runtimeGoal(this.registry.descriptor(agent.sessionId));
				if (goal?.status === "active") this.runGoalIds.set(run.runId, goal.id);
			},
			shouldHoldDelivery: (parent, context) => {
				const goal = this.registry.runtimeGoal(this.registry.descriptor(parent.sessionId));
				if (!goal) return undefined;
				if (goal.status === "active") return "allow";
				if (context.phase === "notify") return context.hasCurrentRun ? undefined : "hold";
				return "hold";
			},
			onAssistantMessageEnd: (sessionId, _agent, run, message) => {
				const goal = this.registry.runtimeGoal(this.registry.descriptor(sessionId));
				if (!goal || this.runGoalIds.get(run.runId) !== goal.id || goal.status !== "active") return false;
				if (message.stopReason === "error") {
					// Let agent-session finish bounded auto-retry on transient 429/5xx/overloaded errors;
					// retry exhaustion still pauses the goal in onRunSettling.
					if (isRetryableAssistantError(message as AssistantMessage)) return false;
					this.updateGoal(sessionId, "paused", message.errorMessage ?? "Model request failed or was aborted");
					return true;
				}
				if (message.stopReason === "aborted") {
					this.updateGoal(sessionId, "paused", message.errorMessage ?? "Model request failed or was aborted");
					return true;
				}
				if (message.stopReason === "length") {
					this.updateGoal(sessionId, "paused", "Model output limit reached; resume explicitly to continue");
					return true;
				}
				return false;
			},
			onRunSettling: ({ agent, run, status, result, error }) => {
				const descriptor = this.registry.descriptor(agent.sessionId);
				const goal = this.registry.runtimeGoal(descriptor);
				if (goal?.status !== "active") return;
				if (status !== "completed") {
					this.updateGoal(
						agent.sessionId,
						"paused",
						error ?? (status === "cancelled" ? "Run was aborted" : "Run did not complete"),
					);
					return;
				}
				const directive = isExternalProvider(descriptor.model?.provider)
					? parseExternalGoalDirective(result)
					: undefined;
				if (directive) {
					this.updateGoal(agent.sessionId, directive.status, directive.reason);
					return;
				}
				if (!this.autonomousRuns.has(run.runId)) return;
				const calls = this.registry
					.get(agent.sessionId)
					.toolCalls.filter((tool) => tool.runId === run.runId && tool.name !== "goal");
				const fingerprint = JSON.stringify(
					calls.map(({ name, input, result: toolResult, status: toolStatus }) => ({
						name,
						input,
						result: toolResult,
						status: toolStatus,
					})),
				);
				if (calls.length === 0) {
					this.updateGoal(
						agent.sessionId,
						"paused",
						"Autonomous continuation made no tool progress; resume explicitly to continue",
					);
				} else if (this.fingerprints.get(goal.id) === fingerprint) {
					this.updateGoal(
						agent.sessionId,
						"paused",
						"Autonomous continuation repeated the same tool calls and results",
					);
				} else {
					this.fingerprints.set(goal.id, fingerprint);
				}
			},
			onRunCleanedUp: (runId) => {
				this.autonomousRuns.delete(runId);
				this.runGoalIds.delete(runId);
			},
			onRunSettled: (agent, _run, status) => {
				if (status === "completed") this.scheduleGoal(agent);
			},
			onStopSubtree: (sessionId) => {
				const goal = this.registry.runtimeGoal(this.registry.descriptor(sessionId));
				if (goal?.status === "active") {
					this.updateGoal(sessionId, "paused", "Stopped by user");
					return true;
				}
				return Boolean(goal);
			},
			onClose: () => this.clearTimers(),
		});
	}

	dispose(): void {
		this.clearTimers();
		this.autonomousRuns.clear();
		this.fingerprints.clear();
		this.runGoalIds.clear();
		this.unregister();
	}

	private clearTimers(): void {
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
	}

	private updateGoal(sessionId: string, status: GoalStatus, reason?: string): void {
		const goal = this.registry.runtimeGoal(this.registry.descriptor(sessionId));
		if (!goal) return;
		goal.status = status;
		goal.reason = reason;
		goal.updatedAt = new Date().toISOString();
		if (status !== "active") {
			clearTimeout(this.timers.get(sessionId));
			this.timers.delete(sessionId);
		}
	}

	private scheduleGoal(agent: AgentRecord): void {
		const goal = this.registry.runtimeGoal(this.registry.descriptor(agent.sessionId));
		if (!goal || goal.status !== "active" || !this.teams.isAccepting || this.teams.isFenced(agent.agentId)) return;
		if (this.timers.has(agent.sessionId)) return;
		const goalId = goal.id;
		// A separate event-loop stage lets pause/stop and queued user commands win.
		this.timers.set(
			agent.sessionId,
			setTimeout(() => {
				this.timers.delete(agent.sessionId);
				void this.registry
					.mutate(async () => {
						const currentGoal = this.registry.runtimeGoal(this.registry.descriptor(agent.sessionId));
						if (
							!this.teams.isAccepting ||
							this.teams.isFenced(agent.agentId) ||
							currentGoal?.id !== goalId ||
							currentGoal.status !== "active" ||
							this.teams.currentRun(agent)
						)
							return;
						const previous = this.teams.latestRun(agent);
						const run = this.teams.admitRunWithinMutation(agent, `Goal: ${currentGoal.objective}`, "context");
						for (const input of this.registry.state.pendingInput)
							if (input.runId === previous?.runId && input.status === "undelivered") {
								input.runId = run.runId;
								input.status = "pending";
								input.delivered = false;
							}
						this.autonomousRuns.add(run.runId);
						await this.registry.persist();
						this.teams.enqueueAndPump(agent.teamId, run.runId);
						this.teams.notifyChanged(agent);
					})
					.catch((error: unknown) => {
						void this.registry.mutate(async () => {
							if (this.registry.runtimeGoal(this.registry.descriptor(agent.sessionId))?.status === "active") {
								this.updateGoal(
									agent.sessionId,
									"paused",
									error instanceof Error ? error.message : String(error),
								);
								await this.registry.persist();
								this.teams.notifyChanged(agent);
							}
						});
					});
			}, 0),
		);
	}

	async goal(sessionId: string, action: GoalAction): Promise<Goal | null> {
		if (!this.registry.goalEnabled) throw new HarnessError("Goal plugin is disabled", 404);
		if (action.op === "get") return structuredClone(this.registry.descriptor(sessionId).goal ?? null);
		await this.teams.ensureRoot(sessionId);
		if (action.op === "pause" || action.op === "drop") {
			const goalOp = action.op;
			await this.teams.stopSubtree(sessionId, undefined, {
				beforeStop: (target) => {
					const goal = this.registry.runtimeGoal(this.registry.descriptor(sessionId));
					if (
						target.parentAgentId ||
						!goal ||
						["complete", "dropped"].includes(goal.status) ||
						(goalOp === "pause" && goal.status !== "active")
					)
						throw new HarnessError("Illegal goal transition", 409);
					this.updateGoal(
						sessionId,
						goalOp === "drop" ? "dropped" : "paused",
						goalOp === "drop" ? "Dropped by user" : "Paused by user",
					);
					return true;
				},
			});
			return structuredClone(this.registry.descriptor(sessionId).goal ?? null);
		}
		return this.registry.mutate(async () => {
			const agent = this.teams.agentForSession(sessionId);
			this.teams.assertOpen(agent);
			const descriptor = this.registry.descriptor(sessionId);
			if (agent.parentAgentId || descriptor.parentSessionId)
				throw new HarnessError("Goal mode requires a root session", 409);
			if (this.registry.runtimeSwarm(descriptor)?.status === "active")
				throw new HarnessError("Stop the active Hyakki-Yako swarm before starting a Goal", 409);
			if (
				this.registry.state.agents.some(
					(entry) =>
						(entry.agentId === agent.agentId || this.teams.isAncestor(agent.agentId, entry)) &&
						this.teams.currentRun(entry),
				)
			)
				throw new HarnessError("Start or resume a goal only while its subtree is idle", 409);
			const current = descriptor.goal;
			if (action.op === "create") {
				if (!action.objective.trim()) throw new HarnessError("Goal objective must not be empty");
				if (current && !["complete", "dropped"].includes(current.status))
					throw new HarnessError("Drop the existing goal before creating another", 409);
			} else {
				if (!current || !["paused", "blocked"].includes(current.status))
					throw new HarnessError("Only paused or blocked goals can resume", 409);
			}
			await this.registry.assertModelReady(sessionId);
			if (action.op === "create") {
				const now = new Date().toISOString();
				descriptor.goal = {
					id: randomBytes(8).toString("hex"),
					objective: action.objective.trim(),
					status: "active",
					createdAt: now,
					updatedAt: now,
				};
			} else {
				this.updateGoal(sessionId, "active");
			}
			const goal = descriptor.goal!;
			this.fingerprints.delete(goal.id);
			const run: RunRecord = this.teams.admitRunWithinMutation(
				agent,
				action.op === "create" ? goal.objective : `Goal: ${goal.objective}`,
				action.op === "resume" ? "context" : undefined,
			);
			if (action.op === "resume")
				for (const input of this.registry.state.pendingInput)
					if (input.sessionId === sessionId && input.status === "undelivered" && input.contextInjection) {
						input.runId = run.runId;
						input.status = "pending";
						input.delivered = false;
					}
			await this.registry.persist();
			this.teams.enqueueAndPump(agent.teamId, run.runId);
			this.teams.notifyChanged(agent);
			return structuredClone(goal);
		});
	}

	createGoalTool(sessionId: string): ToolDefinition<typeof goalParameters> {
		return {
			name: "goal",
			label: "Goal",
			description:
				"Read the current goal, explicitly complete its objective, or block it when external input is required. Complete and block require a concrete reason and an active root goal. This tool cannot resume or create goals.",
			promptSnippet:
				"Use goal complete only when the objective is achieved; use goal block when progress requires user input. Ordinary assistant text does not end Goal mode.",
			executionMode: "sequential",
			parameters: goalParameters,
			execute: async (_callId, params: Static<typeof goalParameters>) => {
				const result = await this.registry.mutate(async () => {
					const goal = this.registry.runtimeGoal(this.registry.descriptor(sessionId));
					if (params.op === "get") return structuredClone(goal ?? null);
					if (!goal || goal.status !== "active") throw new HarnessError("No active goal", 409);
					if (!params.reason.trim()) throw new HarnessError("Goal completion or block requires a reason");
					this.updateGoal(sessionId, params.op === "complete" ? "complete" : "blocked", params.reason.trim());
					await this.registry.persist();
					this.teams.notifyChanged(this.teams.agentForSession(sessionId));
					return structuredClone(goal);
				});
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
			},
		};
	}
}

export type { RunStatus };
