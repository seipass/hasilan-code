import { type Static, Type } from "typebox";

export const SESSION_CHECKPOINT_CUSTOM_TYPE = "harness-checkpoint";
export const SESSION_HANDOFF_CUSTOM_TYPE = "harness-handoff";

export const checkpointRestoreModeSchema = Type.Union([
	Type.Literal("both"),
	Type.Literal("files"),
	Type.Literal("conversation"),
]);
export type CheckpointRestoreMode = Static<typeof checkpointRestoreModeSchema>;

export const restoreCheckpointRequestSchema = Type.Object(
	{
		mode: checkpointRestoreModeSchema,
	},
	{ additionalProperties: false },
);
export type RestoreCheckpointRequest = Static<typeof restoreCheckpointRequestSchema>;

export const forkSessionRequestSchema = Type.Object(
	{
		entryId: Type.String({ minLength: 1, maxLength: 256 }),
		includeWorktree: Type.Optional(Type.Boolean()),
		title: Type.Optional(Type.String({ maxLength: 200 })),
	},
	{ additionalProperties: false },
);
export type ForkSessionRequest = Static<typeof forkSessionRequestSchema>;

export const handoffSessionRequestSchema = Type.Object(
	{
		goal: Type.Optional(Type.String({ maxLength: 4000 })),
	},
	{ additionalProperties: false },
);
export type HandoffSessionRequest = Static<typeof handoffSessionRequestSchema>;

export interface SessionCheckpoint {
	id: string;
	runId: string;
	leafId?: string;
	gitTree?: string;
	externalTurnId?: string;
	createdAt: string;
	label?: string;
	safetyBackup?: boolean;
}

export interface CheckpointRestoreResult {
	checkpointId: string;
	mode: CheckpointRestoreMode;
	restoredFiles: boolean;
	restoredConversation: boolean;
	safetyBackupId?: string;
	changedPaths: string[];
	leafId?: string;
}

export interface HandoffWorkspace {
	id: string;
	path: string;
}

export interface ForkSessionResult<TSession = unknown> {
	session: TSession;
	workspace: HandoffWorkspace;
}

export interface HandoffResult<TSession = unknown> {
	session: TSession;
	workspace: HandoffWorkspace;
	handoffSummary: string;
	modifiedFiles: string[];
}
