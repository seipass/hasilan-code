import { type Static, Type } from "typebox";
import type { PrLifecycleSurface } from "./pr-lifecycle.ts";

export const SURFACE_CUSTOM_TYPE = "harness-surface";

export function buildActionPlanPrompt(task: string): string {
	return `${task}\n\nまず関連ファイルを調査し、変更を加える前に action_plan ツールの propose で編集・承認可能なステップ一覧を提示してください。承認後は各ステップの前後で action_plan の start_step / complete_step を呼び出して進捗を記録してください。`;
}

export interface ActionPlanFileChange {
	path: string;
	added: number;
	removed: number;
	isNew?: boolean;
	patch: string;
}

export interface ActionPlanTestCase {
	name: string;
	status: "passed" | "failed";
	durationMs?: number;
}

export interface ActionPlanTestSummary {
	passed: number;
	failed: number;
	total: number;
	cases?: ActionPlanTestCase[];
}

export interface ActionPlanToolTrace {
	callId: string;
	name: string;
	label: string;
	target?: string;
	status: "running" | "success" | "error";
	added?: number;
	removed?: number;
}

export interface ActionPlanStep {
	id: string;
	title: string;
	status: "pending" | "active" | "completed" | "skipped";
	note?: string;
	tools: ActionPlanToolTrace[];
	files: ActionPlanFileChange[];
	tests?: ActionPlanTestSummary;
}

export interface ActionPlanSurface {
	kind: "action_plan";
	surfaceId: string;
	sessionId: string;
	runId?: string;
	anchorCallId?: string;
	phase: "draft" | "executing" | "completed" | "cancelled";
	title?: string;
	estimatedFiles: number;
	steps: ActionPlanStep[];
	activeStepId?: string;
	startedAt?: string;
	completedAt?: string;
	updatedAt: string;
}

export interface SplitProposalSurface {
	kind: "split_proposal";
	surfaceId: string;
	sessionId: string;
	promptText: string;
	suggestedTitle: string;
	branchName: string;
	explanation: string;
	status: "pending" | "split" | "kept";
	childSessionId?: string;
	createdAt: string;
	updatedAt: string;
}

export interface SplitNoticeSurface {
	kind: "split_notice";
	surfaceId: string;
	sessionId: string;
	childSessionId: string;
	childTitle: string;
	branchName?: string;
	changedFiles: number;
	status: "completed" | "failed";
	createdAt: string;
	updatedAt: string;
}

export interface ExternalApprovalChoice {
	id: string;
	label: string;
	description?: string;
	kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface ExternalApprovalQuestionOption {
	label: string;
	description?: string;
}

export interface ExternalApprovalQuestion {
	id: string;
	header: string;
	question: string;
	isSecret?: boolean;
	isOther?: boolean;
	required?: boolean;
	defaultValue?: string;
	options?: ExternalApprovalQuestionOption[];
}

export interface ExternalApprovalSurface {
	kind: "external_approval";
	surfaceId: string;
	sessionId: string;
	runId?: string;
	runtime: "native" | "codex-app-server" | "acp";
	requestKind: "command" | "file_change" | "permission" | "user_input";
	title: string;
	reason?: string;
	command?: string;
	cwd?: string;
	paths?: string[];
	diffPreview?: string;
	status: "pending" | "resolved" | "cancelled";
	choices?: ExternalApprovalChoice[];
	selectedChoiceId?: string;
	selectedChoiceLabel?: string;
	questions?: ExternalApprovalQuestion[];
	answers?: Record<string, string[]>;
	createdAt: string;
	updatedAt: string;
	completedAt?: string;
}

export interface PluginCustomSurface {
	kind: "plugin_custom";
	surfaceId: string;
	sessionId: string;
	pluginId: string;
	surfaceType: string;
	title?: string;
	status?: string;
	payload: Record<string, unknown>;
	createdAt: string;
	updatedAt: string;
}

export type SessionSurface =
	| ActionPlanSurface
	| SplitProposalSurface
	| SplitNoticeSurface
	| PrLifecycleSurface
	| ExternalApprovalSurface
	| PluginCustomSurface;

export const surfaceActionSchema = Type.Union([
	Type.Object(
		{
			type: Type.Literal("approve_plan"),
			steps: Type.Array(
				Type.Object(
					{
						id: Type.String({ minLength: 1, maxLength: 128 }),
						title: Type.String({ minLength: 1, maxLength: 500 }),
					},
					{ additionalProperties: false },
				),
				{ minItems: 1, maxItems: 50 },
			),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			type: Type.Literal("cancel_plan"),
			reason: Type.Optional(Type.String({ maxLength: 500 })),
		},
		{ additionalProperties: false },
	),
	Type.Object({ type: Type.Literal("accept_split") }, { additionalProperties: false }),
	Type.Object({ type: Type.Literal("keep_here") }, { additionalProperties: false }),
	Type.Object(
		{
			type: Type.Literal("set_pr_view_mode"),
			viewMode: Type.Union([
				Type.Literal("inline"),
				Type.Literal("docked_collapsed"),
				Type.Literal("docked_expanded"),
			]),
		},
		{ additionalProperties: false },
	),
	Type.Object({ type: Type.Literal("refresh_pr") }, { additionalProperties: false }),
	Type.Object({ type: Type.Literal("resolve_conflicts") }, { additionalProperties: false }),
	Type.Object(
		{
			type: Type.Literal("fix_ci"),
			checkName: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			type: Type.Literal("merge_pr"),
			method: Type.Optional(Type.Union([Type.Literal("merge"), Type.Literal("squash"), Type.Literal("rebase")])),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			type: Type.Literal("respond_external_approval"),
			choiceId: Type.String({ minLength: 1, maxLength: 200 }),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			type: Type.Literal("submit_external_input"),
			answers: Type.Record(
				Type.String({ minLength: 1, maxLength: 200 }),
				Type.Array(Type.String({ maxLength: 16_384 }), { maxItems: 32 }),
			),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			type: Type.Literal("cancel_external_approval"),
			reason: Type.Optional(Type.String({ maxLength: 500 })),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			type: Type.Literal("plugin_action"),
			action: Type.String({ minLength: 1, maxLength: 128 }),
			payload: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
		},
		{ additionalProperties: false },
	),
]);

export type SurfaceAction = Static<typeof surfaceActionSchema>;

export function isSessionSurface(value: unknown): value is SessionSurface {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const candidate = value as Partial<SessionSurface>;
	if (typeof candidate.surfaceId !== "string" || typeof candidate.sessionId !== "string") return false;
	if (candidate.kind === "action_plan") return Array.isArray(candidate.steps);
	if (candidate.kind === "split_proposal") return typeof candidate.promptText === "string";
	if (candidate.kind === "split_notice") return typeof candidate.childSessionId === "string";
	if (candidate.kind === "pr_lifecycle")
		return typeof candidate.headBranch === "string" && Array.isArray(candidate.commits);
	if (candidate.kind === "external_approval")
		return (
			typeof candidate.title === "string" &&
			(candidate.runtime === "native" || candidate.runtime === "codex-app-server" || candidate.runtime === "acp")
		);
	if (candidate.kind === "plugin_custom")
		return (
			typeof candidate.pluginId === "string" &&
			typeof candidate.surfaceType === "string" &&
			typeof candidate.payload === "object" &&
			candidate.payload !== null &&
			!Array.isArray(candidate.payload)
		);
	return false;
}
