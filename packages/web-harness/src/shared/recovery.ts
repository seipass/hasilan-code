import { type Static, Type } from "typebox";
import type { PluginManagementEntry, PluginProfile } from "./plugin-profile.ts";

const recoveryPluginIdSchema = Type.String({ pattern: "^[a-z0-9][a-z0-9._-]{0,127}$" });

export const recoveryFileTargetSchema = Type.Union([
	Type.Literal("plugins-json"),
	Type.Literal("settings-json"),
	Type.Literal("models-json"),
	Type.Literal("models-store-json"),
	Type.Literal("auth-json"),
	Type.Literal("state-json"),
	Type.Literal("plugin-configs"),
	Type.Literal("ui-preferences"),
]);

export type RecoveryFileTarget = Static<typeof recoveryFileTargetSchema>;

export interface RecoveryDiagnosticItem {
	target: RecoveryFileTarget;
	label: string;
	description: string;
	path: string;
	status: "ok" | "missing" | "corrupt";
	error?: string;
	detail?: string;
}

export interface RecoveryHealthCheck {
	id: string;
	label: string;
	status: "ok" | "warn" | "error";
	detail: string;
}

export const recoveryActionSchema = Type.Union([
	Type.Object({ op: Type.Literal("clear-caches") }, { additionalProperties: false }),
	Type.Object({ op: Type.Literal("reset-all-config") }, { additionalProperties: false }),
	Type.Object({ op: Type.Literal("reset-plugins") }, { additionalProperties: false }),
	Type.Object({ op: Type.Literal("reset-state") }, { additionalProperties: false }),
	Type.Object({ op: Type.Literal("reset-file"), target: recoveryFileTargetSchema }, { additionalProperties: false }),
	Type.Object({ op: Type.Literal("reconcile-surfaces") }, { additionalProperties: false }),
	Type.Object({ op: Type.Literal("disable-external") }, { additionalProperties: false }),
	Type.Object({ op: Type.Literal("enable-core-ui") }, { additionalProperties: false }),
	Type.Object({ op: Type.Literal("rollback-creator") }, { additionalProperties: false }),
	Type.Object({ op: Type.Literal("rollback-lkg") }, { additionalProperties: false }),
	Type.Object(
		{ op: Type.Literal("toggle"), id: recoveryPluginIdSchema, enabled: Type.Boolean() },
		{ additionalProperties: false },
	),
	Type.Object({ op: Type.Literal("remove"), id: recoveryPluginIdSchema }, { additionalProperties: false }),
]);

export type RecoveryAction = Static<typeof recoveryActionSchema>;

export interface RecoveryStatus {
	recoveryMode: boolean;
	reason?: string;
	agentDir: string;
	pluginsJsonPath: string;
	pluginsJsonCorrupt: boolean;
	pluginsJsonError?: string;
	stateJsonCorrupt?: boolean;
	hasCreatorBackup: boolean;
	creatorBackupCreatedAt?: string;
	hasLastKnownGood: boolean;
	lastKnownGoodAt?: string;
	consecutiveCrashes: number;
	lastHealthyAt?: string;
	healthChecks: RecoveryHealthCheck[];
	diagnostics: RecoveryDiagnosticItem[];
	entries: PluginManagementEntry[];
	activeIds: string[];
	application: PluginProfile["application"];
}

export interface RecoveryActionResult {
	status: RecoveryStatus;
	message: string;
	restartRecommended: boolean;
}
