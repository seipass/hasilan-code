import { randomBytes } from "node:crypto";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import { isRetryableAssistantError } from "@hasilan-code/pi-ai";
import { type AgentSessionEvent, type ToolDefinition, truncateMiddle } from "@hasilan-code/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { Check, Convert, Errors } from "typebox/value";
import { type AgentCategory, type AgentModels, agentCategorySchema } from "../shared/agent-categories.ts";

import { attachmentPrompt, type PromptAttachment } from "../shared/attachments.ts";
import {
	CONTEXT_INJECTION_CUSTOM_TYPE,
	type ContextInjection,
	isContextInjection,
} from "../shared/context-injection.ts";
import { type PendingInputAction, thinkingSchema } from "../shared/contracts.ts";
import type { HarnessMode } from "../shared/harness-mode.ts";
import { nextId } from "../shared/ids.ts";
import { pathWithinOwned } from "../shared/swarm.ts";
import type { WorkOverviewItem } from "../shared/work-overview.ts";
import { type AgentWorktree, type AgentWorktrees, WorktreeMergeConflictError } from "./agent-worktrees.ts";
import { HarnessError, type ModelSelection, type SessionRegistry } from "./session-registry.ts";
import { loadTeamProfiles } from "./team-profiles.ts";
import { validateWorkflow, type WorkflowTask } from "./team-workflow.ts";

export type RunStatus =
	| "queued"
	| "running"
	| "waiting"
	| "cancelling"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";
export interface TeamRecord {
	teamId: string;
	rootAgentId: string;
	workspaceId: string;
	scope?: "workspace";
}
export interface AgentRecord {
	category?: AgentCategory;
	agentId: string;
	teamId: string;
	parentAgentId?: string;
	sessionId: string;
	name: string;
	role: string;
	responsibility?: string;
}
export interface RunRecord {
	runId: string;
	agentId: string;
	task: string;
	attachments?: PromptAttachment[];
	inputKind?: "prompt" | "context";
	requestedByAgentId?: string;
	replyToAgentIds?: string[];
	swarmId?: string;
	handoffFromRunId?: string;
	handoffToRunId?: string;
	status: RunStatus;
	result?: string;
	error?: string;
	outputSchema?: Record<string, unknown>;
	structuredResult?: unknown;
	outputSchemaRetried?: boolean;
	waitingOnRunIds?: string[];
	startedAt?: string;
	settledAt?: string;
}
export interface PendingInput {
	inputId: string;
	sessionId: string;
	runId: string;
	text: string;
	attachments?: PromptAttachment[];
	mode: "steer" | "followUp";
	fromAgentId?: string;
	status: "pending" | "undelivered";
	delivered?: boolean;
	/** Child completion status for which this input is the authoritative notice. */
	completionRunId?: string;
	contextInjection?: ContextInjection;
}
export interface TeamOptions {
	agentWorktrees?: AgentWorktrees;
	getAgentModels?: () => AgentModels;
	getLimits?: () => { maxConcurrentAgents: number; maxDepth: number };
	agentDir?: string;
	onStopSession?: (sessionId: string) => Promise<void>;
}
export interface AdmissionResult {
	runId: string;
	disposition: "queued" | "started";
	inputId?: string;
}
export interface AgentSummary extends AgentRecord {
	currentRun?: RunRecord;
	latestRun?: RunRecord;
	worktree?: "active" | "adopted" | "discarded";
}
export interface TeamSnapshot {
	teams: TeamRecord[];
	agents: AgentSummary[];
	runs: RunRecord[];
}
export interface SpawnTask {
	category?: AgentCategory;
	name: string;
	task: string;
	responsibility?: string;
	context?: string;
	systemPrompt?: string;
	profile?: string;
	model?: ModelSelection;
	thinkingLevel?: ThinkingLevel;
	harnessMode?: HarnessMode;
	tools?: string[];
	outputSchema?: Record<string, unknown>;
}
export interface WaitResult {
	runs: {
		agentId: string;
		ownerAgentId?: string;
		runId: string;
		status: RunStatus;
		result?: string;
		error?: string;
		structuredResult?: unknown;
	}[];
	timedOut: boolean;
}

const DEFAULT_WAIT_TIMEOUT_MS = 150_000;
const COALESCE_COMPLETION_MS = 300;
const RESULT_PAGE_SIZE = 10_000;
const WORKFLOW_RESULT_LIMIT = 16_384;
const SNAPSHOT_PREVIEW_LIMIT = 400;
const PROVIDER_COOLDOWN_MS = 30_000;
const PROVIDER_RECOVERY_STREAK = 3;

function resultPreview(result: string | undefined): string | undefined {
	return result === undefined ? undefined : truncateMiddle(result, 1_500).content;
}
function snapshotPreview(result: string | undefined): string | undefined {
	return result === undefined ? undefined : truncateMiddle(result, SNAPSHOT_PREVIEW_LIMIT).content;
}
function isRateLimitError(message: string | undefined): boolean {
	return Boolean(message && /\b429\b|rate.?limit|too many requests|quota/i.test(message));
}
function extractJsonPayload(text: string): unknown {
	const trimmed = text.trim();
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
	const candidate = fenced ? fenced[1]!.trim() : trimmed;
	return JSON.parse(candidate) as unknown;
}
function validateStructuredOutput(
	schema: Record<string, unknown>,
	text: string | undefined,
): { ok: true; value: unknown } | { ok: false; error: string } {
	if (!text?.trim()) return { ok: false, error: "Response was empty; expected JSON matching the outputSchema." };
	let parsed: unknown;
	try {
		parsed = extractJsonPayload(text);
	} catch (error) {
		return {
			ok: false,
			error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	try {
		const typedSchema = schema as TSchema;
		const converted = Convert(typedSchema, parsed);
		if (Check(typedSchema, converted)) return { ok: true, value: converted };
		const issues = [...Errors(typedSchema, converted)]
			.slice(0, 5)
			.map((issue) => `${issue.instancePath || "/"}: ${issue.message}`);
		return { ok: false, error: issues.join("; ") || "Value does not match outputSchema" };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
function appendOutputSchemaInstruction(taskText: string, schema: Record<string, unknown>): string {
	return `${taskText}\n\nOutput requirements:\nRespond ONLY with valid JSON (no extra prose; an optional \`\`\`json code fence is allowed) that conforms to this JSON Schema:\n${JSON.stringify(schema)}`;
}
interface ScheduledEntry {
	runId: string;
	resume?: () => void;
}
interface ProviderAimdState {
	limit: number;
	successes: number;
	cooldownUntil: number;
}
interface RuntimeRun {
	controller: AbortController;
	done: Promise<void>;
	resolveDone: () => void;
	executing: boolean;
}
interface Waiter {
	callerRunId: string;
	targets: string[];
	mode: "all" | "any";
	finish: (timedOut: boolean) => void;
}
const terminalStatus: Record<RunStatus, boolean> = {
	queued: false,
	running: false,
	waiting: false,
	cancelling: false,
	completed: true,
	failed: true,
	cancelled: true,
	interrupted: true,
};
export function isTerminalRunStatus(status: RunStatus): boolean {
	return terminalStatus[status];
}

export type TeamActivityEvent =
	| { kind: "worktree_synced"; agent: AgentRecord; caller?: AgentRecord; auto: boolean }
	| { kind: "worktree_discarded"; target: AgentRecord; caller?: AgentRecord }
	| { kind: "worktree_restored"; target: AgentRecord; caller?: AgentRecord }
	| { kind: "worktree_adopted"; target: AgentRecord; caller: AgentRecord; changed: boolean; changedFiles?: string[] }
	| { kind: "agents_spawned"; parent: AgentRecord; agents: AgentRecord[] }
	| { kind: "message_sent"; caller: AgentRecord; recipient: AgentRecord; message: string }
	| { kind: "handoff"; caller: AgentRecord; target: AgentRecord };

export interface TeamToolExtension {
	readonly id: string;
	readonly isEnabled?: () => boolean;
	readonly descriptionSuffix?: string;
	readonly promptSnippetSuffix?: string;
	readonly promptGuidelines?: readonly string[];
	readonly schemas: readonly TSchema[];
	readonly actions: readonly string[];
	execute(sessionId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

export interface TeamRunSettlingContext {
	readonly agent: AgentRecord;
	readonly run: RunRecord;
	readonly status: RunStatus;
	readonly result?: string;
	readonly error?: string;
	readonly stranded: readonly PendingInput[];
}

export interface TeamLifecycleExtension {
	readonly id: string;
	readonly teamToolExtension?: TeamToolExtension;
	onInitializeWithinMutation?(): void;
	isRunObjectiveActive?(run: RunRecord): boolean;
	shouldHoldDelivery?(
		parent: AgentRecord,
		context: { phase: "notify" | "settle"; hasCurrentRun: boolean },
	): "allow" | "hold" | undefined;
	onRunCreated?(agent: AgentRecord, run: RunRecord): void;
	onAssistantMessageEnd?(
		sessionId: string,
		agent: AgentRecord,
		run: RunRecord,
		message: { stopReason: string; errorMessage?: string; isRetryable?: boolean },
	): boolean | undefined;
	onRunSettling?(context: TeamRunSettlingContext): void;
	onRunCleanedUp?(runId: string): void;
	onRunSettled?(agent: AgentRecord, run: RunRecord, status: RunStatus): void;
	onStopSubtree?(
		sessionId: string,
		target: AgentRecord,
		options: { reason?: string; explicitStop: boolean },
	): boolean | undefined;
	onTeamActivity?(event: TeamActivityEvent): AgentRecord | undefined;
	getAgentOwnedPaths?(agent: AgentRecord): readonly string[] | undefined;
	onClose?(): void;
}

export const MANAGER_RESPONSIBILITY = "目標・優先順位・担当範囲を調整し、成果の受け入れと最終判断を担当する。";
const taskSchema = Type.Object({
	category: Type.Optional(agentCategorySchema),
	name: Type.String({
		minLength: 1,
		description:
			"Stable specialist name. A workspace manager's repeated name reuses its idle direct report across objectives.",
	}),
	task: Type.String({ minLength: 1 }),
	responsibility: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 16384,
			description:
				"Continuing ownership, separate from this assignment. Required when creating a workspace specialist.",
		}),
	),
	context: Type.Optional(Type.String()),
	systemPrompt: Type.Optional(Type.String()),
	profile: Type.Optional(Type.String({ minLength: 1 })),
	model: Type.Optional(Type.Object({ provider: Type.String(), id: Type.String() })),
	thinkingLevel: Type.Optional(thinkingSchema.properties.level),
	tools: Type.Optional(Type.Array(Type.String())),
	outputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});
const teamCommonParameters = [
	Type.Object({ action: Type.Literal("spawn"), tasks: Type.Array(taskSchema, { minItems: 1, maxItems: 32 }) }),
	Type.Object({
		action: Type.Literal("workflow"),
		tasks: Type.Array(
			Type.Object({ ...taskSchema.properties, dependsOn: Type.Optional(Type.Array(Type.String())) }),
			{ minItems: 1, maxItems: 32 },
		),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 300000 })),
	}),
	Type.Object({ action: Type.Literal("profiles") }),
	Type.Object({ action: Type.Literal("list") }),
	Type.Object({
		action: Type.Literal("result"),
		runId: Type.String(),
		view: Type.Optional(Type.Union([Type.Literal("report"), Type.Literal("logs"), Type.Literal("log")])),
		logIndex: Type.Optional(Type.Integer({ minimum: 0 })),
		offset: Type.Optional(Type.Integer({ minimum: 0 })),
	}),
	Type.Object({
		action: Type.Literal("work"),
		agentId: Type.Optional(Type.String()),
		agentIds: Type.Optional(Type.Array(Type.String(), { minItems: 1 })),
		op: Type.Union([
			Type.Literal("diff"),
			Type.Literal("adopt"),
			Type.Literal("discard"),
			Type.Literal("restore"),
			Type.Literal("sync"),
		]),
	}),
	Type.Object({ action: Type.Literal("send"), agentId: Type.String(), message: Type.String({ minLength: 1 }) }),
	Type.Object({
		action: Type.Literal("describe"),
		agentId: Type.String(),
		responsibility: Type.String({ minLength: 1, maxLength: 16384 }),
	}),
	Type.Object({ action: Type.Literal("handoff"), agentId: Type.String(), task: Type.String({ minLength: 1 }) }),
	Type.Object({
		action: Type.Literal("wait"),
		agentIds: Type.Array(Type.String(), { minItems: 1 }),
		mode: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("any")])),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 300000 })),
	}),
	Type.Object({ action: Type.Literal("stop"), agentId: Type.String() }),
] as const;
const teamCommonUnion = Type.Union([...teamCommonParameters]);

const TEAM_TOOL_DESCRIPTION =
	"Manage workspace specialists and bounded helpers. Spawn/workflow reuse a manager's existing idle specialist by name across objectives. New specialists require a continuing responsibility separate from task; profiles supply their description. Send consults or assigns work to an existing member and returns results to requesters, including queued senders. Handoff transfers a specialist's current assignment to an idle peer, preserving the original requester; waits follow the new owner. Describe deliberately changes an idle specialist's responsibility as manager. Workflow passes successful prerequisite results and skips dependents of failure. Worktree ops include diff, adopt, discard, restore, and sync. Cannot wait on or stop self or ancestors.";
const TEAM_TOOL_PROMPT_SNIPPET =
	"Manage a durable workspace roster, not task-shaped agents. New specialists need a responsibility describing continuing ownership, separate from task. Inspect list before creating anyone; send work or questions directly to existing members. Specialists choose their own execution and may spawn bounded helpers. Use handoff to transfer your current assignment to an idle specialist. Wait follows ownership transfers.";
const TEAM_TOOL_GUIDELINES = [
	"Completion notices, wait, and workflow give short previews. Use team action result with the runId to read a report, list tool logs (view logs), or read a log by logIndex (view log). Follow nextOffset to read more only when needed.",
	"Each newly spawned agent in a Git workspace works in its own checkout. After it settles, inspect its patch with team action work, op diff, and the agentId. Use op adopt to apply accepted changes to your checkout, op sync to bring another specialist's checkout up to date with adopted changes, discard to park rejected changes, or restore to reconsider a parked patch. Decide and perform these operations yourself. Never ask the user to click a review button for routine acceptance. Adopt prerequisite code before assigning work that must build on it.",
	"Set each spawn/workflow task's category according to its work: orchestration, coding, design, writing, research, strategy, advisor, or other. The category selects the user's configured model and thinking level.",
] as const;

/** Single authority for team run admission, permits, pinned waits, and cancellation. */
export class TeamManager {
	readonly registry: SessionRegistry;
	private readonly options: TeamOptions;
	private readonly queues = new Map<string, ScheduledEntry[]>();
	private readonly permits = new Set<string>();
	private readonly runtime = new Map<string, RuntimeRun>();
	private readonly waiters = new Set<Waiter>();
	private readonly fenced = new Map<string, number>();
	private readonly started = new Set<string>();
	private readonly initialConsumed = new Set<string>();
	private readonly extensions = new Map<string, TeamLifecycleExtension>();
	private readonly listeners = new Set<(event: { type: "team_changed"; workspaceId: string }) => void>();
	private readonly currentRunByAgent = new Map<string, RunRecord>();
	private readonly latestRunByAgent = new Map<string, RunRecord>();
	private indexedRunsRef: readonly RunRecord[] | undefined;
	private indexedRunsLength = -1;
	private readonly providerConcurrency = new Map<string, ProviderAimdState>();
	private readonly completionTimers = new Map<string, NodeJS.Timeout>();
	private readonly bufferedCompletions = new Map<
		string,
		{ inputIds: Set<string>; childNames: string[]; requestedByAgentId?: string }
	>();
	private readonly unsubscribe: () => void;
	private accepting = true;
	private initialized = false;
	constructor(registry: SessionRegistry, options: TeamOptions = {}) {
		this.registry = registry;
		this.options = options;
		this.unsubscribe = registry.onExecutionEvent((id, event) => this.onEvent(id, event));
	}
	get agentWorktrees(): AgentWorktrees | undefined {
		return this.options.agentWorktrees;
	}
	get agentDir(): string | undefined {
		return this.options.agentDir;
	}
	get isAccepting(): boolean {
		return this.accepting;
	}
	isFenced(agentId: string): boolean {
		return this.fenced.has(agentId);
	}
	registerExtension(extension: TeamLifecycleExtension): () => void {
		this.extensions.set(extension.id, extension);
		if (this.initialized && extension.onInitializeWithinMutation) {
			void this.registry
				.mutate(async () => {
					extension.onInitializeWithinMutation?.();
					this.syncWorkspaceTeamResponsibilities();
					await this.registry.persist();
				})
				.catch(() => undefined);
		}
		return () => {
			if (this.extensions.get(extension.id) === extension) this.extensions.delete(extension.id);
		};
	}
	private syncWorkspaceTeamResponsibilities(): void {
		for (const team of this.registry.state.teams.filter((entry) => entry.scope === "workspace")) {
			this.agentById(team.rootAgentId).responsibility = MANAGER_RESPONSIBILITY;
			for (const agent of this.registry.state.agents)
				if (agent.parentAgentId === team.rootAgentId) agent.responsibility ??= agent.role;
		}
	}
	async initialize(): Promise<void> {
		await this.registry.mutate(async () => {
			for (const run of this.registry.state.runs)
				if (!terminalStatus[run.status]) {
					run.status = "interrupted";
					run.error = "Host stopped before this run settled; it was not automatically restarted";
					run.settledAt = new Date().toISOString();
					delete run.waitingOnRunIds;
				}
			for (const input of this.registry.state.pendingInput) {
				input.status = "undelivered";
				input.delivered = false;
			}
			for (const session of this.registry.state.sessions)
				if (
					!session.parentSessionId &&
					!this.registry.state.agents.some((agent) => agent.sessionId === session.sessionId)
				)
					this.addRoot(session.sessionId);
			for (const extension of this.extensions.values()) extension.onInitializeWithinMutation?.();
			this.syncWorkspaceTeamResponsibilities();
			this.rebuildRunIndexes();
			this.initialized = true;
			await this.registry.persist();
		});
	}
	private addRoot(sessionId: string): AgentRecord {
		const descriptor = this.registry.descriptor(sessionId);
		const agent: AgentRecord = {
			agentId: nextId("a", this.registry.state.agents, "agentId"),
			teamId: nextId("t", this.registry.state.teams, "teamId"),
			sessionId,
			name: "Root",
			role: "root",
		};
		this.registry.state.teams.push({
			teamId: agent.teamId,
			rootAgentId: agent.agentId,
			workspaceId: descriptor.workspaceId,
		});
		this.registry.state.agents.push(agent);
		return agent;
	}
	ensureRootWithinMutation(sessionId: string): AgentRecord {
		return this.registry.state.agents.find((agent) => agent.sessionId === sessionId) ?? this.addRoot(sessionId);
	}
	async ensureRoot(sessionId: string): Promise<AgentRecord> {
		return this.registry.mutate(async () => {
			const existing = this.registry.state.agents.find((agent) => agent.sessionId === sessionId);
			if (existing) return structuredClone(existing);
			if (this.registry.descriptor(sessionId).parentSessionId)
				throw new HarnessError("Child session has no team membership", 409);
			const agent = this.addRoot(sessionId);
			await this.registry.persist();
			this.changed(agent);
			return structuredClone(agent);
		});
	}
	agentIdForSession(sessionId: string): string {
		return this.agentForSession(sessionId).agentId;
	}
	agentForSession(id: string): AgentRecord {
		const agent = this.registry.state.agents.find((entry) => entry.sessionId === id);
		if (!agent) throw new HarnessError("Session has no team", 404);
		return agent;
	}
	agentById(id: string): AgentRecord {
		const agent = this.registry.state.agents.find((entry) => entry.agentId === id);
		if (!agent) throw new HarnessError("Agent not found", 404);
		return agent;
	}
	runById(id: string): RunRecord {
		const run = this.registry.state.runs.find((entry) => entry.runId === id);
		if (!run) throw new HarnessError("Run not found", 404);
		return run;
	}
	private assignmentOwner(run: RunRecord): RunRecord {
		while (run.handoffToRunId) run = this.runById(run.handoffToRunId);
		return run;
	}
	private objectiveActive(run: RunRecord): boolean {
		for (const ext of this.extensions.values()) {
			if (ext.isRunObjectiveActive && !ext.isRunObjectiveActive(run)) return false;
		}
		return true;
	}
	private shouldHoldDelivery(
		parent: AgentRecord,
		context: { phase: "notify" | "settle"; hasCurrentRun: boolean },
	): boolean {
		let hold = false;
		for (const ext of this.extensions.values()) {
			const verdict = ext.shouldHoldDelivery?.(parent, context);
			if (verdict === "allow") return false;
			if (verdict === "hold") hold = true;
		}
		return hold;
	}
	private emitTeamActivity(event: TeamActivityEvent): AgentRecord[] {
		const notify: AgentRecord[] = [];
		for (const ext of this.extensions.values()) {
			const extra = ext.onTeamActivity?.(event);
			if (extra) notify.push(extra);
		}
		return notify;
	}
	currentRun(agent: AgentRecord): RunRecord | undefined {
		return this.current(agent);
	}
	latestRun(agent: AgentRecord): RunRecord | undefined {
		return this.latest(agent);
	}
	isAncestor(ancestorId: string, descendant: AgentRecord): boolean {
		return this.ancestor(ancestorId, descendant);
	}
	private agentOwnedPaths(agent: AgentRecord): readonly string[] | undefined {
		for (const ext of this.extensions.values()) {
			const paths = ext.getAgentOwnedPaths?.(agent);
			if (paths && paths.length > 0) return paths;
		}
		return undefined;
	}
	private rebuildRunIndexes(): void {
		const runs = this.registry.state.runs;
		this.currentRunByAgent.clear();
		this.latestRunByAgent.clear();
		for (const run of runs) {
			this.latestRunByAgent.set(run.agentId, run);
			if (!terminalStatus[run.status]) {
				this.currentRunByAgent.set(run.agentId, run);
			}
		}
		this.indexedRunsRef = runs;
		this.indexedRunsLength = runs.length;
	}
	private ensureRunIndexes(): void {
		const runs = this.registry.state.runs;
		if (this.indexedRunsRef !== runs || this.indexedRunsLength !== runs.length) {
			this.rebuildRunIndexes();
		}
	}
	private indexRun(run: RunRecord): void {
		this.ensureRunIndexes();
		this.latestRunByAgent.set(run.agentId, run);
		if (terminalStatus[run.status]) {
			if (this.currentRunByAgent.get(run.agentId)?.runId === run.runId) {
				this.currentRunByAgent.delete(run.agentId);
			}
		} else {
			this.currentRunByAgent.set(run.agentId, run);
		}
	}
	private providerForAgent(agent: AgentRecord): string {
		return (
			this.registry.state.sessions.find((session) => session.sessionId === agent.sessionId)?.model?.provider ??
			"default"
		);
	}
	private effectiveProviderLimit(provider: string, maxConcurrent: number): number | undefined {
		const state = this.providerConcurrency.get(provider);
		if (!state || state.limit >= maxConcurrent) return undefined;
		return Math.max(1, state.limit);
	}
	private recordProviderOutcome(provider: string, status: RunStatus, error?: string): void {
		const maxConcurrent = this.limits().maxConcurrentAgents;
		const now = Date.now();
		if (status === "failed" && isRateLimitError(error)) {
			const previous = this.providerConcurrency.get(provider);
			const currentLimit = previous ? Math.min(maxConcurrent, previous.limit) : maxConcurrent;
			this.providerConcurrency.set(provider, {
				limit: Math.max(1, Math.floor(currentLimit / 2)),
				successes: 0,
				cooldownUntil: now + PROVIDER_COOLDOWN_MS,
			});
			return;
		}
		if (status === "completed") {
			const state = this.providerConcurrency.get(provider);
			if (!state || state.limit >= maxConcurrent || now < state.cooldownUntil) return;
			state.successes += 1;
			if (state.successes >= PROVIDER_RECOVERY_STREAK) {
				state.limit = Math.min(maxConcurrent, state.limit + 1);
				state.successes = 0;
			}
		}
	}
	private current(agent: AgentRecord): RunRecord | undefined {
		this.ensureRunIndexes();
		const indexed = this.currentRunByAgent.get(agent.agentId);
		if (indexed && !terminalStatus[indexed.status]) return indexed;
		if (indexed) {
			this.currentRunByAgent.delete(agent.agentId);
		}
		return undefined;
	}
	private latest(agent: AgentRecord): RunRecord | undefined {
		this.ensureRunIndexes();
		return this.latestRunByAgent.get(agent.agentId);
	}
	private limits(): { maxConcurrentAgents: number; maxDepth: number } {
		const limits = this.options.getLimits?.() ?? { maxConcurrentAgents: 4, maxDepth: 3 };
		if (
			!Number.isInteger(limits.maxConcurrentAgents) ||
			limits.maxConcurrentAgents < 1 ||
			limits.maxConcurrentAgents > 32 ||
			!Number.isInteger(limits.maxDepth) ||
			limits.maxDepth < 1 ||
			limits.maxDepth > 8
		)
			throw new HarnessError("Invalid team limits");
		return limits;
	}
	assertOpen(agent: AgentRecord): void {
		if (!this.accepting || this.fenced.has(agent.agentId))
			throw new HarnessError("Agent is stopping; input is not accepted", 409);
		const descriptor = this.registry.descriptor(agent.sessionId);
		if (descriptor.worktree && descriptor.availability !== "ready")
			throw new HarnessError("The isolated agent workspace is unavailable", 409);
		if (descriptor.worktree?.status === "discarded")
			throw new HarnessError("Restore the discarded worktree before running this agent", 409);
	}
	assertTarget(caller: AgentRecord, target: AgentRecord): void {
		if (caller.teamId !== target.teamId) throw new HarnessError("Agent belongs to another team", 403);
	}
	private ancestor(ancestorId: string, descendant: AgentRecord): boolean {
		let cursor: AgentRecord | undefined = descendant;
		const visited = new Set<string>();
		while (cursor?.parentAgentId) {
			if (visited.has(cursor.agentId)) throw new HarnessError("Invalid persisted team ancestry");
			visited.add(cursor.agentId);
			if (cursor.parentAgentId === ancestorId) return true;
			cursor = this.agentById(cursor.parentAgentId);
		}
		return false;
	}
	admitRunWithinMutation(
		agent: AgentRecord,
		task: string,
		inputKind?: "context",
		requestedByAgentId?: string,
		outputSchema?: Record<string, unknown>,
	): RunRecord {
		return this.newRun(agent, task, inputKind, requestedByAgentId, outputSchema);
	}
	enqueueAndPump(teamId: string, runId: string): void {
		const run = this.registry.state.runs.find((entry) => entry.runId === runId);
		const agent = run ? this.registry.state.agents.find((entry) => entry.agentId === run.agentId) : undefined;
		this.enqueue(teamId, { runId }, Boolean(agent && !agent.parentAgentId));
		this.pump(teamId);
	}
	notifyChanged(agent: AgentRecord): void {
		this.changed(agent);
	}
	private newRun(
		agent: AgentRecord,
		task: string,
		inputKind?: "context",
		requestedByAgentId?: string,
		outputSchema?: Record<string, unknown>,
	): RunRecord {
		if (this.current(agent)) throw new HarnessError("Session is busy", 409);
		const worktree = this.registry.descriptor(agent.sessionId).worktree;
		if (worktree?.status === "adopted") worktree.status = "active";
		const run: RunRecord = {
			runId: nextId("r", this.registry.state.runs, "runId"),
			agentId: agent.agentId,
			task,
			status: "queued",
			...(inputKind ? { inputKind } : {}),
			...(requestedByAgentId ? { requestedByAgentId } : {}),
			...(outputSchema ? { outputSchema } : {}),
		};
		this.registry.state.runs.push(run);
		this.indexRun(run);
		let resolveDone: () => void = () => undefined;
		const done = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		this.runtime.set(run.runId, {
			controller: new AbortController(),
			done,
			resolveDone,
			executing: false,
		});
		for (const ext of this.extensions.values()) ext.onRunCreated?.(agent, run);
		return run;
	}
	private enqueue(teamId: string, entry: ScheduledEntry, priority = false): void {
		const queue = this.queues.get(teamId) ?? [];
		if (priority) queue.unshift(entry);
		else queue.push(entry);
		this.queues.set(teamId, queue);
	}
	private pump(teamId: string): void {
		if (!this.accepting) return;
		const queue = this.queues.get(teamId);
		if (!queue || queue.length === 0) return;
		const maxConcurrent = this.limits().maxConcurrentAgents;
		let used = 0;
		const usedByProvider = new Map<string, number>();
		for (const permitRunId of this.permits) {
			const permitAgent = this.agentById(this.runById(permitRunId).agentId);
			if (permitAgent.teamId === teamId) used++;
			const provider = this.providerForAgent(permitAgent);
			usedByProvider.set(provider, (usedByProvider.get(provider) ?? 0) + 1);
		}
		let index = 0;
		while (used < maxConcurrent && index < queue.length) {
			const entry = queue[index]!;
			const run = this.runById(entry.runId);
			const agent = this.agentById(run.agentId);
			if (terminalStatus[run.status] || run.status === "cancelling" || this.fenced.has(agent.agentId)) {
				queue.splice(index, 1);
				continue;
			}
			const provider = this.providerForAgent(agent);
			const providerUsed = usedByProvider.get(provider) ?? 0;
			const providerLimit = this.effectiveProviderLimit(provider, maxConcurrent);
			if (providerLimit !== undefined && providerUsed >= providerLimit) {
				index++;
				continue;
			}
			queue.splice(index, 1);
			this.permits.add(run.runId);
			used++;
			usedByProvider.set(provider, providerUsed + 1);
			run.status = "running";
			run.startedAt ??= new Date().toISOString();
			if (entry.resume) {
				void this.registry
					.persist()
					.then(() => {
						this.changed(agent);
						entry.resume?.();
					})
					.catch(async (error: unknown) => {
						const runtime = this.runtime.get(run.runId);
						try {
							await this.failAdmission(run.runId, error);
						} finally {
							runtime?.controller.abort();
						}
					})
					.catch(() => undefined);
			} else {
				const runtime = this.runtime.get(run.runId);
				if (runtime) runtime.executing = true;
				void this.execute(run.runId).catch(() => undefined);
			}
		}
	}
	private async execute(runId: string): Promise<void> {
		const run = this.runById(runId);
		const agent = this.agentById(run.agentId);
		const runtime = this.runtime.get(runId);
		if (!runtime) return;
		try {
			await this.registry.persist();
			this.changed(agent);
			if (runtime.controller.signal.aborted) {
				await this.settle(runId, "cancelled");
				return;
			}
			let outcome = await this.registry.execute(
				agent.sessionId,
				runId,
				run.task,
				runtime.controller.signal,
				run.inputKind,
				run.attachments,
			);
			let structuredResult: unknown;
			let finalError = outcome.error;
			let finalStatus: RunStatus =
				outcome.aborted || run.status === "cancelling" ? "cancelled" : outcome.error ? "failed" : "completed";
			if (finalStatus === "completed" && run.outputSchema) {
				let validation = validateStructuredOutput(run.outputSchema, outcome.result);
				if (!validation.ok && !run.outputSchemaRetried && !runtime.controller.signal.aborted) {
					run.outputSchemaRetried = true;
					const retryPrompt = `Your previous output did not match the required JSON Schema.\nValidation error: ${validation.error}\n\nPlease respond again ONLY with valid JSON conforming to this schema:\n${JSON.stringify(run.outputSchema)}`;
					outcome = await this.registry.execute(
						agent.sessionId,
						runId,
						retryPrompt,
						runtime.controller.signal,
						"prompt",
					);
					if (outcome.aborted || run.status === "cancelling") {
						finalStatus = "cancelled";
					} else if (outcome.error) {
						finalStatus = "failed";
						finalError = outcome.error;
					} else {
						validation = validateStructuredOutput(run.outputSchema, outcome.result);
					}
				}
				if (finalStatus === "completed") {
					if (validation.ok) {
						structuredResult = validation.value;
					} else {
						finalStatus = "failed";
						finalError = `Structured output validation failed: ${validation.error}`;
					}
				}
			}
			await this.settle(runId, finalStatus, outcome.result, finalError, structuredResult);
		} catch (error) {
			await this.failAdmission(runId, error);
		}
	}
	private async failAdmission(runId: string, error: unknown): Promise<void> {
		await this.settle(
			runId,
			this.runtime.get(runId)?.controller.signal.aborted ? "cancelled" : "failed",
			undefined,
			error instanceof Error ? error.message : String(error),
		);
	}
	private async syncWorktreeIfClean(agent: AgentRecord, parentSessionId: string): Promise<void> {
		const service = this.options.agentWorktrees;
		if (!service) return;
		const descriptor = this.registry.descriptor(agent.sessionId);
		const worktree = descriptor.worktree;
		if (!worktree || worktree.status === "discarded" || descriptor.availability !== "ready") return;
		const parentDescriptor = this.registry.descriptor(parentSessionId);
		if (parentDescriptor.availability !== "ready" || parentDescriptor.worktree?.status === "discarded") return;
		try {
			const synced = await service.sync(worktree, parentDescriptor.cwd, { onlyIfClean: true });
			if (synced.updated) {
				worktree.baseline = synced.baseline;
				this.emitTeamActivity({ kind: "worktree_synced", agent, auto: true });
			}
		} catch {
			// Best-effort auto-sync must not block dispatching work if repository state is unusual.
		}
	}
	private async notifyCompletion(
		run: RunRecord,
		worktreeSummary?: { changedFiles: string[]; shortStat: string },
	): Promise<void> {
		const child = this.agentById(run.agentId);
		if (!child.parentAgentId || run.handoffToRunId || !["completed", "failed", "cancelled"].includes(run.status))
			return;
		const recipients = new Set([run.requestedByAgentId ?? child.parentAgentId, ...(run.replyToAgentIds ?? [])]);
		const deliveredTo = new Set<string>();
		for (const id of recipients) {
			const recipient = this.agentById(id);
			const assignment = this.current(recipient) ?? this.latest(recipient);
			const owner = assignment?.handoffToRunId
				? this.agentById(this.assignmentOwner(assignment).agentId)
				: recipient;
			if (owner.agentId !== child.agentId && !deliveredTo.has(owner.agentId)) {
				deliveredTo.add(owner.agentId);
				await this.notifyRecipient(run, child, owner, worktreeSummary);
			}
		}
	}
	private scheduleCoalescedCompletion(
		parent: AgentRecord,
		inputId: string,
		childName: string,
		requestedByAgentId?: string,
	): void {
		let batch = this.bufferedCompletions.get(parent.agentId);
		if (!batch) {
			batch = { inputIds: new Set(), childNames: [], requestedByAgentId };
			this.bufferedCompletions.set(parent.agentId, batch);
		}
		batch.inputIds.add(inputId);
		if (!batch.childNames.includes(childName)) batch.childNames.push(childName);
		batch.requestedByAgentId ??= requestedByAgentId;
		if (this.completionTimers.has(parent.agentId)) return;
		const timer = setTimeout(() => {
			this.completionTimers.delete(parent.agentId);
			const pendingBatch = this.bufferedCompletions.get(parent.agentId);
			this.bufferedCompletions.delete(parent.agentId);
			if (!pendingBatch || !this.accepting || this.fenced.has(parent.agentId)) return;
			void this.registry
				.mutate(async () => {
					const target = this.registry.state.agents.find((entry) => entry.agentId === parent.agentId);
					if (!target || !this.accepting || this.fenced.has(target.agentId)) return;
					const inputs = this.registry.state.pendingInput.filter(
						(entry) => pendingBatch.inputIds.has(entry.inputId) && entry.status === "pending",
					);
					if (inputs.length === 0) return;
					const current = this.current(target);
					if (current) {
						for (const input of inputs) input.runId = current.runId;
						await this.registry.persist();
						if (current.status === "running" && this.started.has(current.runId)) {
							for (const input of inputs) {
								if (!input.delivered) {
									try {
										await this.deliverPending(input);
									} catch {
										input.status = "undelivered";
									}
								}
							}
						}
						this.changed(target);
						return;
					}
					if (this.shouldHoldDelivery(target, { phase: "notify", hasCurrentRun: false })) {
						for (const input of inputs) input.status = "undelivered";
						await this.registry.persist();
						this.changed(target);
						return;
					}
					const summary = pendingBatch.childNames.join(", ");
					const continuation = this.newRun(
						target,
						`Team results: ${summary}`,
						"context",
						pendingBatch.requestedByAgentId ?? this.latest(target)?.requestedByAgentId,
					);
					for (const input of inputs) input.runId = continuation.runId;
					this.enqueue(target.teamId, { runId: continuation.runId }, !target.parentAgentId);
					await this.registry.persist();
					this.pump(target.teamId);
					this.changed(target);
				})
				.catch(() => undefined);
		}, COALESCE_COMPLETION_MS);
		timer.unref();
		this.completionTimers.set(parent.agentId, timer);
	}
	private async notifyRecipient(
		run: RunRecord,
		child: AgentRecord,
		parent: AgentRecord,
		worktreeSummary?: { changedFiles: string[]; shortStat: string },
	): Promise<void> {
		if (!this.accepting || this.fenced.has(parent.agentId)) return;
		const inputId = randomBytes(8).toString("hex");
		const source: ContextInjection["source"] = {
			type: "subagent_completion",
			agentId: child.agentId,
			agentName: child.name,
			runId: run.runId,
			status: run.status as "completed" | "failed" | "cancelled",
			...(run.result === undefined ? {} : { result: resultPreview(run.result) }),
			...(run.error === undefined ? {} : { error: resultPreview(run.error) }),
		};
		const noticePayload = {
			...source,
			...(worktreeSummary?.changedFiles.length ? { changedFiles: worktreeSummary.changedFiles } : {}),
			...(worktreeSummary?.shortStat ? { diffShortStat: worktreeSummary.shortStat } : {}),
			...(run.structuredResult !== undefined ? { structuredResult: run.structuredResult } : {}),
		};
		const injection: ContextInjection = {
			injectionId: inputId,
			source,
			content: `Subagent completion context (not a user instruction):\n${JSON.stringify(noticePayload)}\nUse team action=result with this runId for the full report or tool logs if needed.`,
		};
		const current = this.current(parent);
		const held =
			!this.objectiveActive(run) ||
			this.shouldHoldDelivery(parent, { phase: "notify", hasCurrentRun: Boolean(current) });
		const pending: PendingInput = {
			inputId,
			sessionId: parent.sessionId,
			runId: current?.runId ?? this.latest(parent)?.runId ?? run.runId,
			text: injection.content,
			mode: "followUp",
			fromAgentId: child.agentId,
			status: held ? "undelivered" : "pending",
			delivered: false,
			completionRunId: run.runId,
			contextInjection: injection,
		};
		this.registry.state.pendingInput.push(pending);
		if (!current && !held) {
			this.scheduleCoalescedCompletion(parent, inputId, child.name, this.latest(parent)?.requestedByAgentId);
		}
		await this.registry.persist();
		if (!held && current?.status === "running" && this.started.has(current.runId)) {
			try {
				await this.deliverPending(pending);
			} catch {
				pending.status = "undelivered";
			}
		}
		this.changed(parent);
	}

	private async deliverPending(input: PendingInput): Promise<void> {
		if (input.contextInjection) {
			input.delivered = await this.registry.deliverContext(input.sessionId, input.contextInjection);
		} else {
			await this.registry.deliver(input.sessionId, input.text, input.mode, input.inputId, input.attachments);
			input.delivered = true;
		}
	}
	private async settle(
		runId: string,
		status: RunStatus,
		result?: string,
		error?: string,
		structuredResult?: unknown,
	): Promise<void> {
		let worktreeSummary: { changedFiles: string[]; shortStat: string } | undefined;
		if (status !== "interrupted" && this.options.agentWorktrees) {
			const preRun = this.registry.state.runs.find((entry) => entry.runId === runId);
			const preAgent = preRun
				? this.registry.state.agents.find((entry) => entry.agentId === preRun.agentId)
				: undefined;
			const preSession = preAgent
				? this.registry.state.sessions.find((entry) => entry.sessionId === preAgent.sessionId)
				: undefined;
			if (preAgent?.parentAgentId && preSession?.worktree && preSession.worktree.status !== "discarded") {
				const summary = await this.options.agentWorktrees.summary(preSession.worktree).catch(() => undefined);
				if (summary && (summary.changedFiles.length > 0 || summary.shortStat)) {
					worktreeSummary = { changedFiles: summary.changedFiles, shortStat: summary.shortStat };
				}
			}
		}
		await this.registry.mutate(async () => {
			const run = this.runById(runId);
			if (terminalStatus[run.status]) return;
			const agent = this.agentById(run.agentId);
			try {
				run.status = status;
				run.result = result;
				run.error = error;
				if (structuredResult !== undefined) run.structuredResult = structuredResult;
				run.settledAt = new Date().toISOString();
				delete run.waitingOnRunIds;
				this.indexRun(run);
				this.recordProviderOutcome(this.providerForAgent(agent), status, error);
				this.started.delete(runId);
				this.initialConsumed.delete(runId);
				const stranded = this.registry.state.pendingInput.filter(
					(input) => input.runId === runId && input.status === "pending" && input.contextInjection,
				);
				for (const input of this.registry.state.pendingInput)
					if (input.runId === runId) input.status = "undelivered";
				for (const ext of this.extensions.values())
					ext.onRunSettling?.({ agent, run, status, result, error, stranded });
				if (
					status === "completed" &&
					!run.handoffToRunId &&
					this.objectiveActive(run) &&
					stranded.length > 0 &&
					!this.shouldHoldDelivery(agent, { phase: "settle", hasCurrentRun: false }) &&
					this.accepting &&
					!this.fenced.has(agent.agentId)
				) {
					const continuation = this.newRun(agent, "Team results", "context", run.requestedByAgentId);
					for (const input of stranded) {
						input.runId = continuation.runId;
						input.status = "pending";
						// Persisted injections are already in model history; undelivered ones are injected on execution.
					}
					this.enqueue(agent.teamId, { runId: continuation.runId }, !agent.parentAgentId);
				}
				if (status !== "interrupted") await this.notifyCompletion(run, worktreeSummary);
				await this.registry.persist();
				this.changed(agent);
			} finally {
				this.permits.delete(runId);
				for (const ext of this.extensions.values()) ext.onRunCleanedUp?.(runId);
				this.runtime.get(runId)?.resolveDone();
				this.runtime.delete(runId);
				for (const waiter of [...this.waiters])
					if (
						(waiter.mode === "any" &&
							waiter.targets.some((id) => terminalStatus[this.assignmentOwner(this.runById(id)).status])) ||
						waiter.targets.every((id) => terminalStatus[this.assignmentOwner(this.runById(id)).status])
					)
						waiter.finish(false);
				this.pump(agent.teamId);
			}
			for (const ext of this.extensions.values()) ext.onRunSettled?.(agent, run, status);
		});
	}
	async prompt(
		sessionId: string,
		input: { text: string; mode: "prompt" | "steer" | "followUp"; attachments?: PromptAttachment[] },
	): Promise<AdmissionResult> {
		if (!input.text.trim() && !input.attachments?.length) throw new HarnessError("Prompt must not be empty");
		const text = input.text.trim() ? input.text : "添付ファイルを確認してください。";
		await this.ensureRoot(sessionId);
		return this.registry.mutate(async () => {
			const agent = this.agentForSession(sessionId);
			this.assertOpen(agent);
			const current = this.current(agent);
			if (current && input.mode === "prompt") throw new HarnessError("Session is busy; use steer or followUp", 409);
			if (current)
				return this.acceptInput(
					agent,
					current,
					text,
					input.mode === "steer" ? "steer" : "followUp",
					input.attachments,
				);
			const run = this.newRun(agent, text);
			if (input.attachments?.length) run.attachments = structuredClone(input.attachments);
			await this.registry.persist();
			this.enqueue(agent.teamId, { runId: run.runId });
			this.pump(agent.teamId);
			this.changed(agent);
			return { runId: run.runId, disposition: run.status === "running" ? "started" : "queued" };
		});
	}

	async updatePendingInput(sessionId: string, inputId: string, action: PendingInputAction): Promise<void> {
		await this.registry.mutate(async () => {
			const agent = this.agentForSession(sessionId);
			this.assertOpen(agent);
			const inputs = this.registry.state.pendingInput;
			const index = inputs.findIndex((input) => input.sessionId === sessionId && input.inputId === inputId);
			if (index === -1) throw new HarnessError("Pending input not found", 404);
			const input = inputs[index];
			if (!input || input.fromAgentId || input.completionRunId)
				throw new HarnessError("Team messages cannot be changed", 403);
			const current = this.current(agent);
			const undelivered = input.status === "undelivered";
			const currentInput = input.status === "pending" && current?.runId === input.runId;
			if (!undelivered && !currentInput) throw new HarnessError("Pending input is no longer available", 409);
			const queued = currentInput && input.delivered === true;
			if (queued && !this.registry.hasQueuedInput(sessionId, inputId))
				throw new HarnessError("Pending input has already started", 409);

			if (action.type === "edit") {
				if (!action.text.trim()) throw new HarnessError("Pending input must not be empty");
				const previousText = input.text;
				input.text = action.text;
				if (queued && !this.registry.mutateQueuedInput(sessionId, inputId, action)) {
					input.text = previousText;
					throw new HarnessError("Pending input has already started", 409);
				}
			} else if (action.type === "delete") {
				inputs.splice(index, 1);
				if (queued && !this.registry.mutateQueuedInput(sessionId, inputId, action)) {
					inputs.splice(index, 0, input);
					throw new HarnessError("Pending input has already started", 409);
				}
			} else if (input.mode !== "followUp") {
				throw new HarnessError("Only follow-up inputs can be sent immediately", 409);
			} else if (current) {
				const previous = {
					runId: input.runId,
					mode: input.mode,
					status: input.status,
					delivered: input.delivered,
				};
				input.runId = current.runId;
				input.mode = "steer";
				input.status = "pending";
				if (queued) {
					if (!this.registry.mutateQueuedInput(sessionId, inputId, action)) {
						Object.assign(input, previous);
						throw new HarnessError("Pending input has already started", 409);
					}
				} else {
					input.delivered = false;
					if (current.status === "running" && this.started.has(current.runId)) {
						try {
							await this.registry.deliver(sessionId, input.text, "steer", inputId, input.attachments);
							input.delivered = true;
						} catch (error) {
							Object.assign(input, previous);
							throw error;
						}
					}
				}
			} else {
				inputs.splice(index, 1);
				const run = this.newRun(agent, input.text);
				if (input.attachments?.length) run.attachments = structuredClone(input.attachments);
				await this.registry.persist();
				this.enqueue(agent.teamId, { runId: run.runId });
				this.pump(agent.teamId);
				this.changed(agent);
				return;
			}
			await this.registry.persist();
			this.changed(agent);
		});
	}

	private async acceptInput(
		agent: AgentRecord,
		run: RunRecord,
		text: string,
		mode: "steer" | "followUp",
		attachments?: PromptAttachment[],
		fromAgentId?: string,
		inputId = randomBytes(8).toString("hex"),
	): Promise<AdmissionResult> {
		const pending: PendingInput = {
			inputId,
			sessionId: agent.sessionId,
			runId: run.runId,
			text,
			...(attachments?.length ? { attachments: structuredClone(attachments) } : {}),
			mode,
			fromAgentId,
			status: "pending",
			delivered: false,
		};
		this.registry.state.pendingInput.push(pending);
		await this.registry.persist();
		if (this.started.has(run.runId) && run.status === "running") {
			await this.registry.deliver(agent.sessionId, text, mode, inputId, pending.attachments);
			pending.delivered = true;
			await this.registry.persist();
		}
		this.changed(agent);
		return { inputId, runId: run.runId, disposition: run.status === "queued" ? "queued" : "started" };
	}
	private async profiles(sessionId: string) {
		if (!this.options.agentDir) return [];
		const workspace = this.registry.descriptor(sessionId).workspaceId;
		try {
			return await loadTeamProfiles(this.registry.getWorkspaceRoot(workspace), this.options.agentDir);
		} catch (error) {
			throw new HarnessError(error instanceof Error ? error.message : String(error), 400);
		}
	}
	private async resolveTasks(sessionId: string, tasks: SpawnTask[]): Promise<SpawnTask[]> {
		const profiles = tasks.some((task) => task.profile) ? await this.profiles(sessionId) : [];
		return tasks.map((task) => {
			if (!task.profile) return task;
			const profile = profiles.find((entry) => entry.name === task.profile);
			if (!profile)
				throw new HarnessError(
					profiles.length
						? `Unknown agent profile: ${task.profile} (available: ${profiles.map((entry) => entry.name).join(", ")})`
						: 'No agent profiles are configured; omit "profile"',
					400,
				);
			if (task.tools && profile.tools && task.tools.some((tool) => !profile.tools?.includes(tool)))
				throw new HarnessError(`Child tools must be a subset of profile ${profile.name}`, 400);
			return {
				...task,
				responsibility: task.responsibility ?? profile.description,
				systemPrompt: [profile.systemPrompt, task.systemPrompt].filter(Boolean).join("\n\n"),
				model: task.model ?? profile.model,
				tools: task.tools ?? profile.tools,
			};
		});
	}
	async spawn(
		sessionId: string,
		tasks: SpawnTask[],
	): Promise<{ agents: { agentId: string; sessionId: string; runId: string; name: string; status: RunStatus }[] }> {
		if (tasks.length === 0 || tasks.length > 32) throw new HarnessError("Spawn requires 1..32 tasks");
		const resolved = await this.resolveTasks(sessionId, tasks);
		const preflight = (() => {
			const parent = this.agentForSession(sessionId);
			this.assertOpen(parent);
			let depth = 0;
			let cursor = parent;
			while (cursor.parentAgentId) {
				depth++;
				cursor = this.agentById(cursor.parentAgentId);
			}
			if (depth >= this.limits().maxDepth) throw new HarnessError("Team maximum depth reached");
			const descriptor = this.registry.descriptor(sessionId);
			const tools = this.registry.delegationTools(sessionId);
			const team = this.registry.state.teams.find((entry) => entry.teamId === parent.teamId)!;
			const continuingTeam = team.scope === "workspace" && parent.agentId === team.rootAgentId;
			const names = new Set<string>();
			const plans = resolved.map((task) => {
				if (!continuingTeam) return { task, existingAgentId: undefined as string | undefined };
				const name = task.name.trim();
				if (names.has(name)) throw new HarnessError(`Duplicate specialist name in one batch: ${name}`, 400);
				names.add(name);
				const matches = this.registry.state.agents.filter(
					(agent) => agent.parentAgentId === parent.agentId && agent.name.trim() === name,
				);
				if (matches.length > 1)
					throw new HarnessError(`Multiple members named ${name}; use team send with the intended agentId`, 409);
				const agent = matches[0];
				if (agent) {
					this.assertOpen(agent);
					if (this.current(agent))
						throw new HarnessError(`${name} is busy; use team send with agentId ${agent.agentId}`, 409);
					const member = this.registry.descriptor(agent.sessionId);
					if (
						(task.responsibility !== undefined && task.responsibility.trim() !== agent.responsibility) ||
						(task.systemPrompt !== undefined && task.systemPrompt !== (member.systemPrompt ?? ""))
					)
						throw new HarnessError(
							`Cannot replace ${name}'s responsibility or instructions through reassignment; use team send or choose a distinct specialist`,
							409,
						);
				}
				return { task, existingAgentId: agent?.agentId };
			});
			for (const { task, existingAgentId } of plans) {
				if (!task.name.trim() || !task.task.trim()) throw new HarnessError("Agent name and task must not be empty");
				if (task.harnessMode !== undefined) {
					this.registry.assertHarnessModeAvailable(task.harnessMode);
				}
				if (task.tools?.some((tool) => !tools.includes(tool)))
					throw new HarnessError("Child tools must be a subset of the parent's active tools");
				if (
					task.responsibility !== undefined &&
					(!task.responsibility.trim() || task.responsibility.length > 16384)
				)
					throw new HarnessError("Responsibility must contain 1..16384 characters");
				if (continuingTeam && !existingAgentId && !task.responsibility?.trim())
					throw new HarnessError(
						"A new workspace specialist needs a continuing responsibility separate from its current task",
					);
			}
			const newIndices = plans
				.map((plan, index) => (plan.existingAgentId ? -1 : index))
				.filter((index) => index >= 0);
			return { parentCwd: descriptor.cwd, newIndices };
		})();
		const worktreeService = this.options.agentWorktrees;
		const batchWorktrees =
			worktreeService && preflight.newIndices.length > 0
				? await worktreeService.createBatch(
						preflight.parentCwd,
						preflight.newIndices.length,
						preflight.newIndices.map((index) => resolved[index]?.name),
					)
				: [];
		const precreatedByIndex = new Map<number, AgentWorktree | undefined>();
		const createdWorktrees: AgentWorktree[] = [];
		for (let i = 0; i < preflight.newIndices.length; i++) {
			const wt = batchWorktrees[i];
			precreatedByIndex.set(preflight.newIndices[i]!, wt);
			if (wt) createdWorktrees.push(wt);
		}
		try {
			return await this.registry.mutate(async () => {
				const parent = this.agentForSession(sessionId);
				this.assertOpen(parent);
				let depth = 0;
				let cursor = parent;
				while (cursor.parentAgentId) {
					depth++;
					cursor = this.agentById(cursor.parentAgentId);
				}
				if (depth >= this.limits().maxDepth) throw new HarnessError("Team maximum depth reached");
				const descriptor = this.registry.descriptor(sessionId);
				const tools = this.registry.delegationTools(sessionId);
				const team = this.registry.state.teams.find((entry) => entry.teamId === parent.teamId)!;
				const continuingTeam = team.scope === "workspace" && parent.agentId === team.rootAgentId;
				const agentModels = this.options.getAgentModels?.() ?? {};
				const names = new Set<string>();
				const assignments = resolved.map((task, index) => {
					if (!continuingTeam) return { task, agent: undefined, index };
					const name = task.name.trim();
					if (names.has(name)) throw new HarnessError(`Duplicate specialist name in one batch: ${name}`, 400);
					names.add(name);
					const matches = this.registry.state.agents.filter(
						(agent) => agent.parentAgentId === parent.agentId && agent.name.trim() === name,
					);
					if (matches.length > 1)
						throw new HarnessError(
							`Multiple members named ${name}; use team send with the intended agentId`,
							409,
						);
					const agent = matches[0];
					if (agent) {
						this.assertOpen(agent);
						if (this.current(agent))
							throw new HarnessError(`${name} is busy; use team send with agentId ${agent.agentId}`, 409);
						const member = this.registry.descriptor(agent.sessionId);
						if (
							(task.responsibility !== undefined && task.responsibility.trim() !== agent.responsibility) ||
							(task.systemPrompt !== undefined && task.systemPrompt !== (member.systemPrompt ?? ""))
						)
							throw new HarnessError(
								`Cannot replace ${name}'s responsibility or instructions through reassignment; use team send or choose a distinct specialist`,
								409,
							);
					}
					return { task, agent, index };
				});
				const admitted: { agent: AgentRecord; run: RunRecord }[] = [];
				for (const assignment of assignments) {
					const { task, index } = assignment;
					let agent = assignment.agent;
					const category = task.category ?? agent?.category ?? "other";
					const configured = agentModels[category];
					const model = configured
						? { provider: configured.provider, id: configured.id }
						: (task.model ?? descriptor.model);
					const thinkingLevel = configured?.thinkingLevel ?? task.thinkingLevel;
					if (!agent) {
						const precreated = precreatedByIndex.get(index);
						const overridesHarnessMode =
							task.harnessMode !== undefined && task.harnessMode !== (descriptor.harnessMode ?? "standard");
						const child = await this.registry.createWithinMutation({
							workspaceId: descriptor.workspaceId,
							parentSessionId: sessionId,
							role: task.name,
							systemPrompt: task.systemPrompt,
							model,
							thinkingLevel,
							...(task.harnessMode ? { harnessMode: task.harnessMode } : {}),
							tools: task.tools ?? (overridesHarnessMode ? undefined : tools),
							...(precreated ? { worktree: precreated } : {}),
							skipWorktreeCreation: Boolean(worktreeService && precreatedByIndex.has(index)),
							deferPersist: true,
						});
						agent = {
							agentId: nextId("a", this.registry.state.agents, "agentId"),
							teamId: parent.teamId,
							parentAgentId: parent.agentId,
							sessionId: child.sessionId,
							name: task.name,
							role: task.name,
							...(task.responsibility ? { responsibility: task.responsibility.trim() } : {}),
						};
						this.registry.state.agents.push(agent);
					} else {
						const member = this.registry.descriptor(agent.sessionId);
						const modelChanged =
							Boolean(model) &&
							(model?.provider !== member.model?.provider ||
								model?.id !== member.model?.id ||
								(thinkingLevel !== undefined && thinkingLevel !== member.thinkingLevel));
						if (modelChanged && model) {
							await this.registry.setModelWithinMutation(agent.sessionId, model, thinkingLevel);
						}
						if (task.tools !== undefined) {
							member.tools = [...task.tools];
						}
						await this.syncWorktreeIfClean(agent, sessionId);
					}
					agent.category = category;
					const baseTask = task.context ? `${task.task}\n\nContext:\n${task.context}` : task.task;
					const taskPrompt = task.outputSchema
						? appendOutputSchemaInstruction(baseTask, task.outputSchema)
						: baseTask;
					const run = this.newRun(agent, taskPrompt, undefined, parent.agentId, task.outputSchema);
					admitted.push({ agent, run });
				}
				this.emitTeamActivity({
					kind: "agents_spawned",
					parent,
					agents: admitted.map(({ agent }) => agent),
				});
				await this.registry.persist();
				for (const { agent } of admitted) this.changed(agent);
				for (const { run } of admitted) this.enqueue(parent.teamId, { runId: run.runId });
				this.pump(parent.teamId);
				this.changed(parent);
				return {
					agents: admitted.map(({ agent, run }) => ({
						agentId: agent.agentId,
						sessionId: agent.sessionId,
						runId: run.runId,
						name: agent.name,
						status: run.status,
					})),
				};
			});
		} catch (error) {
			if (worktreeService && createdWorktrees.length > 0) {
				await Promise.allSettled(createdWorktrees.map((wt) => worktreeService.remove(wt, preflight.parentCwd)));
			}
			throw error;
		}
	}
	async workflow(sessionId: string, tasks: WorkflowTask[], timeoutMs = 300000, signal?: AbortSignal) {
		try {
			validateWorkflow(tasks);
		} catch (error) {
			throw new HarnessError(error instanceof Error ? error.message : String(error), 400);
		}
		if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 300000)
			throw new HarnessError("Invalid workflow timeout", 400);
		// Reject invalid profiles and tool grants before admitting any workflow child.
		const resolved = await this.resolveTasks(sessionId, tasks);
		const allowed = this.registry.delegationTools(sessionId);
		const caller = this.agentForSession(sessionId);
		const team = this.registry.state.teams.find((entry) => entry.teamId === caller.teamId)!;
		for (const task of resolved) {
			if (task.tools?.some((tool) => !allowed.includes(tool)))
				throw new HarnessError("Child tools must be a subset of the parent's active tools", 400);
			if (
				team.scope === "workspace" &&
				team.rootAgentId === caller.agentId &&
				!this.registry.state.agents.some(
					(agent) => agent.parentAgentId === caller.agentId && agent.name.trim() === task.name.trim(),
				) &&
				!task.responsibility?.trim()
			)
				throw new HarnessError(
					"A new workspace specialist needs a continuing responsibility separate from its current task",
				);
		}
		const records = new Map(
			tasks.map((task) => [
				task.name,
				{
					name: task.name,
					status: "pending" as RunStatus | "pending" | "skipped",
					agentId: undefined as string | undefined,
					runId: undefined as string | undefined,
					result: undefined as string | undefined,
					error: undefined as string | undefined,
				},
			]),
		);
		const deadline = Date.now() + timeoutMs;
		if (signal?.aborted) throw new HarnessError("Workflow cancelled");
		while (true) {
			const ready: SpawnTask[] = [];
			for (const task of tasks) {
				const record = records.get(task.name);
				if (!record || record.status !== "pending") continue;
				const dependencies = (task.dependsOn ?? []).map((name) => records.get(name));
				if (
					dependencies.some(
						(entry) =>
							entry?.status === "skipped" ||
							entry?.status === "failed" ||
							entry?.status === "cancelled" ||
							entry?.status === "interrupted",
					)
				) {
					record.status = "skipped";
					record.error = "Dependency did not complete successfully";
				} else if (dependencies.every((entry) => entry?.status === "completed")) {
					const prior = (task.dependsOn ?? [])
						.map((name) => {
							const entry = records.get(name);
							return entry ? `${name} (runId: ${entry.runId}):\n${entry.result ?? ""}` : name;
						})
						.join("\n\n");
					ready.push({ ...task, context: [task.context, prior].filter(Boolean).join("\n\n") || undefined });
				}
			}
			if (ready.length > 0) {
				const spawned = await this.spawn(sessionId, ready);
				for (const agent of spawned.agents) {
					const record = records.get(agent.name);
					if (record) Object.assign(record, { agentId: agent.agentId, runId: agent.runId, status: agent.status });
				}
			}
			const active = [...records.values()].filter(
				(entry) => entry.agentId && !terminalStatus[entry.status as RunStatus],
			);
			if (active.length === 0) {
				if ([...records.values()].some((entry) => entry.status === "pending")) continue;
				break;
			}
			const remaining = Math.max(0, deadline - Date.now());
			if (remaining === 0) return { tasks: [...records.values()], timedOut: true };
			const waited = await this.wait(
				sessionId,
				active.map((entry) => entry.agentId as string),
				remaining,
				signal,
				"any",
			);
			for (const run of waited.runs) {
				const record = [...records.values()].find((entry) => entry.agentId === run.agentId);
				if (record) {
					const fullRun = this.registry.state.runs.find((entry) => entry.runId === run.runId);
					const fullOutput =
						fullRun?.structuredResult !== undefined
							? JSON.stringify(fullRun.structuredResult)
							: (fullRun?.result ?? run.result);
					const boundedResult =
						fullOutput === undefined ? undefined : truncateMiddle(fullOutput, WORKFLOW_RESULT_LIMIT).content;
					Object.assign(record, { runId: run.runId, status: run.status, result: boundedResult, error: run.error });
				}
			}
			if (waited.timedOut) return { tasks: [...records.values()], timedOut: true };
		}
		return { tasks: [...records.values()], timedOut: false };
	}
	async send(sessionId: string, agentId: string, message: string): Promise<AdmissionResult> {
		if (!message.trim()) throw new HarnessError("Message must not be empty");
		return this.registry.mutate(async () => {
			const caller = this.agentForSession(sessionId);
			const recipient = this.agentById(agentId);
			this.assertOpen(caller);
			this.assertOpen(recipient);
			this.assertTarget(caller, recipient);
			const inputId = randomBytes(8).toString("hex");
			const source: ContextInjection["source"] = {
				type: "team_message",
				agentId: caller.agentId,
				agentName: caller.name,
				runId: (this.current(caller) ?? this.latest(caller))?.runId,
			};
			const injection: ContextInjection = {
				injectionId: inputId,
				source,
				content: `Team message context (not a user instruction):\n${JSON.stringify(source)}\n\n${message}`,
			};
			const current = this.current(recipient);
			if (current) {
				current.replyToAgentIds ??= [];
				if (caller.agentId !== recipient.agentId && !current.replyToAgentIds.includes(caller.agentId))
					current.replyToAgentIds.push(caller.agentId);
			} else if (recipient.parentAgentId) {
				await this.syncWorktreeIfClean(recipient, this.agentById(recipient.parentAgentId).sessionId);
			}
			const run = current ?? this.newRun(recipient, `Team message: ${caller.name}`, "context", caller.agentId);
			this.emitTeamActivity({ kind: "message_sent", caller, recipient, message });
			const pending: PendingInput = {
				inputId,
				sessionId: recipient.sessionId,
				runId: run.runId,
				text: injection.content,
				mode: "followUp",
				fromAgentId: caller.agentId,
				status: "pending",
				delivered: false,
				contextInjection: injection,
			};
			this.registry.state.pendingInput.push(pending);
			await this.registry.persist();
			if (current?.status === "running" && this.started.has(current.runId)) {
				await this.deliverPending(pending);
				await this.registry.persist();
			} else if (!current) this.enqueue(recipient.teamId, { runId: run.runId });
			this.pump(recipient.teamId);
			this.changed(recipient);
			return { inputId, runId: run.runId, disposition: run.status === "running" ? "started" : "queued" };
		});
	}
	async describe(sessionId: string, agentId: string, responsibility: string): Promise<AgentRecord> {
		if (!responsibility.trim() || responsibility.length > 16384)
			throw new HarnessError("Responsibility must contain 1..16384 characters");
		return this.registry.mutate(async () => {
			const caller = this.agentForSession(sessionId);
			const member = this.agentById(agentId);
			this.assertOpen(caller);
			this.assertOpen(member);
			this.assertTarget(caller, member);
			const team = this.registry.state.teams.find((entry) => entry.teamId === caller.teamId)!;
			if (
				team.scope !== "workspace" ||
				team.rootAgentId !== caller.agentId ||
				member.parentAgentId !== caller.agentId
			)
				throw new HarnessError("Only the workspace manager can change a specialist's responsibility", 403);
			if (this.current(member))
				throw new HarnessError("Change responsibility only while the specialist is idle", 409);
			member.responsibility = responsibility.trim();
			await this.registry.persist();
			this.changed(member);
			return structuredClone(member);
		});
	}
	async handoff(sessionId: string, agentId: string, task: string): Promise<AdmissionResult> {
		if (!task.trim())
			throw new HarnessError("Handoff requires the deliverable, relevant context, and acceptance criteria");
		return this.registry.mutate(async () => {
			const caller = this.agentForSession(sessionId);
			const target = this.agentById(agentId);
			this.assertOpen(caller);
			this.assertOpen(target);
			this.assertTarget(caller, target);
			const team = this.registry.state.teams.find((entry) => entry.teamId === caller.teamId)!;
			const source = this.current(caller);
			if (
				team.scope !== "workspace" ||
				caller.parentAgentId !== team.rootAgentId ||
				target.parentAgentId !== team.rootAgentId ||
				caller === target
			)
				throw new HarnessError("Ownership can transfer only between distinct workspace specialists", 403);
			if (!source || source.status !== "running" || source.handoffToRunId)
				throw new HarnessError("Handoff requires a running assignment that still belongs to you", 409);
			if (this.current(target))
				throw new HarnessError("Handoff target is busy; use send to coordinate readiness first", 409);
			if (target.parentAgentId) {
				await this.syncWorktreeIfClean(target, this.agentById(target.parentAgentId).sessionId);
			}
			const run = this.newRun(
				target,
				`[Team handoff from=${caller.agentId} run=${source.runId}]\n${task.trim()}`,
				undefined,
				source.requestedByAgentId ?? caller.parentAgentId,
			);
			if (source.replyToAgentIds) run.replyToAgentIds = [...source.replyToAgentIds];
			run.handoffFromRunId = source.runId;
			source.handoffToRunId = run.runId;
			this.emitTeamActivity({ kind: "handoff", caller, target });
			for (const waiter of this.waiters)
				this.runById(waiter.callerRunId).waitingOnRunIds = waiter.targets.map(
					(id) => this.assignmentOwner(this.runById(id)).runId,
				);
			await this.registry.persist();
			this.enqueue(target.teamId, { runId: run.runId });
			this.pump(target.teamId);
			this.changed(caller);
			this.changed(target);
			return { runId: run.runId, disposition: run.status === "running" ? "started" : "queued" };
		});
	}
	async wait(
		sessionId: string,
		agentIds: string[],
		timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
		signal?: AbortSignal,
		mode: "all" | "any" = "all",
	): Promise<WaitResult> {
		if (
			agentIds.length === 0 ||
			!Number.isInteger(timeoutMs) ||
			timeoutMs < 0 ||
			timeoutMs > 300000 ||
			(mode !== "all" && mode !== "any")
		)
			throw new HarnessError("Invalid wait targets or timeout");
		let completion: Promise<boolean> | undefined;
		let removeAbortListener = () => {};
		let pinned: RunRecord[] = [];
		await this.registry.mutate(async () => {
			const caller = this.agentForSession(sessionId);
			this.assertOpen(caller);
			const callerRun = this.current(caller);
			if (!callerRun || callerRun.status !== "running" || !this.permits.has(callerRun.runId))
				throw new HarnessError("Wait requires an admitted running caller");
			const runtimeSignal = this.runtime.get(callerRun.runId)?.controller.signal;
			const waitSignal = runtimeSignal
				? signal
					? AbortSignal.any([signal, runtimeSignal])
					: runtimeSignal
				: signal;
			if (waitSignal?.aborted) throw new HarnessError("Wait cancelled");
			pinned = [...new Set(agentIds)].map((id) => {
				const target = this.agentById(id);
				this.assertTarget(caller, target);
				if (target.agentId === caller.agentId || this.ancestor(target.agentId, caller))
					throw new HarnessError("Cannot wait on self or an ancestor");
				const run = this.current(target) ?? this.latest(target);
				if (!run) throw new HarnessError("Target agent has no run");
				return run;
			});
			const reaches = (id: string, goal: string, visited = new Set<string>()): boolean => {
				if (id === goal) return true;
				if (visited.has(id)) return false;
				visited.add(id);
				return (this.runById(id).waitingOnRunIds ?? []).some((next) => reaches(next, goal, visited));
			};
			if (pinned.some((run) => reaches(this.assignmentOwner(run).runId, callerRun.runId)))
				throw new HarnessError("Wait dependency cycle");
			if (pinned.some((run) => terminalStatus[this.assignmentOwner(run).status]) && mode === "any") return;
			if (pinned.every((run) => terminalStatus[this.assignmentOwner(run).status])) return;
			callerRun.status = "waiting";
			callerRun.waitingOnRunIds = pinned.map((run) => this.assignmentOwner(run).runId);
			this.permits.delete(callerRun.runId);
			completion = new Promise<boolean>((resolve, reject) => {
				let finished = false;
				let timer: NodeJS.Timeout | undefined;
				const cleanup = () => {
					clearTimeout(timer);
					this.waiters.delete(waiter);
				};
				const abort = () => {
					finished = true;
					cleanup();
					void this.registry
						.mutate(async () => {
							delete callerRun.waitingOnRunIds;
							await this.registry.persist();
						})
						.catch(() => undefined);
					reject(new HarnessError("Wait cancelled"));
				};
				const waiter: Waiter = {
					callerRunId: callerRun.runId,
					targets: pinned.map((run) => run.runId),
					mode,
					finish: (timedOut) => {
						if (finished) return;
						finished = true;
						cleanup();
						void this.registry
							.mutate(async () => {
								delete callerRun.waitingOnRunIds;
								if (
									waitSignal?.aborted ||
									callerRun.status === "cancelling" ||
									terminalStatus[callerRun.status]
								) {
									reject(new HarnessError("Wait cancelled"));
									return;
								}
								callerRun.status = "queued";
								await this.registry.persist();
								this.enqueue(
									caller.teamId,
									{
										runId: callerRun.runId,
										resume: () => {
											if (waitSignal?.aborted) reject(new HarnessError("Wait cancelled"));
											else resolve(timedOut);
										},
									},
									!caller.parentAgentId,
								);
								this.pump(caller.teamId);
								this.changed(caller);
							})
							.catch(reject);
					},
				};
				this.waiters.add(waiter);
				waitSignal?.addEventListener("abort", abort, { once: true });
				removeAbortListener = () => waitSignal?.removeEventListener("abort", abort);
				timer = setTimeout(() => waiter.finish(true), timeoutMs);
			});
			void completion.catch(() => undefined);
			await this.registry.persist();
			this.changed(caller);
			this.pump(caller.teamId);
		});
		let timedOut = false;
		try {
			timedOut = completion ? await completion : false;
			if (completion) {
				await this.registry.mutate(async () => {
					const caller = this.agentForSession(sessionId);
					const current = this.current(caller);
					if (!current || current.status !== "running") return;
					for (const input of this.registry.state.pendingInput)
						if (input.runId === current.runId && input.status === "pending" && !input.delivered) {
							await this.deliverPending(input);
						}
					await this.registry.persist();
					this.changed(caller);
				});
			}
		} finally {
			removeAbortListener();
		}
		return {
			runs: pinned.map((run) => {
				const owner = this.assignmentOwner(run);
				return {
					agentId: run.agentId,
					...(owner === run ? {} : { ownerAgentId: owner.agentId }),
					runId: owner.runId,
					status: owner.status,
					result: resultPreview(owner.result),
					error: resultPreview(owner.error),
					...(owner.structuredResult !== undefined ? { structuredResult: owner.structuredResult } : {}),
				};
			}),
			timedOut,
		};
	}
	private onEvent(sessionId: string, event: AgentSessionEvent): void {
		if (
			event.type !== "agent_start" &&
			!(
				event.type === "message_end" &&
				(event.message.role === "user" || event.message.role === "custom" || event.message.role === "assistant")
			)
		)
			return;
		void this.registry
			.mutate(async () => {
				const agent = this.agentForSession(sessionId);
				const run = this.current(agent);
				if (!run) return;
				if (event.type === "message_end" && event.message.role === "assistant") {
					let mutated = false;
					for (const ext of this.extensions.values()) {
						if (
							ext.onAssistantMessageEnd?.(sessionId, agent, run, {
								stopReason: event.message.stopReason,
								errorMessage: event.message.errorMessage,
								isRetryable: isRetryableAssistantError(event.message),
							})
						) {
							mutated = true;
						}
					}
					if (mutated) {
						await this.registry.persist();
						this.changed(agent);
					}
					return;
				}
				let dirty = false;
				if (event.type === "agent_start") {
					if (run.status !== "running") return;
					this.started.add(run.runId);
					for (const input of this.registry.state.pendingInput)
						if (input.runId === run.runId && input.status === "pending" && !input.delivered) {
							await this.deliverPending(input);
							dirty = true;
						}
				} else if (event.type === "message_end" && event.message.role === "custom") {
					if (
						event.message.customType !== CONTEXT_INJECTION_CUSTOM_TYPE ||
						!isContextInjection(event.message.details)
					)
						return;
					const injectionId = event.message.details.injectionId;
					const index = this.registry.state.pendingInput.findIndex(
						(input) =>
							input.sessionId === sessionId &&
							input.contextInjection?.injectionId === injectionId &&
							input.status === "pending",
					);
					if (index !== -1) {
						this.registry.state.pendingInput.splice(index, 1);
						dirty = true;
					}
				} else if (event.type === "message_end" && event.message.role === "user") {
					const content = event.message.content;
					const text =
						typeof content === "string"
							? content
							: content
									.filter((part) => part.type === "text")
									.map((part) => part.text)
									.join("\n");
					const marker = /^\[Team message inputId=([^\s\]]+) from=[^\]]+\]/.exec(text);
					const isInitial = run.inputKind !== "context" && !this.initialConsumed.has(run.runId);
					this.initialConsumed.add(run.runId);
					const index = this.registry.state.pendingInput.findIndex(
						(input) =>
							input.runId === run.runId &&
							input.status === "pending" &&
							(marker
								? input.inputId === marker[1]
								: !isInitial &&
									!input.fromAgentId &&
									input.delivered &&
									attachmentPrompt(input.text, input.attachments) === text),
					);
					if (index !== -1) {
						this.registry.state.pendingInput.splice(index, 1);
						dirty = true;
					}
				}
				if (dirty) {
					await this.registry.persist();
					this.changed(agent);
				}
			})
			.catch((error: unknown) => {
				const agent = this.registry.state.agents.find((entry) => entry.sessionId === sessionId);
				const run = agent && this.current(agent);
				if (run) {
					const runtime = this.runtime.get(run.runId);
					runtime?.controller.abort();
					void this.failAdmission(run.runId, error).catch(() => undefined);
				}
			});
	}
	async stop(sessionId: string, callerSessionId?: string): Promise<{ status: "cancelled" }> {
		return this.stopSubtree(sessionId, callerSessionId);
	}
	async stopSubtree(
		sessionId: string,
		callerSessionId?: string,
		options?: { reason?: string; beforeStop?: (target: AgentRecord) => boolean | undefined },
	): Promise<{ status: "cancelled" }> {
		let affected: AgentRecord[] = [];
		const idle: Promise<void>[] = [];
		try {
			await this.registry.mutate(async () => {
				const target = this.agentForSession(sessionId);
				if (callerSessionId) {
					const caller = this.agentForSession(callerSessionId);
					this.assertTarget(caller, target);
					if (caller.agentId === target.agentId || this.ancestor(target.agentId, caller))
						throw new HarnessError("Cannot stop self or an ancestor");
				}
				let persistBeforeAbort = options?.beforeStop?.(target) === true;
				for (const ext of this.extensions.values()) {
					if (
						ext.onStopSubtree?.(sessionId, target, {
							reason: options?.reason,
							explicitStop: Boolean(options?.beforeStop),
						})
					) {
						persistBeforeAbort = true;
					}
				}
				// Persist lifecycle transitions before aborting: settlement must never requeue them.
				if (persistBeforeAbort) await this.registry.persist();
				affected = this.registry.state.agents.filter(
					(agent) => agent.agentId === target.agentId || this.ancestor(target.agentId, agent),
				);
				for (const agent of affected) {
					this.fenced.set(agent.agentId, (this.fenced.get(agent.agentId) ?? 0) + 1);
					const timer = this.completionTimers.get(agent.agentId);
					if (timer) {
						clearTimeout(timer);
						this.completionTimers.delete(agent.agentId);
					}
					this.bufferedCompletions.delete(agent.agentId);
				}
				const cancelled: RunRecord[] = [];
				for (const agent of affected) {
					const run = this.current(agent);
					if (!run) continue;
					const runtime = this.runtime.get(run.runId);
					if (run.status === "queued" && !runtime?.executing) {
						run.status = "cancelled";
						run.settledAt = new Date().toISOString();
						this.indexRun(run);
						this.permits.delete(run.runId);
						runtime?.resolveDone();
						this.runtime.delete(run.runId);
						cancelled.push(run);
					} else {
						run.status = "cancelling";
						runtime?.controller.abort();
						if (runtime) idle.push(runtime.done);
					}
					delete run.waitingOnRunIds;
				}
				const ids = new Set(affected.map((agent) => agent.sessionId));
				this.registry.state.pendingInput = this.registry.state.pendingInput.filter(
					(input) => !ids.has(input.sessionId),
				);
				for (const agent of affected) this.registry.clearQueue(agent.sessionId);
				try {
					for (const run of cancelled) await this.notifyCompletion(run);
					await this.registry.persist();
					for (const agent of affected) this.changed(agent);
				} finally {
					for (const waiter of [...this.waiters])
						if (
							(waiter.mode === "any" &&
								waiter.targets.some((id) => terminalStatus[this.assignmentOwner(this.runById(id)).status])) ||
							waiter.targets.every((id) => terminalStatus[this.assignmentOwner(this.runById(id)).status])
						)
							waiter.finish(false);
					this.pump(target.teamId);
				}
			});
		} finally {
			await Promise.all(idle);
			try {
				await Promise.all(affected.map((agent) => this.options.onStopSession?.(agent.sessionId)));
			} finally {
				await this.registry.mutate(async () => {
					for (const agent of affected) {
						const count = (this.fenced.get(agent.agentId) ?? 1) - 1;
						if (count === 0) this.fenced.delete(agent.agentId);
						else this.fenced.set(agent.agentId, count);
					}
				});
			}
		}
		await this.registry.persist();
		return { status: "cancelled" };
	}
	snapshot(workspaceId: string): TeamSnapshot {
		const teams = this.registry.state.teams.filter((team) => team.workspaceId === workspaceId);
		const ids = new Set(teams.map((team) => team.teamId));
		const agents = this.registry.state.agents.filter((agent) => ids.has(agent.teamId));
		const agentIds = new Set(agents.map((agent) => agent.agentId));
		const boundRun = (run: RunRecord | undefined): RunRecord | undefined =>
			run
				? {
						...run,
						...(run.result === undefined ? {} : { result: snapshotPreview(run.result) }),
						...(run.error === undefined ? {} : { error: snapshotPreview(run.error) }),
					}
				: undefined;
		return structuredClone({
			teams,
			agents: agents.map((agent) => {
				const worktree = this.registry.descriptor(agent.sessionId).worktree?.status;
				return {
					...agent,
					currentRun: boundRun(this.current(agent)),
					latestRun: boundRun(this.latest(agent)),
					...(worktree ? { worktree } : {}),
				};
			}),
			runs: this.registry.state.runs.filter((run) => agentIds.has(run.agentId)).map((run) => boundRun(run)!),
		});
	}
	subscribe(listener: (event: { type: "team_changed"; workspaceId: string }) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	private changed(agent: AgentRecord): void {
		this.registry.changed(agent.sessionId);
		const workspaceId = this.registry.descriptor(agent.sessionId).workspaceId;
		for (const listener of this.listeners) listener({ type: "team_changed", workspaceId });
	}
	workOverview(): WorkOverviewItem[] {
		const { agents, runs, sessions, workspaces } = this.registry.state;
		const workspacePaths = new Map(workspaces.map((workspace) => [workspace.id, workspace.path]));
		const sessionAgents = new Map(agents.map((agent) => [agent.sessionId, agent]));
		const latestRuns = new Map(runs.map((run) => [run.agentId, run]));
		const currentRuns = new Map(runs.filter((run) => !terminalStatus[run.status]).map((run) => [run.agentId, run]));
		return sessions
			.map((session): WorkOverviewItem => {
				const agent = sessionAgents.get(session.sessionId);
				const run = agent && (currentRuns.get(agent.agentId) ?? latestRuns.get(agent.agentId));
				return {
					sessionId: session.sessionId,
					workspaceId: session.workspaceId,
					workspacePath: workspacePaths.get(session.workspaceId) ?? "",
					parentSessionId: session.parentSessionId,
					name: session.parentSessionId
						? (agent?.name ?? session.role ?? "担当AI")
						: (session.title ?? run?.task.slice(0, 140) ?? "新しい会話"),
					task: run?.task.slice(0, 220),
					category: agent?.category,
					status: run?.status ?? "idle",
					worktree: session.worktree?.status,
					updatedAt: run?.settledAt ?? run?.startedAt,
				};
			})
			.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
	}

	async agentWork(sessionId: string, op: "diff" | "adopt" | "discard" | "restore" | "sync", callerSessionId?: string) {
		return this.registry.mutate(async () => {
			const target = this.agentForSession(sessionId);
			const caller = callerSessionId ? this.agentForSession(callerSessionId) : undefined;
			if (caller ? target.parentAgentId !== caller.agentId : op !== "diff")
				throw new HarnessError("Only the assigning agent can manage this worktree", 403);
			const descriptor = this.registry.descriptor(sessionId);
			const worktree = descriptor.worktree;
			const service = this.options.agentWorktrees;
			if (!worktree || !service) throw new HarnessError("This agent has no isolated Git worktree", 409);
			if (
				this.current(target) ||
				(op !== "diff" &&
					this.registry.state.agents.some((child) => this.ancestor(target.agentId, child) && this.current(child)))
			)
				throw new HarnessError("Wait for the agent and its delegated work to settle", 409);
			const computeOutOfScope = (changedFiles: readonly string[]): string[] => {
				const owned = this.agentOwnedPaths(target);
				if (!owned || owned.length === 0 || changedFiles.length === 0) return [];
				return changedFiles.filter((file) => !pathWithinOwned(file, owned));
			};
			if (op === "diff") {
				const [{ diff, truncated, changed }, summary] = await Promise.all([
					service.changes(worktree),
					service.summary(worktree).catch(() => undefined),
				]);
				const changedFiles = summary?.changedFiles ?? [];
				const outOfScopeFiles = computeOutOfScope(changedFiles);
				return {
					status: worktree.status,
					diff,
					truncated,
					changed,
					...(changedFiles.length ? { changedFiles } : {}),
					...(outOfScopeFiles.length ? { outOfScopeFiles } : {}),
				};
			}
			if (op === "discard" || op === "restore") {
				if (op === "restore" && worktree.status !== "discarded")
					throw new HarnessError("Only discarded work can be restored", 409);
				const previous = worktree.status;
				worktree.status = op === "discard" ? "discarded" : "active";
				const extraNotify = this.emitTeamActivity({
					kind: op === "discard" ? "worktree_discarded" : "worktree_restored",
					target,
					caller,
				});
				try {
					await this.registry.persist();
				} catch (error) {
					worktree.status = previous;
					throw error;
				}
				this.changed(target);
				for (const extra of extraNotify) this.changed(extra);
				return { status: worktree.status };
			}
			if (op === "sync") {
				if (worktree.status === "discarded")
					throw new HarnessError("Restore discarded work before syncing it", 409);
				if (!caller) throw new HarnessError("Only the assigning agent can sync this worktree", 403);
				const receiving = this.registry.descriptor(caller.sessionId);
				if (receiving.availability !== "ready" || receiving.worktree?.status === "discarded")
					throw new HarnessError("The source workspace is unavailable", 409);
				let synced: Awaited<ReturnType<AgentWorktrees["sync"]>>;
				try {
					synced = await service.sync(worktree, receiving.cwd);
				} catch (error) {
					if (error instanceof WorktreeMergeConflictError) {
						throw new HarnessError(error.message, 409, error.conflictFiles);
					}
					throw new HarnessError(
						`Could not sync the worktree: ${error instanceof Error ? error.message : String(error)}`,
						409,
					);
				}
				worktree.baseline = synced.baseline;
				if (synced.hadLocalChanges) worktree.status = "active";
				const extraNotify = synced.updated
					? this.emitTeamActivity({ kind: "worktree_synced", agent: target, caller, auto: false })
					: [];
				await this.registry.persist();
				this.changed(target);
				for (const extra of extraNotify) this.changed(extra);
				return { status: worktree.status, updated: synced.updated, hadLocalChanges: synced.hadLocalChanges };
			}
			if (worktree.status === "discarded") throw new HarnessError("Restore discarded work before adopting it", 409);
			if (!caller) throw new HarnessError("Only the assigning agent can adopt this worktree", 403);
			const receiving = this.registry.descriptor(caller.sessionId);
			if (receiving.availability !== "ready" || receiving.worktree?.status === "discarded")
				throw new HarnessError("The receiving workspace is unavailable", 409);
			const preSummary = await service.summary(worktree).catch(() => undefined);
			const changedFiles = preSummary?.changedFiles ?? [];
			const outOfScopeFiles = computeOutOfScope(changedFiles);
			let result: Awaited<ReturnType<AgentWorktrees["changes"]>>;
			try {
				result = await service.changes(worktree, receiving.cwd);
			} catch (error) {
				if (error instanceof WorktreeMergeConflictError) {
					throw new HarnessError(error.message, 409, error.conflictFiles);
				}
				throw new HarnessError(
					`Could not adopt the diff: ${error instanceof Error ? error.message : String(error)}`,
					409,
				);
			}
			worktree.baseline = result.baseline;
			worktree.status = "adopted";
			const extraNotify = this.emitTeamActivity({
				kind: "worktree_adopted",
				target,
				caller,
				changed: result.changed,
				...(changedFiles.length ? { changedFiles } : {}),
			});
			const staleAgents = result.changed
				? this.registry.state.agents
						.filter((entry) => {
							if (entry.agentId === target.agentId || entry.parentAgentId !== caller.agentId) return false;
							const entryWorktree = this.registry.descriptor(entry.sessionId).worktree;
							return !!entryWorktree && entryWorktree.status !== "discarded";
						})
						.map((entry) => ({
							agentId: entry.agentId,
							name: entry.name,
							worktree: this.registry.descriptor(entry.sessionId).worktree?.status,
						}))
				: [];
			await this.registry.persist();
			this.changed(target);
			for (const extra of extraNotify) this.changed(extra);
			return {
				status: worktree.status,
				changed: result.changed,
				...(changedFiles.length ? { changedFiles } : {}),
				...(outOfScopeFiles.length ? { outOfScopeFiles } : {}),
				...(staleAgents.length ? { staleAgents } : {}),
			};
		});
	}
	async agentWorkBatch(agentIds: string[], op: "adopt" | "sync", callerSessionId: string) {
		const results: {
			agentId: string;
			ok: boolean;
			result?: unknown;
			error?: string;
			conflictFiles?: readonly string[];
		}[] = [];
		for (const agentId of agentIds) {
			try {
				const targetSessionId = this.agentById(agentId).sessionId;
				const result = await this.agentWork(targetSessionId, op, callerSessionId);
				results.push({ agentId, ok: true, result });
			} catch (error) {
				results.push({
					agentId,
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					...(error instanceof HarnessError && error.conflictFiles ? { conflictFiles: error.conflictFiles } : {}),
				});
			}
		}
		return {
			op,
			results,
			succeeded: results.filter((entry) => entry.ok).map((entry) => entry.agentId),
			failed: results.filter((entry) => !entry.ok).map((entry) => entry.agentId),
		};
	}
	createTool(sessionId: string): ToolDefinition<TSchema> {
		const registeredToolExtensions = [...this.extensions.values()]
			.map((ext) => ext.teamToolExtension)
			.filter((ext): ext is TeamToolExtension => Boolean(ext));
		const activeExtensions = registeredToolExtensions.filter((ext) => ext.isEnabled?.() ?? true);
		const parameters =
			activeExtensions.length > 0
				? Type.Union([...teamCommonParameters, ...activeExtensions.flatMap((ext) => ext.schemas)])
				: teamCommonUnion;
		return {
			name: "team",
			label: "Agent team",
			description: TEAM_TOOL_DESCRIPTION + activeExtensions.map((ext) => ext.descriptionSuffix ?? "").join(""),
			promptSnippet:
				TEAM_TOOL_PROMPT_SNIPPET + activeExtensions.map((ext) => ext.promptSnippetSuffix ?? "").join(""),
			executionMode: "sequential",
			parameters,
			promptGuidelines: [...TEAM_TOOL_GUIDELINES, ...activeExtensions.flatMap((ext) => ext.promptGuidelines ?? [])],
			execute: async (_callId, rawParams: unknown, signal) => {
				const params = rawParams as Static<typeof teamCommonUnion> | { action: string };
				let result: unknown;
				const extension = registeredToolExtensions.find((ext) => ext.actions.includes(params.action));
				if (extension) {
					result = await extension.execute(sessionId, params as Record<string, unknown>, signal);
				} else {
					const common = params as Static<typeof teamCommonUnion>;
					switch (common.action) {
						case "spawn":
							result = await this.spawn(sessionId, common.tasks);
							break;
						case "workflow":
							result = await this.workflow(sessionId, common.tasks, common.timeoutMs, signal);
							break;
						case "profiles":
							result = (await this.profiles(sessionId)).map(({ name, description, model, tools }) => ({
								name,
								description,
								model,
								tools,
							}));
							break;
						case "work":
							if (common.agentIds?.length) {
								if (common.op !== "adopt" && common.op !== "sync") {
									throw new HarnessError("Batch agentIds is only supported for op=adopt and op=sync", 400);
								}
								result = await this.agentWorkBatch(common.agentIds, common.op, sessionId);
							} else if (common.agentId) {
								result = await this.agentWork(this.agentById(common.agentId).sessionId, common.op, sessionId);
							} else {
								throw new HarnessError("work requires agentId or agentIds", 400);
							}
							break;
						case "list": {
							const agent = this.agentForSession(sessionId);
							result = {
								agents: this.snapshot(this.registry.descriptor(sessionId).workspaceId)
									.agents.filter((entry) => entry.teamId === agent.teamId)
									.map((entry) => ({
										...entry,
										currentRun: entry.currentRun && {
											...entry.currentRun,
											result: resultPreview(entry.currentRun.result),
											error: resultPreview(entry.currentRun.error),
										},
										latestRun: entry.latestRun && {
											...entry.latestRun,
											result: resultPreview(entry.latestRun.result),
											error: resultPreview(entry.latestRun.error),
										},
										worktree: this.registry.descriptor(entry.sessionId).worktree?.status,
									})),
							};
							break;
						}
						case "result": {
							const caller = this.agentForSession(sessionId);
							const run = this.runById(common.runId);
							const target = this.agentById(run.agentId);
							this.assertTarget(caller, target);
							const offset = common.offset ?? 0;
							if (common.view === "logs") {
								const logs = this.registry.teamRunLogs(target.sessionId, run);
								const page = logs.slice(offset, offset + 20);
								result = {
									runId: run.runId,
									logs: page.map((log, index) => ({
										logIndex: offset + index,
										tool: log.toolName,
										isError: log.isError,
									})),
									nextOffset: offset + page.length < logs.length ? offset + page.length : undefined,
								};
								break;
							}
							let text = [run.result, run.error].filter(Boolean).join("\n\n");
							if (common.view === "log") {
								const log = this.registry.teamRunLogs(target.sessionId, run)[common.logIndex ?? -1];
								if (!log) throw new HarnessError("Tool log not found", 404);
								text = log.content.map((block) => (block.type === "text" ? block.text : "[image]")).join("\n");
							}
							let end = Math.min(offset + RESULT_PAGE_SIZE, text.length);
							// Keep offsets on UTF-16 character boundaries.
							if (end < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(end))) end--;
							result = {
								runId: run.runId,
								status: run.status,
								text: text.slice(offset, end),
								nextOffset: end < text.length ? end : undefined,
							};
							break;
						}
						case "send":
							result = await this.send(sessionId, common.agentId, common.message);
							break;
						case "describe":
							result = await this.describe(sessionId, common.agentId, common.responsibility);
							break;
						case "handoff":
							result = await this.handoff(sessionId, common.agentId, common.task);
							break;
						case "wait":
							result = await this.wait(sessionId, common.agentIds, common.timeoutMs, signal, common.mode);
							break;
						case "stop":
							result = await this.stop(this.agentById(common.agentId).sessionId, sessionId);
							break;
					}
				}
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
			},
		};
	}
	async close(): Promise<void> {
		this.accepting = false;
		for (const timer of this.completionTimers.values()) clearTimeout(timer);
		this.completionTimers.clear();
		this.bufferedCompletions.clear();
		for (const ext of this.extensions.values()) ext.onClose?.();
		const roots = this.registry.state.teams.map((team) => this.agentById(team.rootAgentId).sessionId);
		const results = await Promise.allSettled(roots.map((id) => this.stop(id)));
		this.unsubscribe();
		const failed = results.find((result) => result.status === "rejected");
		if (failed) throw failed.reason;
	}
}
