import { type Static, Type } from "typebox";
import { themeVariantSchema } from "./ui-preferences.ts";

export interface ExternalPanelEntry {
	id: string;
	title: string;
	scope?: "application";
}

export type PluginCategory = "tools" | "workspace" | "sessions" | "core" | "external";

export interface PluginManifestMeta {
	label: string;
	description: string;
	category: Exclude<PluginCategory, "external">;
}

export interface PluginStatus {
	id: string;
	title: string;
	source: "built-in" | "external";
	status: "enabled" | "disabled" | "failed" | "blocked";
	requires: readonly string[];
	locked?: boolean;
	reason?: string;
	lastError?: string;
	errorCount?: number;
}

export interface HarnessModeDescriptor {
	readonly id: string;
	readonly label: string;
	readonly description: string;
	readonly order?: number;
}

export interface PluginProfile {
	activeIds: string[];
	panels: ExternalPanelEntry[];
	clientModules: string[];
	themes: (ThemePlugin & { id: string; customizable: boolean })[];
	plugins: PluginStatus[];
	persistentSessions: boolean;
	application: { kind: "built-in" } | { kind: "external"; panel: ExternalPanelEntry } | null;
	recoveryMode?: boolean;
	harnessModes?: HarnessModeDescriptor[];
}

const pluginIdSchema = Type.String({ pattern: "^[a-z0-9][a-z0-9._-]{0,127}$" });
const pluginPathSchema = Type.String({ minLength: 1, maxLength: 4096, pattern: "\\S" });
const pluginConfigSchema = Type.Object(
	{ enabled: Type.Boolean(), module: Type.Optional(pluginPathSchema) },
	{ additionalProperties: false },
);
export type PluginChoice = Static<typeof pluginConfigSchema>;
export const pluginChoiceSchema = Type.Union([Type.Literal(false), pluginPathSchema, pluginConfigSchema]);
export const pluginManagementActionSchema = Type.Union([
	Type.Object(
		{ op: Type.Literal("enable"), id: pluginIdSchema, enabled: Type.Boolean() },
		{ additionalProperties: false },
	),
	Type.Object(
		{ op: Type.Literal("add"), id: pluginIdSchema, module: pluginPathSchema },
		{ additionalProperties: false },
	),
	Type.Object({ op: Type.Literal("remove"), id: pluginIdSchema }, { additionalProperties: false }),
]);

export interface PluginManagementEntry extends PluginStatus {
	enabled: boolean;
	canEnable: boolean;
	module?: string;
	pending: boolean;
	label?: string;
	description?: string;
	category?: PluginCategory;
	hotReloadable?: boolean;
}

export const PLUGIN_MANAGER_ID = "plugin-manager";
export const RECOVERY_MODE_ID = "recovery-mode";
export const PLUGIN_CREATOR_ID = "plugin-creator";
export const WORKSPACE_UI_ID = "workspace-ui";
export const NATIVE_PI_RUNTIME_ID = "native-pi-runtime";
export const MODEL_PROVIDERS_ID = "model-providers";
export const RUNTIME_CONTEXT_ID = "runtime-context";
export const SESSION_STORAGE_ID = "session-storage";
export const HASHLINE_ID = "hashline";
export const SHELL_PROCESS_ID = "shell-process";
export const BROWSER_TOOLS_ID = "browser-tools";
export const COMPUTER_TOOLS_ID = "computer-tools";
export const JEV_COMPUTER_ID = "jev-computer";
export const WEB_SEARCH_ID = "web-search";
export const MCP_TOOLS_ID = "mcp-tools";
export const CODEMODE_TOOLS_ID = "codemode-tools";
export const TOOL_SEARCH_ID = "tool-search";
export const LSP_TOOLS_ID = "lsp-tools";
export const AST_TOOLS_ID = "ast-tools";
export const TEAM_TOOLS_ID = "team-tools";
export const ACTION_PLAN_ID = "action-plan";
export const PR_LIFECYCLE_ID = "pr-lifecycle";
export const SESSION_SPLIT_ID = "session-split";
export const USAGE_ANALYTICS_ID = "usage-analytics";
export const COMPACTION_ID = "compaction";
export const AUTH_PROVIDERS_ID = "auth-providers";
export const ATTACHMENTS_ID = "attachments";
export const GITHUB_DASHBOARD_ID = "github-dashboard";
export const ACCOUNT_USAGE_ID = "account-usage";
export const SESSION_SEARCH_ID = "session-search";
export const SESSION_IMPORT_ID = "session-import";
export const SESSION_ARCHIVE_ID = "session-archive";
export const STORAGE_USAGE_ID = "storage-usage";
export const WORKSPACE_FILES_ID = "workspace-files";
export const TERMINAL_ID = "terminal";
export const GIT_REVIEW_ID = "git-review";
export const TEXT_TRANSFORM_ID = "text-transform";
export const BROWSER_ADJUSTMENTS_ID = "browser-adjustments";
export const WORKSPACE_ROUTER_ID = "workspace-router";
export const CANVAS_ID = "canvas";
export const GOAL_ID = "goal";
export const HYAKKI_ID = "hyakki";
export const EXTERNAL_AGENTS_ID = "external-agents";
export const PLAN_EXECUTION_ID = "plan-execution";
export const WORK_OVERVIEW_ID = "work-overview";
export const LAYOUT_SWITCHER_ID = "layout-switcher";
export const MULTI_SESSION_TRAY_ID = "multi-session-tray";
export const UPDATES_ID = "updates";
export const TTSR_ID = "ttsr";
export const SESSION_CHECKPOINTS_ID = "session-checkpoints";
export const PYTHON_KERNEL_ID = "python-kernel";
export const MEMORY_ID = "memory";
export const SESSION_TODO_ID = "session-todo";
export const SANDBOX_ID = "sandbox";
export const TELEMETRY_ID = "telemetry";
export const WORKSPACE_POLICY_ID = "workspace-policy";
export const REMOTE_ACCESS_UI_ID = "remote-access-ui";
export const FREEHAND_ID = "freehand";
export const SUDO_ASKPASS_ID = "sudo-askpass";
export const MCP_SERVER_ID = "mcp-server";

export const DEFAULT_THEME_ID = "theme-default";
export const themePluginSchema = Type.Object(
	{
		title: Type.String({ minLength: 1, maxLength: 100, pattern: "\\S" }),
		light: themeVariantSchema,
		dark: themeVariantSchema,
	},
	{ additionalProperties: false },
);
export type ThemePlugin = Static<typeof themePluginSchema>;

export const standardTheme: ThemePlugin = {
	title: "標準",
	dark: { background: "#141518", foreground: "#eceef2", accent: "#3574e2", contrast: 50 },
	light: { background: "#fbfcfd", foreground: "#17191d", accent: "#2563eb", contrast: 50 },
};
