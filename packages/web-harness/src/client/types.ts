import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type { AgentCategory, AgentModels } from "../shared/agent-categories.ts";
import type { PromptAttachment } from "../shared/attachments.ts";
import type { ComputerStatus } from "../shared/computer.ts";
import type { ContextBreakdown } from "../shared/context-window.ts";
import type {
	AcpConfigOption,
	AcpModeOption,
	ExternalApprovalMode,
	ExternalCompatibilityInfo,
	ExternalRuntimeKind,
	ExternalServiceTier,
	ExternalSlashCommand,
	ExternalSubagentSummary,
} from "../shared/external-agents.ts";
import type { Goal } from "../shared/goals.ts";
import type { HarnessMode, MinimalModeSettings } from "../shared/harness-mode.ts";
import type { SessionActivity } from "../shared/session-activity.ts";
import type { HistoryMessage, HistoryPosition, HistoryTool } from "../shared/session-history.ts";
import type { SessionSurface } from "../shared/surfaces.ts";
import type { Swarm } from "../shared/swarm.ts";
import type { ModelUsage } from "../shared/usage.ts";
import type { JevStatus } from "../shared/workspace-routing.ts";

export type { ThinkingLevel };

export interface Workspace {
	workspaceId: string;
	path: string;
}
export type RunStatus =
	| "queued"
	| "running"
	| "waiting"
	| "cancelling"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";
export interface Run {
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
	waitingOnRunIds?: string[];
	startedAt?: string;
	settledAt?: string;
}
export interface Model {
	provider: string;
	id: string;
	name?: string;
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
	completionRunId?: string;
	manageable: boolean;
}
export type PendingInputAction = { type: "edit"; text: string } | { type: "delete" } | { type: "sendNow" };
export interface SessionSummary {
	sessionId: string;
	title?: string;
	workspaceId: string;
	cwd: string;
	parentSessionId?: string;
	splitFromSessionId?: string;
	splitBranch?: string;
	activeActivity?: string;
	changedFileCount?: number;
	role?: string;
	model?: Model;
	thinkingLevel?: ThinkingLevel;
	approvalMode?: ExternalApprovalMode;
	externalMode?: string;
	serviceTier?: string | null;
	harnessMode?: HarnessMode;
	externalThreadId?: string;
	availableCommands?: readonly ExternalSlashCommand[];
	availableModes?: readonly AcpModeOption[];
	availableThinkingLevels?: readonly ThinkingLevel[];
	externalConfigOptions?: readonly AcpConfigOption[];
	externalSubagents?: readonly ExternalSubagentSummary[];
	externalPlanProposed?: boolean;
	materialized: boolean;
	availability: "ready" | "missing";
	currentRun?: Run;
	latestRun?: Run;
	pendingInput: PendingInput[];
	goal?: Goal;
	swarm?: Swarm;
	usage?: ModelUsage[];
}
export type ChatMessage = HistoryMessage;
export type ToolCall = HistoryTool;
export interface SessionDetail extends SessionSummary {
	history?: HistoryPosition;
	contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
	contextBreakdown?: ContextBreakdown;
	messages: ChatMessage[];
	toolCalls: ToolCall[];
	surfaces?: SessionSurface[];
	activity: SessionActivity;
}
export interface TeamAgent {
	agentId: string;
	teamId: string;
	parentAgentId?: string;
	sessionId: string;
	name: string;
	role: string;
	responsibility?: string;
	category?: AgentCategory;
	worktree?: "active" | "adopted" | "discarded";
	currentRun?: Run;
	latestRun?: Run;
}
export interface TeamSnapshot {
	teams: { teamId: string; rootAgentId: string; workspaceId: string; scope?: "workspace" }[];
	agents: TeamAgent[];
	runs: Run[];
}
export interface WorkspaceProjection {
	sessions: SessionSummary[];
	teams: TeamSnapshot;
}
export interface Settings {
	agentModels?: AgentModels;
	translation: { language: string; model?: Model };
	jev?: JevStatus;
	jevComputer?: { textModel: Model };
	search: {
		defaultProvider: "brave" | "tavily" | "exa" | "firecrawl" | "rustxng";
		rustxngUrl: string;
		configured: { brave: boolean; tavily: boolean; exa: boolean; firecrawl: boolean; rustxng: boolean };
	};
	teams: { maxConcurrentAgents: number; maxDepth: number };
	minimalMode: MinimalModeSettings;
	browser?: { ready: boolean; error?: string };
	computer?: ComputerStatus;
}
export interface ModelCatalog {
	classifiers?: Model[];
	providers: {
		id: string;
		name: string;
		configured?: boolean;
		oauth?: { label: string };
		apiKey?: boolean;
		runtime?: "native" | ExternalRuntimeKind;
		description?: string;
		commands?: ExternalSlashCommand[];
		modes?: AcpModeOption[];
		defaultModeId?: string;
		configOptions?: AcpConfigOption[];
		authRequired?: boolean;
		version?: string;
		compatibility?: ExternalCompatibilityInfo;
		iconUrl?: string;
	}[];
	models: (Model & {
		isDefault?: boolean;
		contextWindow: number;
		thinkingLevels?: ThinkingLevel[];
		defaultThinkingLevel?: ThinkingLevel;
		serviceTiers?: ExternalServiceTier[];
		defaultServiceTier?: string;
		runtime?: "native" | ExternalRuntimeKind;
	})[];
}
