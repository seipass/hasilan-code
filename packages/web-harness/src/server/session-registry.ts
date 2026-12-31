import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { AgentMessage, ThinkingLevel } from "@hasilan-code/pi-agent-core";
import { clampThinkingLevel, getSupportedThinkingLevels, type ImageContent } from "@hasilan-code/pi-ai";
import {
	type AgentSessionEvent,
	DEFAULT_COMPACTION_SETTINGS,
	type ExtensionFactory,
	estimateProjectedContextTokens,
	type ModelRuntime,
	SessionManager,
	type ToolDefinition,
} from "@hasilan-code/pi-coding-agent";
import { attachmentPrompt, isPromptAttachments, type PromptAttachment } from "../shared/attachments.ts";
import {
	CONTEXT_INJECTION_CUSTOM_TYPE,
	type ContextInjection,
	isContextInjection,
} from "../shared/context-injection.ts";
import type { CompactionSummaryResponse, ContextBreakdown } from "../shared/context-window.ts";
import type { PendingInputAction } from "../shared/contracts.ts";
import {
	type AcpConfigOption,
	type AcpModeOption,
	type ExternalApprovalMode,
	type ExternalSlashCommand,
	type ExternalSubagentSummary,
	isExternalProvider,
} from "../shared/external-agents.ts";
import type { Goal } from "../shared/goals.ts";
import { type HarnessMode, isValidHarnessModeId } from "../shared/harness-mode.ts";
import { nextId } from "../shared/ids.ts";
import type { SessionActivity } from "../shared/session-activity.ts";
import {
	HistoryCursorError,
	type HistoryMessage,
	type HistoryPosition,
	type HistoryTool,
	historyPage,
} from "../shared/session-history.ts";
import { type ImportedFrom, SESSION_IMPORT_CONTEXT_TYPE, SESSION_IMPORT_SOURCES } from "../shared/session-import.ts";
import type { SessionSurface } from "../shared/surfaces.ts";
import {
	SWARM_CHECK_STATUSES,
	SWARM_EVENT_KINDS,
	SWARM_NOTE_KINDS,
	SWARM_OBJECTIVE_MAX_LENGTH,
	SWARM_REVIEW_VERDICTS,
	SWARM_TASK_STATUSES,
	type Swarm,
} from "../shared/swarm.ts";
import type { DailyUsagePoint, ModelUsage } from "../shared/usage.ts";
import type { AgentWorktree, AgentWorktrees } from "./agent-worktrees.ts";
import { type ActiveToolSchemaInfo, computeContextBreakdown } from "./context-breakdown.ts";
import { decideProviderSessionTransition } from "./external-agents/transition-policy.ts";
import {
	createExecutionRuntimeRegistry,
	type ExecutionRuntimeContext,
	type ExecutionRuntimePlugin,
	type ExecutionRuntimeRegistry,
} from "./plugins/execution-runtime.ts";
import type { ServerHarnessModeContribution } from "./plugins/harness-mode.ts";
import { createNativePiAdapter, createNativePiRuntimePlugin } from "./plugins/native-pi-runtime.ts";
import { standardRuntimeSections } from "./plugins/runtime-context.ts";
import {
	type AfterToolCallResult,
	type BeforeToolCallResult,
	type BeforeTurnResult,
	type PermissionRequestResult,
	pluginSession,
	type RuntimeContextFactory,
	type ToolSession,
} from "./plugins/session.ts";
import { fileSessionStorage, type SessionPersistence, type SessionStorage } from "./plugins/session-storage.ts";
import { projectAttachmentContent } from "./prompt-attachments.ts";
import { type ImportAsset, projectImport } from "./session-import/projection.ts";
import { SessionUsage } from "./session-usage.ts";
import { SurfaceManager } from "./surface-manager.ts";
import type { AgentRecord, PendingInput, RunRecord, TeamRecord } from "./team-manager.ts";

export interface ModelSelection {
	provider: string;
	id: string;
}
export interface WorkspaceDirectory {
	id: string;
	path: string;
}
export interface WorkspaceDirectoryService {
	register(root: string, preferredId?: string): Promise<WorkspaceDirectory>;
	unregisterWorkspace?(id: string): void;
	getWorkspaceRoot(id: string): string;
	getWorkspaces(): WorkspaceDirectory[];
	ignoreHarnessDirectory?(id: string): Promise<void>;
}
export interface SessionDescriptor {
	worktree?: AgentWorktree;
	sessionId: string;
	workspaceId: string;
	cwd: string;
	path?: string;
	materialized: boolean;
	parentSessionId?: string;
	splitFromSessionId?: string;
	role?: string;
	systemPrompt?: string;
	title?: string;
	importedFrom?: ImportedFrom;
	model?: ModelSelection;
	thinkingLevel?: ThinkingLevel;
	approvalMode?: ExternalApprovalMode;
	externalMode?: string;
	serviceTier?: string | null;
	harnessMode?: HarnessMode;
	externalThreadId?: string;
	tools?: string[];
	goal?: Goal;
	swarm?: Swarm;
	extensions?: Record<string, unknown>;
	availability: "ready" | "missing";
}
export type ProjectedMessage = HistoryMessage;
export type ProjectedTool = HistoryTool;
export interface ContextUsageSnapshot {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}
export interface PendingInputProjection extends PendingInput {
	manageable: boolean;
}

export interface SessionSnapshot extends SessionDescriptor {
	title?: string;
	contextUsage?: ContextUsageSnapshot;
	contextBreakdown?: ContextBreakdown;
	usage?: ModelUsage[];
	messages: ProjectedMessage[];
	toolCalls: ProjectedTool[];
	surfaces?: SessionSurface[];
	availableCommands?: readonly ExternalSlashCommand[];
	availableModes?: readonly AcpModeOption[];
	availableThinkingLevels?: readonly ThinkingLevel[];
	externalConfigOptions?: readonly AcpConfigOption[];
	externalSubagents?: readonly ExternalSubagentSummary[];
	externalPlanProposed?: boolean;
	activity: SessionActivity;
	currentRun?: RunRecord;
	latestRun?: RunRecord;
	pendingInput: PendingInputProjection[];
}
export interface HarnessState {
	schemaVersion: 1;
	workspaces: WorkspaceDirectory[];
	archiveMetadata?: Record<string, Pick<SessionDescriptor, "title" | "model" | "thinkingLevel">>;
	sessions: SessionDescriptor[];
	teams: TeamRecord[];
	agents: AgentRecord[];
	runs: RunRecord[];
	pendingInput: PendingInput[];
}
export interface ExecutionAdapter {
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	prompt(text: string): Promise<void>;
	deliverInput(text: string, mode: "steer" | "followUp", inputId: string): Promise<void>;
	injectContext(injection: ContextInjection, activeOnly?: boolean): Promise<boolean>;
	resumeContext(): Promise<void>;
	hasQueuedInput(inputId: string): boolean;
	mutateQueuedInput(inputId: string, action: PendingInputAction): boolean;
	abort(): Promise<void>;
	waitForIdle(): Promise<void>;
	clearQueue(): unknown;
	getActiveToolNames(): string[];
	setActiveTools?(tools: readonly string[]): void;
	getActiveToolSchemas?(): readonly ActiveToolSchemaInfo[];
	getCompactionLimits?(): { reserveTokens: number; maxContextTokens?: number };
	getContextUsage?(): ContextUsageSnapshot | undefined;
	compact?(customInstructions?: string): Promise<CompactionSummaryResponse>;
	getThinkingLevel?(): ThinkingLevel;
	setThinkingLevel?(level: ThinkingLevel): Promise<void> | void;
	getAvailableCommands?(): readonly ExternalSlashCommand[];
	getExternalMode?(): string | undefined;
	setExternalMode?(modeId: string): Promise<void>;
	getAvailableModes?(): readonly AcpModeOption[];
	getAvailableThinkingLevels?(): readonly ThinkingLevel[];
	getConfigOptions?(): readonly AcpConfigOption[];
	setConfigOption?(configId: string, value: string | boolean): Promise<readonly AcpConfigOption[]>;
	getServiceTier?(): string | null | undefined;
	setServiceTier?(tier: string | null | undefined): void;
	setApprovalMode?(mode: ExternalApprovalMode): void;
	forkExternalThread?(targetCwd?: string): Promise<string | undefined>;
	deleteExternalThread?(): Promise<void>;
	revertAfterTurn?(turnId: string): Promise<boolean>;
	getLastExternalTurnId?(): string | undefined;
	getExternalSubagents?(): readonly ExternalSubagentSummary[];
	hasProposedExternalPlan?(): boolean;
	setModel(selection: ModelSelection): Promise<void>;
	dispose(): void;
}
export interface RegistryPluginHooks {
	readonly beforeToolCall?: (session: ToolSession, toolName: string, args: unknown) => Promise<BeforeToolCallResult>;
	readonly afterToolCall?: (
		session: ToolSession,
		toolName: string,
		isError: boolean,
		args?: unknown,
		result?: unknown,
	) => Promise<AfterToolCallResult>;
	readonly onPermissionRequest?: (
		session: ToolSession,
		toolName: string,
		args: unknown,
	) => Promise<PermissionRequestResult>;
	readonly beforeTurn?: (session: ToolSession, runId: string) => Promise<BeforeTurnResult>;
	readonly afterTurn?: (
		session: ToolSession,
		runId: string,
		outcome: { aborted: boolean; result?: string; error?: string },
	) => Promise<void>;
	readonly onSessionCreate?: (session: ToolSession) => Promise<void>;
	readonly onSessionDelete?: (sessionId: string) => Promise<void>;
	readonly onExecutionEvent?: (sessionId: string, event: AgentSessionEvent) => Promise<void>;
	readonly systemPromptGuidelines?: (session: ToolSession, modelId?: string) => string[];
}

export interface RegistryOptions {
	agentWorktrees?: AgentWorktrees;
	isolatedFiles?: WorkspaceDirectoryService;
	agentDir: string;
	workspaceFiles: WorkspaceDirectoryService;
	persistence?: SessionPersistence | null;
	modelRuntime?: ModelRuntime;
	executionRuntimes?: ExecutionRuntimeRegistry;
	customTools?: (descriptor: SessionDescriptor) => ToolDefinition[];
	piExtensions?: (descriptor: SessionDescriptor) => ExtensionFactory[];
	runtimeContext?: RuntimeContextFactory;
	pluginOwnedTools?: readonly string[];
	pluginHooks?: RegistryPluginHooks;
	goalEnabled?: boolean | (() => boolean);
	swarmEnabled?: boolean | (() => boolean);
	getMinimalTools?: () => readonly string[];
	getHarnessMode?: (id: string) => ServerHarnessModeContribution | undefined;
	readAttachments?: (workspaceId: string, attachments: PromptAttachment[]) => Promise<ImageContent[]>;
	/** An execution seam for deterministic boundary tests; production uses the Pi SDK. */
	adapterFactory?: (descriptor: SessionDescriptor, manager: SessionManager) => Promise<ExecutionAdapter>;
}
export interface RegistryEvent {
	type: "session_changed" | "workspace_changed" | "session_deleted";
	workspaceId: string;
	sessionId?: string;
}
export class HarnessError extends Error {
	readonly statusCode: number;
	readonly conflictFiles?: readonly string[];
	constructor(message: string, statusCode = 400, conflictFiles?: readonly string[]) {
		super(message);
		this.statusCode = statusCode;
		this.conflictFiles = conflictFiles;
	}
}
interface LiveSession {
	/** Conservative budget for parsed history plus its UI projection, not a heap measurement. */
	historyBytes: number;
	manager: SessionManager;
	usage: SessionUsage;
	adapter?: ExecutionAdapter;
	loading?: Promise<ExecutionAdapter>;
	unsubscribe?: () => void;
	projection: SessionSnapshot;
	importAssets: Map<string, ImportAsset>;
	liveMessageId?: string;
	liveSteerMessageId?: string;
	runId?: string;
	finalText?: string;
	finalError?: string;
	aborted: boolean;
	idleContextUsage?: { model: string; value: ContextUsageSnapshot };
	cachedBreakdown?: { key: string; value: ContextBreakdown };
	/** Implementation grants retained while the manager uses a read-only orchestration loadout. */
	delegatedTools?: string[];
	/** Set when switching a session from minimal back to standard so transcript tool state is reset. */
	resetStandardTools?: boolean;
}
/** Live messages carry epoch milliseconds; the projection stores ISO strings like saved history. */
function liveTimestamp(message: { timestamp?: number | string }): { timestamp?: string } {
	const value = message.timestamp;
	if (value === undefined) return {};
	const date = typeof value === "number" ? new Date(value) : new Date(value);
	return Number.isFinite(date.getTime()) ? { timestamp: date.toISOString() } : {};
}

/** Token and cost totals of one live assistant message, when the provider reported them. */
function liveUsage(message: {
	role?: string;
	usage?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		totalTokens?: number;
		cost?: { total?: number };
	};
}): { usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number } } {
	if (message.role !== "assistant" || !message.usage) return {};
	const usage = message.usage;
	const input = usage.input ?? 0;
	const output = usage.output ?? 0;
	const cacheRead = usage.cacheRead ?? 0;
	const cacheWrite = usage.cacheWrite ?? 0;
	const totalFallback =
		input + output + cacheRead + cacheWrite === 0 && typeof usage.totalTokens === "number" && usage.totalTokens > 0
			? usage.totalTokens
			: 0;
	return {
		usage: {
			input: input + totalFallback,
			output,
			cacheRead,
			cacheWrite,
			cost: usage.cost?.total ?? 0,
		},
	};
}

function liveDuration(message: { durationMs?: number }): { durationMs?: number } {
	return typeof message.durationMs === "number" && Number.isFinite(message.durationMs) && message.durationMs >= 0
		? { durationMs: message.durationMs }
		: {};
}

export interface ExecutionOutcome {
	aborted: boolean;
	result?: string;
	error?: string;
}

function messageText(message: AgentMessage): string {
	if (!("content" in message)) return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}
function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function validateSwarmBoard(swarm: Swarm): boolean {
	if (swarm.tasks !== undefined) {
		if (!Array.isArray(swarm.tasks)) return false;
		for (const task of swarm.tasks) {
			if (
				!task ||
				typeof task !== "object" ||
				typeof task.id !== "string" ||
				!task.id ||
				typeof task.title !== "string" ||
				!task.title.trim() ||
				!SWARM_TASK_STATUSES.includes(task.status) ||
				typeof task.updatedAt !== "string" ||
				(task.description !== undefined && typeof task.description !== "string") ||
				(task.ownerAgentId !== undefined && typeof task.ownerAgentId !== "string") ||
				(task.ownerName !== undefined && typeof task.ownerName !== "string") ||
				(task.dependsOn !== undefined && !isStringArray(task.dependsOn)) ||
				(task.ownedPaths !== undefined && !isStringArray(task.ownedPaths)) ||
				(task.acceptanceCriteria !== undefined && !isStringArray(task.acceptanceCriteria)) ||
				(task.needsReview !== undefined && typeof task.needsReview !== "boolean") ||
				(task.resultSummary !== undefined && typeof task.resultSummary !== "string")
			)
				return false;
			if (task.reviews !== undefined) {
				if (!Array.isArray(task.reviews)) return false;
				for (const review of task.reviews) {
					if (
						!review ||
						typeof review !== "object" ||
						typeof review.id !== "string" ||
						!review.id ||
						typeof review.reviewerAgentId !== "string" ||
						!review.reviewerAgentId ||
						typeof review.reviewerName !== "string" ||
						!SWARM_REVIEW_VERDICTS.includes(review.verdict) ||
						typeof review.summary !== "string" ||
						typeof review.createdAt !== "string"
					)
						return false;
				}
			}
		}
	}
	if (swarm.notes !== undefined) {
		if (!Array.isArray(swarm.notes)) return false;
		for (const note of swarm.notes) {
			if (
				!note ||
				typeof note !== "object" ||
				typeof note.id !== "string" ||
				!note.id ||
				!SWARM_NOTE_KINDS.includes(note.kind) ||
				typeof note.authorAgentId !== "string" ||
				typeof note.authorName !== "string" ||
				typeof note.title !== "string" ||
				typeof note.body !== "string" ||
				typeof note.createdAt !== "string" ||
				(note.paths !== undefined && !isStringArray(note.paths)) ||
				(note.taskId !== undefined && typeof note.taskId !== "string")
			)
				return false;
		}
	}
	if (swarm.checks !== undefined) {
		if (!Array.isArray(swarm.checks)) return false;
		for (const check of swarm.checks) {
			if (
				!check ||
				typeof check !== "object" ||
				typeof check.id !== "string" ||
				!check.id ||
				typeof check.name !== "string" ||
				!check.name.trim() ||
				typeof check.command !== "string" ||
				!check.command.trim() ||
				!SWARM_CHECK_STATUSES.includes(check.status) ||
				typeof check.updatedAt !== "string" ||
				(check.exitCode !== undefined && typeof check.exitCode !== "number") ||
				(check.summary !== undefined && typeof check.summary !== "string") ||
				(check.runByAgentId !== undefined && typeof check.runByAgentId !== "string") ||
				(check.runByName !== undefined && typeof check.runByName !== "string") ||
				(check.watchPaths !== undefined && !isStringArray(check.watchPaths)) ||
				(check.verifiedTreeHash !== undefined && typeof check.verifiedTreeHash !== "string") ||
				(check.cwdScope !== undefined && check.cwdScope !== "workspace" && check.cwdScope !== "worktree")
			)
				return false;
		}
	}
	if (swarm.events !== undefined) {
		if (!Array.isArray(swarm.events)) return false;
		for (const event of swarm.events) {
			if (
				!event ||
				typeof event !== "object" ||
				typeof event.id !== "string" ||
				!event.id ||
				!SWARM_EVENT_KINDS.includes(event.kind) ||
				typeof event.summary !== "string" ||
				typeof event.createdAt !== "string" ||
				(event.actorAgentId !== undefined && typeof event.actorAgentId !== "string") ||
				(event.actorName !== undefined && typeof event.actorName !== "string") ||
				(event.taskId !== undefined && typeof event.taskId !== "string")
			)
				return false;
		}
	}
	return true;
}

export function validateState(value: unknown): asserts value is HarnessState {
	if (!value || typeof value !== "object") throw new Error("Invalid web-harness state");
	const state = value as Partial<HarnessState>;
	if (
		state.schemaVersion !== 1 ||
		!Array.isArray(state.workspaces) ||
		!Array.isArray(state.sessions) ||
		!Array.isArray(state.teams) ||
		!Array.isArray(state.agents) ||
		!Array.isArray(state.runs) ||
		!Array.isArray(state.pendingInput)
	) {
		throw new Error("Invalid web-harness state schema; refusing to overwrite it");
	}
	const ids = new Set<string>();
	for (const workspace of state.workspaces) {
		if (typeof workspace.id !== "string" || typeof workspace.path !== "string" || ids.has(workspace.id))
			throw new Error("Invalid workspace state");
		ids.add(workspace.id);
	}
	const sessions = new Set<string>();
	for (const session of state.sessions) {
		if (
			typeof session.sessionId !== "string" ||
			sessions.has(session.sessionId) ||
			!ids.has(session.workspaceId) ||
			typeof session.cwd !== "string" ||
			typeof session.materialized !== "boolean" ||
			(session.materialized && typeof session.path !== "string")
		)
			throw new Error("Invalid session state");
		sessions.add(session.sessionId);
	}
	const teams = new Set(state.teams.map((team) => team.teamId));
	const agents = new Set(state.agents.map((agent) => agent.agentId));
	if (teams.size !== state.teams.length || agents.size !== state.agents.length)
		throw new Error("Duplicate team or agent state");
	for (const session of state.sessions) {
		if (session.title !== undefined && typeof session.title !== "string") throw new Error("Invalid session title");
		if (
			session.importedFrom &&
			(!SESSION_IMPORT_SOURCES.some((source) => source.id === session.importedFrom?.source) ||
				typeof session.importedFrom.sourceSessionId !== "string" ||
				typeof session.importedFrom.revision !== "string" ||
				typeof session.importedFrom.importedAt !== "string")
		)
			throw new Error("Invalid imported session provenance");
		if (session.parentSessionId && !sessions.has(session.parentSessionId))
			throw new Error("Invalid parent session state");
		if (session.tools && (!Array.isArray(session.tools) || session.tools.some((tool) => typeof tool !== "string")))
			throw new Error("Invalid session tools state");
		if (session.model && (typeof session.model.provider !== "string" || typeof session.model.id !== "string"))
			throw new Error("Invalid session model state");
		if (
			session.thinkingLevel &&
			!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(session.thinkingLevel)
		)
			throw new Error("Invalid session thinking level");
		if (session.externalThreadId !== undefined && typeof session.externalThreadId !== "string")
			throw new Error("Invalid external thread ID");
		if (
			session.approvalMode !== undefined &&
			session.approvalMode !== "read-only" &&
			session.approvalMode !== "ask" &&
			session.approvalMode !== "auto-edits" &&
			session.approvalMode !== "auto"
		)
			throw new Error("Invalid session approval mode");
		if (session.externalMode !== undefined && typeof session.externalMode !== "string")
			throw new Error("Invalid session external mode");
		if (session.serviceTier !== undefined && session.serviceTier !== null && typeof session.serviceTier !== "string")
			throw new Error("Invalid session service tier");
		if (
			session.harnessMode !== undefined &&
			session.harnessMode !== "standard" &&
			session.harnessMode !== "minimal" &&
			(typeof session.harnessMode !== "string" || !isValidHarnessModeId(session.harnessMode))
		)
			throw new Error("Invalid session harness mode");
		if (session.swarm) {
			const swarm = session.swarm;
			const legacy = swarm.status === undefined && swarm.updatedAt === undefined && swarm.reason === undefined;
			if (
				session.parentSessionId ||
				typeof swarm.id !== "string" ||
				!swarm.id ||
				typeof swarm.objective !== "string" ||
				!swarm.objective.trim() ||
				swarm.objective.length > SWARM_OBJECTIVE_MAX_LENGTH ||
				typeof swarm.createdAt !== "string" ||
				typeof swarm.rootRunId !== "string" ||
				!swarm.rootRunId ||
				(!legacy && !["active", "paused", "blocked", "complete"].includes(swarm.status)) ||
				(!legacy && typeof swarm.updatedAt !== "string") ||
				(swarm.reason !== undefined && typeof swarm.reason !== "string") ||
				!validateSwarmBoard(swarm)
			)
				throw new Error("Invalid session swarm state");
			if (legacy) {
				swarm.status = "paused";
				swarm.updatedAt = new Date().toISOString();
				swarm.reason = "Saved swarm requires explicit restart with /hyakki";
			}
		}
		if (session.goal) {
			const goal = session.goal as Omit<Goal, "status"> & { status: string };
			if (
				session.parentSessionId ||
				typeof goal.id !== "string" ||
				typeof goal.objective !== "string" ||
				!goal.objective.trim() ||
				!["active", "paused", "blocked", "complete", "dropped", "budget-limited"].includes(goal.status) ||
				(goal.reason !== undefined && typeof goal.reason !== "string") ||
				typeof goal.createdAt !== "string" ||
				typeof goal.updatedAt !== "string"
			)
				throw new Error("Invalid session goal state");
			// Rebuild saved goals from supported fields; obsolete limits and usage must not reach runtime or API.
			const paused = goal.status === "budget-limited";
			session.goal = {
				id: goal.id,
				objective: goal.objective,
				status: paused ? "paused" : (goal.status as Goal["status"]),
				...(paused
					? { reason: "Saved goal requires explicit resume" }
					: goal.reason === undefined
						? {}
						: { reason: goal.reason }),
				createdAt: goal.createdAt,
				updatedAt: paused ? new Date().toISOString() : goal.updatedAt,
			};
		}
	}
	const memberSessions = new Set<string>();
	const workspaceTeams = new Set<string>();
	for (const team of state.teams) {
		const root = state.agents.find((agent) => agent.agentId === team.rootAgentId);
		if (
			typeof team.teamId !== "string" ||
			!ids.has(team.workspaceId) ||
			!root ||
			root.parentAgentId ||
			root.teamId !== team.teamId ||
			state.sessions.find((session) => session.sessionId === root.sessionId)?.workspaceId !== team.workspaceId ||
			(team.scope !== undefined && team.scope !== "workspace")
		)
			throw new Error("Invalid team state");
		if (team.scope === "workspace") {
			if (workspaceTeams.has(team.workspaceId)) throw new Error("Multiple persistent teams for one workspace");
			workspaceTeams.add(team.workspaceId);
		}
	}
	for (const agent of state.agents) {
		if (
			typeof agent.agentId !== "string" ||
			!teams.has(agent.teamId) ||
			!sessions.has(agent.sessionId) ||
			memberSessions.has(agent.sessionId) ||
			typeof agent.name !== "string" ||
			typeof agent.role !== "string" ||
			(agent.responsibility !== undefined &&
				(typeof agent.responsibility !== "string" ||
					!agent.responsibility.trim() ||
					agent.responsibility.length > 16384))
		)
			throw new Error("Invalid agent state");
		memberSessions.add(agent.sessionId);
		let cursor = agent;
		const ancestry = new Set([agent.agentId]);
		while (cursor.parentAgentId) {
			const parent = state.agents.find((entry) => entry.agentId === cursor.parentAgentId);
			if (!parent || parent.teamId !== agent.teamId || ancestry.has(parent.agentId))
				throw new Error("Invalid agent ancestry state");
			ancestry.add(parent.agentId);
			cursor = parent;
		}
	}
	const runs = new Set(state.runs.map((run) => run.runId));
	const activeAgents = new Set<string>();
	if (runs.size !== state.runs.length) throw new Error("Duplicate run state");
	for (const run of state.runs) {
		if (
			typeof run.runId !== "string" ||
			!agents.has(run.agentId) ||
			typeof run.task !== "string" ||
			!["queued", "running", "waiting", "cancelling", "completed", "failed", "cancelled", "interrupted"].includes(
				run.status,
			) ||
			(run.inputKind !== undefined && run.inputKind !== "prompt" && run.inputKind !== "context") ||
			(run.attachments !== undefined && !isPromptAttachments(run.attachments))
		)
			throw new Error("Invalid run state");
		if (["queued", "running", "waiting", "cancelling"].includes(run.status)) {
			if (activeAgents.has(run.agentId)) throw new Error("Multiple unsettled runs for one agent");
			activeAgents.add(run.agentId);
		}
	}
	const runById = new Map(state.runs.map((run) => [run.runId, run]));
	const agentById = new Map(state.agents.map((agent) => [agent.agentId, agent]));
	const runOrder = new Map(state.runs.map((run, index) => [run.runId, index]));
	for (const run of state.runs) {
		if (
			(run.requestedByAgentId !== undefined &&
				(!agentById.has(run.requestedByAgentId) ||
					agentById.get(run.requestedByAgentId)?.teamId !== agentById.get(run.agentId)?.teamId)) ||
			(run.replyToAgentIds !== undefined &&
				(!Array.isArray(run.replyToAgentIds) ||
					run.replyToAgentIds.some(
						(id) => !agentById.has(id) || agentById.get(id)?.teamId !== agentById.get(run.agentId)?.teamId,
					))) ||
			(run.swarmId !== undefined && (typeof run.swarmId !== "string" || !run.swarmId))
		)
			throw new Error("Invalid assignment ownership state");
		for (const [id, forward] of [
			[run.handoffToRunId, true],
			[run.handoffFromRunId, false],
		] as const) {
			if (id === undefined) continue;
			const other = runById.get(id);
			if (
				!other ||
				(forward ? other.handoffFromRunId : other.handoffToRunId) !== run.runId ||
				agentById.get(other.agentId)?.teamId !== agentById.get(run.agentId)?.teamId ||
				(forward ? runOrder.get(id)! <= runOrder.get(run.runId)! : runOrder.get(id)! >= runOrder.get(run.runId)!)
			)
				throw new Error("Invalid assignment handoff state");
		}
	}
	for (const session of state.sessions) {
		if (!session.swarm) continue;
		const root = state.agents.find((agent) => agent.sessionId === session.sessionId);
		const run = state.runs.find((entry) => entry.runId === session.swarm?.rootRunId);
		if (!root || root.parentAgentId || !run || run.agentId !== root.agentId)
			throw new Error("Invalid session swarm run state");
	}
	for (const input of state.pendingInput)
		if (
			!sessions.has(input.sessionId) ||
			!runs.has(input.runId) ||
			typeof input.inputId !== "string" ||
			typeof input.text !== "string" ||
			!["steer", "followUp"].includes(input.mode) ||
			!["pending", "undelivered"].includes(input.status) ||
			(input.contextInjection !== undefined && !isContextInjection(input.contextInjection)) ||
			(input.attachments !== undefined && !isPromptAttachments(input.attachments))
		)
			throw new Error("Invalid pending input state");
}

/** Owns Pi conversations and projection only. TeamManager owns every run transition. */
export class SessionRegistry {
	get goalEnabled(): boolean {
		return typeof this.options.goalEnabled === "function"
			? this.options.goalEnabled()
			: this.options.goalEnabled !== false;
	}

	readonly executionRuntimes: ExecutionRuntimeRegistry;

	private resolveRuntime(provider: string): ExecutionRuntimePlugin | undefined {
		return this.executionRuntimes.resolve(provider);
	}

	private isExternalModelProvider(provider: string | undefined): boolean {
		if (!provider) return false;
		const runtime = this.resolveRuntime(provider);
		if (runtime) return runtime.isExternal === true;
		return isExternalProvider(provider);
	}

	get sessionStorage(): SessionStorage | undefined {
		return this.storage;
	}

	get isAccepting(): boolean {
		return this.accepting;
	}

	getSessionEntries(sessionId: string): ReturnType<SessionManager["getEntries"]> {
		return this.ensureLive(sessionId)?.manager.getEntries() ?? [];
	}

	getSessionEntry(sessionId: string, entryId: string): ReturnType<SessionManager["getEntry"]> {
		return this.ensureLive(sessionId)?.manager.getEntry(entryId);
	}

	getLeafId(sessionId: string): string | undefined {
		return this.ensureLive(sessionId)?.manager.getLeafId() ?? undefined;
	}

	recordCustomEntry(sessionId: string, customType: string, data: unknown): string | undefined {
		const live = this.ensureLive(sessionId);
		if (!live) return undefined;
		const id = live.manager.appendCustomEntry(customType, data);
		const descriptor = this.descriptor(sessionId);
		descriptor.materialized = !!descriptor.path && existsSync(descriptor.path);
		return id;
	}

	recordCustomMessage(
		sessionId: string,
		customType: string,
		content: string,
		display: boolean,
		details?: unknown,
	): string | undefined {
		const live = this.ensureLive(sessionId);
		if (!live) return undefined;
		const id = live.manager.appendCustomMessageEntry(customType, content, display, details);
		const descriptor = this.descriptor(sessionId);
		descriptor.materialized = !!descriptor.path && existsSync(descriptor.path);
		if (!live.adapter) this.addLive(descriptor, live.manager);
		return id;
	}

	listCustomEntries<T>(
		sessionId: string,
		customType: string,
	): Array<{ id: string; parentId?: string; timestamp: string; data: T }> {
		const entries = this.ensureLive(sessionId)?.manager.getEntries() ?? [];
		const matched: Array<{ id: string; parentId?: string; timestamp: string; data: T }> = [];
		for (const entry of entries) {
			if (entry.type === "custom" && entry.customType === customType) {
				matched.push({
					id: entry.id,
					...(entry.parentId ? { parentId: entry.parentId } : {}),
					timestamp: entry.timestamp,
					data: entry.data as T,
				});
			}
		}
		return matched;
	}

	getLastExternalTurnId(sessionId: string): string | undefined {
		return this.live.get(sessionId)?.adapter?.getLastExternalTurnId?.();
	}

	async navigateConversationTree(
		sessionId: string,
		targetLeafId?: string,
		options?: { externalTurnId?: string },
	): Promise<void> {
		await this.mutate(async () => {
			if (!this.accepting) throw new HarnessError("Host is shutting down", 503);
			if (this.get(sessionId).currentRun) {
				throw new HarnessError("実行中は会話の位置を変更できません。", 409);
			}
			const descriptor = this.descriptor(sessionId);
			const live = this.ensureLive(sessionId);
			if (!live) throw new HarnessError("Conversation file is missing", 409);
			if (targetLeafId !== undefined && !live.manager.getEntry(targetLeafId)) {
				throw new HarnessError("指定されたチェックポイントの会話位置が見つかりません。", 404);
			}
			let nativeReverted = false;
			if (
				this.isExternalModelProvider(descriptor.model?.provider) &&
				descriptor.externalThreadId &&
				options?.externalTurnId &&
				live.adapter?.revertAfterTurn
			) {
				try {
					nativeReverted = await live.adapter.revertAfterTurn(options.externalTurnId);
				} catch {
					nativeReverted = false;
				}
			}
			if (!nativeReverted && live.adapter && !live.runId) {
				live.unsubscribe?.();
				live.adapter.dispose();
				live.adapter = undefined;
				live.unsubscribe = undefined;
			}
			live.loading = undefined;
			live.idleContextUsage = undefined;
			live.cachedBreakdown = undefined;
			live.delegatedTools = undefined;
			if (this.isExternalModelProvider(descriptor.model?.provider) && !nativeReverted) {
				descriptor.externalThreadId = undefined;
			}
			if (targetLeafId === undefined) {
				live.manager.resetLeaf();
			} else {
				live.manager.branch(targetLeafId);
			}
			this.addLive(descriptor, live.manager);
			await this.persist();
			this.changed(sessionId);
		});
	}

	async forkConversationFromEntry(
		sessionId: string,
		entryId: string,
		options?: { title?: string },
	): Promise<SessionDescriptor> {
		return this.mutate(async () => {
			if (!this.accepting) throw new HarnessError("Host is shutting down", 503);
			const parent = this.descriptor(sessionId);
			const parentLive = this.ensureLive(sessionId);
			if (!parentLive) throw new HarnessError("Conversation file is missing", 409);
			if (!parentLive.manager.getEntry(entryId)) {
				throw new HarnessError("分岐元のメッセージが見つかりません。", 404);
			}
			let forkedManager: SessionManager;
			const storage = this.storage;
			if (storage && parent.materialized && parent.path && existsSync(parent.path)) {
				const temp = SessionManager.open(parent.path, storage.sessionsDirectory);
				if (temp.getEntry(entryId)) {
					const branchedFile = temp.createBranchedSession(entryId);
					forkedManager =
						branchedFile && existsSync(branchedFile)
							? SessionManager.open(branchedFile, storage.sessionsDirectory)
							: temp;
				} else {
					const header = parentLive.manager.getHeader();
					const entries = parentLive.manager.getEntries();
					const inMemory = SessionManager.inMemory(
						parent.cwd,
						{ id: parent.sessionId, parentSession: parent.path },
						header ? [header, ...entries] : entries,
					);
					inMemory.createBranchedSession(entryId);
					forkedManager = inMemory;
				}
			} else {
				const header = parentLive.manager.getHeader();
				const entries = parentLive.manager.getEntries();
				const inMemory = SessionManager.inMemory(
					parent.cwd,
					{ id: parent.sessionId, parentSession: parent.path },
					header ? [header, ...entries] : entries,
				);
				inMemory.createBranchedSession(entryId);
				forkedManager = inMemory;
			}
			const forkedFile = forkedManager.getSessionFile();
			const defaultTitle = parent.title ? `${parent.title} (分岐)` : "分岐した会話";
			const descriptor: SessionDescriptor = {
				sessionId: forkedManager.getSessionId(),
				workspaceId: parent.workspaceId,
				cwd: parent.cwd,
				path: forkedFile,
				materialized: !!forkedFile && existsSync(forkedFile),
				splitFromSessionId: parent.sessionId,
				availability: "ready",
				title: options?.title?.trim().slice(0, 200) || defaultTitle,
				model: parent.model ? { ...parent.model } : undefined,
				thinkingLevel: parent.thinkingLevel,
				...(parent.approvalMode ? { approvalMode: parent.approvalMode } : {}),
				...(parent.externalMode ? { externalMode: parent.externalMode } : {}),
				...(parent.serviceTier !== undefined ? { serviceTier: parent.serviceTier } : {}),
				...(parent.harnessMode ? { harnessMode: parent.harnessMode } : {}),
			};
			this.state.sessions.push(descriptor);
			this.addLive(descriptor, forkedManager);
			await this.persist();
			this.changed(descriptor.sessionId);
			this.notifyWorkspaceChanged(descriptor.workspaceId);
			void this.options.pluginHooks?.onSessionCreate?.(pluginSession(descriptor)).catch(() => undefined);
			return structuredClone(descriptor);
		});
	}

	getLiveImportAsset(sessionId: string, assetId: string): ImportAsset | undefined {
		return this.ensureLive(sessionId)?.importAssets.get(assetId);
	}

	registerWorkspacePath(path: string): Promise<WorkspaceDirectory> {
		return this.options.workspaceFiles.register(path);
	}

	notifyWorkspaceChanged(workspaceId: string): void {
		this.emit({ type: "workspace_changed", workspaceId });
	}

	resolveNewSessionModelFields(
		model?: ModelSelection,
		thinkingLevel?: ThinkingLevel,
	): {
		model?: ModelSelection;
		thinkingLevel?: ThinkingLevel;
		externalMode?: string;
		serviceTier?: string | null;
		approvalMode?: ExternalApprovalMode;
	} {
		const resolvedModel = model ? this.resolveModelSelection(model) : undefined;
		const runtime = resolvedModel ? this.resolveRuntime(resolvedModel.provider) : undefined;
		if (resolvedModel) this.assertModelSelectable(resolvedModel);
		const isExt = resolvedModel ? this.isExternalModelProvider(resolvedModel.provider) : false;
		const defaultExternalMode =
			resolvedModel && runtime?.supportsExternalMode
				? runtime.getDefaultExternalMode?.(resolvedModel.provider)
				: undefined;
		const defaultServiceTier =
			resolvedModel && runtime?.supportsServiceTier ? runtime.getDefaultServiceTier?.(resolvedModel) : undefined;
		let resolvedThinkingLevel = thinkingLevel;
		if (resolvedModel && runtime) {
			const levels = runtime.getSupportedThinkingLevels?.(resolvedModel);
			const defaultLevel = runtime.getDefaultThinkingLevel?.(resolvedModel);
			if (resolvedThinkingLevel) {
				if (runtime.clampThinkingLevel) {
					resolvedThinkingLevel = runtime.clampThinkingLevel(resolvedModel, resolvedThinkingLevel);
				} else if (levels?.length && !levels.includes(resolvedThinkingLevel)) {
					resolvedThinkingLevel = defaultLevel ?? levels[0];
				}
			} else if (isExt && defaultLevel) {
				resolvedThinkingLevel = defaultLevel;
			}
		} else if (resolvedModel && resolvedThinkingLevel && this.options.modelRuntime) {
			const selected = this.options.modelRuntime.getModel(resolvedModel.provider, resolvedModel.id);
			if (selected) resolvedThinkingLevel = clampThinkingLevel(selected, resolvedThinkingLevel);
		}
		return {
			model: resolvedModel ? { ...resolvedModel } : undefined,
			thinkingLevel: resolvedThinkingLevel,
			...(defaultExternalMode ? { externalMode: defaultExternalMode } : {}),
			...(defaultServiceTier !== undefined ? { serviceTier: defaultServiceTier } : {}),
			...(resolvedModel && isExt
				? { approvalMode: runtime?.getDefaultApprovalMode?.(resolvedModel.provider) ?? "ask" }
				: {}),
		};
	}

	prepareSessionManagerPath(descriptor: SessionDescriptor): string | undefined {
		return this.newManager(descriptor).getSessionFile();
	}

	registerAttachedSessionWithinMutation(descriptor: SessionDescriptor, manager: SessionManager): void {
		this.state.sessions.push(descriptor);
		this.addLive(descriptor, manager);
	}

	createAndAttachSessionWithinMutation(descriptor: SessionDescriptor): void {
		const manager = this.newManager(descriptor);
		descriptor.path = manager.getSessionFile();
		this.state.sessions.push(descriptor);
		this.addLive(descriptor, manager);
	}

	rollbackAttachedSession(descriptor: SessionDescriptor): void {
		this.state.sessions = this.state.sessions.filter((entry) => entry !== descriptor);
		this.live.delete(descriptor.sessionId);
	}

	async createWorktreeForDescriptor(
		descriptor: SessionDescriptor,
		parentCwd: string,
		branchName?: string,
	): Promise<void> {
		if (!this.options.agentWorktrees) return;
		const worktree = await this.options.agentWorktrees.create(parentCwd, branchName);
		if (worktree) {
			descriptor.worktree = worktree;
			await this.registerWorktree(descriptor);
		}
	}

	async forkExternalThreadIfSupported(parentSessionId: string, targetCwd: string): Promise<string | undefined> {
		const parentLive = this.live.get(parentSessionId);
		if (!parentLive?.adapter?.forkExternalThread) return undefined;
		return parentLive.adapter.forkExternalThread(targetCwd).catch(() => undefined);
	}

	getSessionUsageView(sessionId: string): {
		liveUsage?: SessionUsage;
		cachedDaily?: DailyUsagePoint[];
		cached5h?: number;
		cached7d?: { provider: string; model: string; tokens: number }[];
	} {
		const live = this.live.get(sessionId);
		return {
			liveUsage: live?.usage,
			cachedDaily: this.dailyUsageSummaries.get(sessionId),
			cached5h: this.window5hSummaries.get(sessionId),
			cached7d: this.window7dSummaries.get(sessionId),
		};
	}

	cacheSessionUsageSummary(sessionId: string, usage: SessionUsage): DailyUsagePoint[] {
		const daily = usage.dailySnapshot();
		this.usageSummaries.set(sessionId, usage.snapshot());
		this.dailyUsageSummaries.set(sessionId, daily);
		this.window5hSummaries.set(sessionId, usage.windowTokens(Date.now() - 5 * 60 * 60 * 1000).totalTokens);
		this.window7dSummaries.set(sessionId, [
			...usage.windowTokens(Date.now() - 7 * 24 * 60 * 60 * 1000).byModel.values(),
		]);
		return daily;
	}

	runtimeGoal(descriptor: Pick<SessionDescriptor, "goal">): Goal | undefined {
		return this.goalEnabled ? descriptor.goal : undefined;
	}

	get swarmEnabled(): boolean {
		return typeof this.options.swarmEnabled === "function"
			? this.options.swarmEnabled()
			: this.options.swarmEnabled !== false;
	}

	runtimeSwarm(descriptor: Pick<SessionDescriptor, "swarm">): Swarm | undefined {
		return this.swarmEnabled ? descriptor.swarm : undefined;
	}

	readonly state: HarnessState = {
		schemaVersion: 1,
		workspaces: [],
		sessions: [],
		teams: [],
		agents: [],
		runs: [],
		pendingInput: [],
	};
	private readonly options: RegistryOptions;
	private readonly storage?: SessionStorage;
	private readonly restoreFromDisk: boolean;
	private restoredState?: HarnessState;
	private readonly live = new Map<string, LiveSession>();
	readonly surfaces: SurfaceManager;
	private readonly usageSummaries = new Map<string, ModelUsage[]>();
	private readonly dailyUsageSummaries = new Map<string, DailyUsagePoint[]>();
	private readonly window5hSummaries = new Map<string, number>();
	private readonly window7dSummaries = new Map<string, { provider: string; model: string; tokens: number }[]>();
	private readonly historyReaders = new Map<string, number>();
	private readonly toolResultCache = new WeakMap<ProjectedTool, string>();
	private readonly listeners = new Set<(event: RegistryEvent) => void>();
	private readonly executionListeners = new Set<(sessionId: string, event: AgentSessionEvent) => void>();
	private saveQueue: Promise<void> = Promise.resolve();
	private mutationQueue: Promise<unknown> = Promise.resolve();
	private accepting = true;
	private hydrationTimer?: ReturnType<typeof setTimeout>;
	constructor({ persistence, ...options }: RegistryOptions) {
		this.options = options;
		if (options.executionRuntimes) {
			this.executionRuntimes = options.executionRuntimes;
		} else {
			this.executionRuntimes = createExecutionRuntimeRegistry();
			this.executionRuntimes.register(createNativePiRuntimePlugin(() => this.options.modelRuntime));
		}
		this.restoreFromDisk = persistence === undefined;
		this.storage = this.restoreFromDisk ? fileSessionStorage(options.agentDir) : persistence?.storage;
		this.restoredState = persistence?.restoredState;
		this.surfaces = new SurfaceManager({
			getManager: (sessionId) => this.live.get(sessionId)?.manager,
			getRunId: (sessionId) => this.live.get(sessionId)?.runId,
			onChanged: (sessionId) => {
				if (this.state.sessions.some((entry) => entry.sessionId === sessionId)) this.changed(sessionId);
			},
		});
	}
	async initialize(): Promise<void> {
		let restored = this.restoredState;
		this.restoredState = undefined;
		if (this.restoreFromDisk) {
			const parsed = await this.storage?.readState();
			if (parsed !== undefined) {
				validateState(parsed);
				restored = parsed;
			}
		}
		let savedModes = false;
		if (restored) {
			Object.assign(this.state, restored);
			savedModes = this.state.sessions.some(
				(descriptor) => descriptor.goal !== undefined || descriptor.swarm !== undefined,
			);
			for (const descriptor of this.state.sessions) {
				const goal = this.runtimeGoal(descriptor);
				if (goal?.status === "active") {
					goal.status = "paused";
					goal.reason = "Host restarted; resume explicitly to continue";
					goal.updatedAt = new Date().toISOString();
				}
				const swarm = this.runtimeSwarm(descriptor);
				if (swarm?.status === "active") {
					swarm.status = "paused";
					swarm.reason = "Host restarted; start Hyakki-Yako explicitly to continue";
					swarm.updatedAt = new Date().toISOString();
				}
			}
		}
		for (const workspace of this.state.workspaces) {
			const registered = await this.options.workspaceFiles.register(workspace.path, workspace.id);
			if (registered.id !== workspace.id) throw new Error("Workspace identity mismatch in persisted state");
			workspace.path = registered.path;
		}
		for (const descriptor of this.state.sessions) {
			descriptor.cwd = this.getWorkspaceRoot(descriptor.workspaceId);
			if (descriptor.model) {
				const resolved = this.resolveModelSelection(descriptor.model);
				if (resolved.id !== descriptor.model.id) {
					descriptor.model = resolved;
					savedModes = true;
				}
			}
			const materialized = !!descriptor.path && existsSync(descriptor.path);
			descriptor.availability = descriptor.materialized && !materialized ? "missing" : "ready";
			if (descriptor.worktree) {
				try {
					await this.registerWorktree(descriptor);
				} catch {
					descriptor.availability = "missing";
				}
			}
		}
		if (savedModes) await this.persist();
	}

	private resolveModelSelection(selection: ModelSelection): ModelSelection {
		const runtime = this.resolveRuntime(selection.provider);
		return runtime?.resolveModelSelection ? runtime.resolveModelSelection(selection) : selection;
	}

	private assertModelSelectable(selection: ModelSelection): void {
		const runtime = this.resolveRuntime(selection.provider);
		if (runtime) {
			runtime.assertSelectable?.(selection);
			return;
		}
		if (isExternalProvider(selection.provider)) {
			throw new HarnessError("External agents runtime is unavailable", 409);
		}
		if (this.options.modelRuntime && !this.options.modelRuntime.getModel(selection.provider, selection.id)) {
			throw new HarnessError("Model not found; select a model in the composer");
		}
	}
	assertHarnessModeAvailable(mode: HarnessMode | undefined): void {
		if (!mode || mode === "standard" || mode === "minimal") return;
		if (!isValidHarnessModeId(mode) || !this.options.getHarnessMode?.(mode)) {
			throw new HarnessError(`ハーネスモード "${mode}" は利用できません。`, 400);
		}
	}
	private runtimeContextSections(descriptor: SessionDescriptor): readonly string[] {
		if (descriptor.harnessMode && descriptor.harnessMode !== "standard" && descriptor.harnessMode !== "minimal") {
			const customMode = this.options.getHarnessMode?.(descriptor.harnessMode);
			if (customMode?.runtime?.suppressDefaultRuntimeContext) return [];
		}
		return (
			this.options.runtimeContext?.(pluginSession(descriptor)) ??
			standardRuntimeSections(descriptor, this.state, {
				goal: this.goalEnabled,
				swarm: this.swarmEnabled,
			})
		);
	}
	private ensureLive(id: string): LiveSession | undefined {
		const descriptor = this.descriptor(id);
		const existing = this.live.get(id);
		if (existing) {
			this.live.delete(id);
			this.live.set(id, existing);
			return existing;
		}
		if (descriptor.availability === "missing") return undefined;
		const materialized = !!descriptor.path && existsSync(descriptor.path);
		if (descriptor.materialized && !materialized) {
			descriptor.availability = "missing";
			return undefined;
		}
		const manager =
			materialized && descriptor.path
				? SessionManager.open(descriptor.path, dirname(descriptor.path))
				: this.newManager(descriptor);
		if (manager.getSessionId() !== descriptor.sessionId)
			throw new Error("Conversation ID differs from web-harness state");
		descriptor.materialized = materialized;
		descriptor.path = manager.getSessionFile();
		this.addLive(descriptor, manager);
		return this.live.get(id);
	}
	/** Keep paged message identities stable for every connected UI, including multiple windows. */
	retainHistory(id: string): () => void {
		this.historyReaders.set(id, (this.historyReaders.get(id) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const remaining = (this.historyReaders.get(id) ?? 1) - 1;
			if (remaining) this.historyReaders.set(id, remaining);
			else this.historyReaders.delete(id);
			this.trimHistoryCache();
		};
	}
	private trimHistoryCache(protectedId?: string): void {
		const histories = [...this.live].filter(([, live]) => !live.adapter && !live.loading && !live.runId);
		let count = histories.length;
		let bytes = histories.reduce((sum, [, live]) => sum + live.historyBytes, 0);
		for (const [id, live] of histories) {
			if (count <= 4 && bytes <= 32 * 1024 * 1024) break;
			const descriptor = this.state.sessions.find((session) => session.sessionId === id);
			if (id === protectedId || this.historyReaders.has(id) || !descriptor?.materialized) continue;
			this.usageSummaries.set(id, live.usage.snapshot());
			this.dailyUsageSummaries.set(id, live.usage.dailySnapshot());
			this.window5hSummaries.set(id, live.usage.windowTokens(Date.now() - 5 * 60 * 60 * 1000).totalTokens);
			this.window7dSummaries.set(id, [
				...live.usage.windowTokens(Date.now() - 7 * 24 * 60 * 60 * 1000).byModel.values(),
			]);
			this.live.delete(id);
			count--;
			bytes -= live.historyBytes;
		}
	}
	/** Restore billing in the background; unopened transcripts must not stay resident. */
	startHistoryHydration(): void {
		const ids = this.state.sessions.map((session) => session.sessionId);
		if (!ids.length) return;
		let index = 0;
		const next = () => {
			this.hydrationTimer = undefined;
			if (!this.accepting || index >= ids.length) return;
			const id = ids[index++];
			const descriptor = this.state.sessions.find((session) => session.sessionId === id);
			if (
				descriptor?.materialized &&
				descriptor.path &&
				descriptor.availability !== "missing" &&
				!this.live.has(id)
			) {
				try {
					const manager = SessionManager.open(descriptor.path, dirname(descriptor.path));
					if (manager.getSessionId() !== id) throw new Error("Conversation ID differs from web-harness state");
					const usage = new SessionUsage(manager);
					this.usageSummaries.set(id, usage.snapshot());
					this.dailyUsageSummaries.set(id, usage.dailySnapshot());
					this.window5hSummaries.set(id, usage.windowTokens(Date.now() - 5 * 60 * 60 * 1000).totalTokens);
					this.window7dSummaries.set(id, [
						...usage.windowTokens(Date.now() - 7 * 24 * 60 * 60 * 1000).byModel.values(),
					]);
					this.changed(id);
				} catch (error) {
					console.error("Could not restore conversation history:", error instanceof Error ? error.message : error);
				}
			}
			this.hydrationTimer = setTimeout(next, 50);
			this.hydrationTimer.unref();
		};
		this.hydrationTimer = setTimeout(next, 2_000);
		this.hydrationTimer.unref();
	}
	private newManager(descriptor: SessionDescriptor): SessionManager {
		const parent = descriptor.parentSessionId ? this.descriptor(descriptor.parentSessionId) : undefined;
		const options = {
			id: descriptor.sessionId,
			parentSession: parent?.path,
		};
		return this.storage
			? SessionManager.create(descriptor.cwd, this.storage.sessionsDirectory, options)
			: SessionManager.inMemory(descriptor.cwd, options);
	}
	private addLive(descriptor: SessionDescriptor, manager: SessionManager): void {
		const imported = projectImport(manager, descriptor.sessionId);
		const entries = manager.getEntries();
		const boundary = imported.boundary ? entries.findIndex((entry) => entry.id === imported.boundary) : -1;
		const ownEntries = new Set(entries.slice(boundary + 1).map((entry) => entry.id));
		const projected = manager
			.buildSessionProjection()
			.entries.filter((entry) => boundary < 0 || !imported.messages.length || ownEntries.has(entry.sourceEntry.id));
		const contextEntries = projected.flatMap(({ sourceEntry, messages }) => {
			const list =
				sourceEntry.type === "message" && sourceEntry.message.role === "toolResult" && messages.length
					? [sourceEntry.message]
					: messages;
			return list.map((message) => ({ message, timestamp: sourceEntry.timestamp }));
		});
		const context = contextEntries.map((entry) => entry.message);
		const messages = [
			...imported.messages,
			...contextEntries
				.filter(({ message }) => message.role !== "custom" || message.display)
				.map(
					({ message, timestamp }): ProjectedMessage => ({
						messageId: randomUUID(),
						role: message.role,
						...(timestamp ? { timestamp } : {}),
						...("durationMs" in message ? liveDuration(message) : {}),
						...liveUsage(message),
						content: structuredClone(
							message.role === "user"
								? projectAttachmentContent(message.content, descriptor.workspaceId)
								: "content" in message
									? message.content
									: message,
						),
						partial: false,
						...(message.role === "custom" && message.customType === SESSION_IMPORT_CONTEXT_TYPE
							? { importedContext: true }
							: {}),
						...(message.role === "custom" &&
						message.customType === CONTEXT_INJECTION_CUSTOM_TYPE &&
						isContextInjection(message.details)
							? { contextInjection: structuredClone(message.details) }
							: {}),
					}),
				),
		];
		const toolCalls: ProjectedTool[] = [...imported.toolCalls];
		const nativeCalls = new Map<string, ProjectedTool>();
		for (const message of context) {
			if (message.role === "assistant")
				for (const part of message.content) {
					if (part.type === "toolCall") {
						const tool: ProjectedTool = {
							key: `${descriptor.sessionId}/history/${part.id}`,
							sessionId: descriptor.sessionId,
							callId: part.id,
							name: part.name,
							input: structuredClone(part.arguments),
							status: "cancelled",
						};
						toolCalls.push(tool);
						nativeCalls.set(part.id, tool);
					}
				}
			if (message.role === "toolResult") {
				const tool = nativeCalls.get(message.toolCallId);
				if (tool) {
					tool.result = structuredClone(message);
					tool.status = message.isError ? "error" : "success";
				}
			}
		}
		this.live.set(descriptor.sessionId, {
			historyBytes: descriptor.materialized && descriptor.path ? statSync(descriptor.path).size * 4 : 0,
			manager,
			usage: new SessionUsage(manager),
			projection: { ...descriptor, messages, toolCalls, activity: {}, pendingInput: [] },
			importAssets: imported.assets,
			aborted: false,
		});
		this.surfaces.restore(descriptor.sessionId, manager);
		this.trimHistoryCache(descriptor.sessionId);
	}
	listWorkspaces(): WorkspaceDirectory[] {
		return structuredClone(this.state.workspaces);
	}
	getWorkspaceRoot(id: string): string {
		return this.options.workspaceFiles.getWorkspaceRoot(id);
	}
	async addWorkspace(cwd: string): Promise<WorkspaceDirectory> {
		return this.mutate(async () => {
			const workspace = await this.options.workspaceFiles.register(cwd);
			await this.options.workspaceFiles.ignoreHarnessDirectory?.(workspace.id);
			if (!this.state.workspaces.some((entry) => entry.id === workspace.id)) this.state.workspaces.push(workspace);
			await this.persist();
			this.emit({ type: "workspace_changed", workspaceId: workspace.id });
			return workspace;
		});
	}
	/** Removes a workspace from the sidebar; conversations and files on disk are retained. */
	async removeWorkspace(id: string): Promise<void> {
		await this.mutate(async () => {
			const exists = this.state.workspaces.some((workspace) => workspace.id === id);
			if (!exists) return;
			if (this.state.sessions.some((session) => session.workspaceId === id))
				throw new HarnessError("会話が残っているワークスペースは外せません。会話を削除してください。", 409);
			await this.persist(id);
			this.emit({ type: "workspace_changed", workspaceId: id });
		});
	}
	create(options: {
		workspaceId: string;
		parentSessionId?: string;
		splitFromSessionId?: string;
		title?: string;
		role?: string;
		systemPrompt?: string;
		model?: ModelSelection;
		thinkingLevel?: ThinkingLevel;
		approvalMode?: ExternalApprovalMode;
		externalMode?: string;
		externalThreadId?: string;
		serviceTier?: string | null;
		harnessMode?: HarnessMode;
		tools?: string[];
	}): Promise<SessionDescriptor> {
		return this.mutate(() => this.createWithinMutation(options));
	}
	/** TeamManager calls this only while holding the shared mutation gate. */
	async createWithinMutation(options: {
		workspaceId: string;
		parentSessionId?: string;
		title?: string;
		role?: string;
		systemPrompt?: string;
		model?: ModelSelection;
		thinkingLevel?: ThinkingLevel;
		approvalMode?: ExternalApprovalMode;
		externalMode?: string;
		externalThreadId?: string;
		serviceTier?: string | null;
		harnessMode?: HarnessMode;
		tools?: string[];
		worktree?: AgentWorktree;
		skipWorktreeCreation?: boolean;
		deferPersist?: boolean;
	}): Promise<SessionDescriptor> {
		if (!this.accepting) throw new HarnessError("Host is shutting down", 503);
		const cwd = this.getWorkspaceRoot(options.workspaceId);
		const model = options.model ? this.resolveModelSelection(options.model) : undefined;
		const runtime = model ? this.resolveRuntime(model.provider) : undefined;
		if (model) this.assertModelSelectable(model);
		const isExt = model ? this.isExternalModelProvider(model.provider) : false;
		const defaultExternalMode =
			model && runtime?.supportsExternalMode ? runtime.getDefaultExternalMode?.(model.provider) : undefined;
		const resolvedExternalMode =
			model && runtime?.supportsExternalMode ? options.externalMode?.trim() || defaultExternalMode : undefined;
		const resolvedServiceTier =
			model && runtime?.supportsServiceTier
				? options.serviceTier === null
					? null
					: options.serviceTier?.trim() || runtime.getDefaultServiceTier?.(model)
				: undefined;
		const parentMode = options.parentSessionId
			? this.state.sessions.find((entry) => entry.sessionId === options.parentSessionId)?.harnessMode
			: undefined;
		const inheritedHarnessMode =
			parentMode &&
			parentMode !== "standard" &&
			parentMode !== "minimal" &&
			this.options.getHarnessMode?.(parentMode)?.runtime?.inheritInChildSessions
				? parentMode
				: undefined;
		const resolvedHarnessMode =
			model && isExt ? undefined : (options.harnessMode ?? inheritedHarnessMode ?? undefined);
		this.assertHarnessModeAvailable(resolvedHarnessMode);
		const { worktree: providedWorktree, skipWorktreeCreation, deferPersist, ...sessionOptions } = options;
		const descriptor: SessionDescriptor = {
			...sessionOptions,
			sessionId: options.parentSessionId ? nextId("s", this.state.sessions, "sessionId") : randomUUID(),
			cwd,
			materialized: false,
			availability: "ready",
			model: model ? { ...model } : undefined,
			externalMode: resolvedExternalMode,
			serviceTier: resolvedServiceTier,
			harnessMode: resolvedHarnessMode,
			...(model && isExt
				? {
						approvalMode: options.approvalMode ?? runtime?.getDefaultApprovalMode?.(model.provider) ?? "ask",
					}
				: options.approvalMode
					? { approvalMode: options.approvalMode }
					: {}),
		};
		if (model && runtime) {
			const levels = runtime.getSupportedThinkingLevels?.(model);
			const defaultLevel = runtime.getDefaultThinkingLevel?.(model);
			if (descriptor.thinkingLevel) {
				if (runtime.clampThinkingLevel) {
					descriptor.thinkingLevel = runtime.clampThinkingLevel(model, descriptor.thinkingLevel);
				} else if (levels?.length && !levels.includes(descriptor.thinkingLevel)) {
					descriptor.thinkingLevel = defaultLevel ?? levels[0];
				}
			} else if (isExt && defaultLevel) {
				descriptor.thinkingLevel = defaultLevel;
			}
		} else if (descriptor.thinkingLevel && model && this.options.modelRuntime) {
			const selected = this.options.modelRuntime.getModel(model.provider, model.id);
			if (selected) descriptor.thinkingLevel = clampThinkingLevel(selected, descriptor.thinkingLevel);
		}
		if (options.parentSessionId && this.options.agentWorktrees) {
			if (providedWorktree) {
				descriptor.worktree = providedWorktree;
				await this.registerWorktree(descriptor);
			} else if (!skipWorktreeCreation) {
				const parent = this.descriptor(options.parentSessionId);
				const worktree = await this.options.agentWorktrees.create(parent.cwd);
				if (worktree) {
					descriptor.worktree = worktree;
					await this.registerWorktree(descriptor);
				}
			}
		}
		const manager = this.newManager(descriptor);
		descriptor.path = manager.getSessionFile();
		this.state.sessions.push(descriptor);
		this.addLive(descriptor, manager);
		if (!deferPersist) {
			await this.persist();
			this.changed(descriptor.sessionId);
		}
		void this.options.pluginHooks?.onSessionCreate?.(pluginSession(descriptor)).catch(() => undefined);
		return structuredClone(descriptor);
	}
	private async registerWorktree(descriptor: SessionDescriptor): Promise<void> {
		if (!descriptor.worktree || !this.options.agentWorktrees || !this.options.isolatedFiles)
			throw new Error("Agent worktree service is unavailable");
		const cwd = await this.options.agentWorktrees.cwd(
			descriptor.worktree,
			this.getWorkspaceRoot(descriptor.workspaceId),
		);
		const registered = await this.options.isolatedFiles.register(cwd, descriptor.sessionId);
		descriptor.cwd = registered.path;
	}
	descriptor(id: string): SessionDescriptor {
		const descriptor = this.state.sessions.find((entry) => entry.sessionId === id);
		if (!descriptor) throw new HarnessError("Session not found", 404);
		return descriptor;
	}
	/** Extensible per-session plugin metadata; preserves legacy top-level goal & swarm fields. */
	getSessionExtension<T = unknown>(sessionId: string, key: string): T | undefined {
		const descriptor = this.descriptor(sessionId);
		if (key === "goal") return descriptor.goal as T | undefined;
		if (key === "swarm") return descriptor.swarm as T | undefined;
		return descriptor.extensions?.[key] as T | undefined;
	}
	setSessionExtension<T = unknown>(sessionId: string, key: string, value: T | undefined): void {
		const descriptor = this.descriptor(sessionId);
		if (key === "goal") {
			descriptor.goal = value as Goal | undefined;
		} else if (key === "swarm") {
			descriptor.swarm = value as Swarm | undefined;
		} else if (value === undefined) {
			if (descriptor.extensions) {
				delete descriptor.extensions[key];
				if (Object.keys(descriptor.extensions).length === 0) descriptor.extensions = undefined;
			}
		} else {
			descriptor.extensions ??= {};
			descriptor.extensions[key] = value;
		}
	}
	async renameSession(id: string, title: string): Promise<void> {
		await this.mutate(async () => {
			if (!this.accepting) throw new HarnessError("Host is shutting down", 503);
			const name = title.trim();
			if (!name || name.length > 200) throw new HarnessError("会話名は1〜200文字で入力してください。");
			const descriptor = this.descriptor(id);
			const previous = descriptor.title;
			descriptor.title = name;
			try {
				await this.persist();
			} catch (error) {
				descriptor.title = previous;
				throw error;
			}
			this.changed(id);
		});
	}
	/** Remove the app's conversation tree, retaining the underlying SDK history files. */
	async deleteSession(id: string): Promise<string[]> {
		const worktreesToRemove: { worktree: AgentWorktree; sourceRepository?: string }[] = [];
		const removedIds = await this.mutate(async () => {
			if (!this.accepting) throw new HarnessError("Host is shutting down", 503);
			const descriptor = this.descriptor(id);
			const root = this.state.agents.find((agent) => agent.sessionId === id);
			if (descriptor.parentSessionId || root?.parentAgentId)
				throw new HarnessError("子の会話は親の会話と一緒に削除してください。", 409);
			const ids = new Set([id]);
			if (root) for (const agent of this.state.agents) if (agent.teamId === root.teamId) ids.add(agent.sessionId);
			let changed = true;
			while (changed) {
				changed = false;
				for (const session of this.state.sessions)
					if (session.parentSessionId && ids.has(session.parentSessionId) && !ids.has(session.sessionId)) {
						ids.add(session.sessionId);
						changed = true;
					}
			}
			const agents = new Set(
				this.state.agents.filter((agent) => ids.has(agent.sessionId)).map((agent) => agent.agentId),
			);
			if (
				this.state.runs.some(
					(run) =>
						agents.has(run.agentId) && !["completed", "failed", "cancelled", "interrupted"].includes(run.status),
				) ||
				this.state.sessions.some(
					(session) =>
						ids.has(session.sessionId) &&
						(this.runtimeGoal(session)?.status === "active" ||
							this.runtimeSwarm(session)?.status === "active" ||
							this.live.get(session.sessionId)?.runId),
				)
			)
				throw new HarnessError("会話とチームの実行を停止してから削除してください。", 409);
			const previous = {
				sessions: this.state.sessions,
				teams: this.state.teams,
				agents: this.state.agents,
				runs: this.state.runs,
				pendingInput: this.state.pendingInput,
				archiveMetadata: this.state.archiveMetadata,
			};
			this.state.archiveMetadata = { ...previous.archiveMetadata };
			for (const session of previous.sessions) {
				if (!ids.has(session.sessionId)) continue;
				if (session.worktree) {
					const sourceRepository = this.state.workspaces.find((ws) => ws.id === session.workspaceId)?.path;
					worktreesToRemove.push({ worktree: session.worktree, sourceRepository });
				}
				if (!session.path || !session.materialized) continue;
				this.state.archiveMetadata[basename(session.path)] = {
					title: session.title,
					model: session.model,
					thinkingLevel: session.thinkingLevel,
				};
			}
			this.state.sessions = previous.sessions
				.filter((session) => !ids.has(session.sessionId))
				.map((session) =>
					session.splitFromSessionId && ids.has(session.splitFromSessionId)
						? { ...session, splitFromSessionId: undefined }
						: session,
				);
			this.state.teams = previous.teams.filter((team) => !agents.has(team.rootAgentId));
			this.state.agents = previous.agents.filter((agent) => !agents.has(agent.agentId));
			this.state.runs = previous.runs.filter((run) => !agents.has(run.agentId));
			this.state.pendingInput = previous.pendingInput.filter((input) => !ids.has(input.sessionId));
			try {
				await this.persist();
			} catch (error) {
				Object.assign(this.state, previous);
				throw error;
			}
			for (const sessionId of ids) {
				const live = this.live.get(sessionId);
				live?.unsubscribe?.();
				if (live?.adapter?.deleteExternalThread) {
					await live.adapter.deleteExternalThread().catch(() => undefined);
				}
				live?.adapter?.dispose();
				this.live.delete(sessionId);
				this.surfaces.closeSession(sessionId);
				this.usageSummaries.delete(sessionId);
				this.dailyUsageSummaries.delete(sessionId);
				this.window5hSummaries.delete(sessionId);
				void this.options.pluginHooks?.onSessionDelete?.(sessionId).catch(() => undefined);
				this.window7dSummaries.delete(sessionId);
				this.emit({ type: "session_deleted", sessionId, workspaceId: descriptor.workspaceId });
			}
			this.emit({ type: "workspace_changed", workspaceId: descriptor.workspaceId });
			return [...ids];
		});
		if (this.options.agentWorktrees && worktreesToRemove.length > 0) {
			const service = this.options.agentWorktrees;
			await Promise.allSettled(
				worktreesToRemove.map(({ worktree, sourceRepository }) => service.remove(worktree, sourceRepository)),
			);
		}
		return removedIds;
	}
	/** Lightweight read of projected tool calls for a specific run without cloning the full session snapshot. */
	toolCallsForRun(sessionId: string, runId: string): readonly ProjectedTool[] {
		const live = this.live.get(sessionId);
		if (!live) return [];
		return live.projection.toolCalls.filter((tool) => tool.runId === runId);
	}
	get(id: string): SessionSnapshot {
		return structuredClone(this.projection(id));
	}
	page(id: string, before?: string): SessionSnapshot & { history: HistoryPosition } {
		try {
			return structuredClone(historyPage(this.projection(id), before));
		} catch (error) {
			if (error instanceof HistoryCursorError) throw new HarnessError(error.message, 409);
			throw error;
		}
	}
	toolResult(id: string, key: string): string | undefined {
		const tool = this.ensureLive(id)?.projection.toolCalls.find((entry) => entry.key === key);
		if (!tool || tool.status === "running" || tool.result === undefined) return undefined;
		const cached = this.toolResultCache.get(tool);
		if (cached !== undefined) return cached;
		const json = JSON.stringify(tool.result);
		this.toolResultCache.set(tool, json);
		return json;
	}
	teamRunLogs(sessionId: string, run: RunRecord) {
		if (!run.startedAt) return [];
		const start = Date.parse(run.startedAt);
		const end = run.settledAt ? Date.parse(run.settledAt) : Infinity;
		return (this.ensureLive(sessionId)?.manager.getBranch() ?? []).flatMap((entry) =>
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			entry.message.timestamp >= start &&
			entry.message.timestamp <= end
				? [entry.message]
				: [],
		);
	}
	/** Transport reads immutable message/tool references; callers must not mutate this view. */
	projection(id: string): SessionSnapshot {
		const descriptor = this.descriptor(id);
		const projection = this.ensureLive(id)?.projection ?? {
			...descriptor,
			messages: [],
			toolCalls: [],
			activity: {},
			pendingInput: [],
		};
		const agent = this.state.agents.find((entry) => entry.sessionId === id);
		const runs = agent ? this.state.runs.filter((run) => run.agentId === agent.agentId) : [];
		const currentRun = runs.find((run) => !["completed", "failed", "cancelled", "interrupted"].includes(run.status));
		const live = this.live.get(id);
		const runtime = descriptor.model ? this.resolveRuntime(descriptor.model.provider) : undefined;
		const isExternal = this.isExternalModelProvider(descriptor.model?.provider);
		let contextUsage = live?.adapter?.getContextUsage?.();
		const modelWindow =
			contextUsage?.contextWindow ??
			(descriptor.model
				? (runtime?.getContextWindow?.(descriptor.model) ??
					this.options.modelRuntime?.getModel(descriptor.model.provider, descriptor.model.id)?.contextWindow)
				: undefined);
		if (live && !contextUsage && descriptor.materialized && descriptor.model) {
			const modelKey = `${descriptor.model.provider}/${descriptor.model.id}:${descriptor.externalThreadId ?? "pending"}:${live.manager.getEntryCount()}`;
			if (modelWindow && modelWindow > 0) {
				let tokens: number | null;
				if (live.idleContextUsage?.model === modelKey) {
					tokens = live.idleContextUsage.value.tokens;
				} else {
					const pendingEstimate = runtime?.estimatePendingContextTokens?.(descriptor, live.manager, (desc) =>
						this.runtimeContextSections(desc),
					);
					if (pendingEstimate !== undefined) {
						tokens = pendingEstimate;
					} else {
						tokens = estimateProjectedContextTokens(
							live.manager.buildSessionProjection(),
							live.manager.getBranch(),
						).tokens;
					}
				}
				contextUsage = {
					tokens,
					contextWindow: modelWindow,
					percent: tokens === null ? null : (tokens / modelWindow) * 100,
				};
				live.idleContextUsage = { model: modelKey, value: contextUsage };
			}
		}
		let contextBreakdown: ContextBreakdown | undefined;
		if (live && modelWindow && modelWindow > 0) {
			const limits =
				live.adapter?.getCompactionLimits?.() ??
				(isExternal
					? { reserveTokens: Math.max(16_384, Math.round(modelWindow * 0.05)) }
					: { reserveTokens: DEFAULT_COMPACTION_SETTINGS.reserveTokens, maxContextTokens: 96_000 });
			const activeToolKey = live.adapter ? live.adapter.getActiveToolNames().join(",") : "idle";
			const breakdownKey = `${descriptor.model?.provider ?? ""}/${descriptor.model?.id ?? ""}:${descriptor.externalThreadId ?? "none"}:${modelWindow}:${live.manager.getEntryCount()}:${contextUsage?.tokens ?? "null"}:${limits.reserveTokens}:${limits.maxContextTokens ?? ""}:${activeToolKey}`;
			if (live.cachedBreakdown?.key === breakdownKey) {
				contextBreakdown = live.cachedBreakdown.value;
			} else {
				contextBreakdown = computeContextBreakdown({
					manager: live.manager,
					contextWindow: modelWindow,
					reportedTotalTokens: contextUsage?.tokens,
					reserveTokens: limits.reserveTokens,
					maxContextTokens: limits.maxContextTokens,
					activeTools: live.adapter?.getActiveToolSchemas?.(),
				});
				live.cachedBreakdown = { key: breakdownKey, value: contextBreakdown };
			}
		}
		const surfaces = this.surfaces.list(id);
		const runtimeFields = runtime?.projectSessionFields?.(descriptor, live?.adapter);
		return {
			...projection,
			...descriptor,
			...(runtimeFields ?? {}),
			...(descriptor.worktree?.branch ? { splitBranch: descriptor.worktree.branch } : {}),
			...(surfaces.length > 0 ? { surfaces } : {}),
			contextUsage,
			contextBreakdown,
			usage: this.live.get(id)?.usage.snapshot(),
			thinkingLevel: this.live.get(id)?.adapter?.getThinkingLevel?.() ?? descriptor.thinkingLevel,
			title: descriptor.title ?? runs[0]?.task,
			currentRun,
			latestRun: runs.at(-1),
			pendingInput: this.state.pendingInput
				.filter((input) => input.sessionId === id)
				.map((input) => this.projectPendingInput(input, currentRun)),
		};
	}
	/** Transcript files referenced by any conversation, for storage accounting. */
	sessionPaths(): string[] {
		return this.state.sessions.flatMap((session) => (session.path ? [session.path] : []));
	}
	/** Count distinct files created or edited in a session's recorded tool calls. */
	changedFileCount(sessionId: string): number {
		const tools = this.live.get(sessionId)?.projection.toolCalls ?? [];
		const paths = new Set<string>();
		for (const tool of tools) {
			if (tool.status !== "success") continue;
			if (tool.name !== "edit" && tool.name !== "write") continue;
			const input =
				typeof tool.input === "object" && tool.input !== null ? (tool.input as Record<string, unknown>) : undefined;
			const result =
				typeof tool.result === "object" && tool.result !== null
					? (tool.result as Record<string, unknown>)
					: undefined;
			const details =
				result && typeof result.details === "object" && result.details !== null
					? (result.details as Record<string, unknown>)
					: result;
			if (typeof details?.path === "string") paths.add(details.path);
			else if (Array.isArray(details?.paths)) {
				for (const item of details.paths) {
					if (typeof item === "string" && item.trim()) paths.add(item);
				}
			} else if (typeof input?.path === "string") paths.add(input.path);
			else if (typeof details?.diff === "string") {
				for (const match of details.diff.matchAll(/^\+\+\+ (.+)$/gm)) {
					if (match[1] && match[1] !== "/dev/null") paths.add(match[1].replace(/^b\//, ""));
				}
			}
		}
		return paths.size;
	}

	private activeActivityLabel(sessionId: string): string | undefined {
		const live = this.live.get(sessionId);
		if (!live) return undefined;
		const runningTool = live.projection.toolCalls.findLast((tool) => tool.status === "running");
		if (runningTool) {
			const input =
				typeof runningTool.input === "object" && runningTool.input !== null
					? (runningTool.input as Record<string, unknown>)
					: undefined;
			const target =
				typeof input?.path === "string"
					? basename(input.path)
					: typeof input?.command === "string"
						? input.command.trim().split(/\r?\n/, 1)[0].slice(0, 44)
						: typeof input?.query === "string"
							? input.query.slice(0, 44)
							: undefined;
			return target ? `${runningTool.name} · ${target}` : `${runningTool.name} を実行中`;
		}
		const lastMsg = live.projection.messages.at(-1);
		if (lastMsg?.partial && lastMsg.role === "assistant") return "思考中…";
		return undefined;
	}

	list(workspaceId?: string): (Omit<SessionSnapshot, "messages" | "toolCalls" | "activity"> & {
		splitBranch?: string;
		activeActivity?: string;
		changedFileCount?: number;
	})[] {
		return this.state.sessions
			.filter((entry) => !workspaceId || entry.workspaceId === workspaceId)
			.map((descriptor) => {
				const agent = this.state.agents.find((entry) => entry.sessionId === descriptor.sessionId);
				const runs = agent ? this.state.runs.filter((run) => run.agentId === agent.agentId) : [];
				const currentRun = runs.find(
					(run) => !["completed", "failed", "cancelled", "interrupted"].includes(run.status),
				);
				const latest = runs.at(-1);
				// Lists render titles and state only; prompts, paths and run bodies come with the page.
				const { systemPrompt: _systemPrompt, path: _path, ...summary } = descriptor;
				const changedFiles = this.changedFileCount(descriptor.sessionId);
				const activeActivity = currentRun ? this.activeActivityLabel(descriptor.sessionId) : undefined;
				return structuredClone({
					...summary,
					...(descriptor.worktree?.branch ? { splitBranch: descriptor.worktree.branch } : {}),
					...(activeActivity ? { activeActivity } : {}),
					...(changedFiles > 0 ? { changedFileCount: changedFiles } : {}),
					usage:
						this.live.get(descriptor.sessionId)?.usage.snapshot() ??
						this.usageSummaries.get(descriptor.sessionId),
					title: descriptor.title ?? runs[0]?.task,
					currentRun,
					// Lists only need the run state; result text is fetched with the session page.
					latestRun: latest && { ...latest, task: latest.task.slice(0, 200), result: undefined, error: undefined },
					pendingInput: this.state.pendingInput
						.filter((input) => input.sessionId === descriptor.sessionId)
						.map((input) => this.projectPendingInput(input, currentRun)),
				});
			});
	}
	subscribe(listener: (event: RegistryEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	onExecutionEvent(listener: (id: string, event: AgentSessionEvent) => void): () => void {
		this.executionListeners.add(listener);
		return () => this.executionListeners.delete(listener);
	}
	private emit(event: RegistryEvent): void {
		for (const listener of this.listeners) listener(event);
	}
	changed(sessionId: string): void {
		this.emit({ type: "session_changed", sessionId, workspaceId: this.descriptor(sessionId).workspaceId });
	}
	/** Serialized state transitions. Never hold this gate while awaiting an agent. */
	mutate<T>(operation: () => Promise<T> | T): Promise<T> {
		const result = this.mutationQueue.then(operation);
		this.mutationQueue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
	async assertModelReady(id: string): Promise<void> {
		const descriptor = this.descriptor(id);
		if (descriptor.worktree?.status === "discarded")
			throw new HarnessError("Restore the discarded worktree before running this agent", 409);
		if (descriptor.availability !== "ready") throw new HarnessError("Conversation file is missing", 409);
		if (this.options.adapterFactory) return;
		if (!descriptor.model) throw new HarnessError("No model selected; choose a model in the composer");
		const registered = this.resolveRuntime(descriptor.model.provider);
		if (registered) {
			await registered.assertReady?.(descriptor.model);
			return;
		}
		if (isExternalProvider(descriptor.model.provider)) {
			throw new HarnessError("External agents runtime is unavailable", 409);
		}
		const runtime = this.options.modelRuntime;
		if (!runtime?.getModel(descriptor.model.provider, descriptor.model.id))
			throw new HarnessError("Configured model is unavailable; select a model in the composer");
		if (
			!runtime.hasConfiguredAuth(descriptor.model.provider) &&
			!(await runtime.checkAuth(descriptor.model.provider))
		)
			throw new HarnessError(`No authentication configured for ${descriptor.model.provider}`);
	}

	hasQueuedInput(sessionId: string, inputId: string): boolean {
		return this.live.get(sessionId)?.adapter?.hasQueuedInput(inputId) ?? false;
	}

	mutateQueuedInput(sessionId: string, inputId: string, action: PendingInputAction): boolean {
		const input = this.state.pendingInput.find((entry) => entry.sessionId === sessionId && entry.inputId === inputId);
		const mutation =
			action.type === "edit" ? { ...action, text: attachmentPrompt(action.text, input?.attachments) } : action;
		return this.live.get(sessionId)?.adapter?.mutateQueuedInput(inputId, mutation) ?? false;
	}

	persist(removeWorkspaceId?: string): Promise<void> {
		const save = this.saveQueue.then(async () => {
			const workspaces = this.options.workspaceFiles
				.getWorkspaces()
				.filter((workspace) => workspace.id !== removeWorkspaceId);
			if (this.storage) await this.storage.writeState(JSON.stringify({ ...this.state, workspaces }));
			if (removeWorkspaceId !== undefined) this.options.workspaceFiles.unregisterWorkspace?.(removeWorkspaceId);
			this.state.workspaces = workspaces;
		});
		this.saveQueue = save.catch(() => undefined);
		return save;
	}
	private buildRuntimeContext(descriptor: SessionDescriptor, live: LiveSession): ExecutionRuntimeContext {
		return {
			agentDir: this.options.agentDir,
			descriptor,
			manager: live.manager,
			surfaces: this.surfaces,
			modelRuntime: this.options.modelRuntime,
			pluginHooks: this.options.pluginHooks,
			pluginOwnedTools: this.options.pluginOwnedTools,
			customTools: this.options.customTools,
			piExtensions: this.options.piExtensions,
			getMinimalTools: this.options.getMinimalTools,
			getHarnessMode: this.options.getHarnessMode,
			readAttachments: this.options.readAttachments,
			getRuntimeSections: (desc) => this.runtimeContextSections(desc),
			runtimeGoal: (desc) => this.runtimeGoal(desc),
			runtimeSwarm: (desc) => this.runtimeSwarm(desc),
			isWorkspaceManager: (sessionId) => {
				const agent = this.state.agents.find((entry) => entry.sessionId === sessionId);
				const team = this.state.teams.find(
					(entry) => entry.teamId === agent?.teamId && entry.scope === "workspace",
				);
				return Boolean(team && team.rootAgentId === agent?.agentId);
			},
			isWorkspaceSpecialist: (sessionId) => {
				const agent = this.state.agents.find((entry) => entry.sessionId === sessionId);
				const team = this.state.teams.find(
					(entry) => entry.teamId === agent?.teamId && entry.scope === "workspace",
				);
				return Boolean(team && agent?.parentAgentId === team.rootAgentId);
			},
			getDelegatedTools: (sessionId) => this.live.get(sessionId)?.delegatedTools,
			setDelegatedTools: (sessionId, tools) => {
				const entry = this.live.get(sessionId);
				if (entry) entry.delegatedTools = tools;
			},
			consumeResetStandardTools: (sessionId) => {
				const entry = this.live.get(sessionId);
				if (!entry?.resetStandardTools) return false;
				entry.resetStandardTools = false;
				return true;
			},
			flushMutations: () => this.mutate(() => undefined),
			persist: () => this.persist(),
			changed: (sessionId) => this.changed(sessionId),
		};
	}

	private async adapter(id: string): Promise<ExecutionAdapter> {
		const descriptor = this.descriptor(id);
		const live = this.ensureLive(id);
		if (!live || descriptor.availability === "missing") throw new HarnessError("Conversation file is missing", 409);
		if (live.adapter) return live.adapter;
		if (!live.loading)
			live.loading = (async () => {
				let adapter: ExecutionAdapter;
				if (this.options.adapterFactory) {
					adapter = await this.options.adapterFactory(descriptor, live.manager);
				} else {
					if (!descriptor.model) throw new HarnessError("No model selected; choose a model in the composer");
					if (!isExternalProvider(descriptor.model.provider)) {
						this.assertHarnessModeAvailable(descriptor.harnessMode);
					}
					const ctx = this.buildRuntimeContext(descriptor, live);
					const registered = this.resolveRuntime(descriptor.model.provider);
					if (registered) {
						adapter = await registered.createAdapter(ctx);
					} else if (isExternalProvider(descriptor.model.provider)) {
						throw new HarnessError("External agents runtime is unavailable", 409);
					} else {
						adapter = await createNativePiAdapter(ctx, { bare: true });
					}
				}
				live.adapter = adapter;
				live.unsubscribe = adapter.subscribe((event) => this.project(id, event));
				return adapter;
			})().finally(() => {
				live.loading = undefined;
			});
		return live.loading;
	}
	private project(id: string, event: AgentSessionEvent): void {
		const live = this.live.get(id);
		if (!live) return;
		const projection = live.projection;
		if (
			(event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
			event.message.role === "custom" &&
			!event.message.display
		) {
			for (const listener of this.executionListeners) listener(id, event);
			return;
		}
		if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") {
			const activeAssistantIndex =
				live.liveMessageId !== undefined
					? projection.messages.findIndex(
							(entry) => entry.messageId === live.liveMessageId && entry.role === "assistant" && entry.partial,
						)
					: -1;
			const isMidTurnSteerUser = event.message.role === "user" && activeAssistantIndex !== -1;
			let messageId: string;
			if (isMidTurnSteerUser) {
				if (event.type === "message_start" || !live.liveSteerMessageId) live.liveSteerMessageId = randomUUID();
				messageId = live.liveSteerMessageId;
			} else {
				if (event.type === "message_start" || !live.liveMessageId) live.liveMessageId = randomUUID();
				messageId = live.liveMessageId;
			}
			const message: ProjectedMessage = {
				messageId,
				role: event.message.role,
				content: structuredClone(
					event.message.role === "user"
						? projectAttachmentContent(event.message.content, this.descriptor(id).workspaceId)
						: "content" in event.message
							? event.message.content
							: event.message,
				),
				partial: event.type !== "message_end",
				runId: live.runId,
				// The live projection needs the same metadata as a reloaded page, otherwise the
				// timestamp and per-turn cost only appear after navigating away and back.
				...liveTimestamp(event.message),
				...("durationMs" in event.message ? liveDuration(event.message) : {}),
				...liveUsage(event.message),
				...(event.message.role === "custom" &&
				event.message.customType === CONTEXT_INJECTION_CUSTOM_TYPE &&
				isContextInjection(event.message.details)
					? { contextInjection: structuredClone(event.message.details) }
					: {}),
			};
			const index = projection.messages.findIndex((entry) => entry.messageId === message.messageId);
			if (index === -1) {
				if (isMidTurnSteerUser) projection.messages.splice(activeAssistantIndex, 0, message);
				else projection.messages.push(message);
			} else projection.messages[index] = message;
			if (event.type === "message_end") {
				if (isMidTurnSteerUser) {
					live.liveSteerMessageId = undefined;
				} else {
					live.liveMessageId = undefined;
				}
				if (event.message.role === "assistant") {
					live.finalText = messageText(event.message);
					live.finalError =
						event.message.stopReason === "error"
							? (event.message.errorMessage ?? "Model request failed")
							: undefined;
				}
			}
		} else if (event.type === "stream_rewound") {
			if (live.liveMessageId !== undefined) {
				const index = projection.messages.findIndex(
					(entry) => entry.messageId === live.liveMessageId && entry.role === "assistant" && entry.partial,
				);
				if (index !== -1) projection.messages.splice(index, 1);
				live.liveMessageId = undefined;
			}
		} else if (event.type === "tool_execution_start") {
			projection.toolCalls.push({
				key: `${id}/${live.runId ?? "outside"}/${event.toolCallId}`,
				sessionId: id,
				runId: live.runId,
				callId: event.toolCallId,
				name: event.toolName,
				input: structuredClone(event.args),
				status: "running",
			});
		} else if (event.type === "tool_execution_update" || event.type === "tool_execution_end") {
			const index = projection.toolCalls.findLastIndex(
				(entry) => entry.callId === event.toolCallId && entry.runId === live.runId,
			);
			if (index !== -1) {
				const tool = projection.toolCalls[index];
				projection.toolCalls[index] = {
					...tool,
					name: event.toolName || tool.name,
					...(event.type === "tool_execution_update" && event.args !== undefined
						? { input: structuredClone(event.args) }
						: {}),
					result: structuredClone(event.type === "tool_execution_end" ? event.result : event.partialResult),
					status: event.type === "tool_execution_end" ? (event.isError ? "error" : "success") : tool.status,
				};
			}
		} else if (event.type === "queue_update")
			projection.activity.queue = { steering: [...event.steering], followUp: [...event.followUp] };
		else if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
			projection.activity.retry = structuredClone(event);
			if (event.type === "auto_retry_end" && !event.success)
				live.finalError = event.finalError ?? "Model retry failed";
		} else if (event.type === "compaction_start" || event.type === "compaction_end")
			projection.activity.compaction = structuredClone(event);
		else if (event.type === "agent_settled") {
			live.aborted = event.aborted;
			projection.toolCalls = projection.toolCalls.map((tool) =>
				tool.runId === live.runId && tool.status === "running" ? { ...tool, status: "cancelled" } : tool,
			);
		}
		this.surfaces.onExecutionEvent(id, event);
		for (const listener of this.executionListeners) listener(id, event);
		void this.options.pluginHooks?.onExecutionEvent?.(id, event).catch(() => undefined);
		this.changed(id);
	}
	async execute(
		id: string,
		runId: string,
		text: string,
		signal: AbortSignal,
		inputKind: "prompt" | "context" = "prompt",
		attachments?: PromptAttachment[],
	): Promise<ExecutionOutcome> {
		const live = this.ensureLive(id);
		if (!live) return { aborted: false, error: "Conversation file is missing" };
		live.runId = runId;
		live.finalText = undefined;
		live.finalError = undefined;
		live.aborted = false;
		let abort: (() => void) | undefined;
		let outcome: ExecutionOutcome = { aborted: false };
		const toolSession = pluginSession(this.descriptor(id));
		try {
			const turnDecision = await this.options.pluginHooks?.beforeTurn?.(toolSession, runId);
			const adapter = await this.adapter(id);
			if (turnDecision?.activeTools) {
				adapter.setActiveTools?.(turnDecision.activeTools);
			}
			if (signal.aborted) {
				outcome = { aborted: true };
				return outcome;
			}
			abort = () => {
				void adapter.abort().catch(() => undefined);
			};
			signal.addEventListener("abort", abort, { once: true });
			if (inputKind === "context") {
				for (const input of this.state.pendingInput.filter(
					(entry) => entry.runId === runId && entry.status === "pending" && entry.contextInjection,
				)) {
					if (!input.delivered) {
						await adapter.injectContext(input.contextInjection!);
						input.delivered = true;
					}
				}
				await adapter.resumeContext();
			} else await adapter.prompt(attachmentPrompt(text, attachments));
			await adapter.waitForIdle();
			outcome = { aborted: live.aborted || signal.aborted, result: live.finalText, error: live.finalError };
			return outcome;
		} catch (error) {
			outcome = { aborted: signal.aborted, error: error instanceof Error ? error.message : String(error) };
			return outcome;
		} finally {
			if (abort) signal.removeEventListener("abort", abort);
			live.runId = undefined;
			const descriptor = this.descriptor(id);
			descriptor.materialized = !!descriptor.path && existsSync(descriptor.path);
			await this.persist();
			await this.options.pluginHooks?.afterTurn?.(toolSession, runId, outcome);
			this.changed(id);
		}
	}
	async deliver(
		id: string,
		text: string,
		mode: "steer" | "followUp",
		inputId: string,
		attachments?: PromptAttachment[],
	): Promise<void> {
		const adapter = await this.adapter(id);
		await adapter.deliverInput(attachmentPrompt(text, attachments), mode, inputId);
	}
	async deliverContext(id: string, injection: ContextInjection): Promise<boolean> {
		const adapter = await this.adapter(id);
		return adapter.injectContext(injection, true);
	}

	private projectPendingInput(input: PendingInput, currentRun?: RunRecord): PendingInputProjection {
		const userInput = !input.fromAgentId && !input.completionRunId;
		const manageable =
			userInput &&
			(input.status === "undelivered" ||
				(input.status === "pending" &&
					currentRun?.runId === input.runId &&
					currentRun.status !== "cancelling" &&
					(!input.delivered || this.hasQueuedInput(input.sessionId, input.inputId))));
		return { ...input, manageable };
	}

	activeTools(id: string): string[] {
		return (
			this.live.get(id)?.adapter?.getActiveToolNames() ??
			this.descriptor(id).tools ?? ["read", "edit", "write", "bash", "browser", "web_search", "team"]
		);
	}
	/** Inherit implementation grants plus workspace coordination, never the manager's restricted loadout. */
	delegationTools(id: string): string[] {
		const tools = this.live.get(id)?.delegatedTools ?? this.activeTools(id);
		const agent = this.state.agents.find((entry) => entry.sessionId === id);
		const team = this.state.teams.find((entry) => entry.teamId === agent?.teamId && entry.scope === "workspace");
		return team &&
			(agent?.agentId === team.rootAgentId || agent?.parentAgentId === team.rootAgentId) &&
			!tools.includes("team")
			? [...tools, "team"]
			: tools;
	}
	clearQueue(id: string): void {
		this.live.get(id)?.adapter?.clearQueue();
	}
	async setModel(id: string, selection: ModelSelection): Promise<void> {
		await this.mutate(async () => {
			await this.setModelWithinMutation(id, selection);
			await this.persist();
			this.changed(id);
		});
	}
	async setModelWithinMutation(id: string, selection: ModelSelection, thinkingLevel?: ThinkingLevel): Promise<void> {
		if (this.get(id).currentRun) throw new HarnessError("Change the model only while the session is idle", 409);
		const descriptor = this.descriptor(id);
		const live = this.live.get(id);
		const adapter = live?.adapter;
		const resolvedSelection: ModelSelection = this.resolveModelSelection(selection);
		const nextRuntime = this.resolveRuntime(resolvedSelection.provider);
		const prevRuntime = descriptor.model ? this.resolveRuntime(descriptor.model.provider) : undefined;
		const nextExternal = this.isExternalModelProvider(resolvedSelection.provider);
		const prevExternal = this.isExternalModelProvider(descriptor.model?.provider);
		this.assertModelSelectable(resolvedSelection);

		const providerChanged = descriptor.model?.provider !== resolvedSelection.provider;
		const changed = providerChanged || descriptor.model?.id !== resolvedSelection.id;
		const transition = decideProviderSessionTransition({
			current: descriptor.model
				? {
						driver: prevRuntime?.id ?? "native",
						continuationKey: prevExternal ? descriptor.model.provider : "native",
						instanceId: descriptor.model.provider,
						modelId: descriptor.model.id,
						thinkingLevel: descriptor.thinkingLevel,
						runtimeMode: descriptor.approvalMode ?? "ask",
						workspace: descriptor.cwd,
					}
				: null,
			target: {
				driver: nextRuntime?.id ?? "native",
				continuationKey: nextExternal ? resolvedSelection.provider : "native",
				instanceId: resolvedSelection.provider,
				modelId: resolvedSelection.id,
				thinkingLevel: thinkingLevel ?? descriptor.thinkingLevel,
				runtimeMode: descriptor.approvalMode ?? "ask",
				workspace: descriptor.cwd,
				available: true,
			},
		});
		const crossesRuntimeBoundary =
			(providerChanged && (prevExternal || nextExternal || prevRuntime?.id !== nextRuntime?.id)) ||
			(descriptor.model !== undefined && transition.type === "create_with_handoff");

		if (crossesRuntimeBoundary) {
			if (live) {
				if (adapter) {
					live.unsubscribe?.();
					live.unsubscribe = undefined;
					adapter.dispose();
					live.adapter = undefined;
				}
				live.loading = undefined;
				if (live.manager.getEntryCount() > 0) {
					live.manager.appendModelChange(resolvedSelection.provider, resolvedSelection.id);
				}
			}
			descriptor.externalThreadId = undefined;
		} else if (transition.type === "restart_and_resume" && adapter && nextExternal) {
			if (live) {
				live.unsubscribe?.();
				live.unsubscribe = undefined;
				adapter.dispose();
				live.adapter = undefined;
				live.loading = undefined;
			}
		} else if (adapter && changed) {
			await adapter.setModel(resolvedSelection);
		}
		if (changed && live) {
			live.idleContextUsage = undefined;
			live.cachedBreakdown = undefined;
		}

		descriptor.model = { ...resolvedSelection };
		if (nextExternal && (!descriptor.approvalMode || providerChanged)) {
			descriptor.approvalMode = nextRuntime?.getDefaultApprovalMode?.(resolvedSelection.provider) ?? "ask";
		} else if (!nextExternal && crossesRuntimeBoundary && !descriptor.approvalMode) {
			descriptor.approvalMode = "auto";
		}
		const supportsExternalMode = nextRuntime?.supportsExternalMode === true;
		const supportsServiceTier = nextRuntime?.supportsServiceTier === true;
		if (!nextExternal) {
			descriptor.externalMode = undefined;
			descriptor.serviceTier = undefined;
		} else if (supportsExternalMode) {
			descriptor.harnessMode = undefined;
			descriptor.serviceTier = undefined;
			if (providerChanged || !descriptor.externalMode) {
				descriptor.externalMode = nextRuntime?.getDefaultExternalMode?.(resolvedSelection.provider);
			}
		} else if (supportsServiceTier) {
			descriptor.harnessMode = undefined;
			descriptor.externalMode = undefined;
		}

		const activeAdapter = live?.adapter;
		const availableLevels = nextRuntime?.getSupportedThinkingLevels?.(resolvedSelection, activeAdapter);
		const defaultThinking = nextRuntime?.getDefaultThinkingLevel?.(resolvedSelection);
		if (supportsServiceTier) {
			const tiers = nextRuntime?.getSupportedServiceTiers?.(resolvedSelection);
			const defaultTier = nextRuntime?.getDefaultServiceTier?.(resolvedSelection);
			if (
				providerChanged ||
				(typeof descriptor.serviceTier === "string" &&
					tiers?.length &&
					!tiers.some((t) => t.id === descriptor.serviceTier))
			) {
				descriptor.serviceTier = defaultTier;
				activeAdapter?.setServiceTier?.(descriptor.serviceTier);
			} else if (descriptor.serviceTier === undefined && defaultTier) {
				descriptor.serviceTier = defaultTier;
				activeAdapter?.setServiceTier?.(descriptor.serviceTier);
			}
		}
		if (thinkingLevel) {
			let level: ThinkingLevel;
			if (nextRuntime?.clampThinkingLevel) {
				level = nextRuntime.clampThinkingLevel(resolvedSelection, thinkingLevel);
			} else if (availableLevels?.length && !availableLevels.includes(thinkingLevel)) {
				level = defaultThinking && availableLevels.includes(defaultThinking) ? defaultThinking : availableLevels[0];
			} else {
				const selected = !nextExternal
					? this.options.modelRuntime?.getModel(resolvedSelection.provider, resolvedSelection.id)
					: undefined;
				level = selected ? clampThinkingLevel(selected, thinkingLevel) : thinkingLevel;
			}
			await activeAdapter?.setThinkingLevel?.(level);
			descriptor.thinkingLevel = activeAdapter?.getThinkingLevel?.() ?? level;
		} else if (nextRuntime?.clampThinkingLevel && descriptor.thinkingLevel) {
			descriptor.thinkingLevel =
				activeAdapter?.getThinkingLevel?.() ??
				nextRuntime.clampThinkingLevel(resolvedSelection, descriptor.thinkingLevel);
		} else if (nextExternal && (defaultThinking || (availableLevels && availableLevels.length > 0))) {
			const available = availableLevels ?? [];
			const fallbackDefault =
				defaultThinking && (!available.length || available.includes(defaultThinking))
					? defaultThinking
					: available[0];
			if (!descriptor.thinkingLevel && fallbackDefault) {
				descriptor.thinkingLevel = fallbackDefault;
				await activeAdapter?.setThinkingLevel?.(descriptor.thinkingLevel);
			} else if (descriptor.thinkingLevel && available.length && !available.includes(descriptor.thinkingLevel)) {
				descriptor.thinkingLevel = fallbackDefault;
				if (descriptor.thinkingLevel) await activeAdapter?.setThinkingLevel?.(descriptor.thinkingLevel);
			} else if (crossesRuntimeBoundary && fallbackDefault) {
				descriptor.thinkingLevel = fallbackDefault;
				await activeAdapter?.setThinkingLevel?.(descriptor.thinkingLevel);
			} else if (changed && supportsExternalMode && descriptor.thinkingLevel && activeAdapter?.setThinkingLevel) {
				await activeAdapter.setThinkingLevel(descriptor.thinkingLevel);
			}
		}
	}
	async setThinkingLevel(id: string, level: ThinkingLevel): Promise<void> {
		await this.mutate(async () => {
			if (this.get(id).currentRun) throw new HarnessError("Change thinking only while the session is idle", 409);
			const descriptor = this.descriptor(id);
			if (descriptor.model) {
				const runtime = this.resolveRuntime(descriptor.model.provider);
				const adapter = this.live.get(id)?.adapter;
				const levels =
					runtime?.getSupportedThinkingLevels?.(descriptor.model, adapter) ??
					(() => {
						const model = this.options.modelRuntime?.getModel(descriptor.model.provider, descriptor.model.id);
						return model ? getSupportedThinkingLevels(model) : undefined;
					})();
				if (levels?.length && !levels.includes(level))
					throw new HarnessError("Thinking level is not supported by this model", 400);
			}
			const adapter = this.live.get(id)?.adapter;
			await adapter?.setThinkingLevel?.(level);
			descriptor.thinkingLevel = adapter?.getThinkingLevel?.() ?? level;
			await this.persist();
			this.changed(id);
		});
	}
	async setApprovalMode(id: string, mode: ExternalApprovalMode): Promise<void> {
		await this.mutate(async () => {
			const descriptor = this.descriptor(id);
			const previousMode = descriptor.approvalMode;
			descriptor.approvalMode = mode;
			const live = this.live.get(id);
			const isIdle = !this.get(id).currentRun;
			const runtime = descriptor.model ? this.resolveRuntime(descriptor.model.provider) : undefined;
			const needsCodexSandboxRestart =
				isIdle &&
				runtime?.id === "codex-app-server" &&
				(previousMode === "read-only") !== (mode === "read-only") &&
				Boolean(live?.adapter);
			if (needsCodexSandboxRestart && live?.adapter) {
				// Transition policy: restart_and_resume preserves externalThreadId while applying the new sandbox mode.
				live.unsubscribe?.();
				live.unsubscribe = undefined;
				live.adapter.dispose();
				live.adapter = undefined;
				live.loading = undefined;
			} else {
				live?.adapter?.setApprovalMode?.(mode);
			}
			await this.persist();
			this.changed(id);
		});
	}
	async setExternalMode(id: string, modeId: string): Promise<void> {
		await this.mutate(async () => {
			if (this.get(id).currentRun) throw new HarnessError("実行中はモードを変更できません。", 409);
			const descriptor = this.descriptor(id);
			const runtime = descriptor.model ? this.resolveRuntime(descriptor.model.provider) : undefined;
			if (!runtime?.supportsExternalMode) {
				throw new HarnessError("このセッションは ACP モード切替に対応していません。", 400);
			}
			const trimmed = modeId.trim();
			if (!trimmed) throw new HarnessError("モード ID を指定してください。", 400);
			const liveAdapter = this.live.get(id)?.adapter;
			if (liveAdapter?.setExternalMode) {
				await liveAdapter.setExternalMode(trimmed);
			}
			descriptor.externalMode = liveAdapter?.getExternalMode?.() ?? trimmed;
			await this.persist();
			this.changed(id);
		});
	}
	async setConfigOption(id: string, configId: string, value: string | boolean): Promise<void> {
		await this.mutate(async () => {
			if (this.get(id).currentRun) throw new HarnessError("実行中は設定オプションを変更できません。", 409);
			const descriptor = this.descriptor(id);
			const runtime = descriptor.model ? this.resolveRuntime(descriptor.model.provider) : undefined;
			if (!runtime?.supportsExternalMode) {
				throw new HarnessError("このセッションは ACP 設定オプションに対応していません。", 400);
			}
			const adapter = await this.adapter(id);
			if (!adapter.setConfigOption) {
				throw new HarnessError("このセッションは ACP 設定オプションに対応していません。", 400);
			}
			await adapter.setConfigOption(configId.trim(), value);
			this.changed(id);
		});
	}
	async setServiceTier(id: string, serviceTier: string | null): Promise<void> {
		await this.mutate(async () => {
			if (this.get(id).currentRun) throw new HarnessError("実行中はサービスティアを変更できません。", 409);
			const descriptor = this.descriptor(id);
			const runtime = descriptor.model ? this.resolveRuntime(descriptor.model.provider) : undefined;
			if (!runtime?.supportsServiceTier) {
				throw new HarnessError("このセッションは Codex サービスティアに対応していません。", 400);
			}
			const next = serviceTier === null ? null : serviceTier.trim() || null;
			descriptor.serviceTier = next;
			this.live.get(id)?.adapter?.setServiceTier?.(next);
			await this.persist();
			this.changed(id);
		});
	}
	async setHarnessMode(id: string, harnessMode: HarnessMode): Promise<void> {
		await this.mutate(async () => {
			if (this.get(id).currentRun) throw new HarnessError("実行中はハーネスモードを変更できません。", 409);
			const descriptor = this.descriptor(id);
			if (this.isExternalModelProvider(descriptor.model?.provider)) {
				throw new HarnessError("外部エージェントではハーネスモードを切り替えられません。", 400);
			}
			this.assertHarnessModeAvailable(harnessMode);
			const previousMode = descriptor.harnessMode ?? "standard";
			if (previousMode === harnessMode) return;
			descriptor.harnessMode = harnessMode;
			const live = this.live.get(id);
			if (live && previousMode !== "standard" && harnessMode === "standard") {
				live.resetStandardTools = true;
			}
			if (live?.adapter && !live.runId) {
				live.unsubscribe?.();
				live.adapter.dispose();
				live.adapter = undefined;
				live.unsubscribe = undefined;
				live.delegatedTools = undefined;
				live.cachedBreakdown = undefined;
			}
			await this.persist();
			this.changed(id);
		});
	}
	/** Dispose idle adapters for minimal-mode sessions so updated tool settings apply on next turn. */
	resetIdleMinimalAdapters(): void {
		this.resetIdleHarnessModeAdapters("minimal");
	}
	/** Dispose idle adapters for custom harness-mode sessions so plugin/settings changes apply on next turn. */
	resetIdleHarnessModeAdapters(modeId?: string): void {
		for (const descriptor of this.state.sessions) {
			const mode = descriptor.harnessMode;
			if (modeId !== undefined ? mode !== modeId : !mode || mode === "standard" || mode === "minimal") continue;
			const live = this.live.get(descriptor.sessionId);
			if (!live?.adapter || live.runId) continue;
			live.unsubscribe?.();
			live.adapter.dispose();
			live.adapter = undefined;
			live.unsubscribe = undefined;
			live.delegatedTools = undefined;
			live.cachedBreakdown = undefined;
		}
	}
	/** Dispose idle adapters for external agent sessions so config/binary/auth changes apply on next turn. */
	resetIdleExternalAdapters(providerId?: string): void {
		for (const descriptor of this.state.sessions) {
			const provider = descriptor.model?.provider;
			if (!provider || !this.isExternalModelProvider(provider)) continue;
			if (providerId && provider !== providerId) continue;
			const live = this.live.get(descriptor.sessionId);
			if (!live || live.runId) continue;
			if (live.adapter) {
				live.unsubscribe?.();
				live.adapter.dispose();
				live.adapter = undefined;
				live.unsubscribe = undefined;
			}
			live.loading = undefined;
			live.idleContextUsage = undefined;
			live.cachedBreakdown = undefined;
		}
	}

	async compact(id: string, customInstructions?: string): Promise<CompactionSummaryResponse> {
		if (this.get(id).currentRun)
			throw new HarnessError("実行中の会話は圧縮できません。完了または停止してから実行してください。", 409);
		const live = this.ensureLive(id);
		if (!live) throw new HarnessError("会話ファイルが見つかりません。", 409);
		const adapter = await this.adapter(id);
		if (!adapter.compact) throw new HarnessError("このセッションは圧縮に対応していません。", 409);
		try {
			const result = await adapter.compact(customInstructions);
			live.idleContextUsage = undefined;
			live.cachedBreakdown = undefined;
			this.changed(id);
			return result;
		} catch (error) {
			throw new HarnessError(error instanceof Error ? error.message : "コンテキストを圧縮できませんでした。", 409);
		}
	}

	async close(): Promise<void> {
		this.accepting = false;
		clearTimeout(this.hydrationTimer);
		await Promise.all(
			[...this.live.values()].map(async (live) => {
				if (live.adapter) {
					await live.adapter.abort();
					live.unsubscribe?.();
					live.adapter.dispose();
				}
			}),
		);
		await this.persist();
		await this.saveQueue;
		this.live.clear();
		this.surfaces.close();
		this.usageSummaries.clear();
		this.dailyUsageSummaries.clear();
		this.window5hSummaries.clear();
		this.window7dSummaries.clear();
		this.historyReaders.clear();
	}
}
