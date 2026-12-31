import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import { Type } from "typebox";

export const CODEX_APP_SERVER_PROVIDER = "codex-app-server";
export const ACP_PROVIDER_PREFIX = "acp:";
export const EXTERNAL_DEFAULT_MODEL_ID = "default";

export type ExternalRuntimeKind = "codex-app-server" | "acp";
export type ExternalApprovalMode = "read-only" | "ask" | "auto-edits" | "auto";
export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type AcpInstallMethod = "binary" | "npx" | "uvx";

export const DEFAULT_ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export const ACP_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function acpProviderId(agentId: string): string {
	return `${ACP_PROVIDER_PREFIX}${agentId}`;
}

export function parseAcpProviderId(provider: string | undefined): string | undefined {
	if (!provider || !provider.startsWith(ACP_PROVIDER_PREFIX)) return undefined;
	const id = provider.slice(ACP_PROVIDER_PREFIX.length);
	return ACP_AGENT_ID_PATTERN.test(id) ? id : undefined;
}

export function isCodexAppServerProvider(provider: string | undefined): boolean {
	return provider === CODEX_APP_SERVER_PROVIDER;
}

export function isAcpProvider(provider: string | undefined): boolean {
	return parseAcpProviderId(provider) !== undefined;
}

export function isExternalProvider(provider: string | undefined): boolean {
	return isCodexAppServerProvider(provider) || isAcpProvider(provider);
}

export function getExternalRuntimeKind(provider: string | undefined): ExternalRuntimeKind | undefined {
	if (isCodexAppServerProvider(provider)) return "codex-app-server";
	if (isAcpProvider(provider)) return "acp";
	return undefined;
}

export function isExternalRuntime(runtime: string | undefined): runtime is ExternalRuntimeKind {
	return runtime === "codex-app-server" || runtime === "acp";
}

export function getExternalRuntimeLabel(runtime: string | undefined): "Codex" | "ACP" | undefined {
	if (runtime === "codex-app-server") return "Codex";
	if (runtime === "acp") return "ACP";
	return undefined;
}

export function isPlaceholderExternalModelId(modelId: string | undefined): boolean {
	return !modelId || modelId === EXTERNAL_DEFAULT_MODEL_ID;
}

export function runtimeSupportsCompaction(provider: string | undefined): boolean {
	return !isAcpProvider(provider);
}

export interface ExternalSlashCommand {
	name: string;
	description: string;
	inputHint?: string;
	source?: "acp" | "codex-builtin" | "codex-skill";
	path?: string;
}

export interface ExternalServiceTier {
	id: string;
	name: string;
	description?: string;
}

export interface AcpModeOption {
	id: string;
	name: string;
	description?: string;
}

export interface AcpConfigOptionChoice {
	value: string;
	name: string;
	description?: string;
}

export interface AcpConfigOption {
	id: string;
	name: string;
	description?: string;
	category?: string;
	type: "select" | "boolean";
	currentValue: string | boolean;
	options?: AcpConfigOptionChoice[];
}

export interface AcpAuthMethod {
	id: string;
	name: string;
	description?: string;
	type?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
}

export interface AcpRemoteSessionSummary {
	sessionId: string;
	cwd?: string;
	title?: string;
	updatedAt?: string;
}

export interface CodexRemoteThreadSummary {
	threadId: string;
	cwd?: string;
	title?: string;
	updatedAt?: string;
	model?: string;
}

export type ExternalCompatibilityStatus = "supported" | "graceful" | "unsupported" | "broken";

export interface ExternalCompatibilityInfo {
	status: ExternalCompatibilityStatus;
	parsedVersion?: string;
	recommendedVersion?: string;
	advisory?: string;
}

export type ExternalSubagentStatus = "running" | "completed" | "failed" | "cancelled";

export interface ExternalSubagentSummary {
	id: string;
	parentSessionId?: string;
	title: string;
	status: ExternalSubagentStatus;
	runtime: ExternalRuntimeKind;
	model?: string;
	prompt?: string;
	result?: string;
	toolName?: string;
	startedAt: string;
	updatedAt: string;
}

export interface ExternalUsageWindowSummary {
	id: string;
	kind: "session" | "weekly" | "monthly" | "other";
	label: string;
	usedPercent: number;
	resetsAt?: string;
	windowDurationMins?: number;
}

export interface ExternalAgentHealthSummary {
	providerId: string;
	runtime: ExternalRuntimeKind;
	name: string;
	enabled: boolean;
	installed: boolean;
	status: "ready" | "auth_required" | "unconfigured" | "error" | "unknown";
	version?: string;
	accountEmail?: string;
	authRequired?: boolean;
	compatibility?: ExternalCompatibilityInfo;
	updateAvailable?: boolean;
	latestVersion?: string;
	usageWindows?: ExternalUsageWindowSummary[];
	rateLimitReached?: boolean;
	checkedAt?: string;
	message?: string;
}

export interface CodexAuthLoginState {
	ok: boolean;
	loginId?: string;
	status: "authenticated" | "pending_browser" | "failed" | "cancelled";
	authUrl?: string;
	userCode?: string;
	accountEmail?: string;
	error?: string;
}

export const CODEX_BUILTIN_COMMANDS: readonly ExternalSlashCommand[] = [
	{
		name: "review",
		description: "現在の変更または指定対象を Codex でコードレビュー",
		inputHint: "[branch <name> | commit <sha> | 指示]",
		source: "codex-builtin",
	},
	{
		name: "plan",
		description: "ファイルを変更せず Codex で実装プランを作成",
		inputHint: "作業内容",
		source: "codex-builtin",
	},
];

export interface ExternalModelConfig {
	id: string;
	name?: string;
	description?: string;
	isDefault?: boolean;
	thinkingLevels?: ThinkingLevel[];
	defaultThinkingLevel?: ThinkingLevel;
	serviceTiers?: ExternalServiceTier[];
	defaultServiceTier?: string;
	contextWindow?: number;
	input?: ("text" | "image")[];
}

export interface CodexAppServerConfig {
	enabled: boolean;
	command: string;
	args: string[];
	codexHome?: string;
	env?: Record<string, string>;
	sandbox: CodexSandboxMode;
	defaultApprovalMode: ExternalApprovalMode;
	models: ExternalModelConfig[];
	skills?: ExternalSlashCommand[];
	accountEmail?: string;
	version?: string;
	compatibility?: ExternalCompatibilityInfo;
	lastProbedAt?: string;
}

export interface AcpAgentConfig {
	id: string;
	name: string;
	enabled: boolean;
	command: string;
	args: string[];
	env?: Record<string, string>;
	defaultApprovalMode: ExternalApprovalMode;
	models: ExternalModelConfig[];
	modelConfigId?: string;
	thoughtConfigId?: string;
	modeConfigId?: string;
	modes?: AcpModeOption[];
	defaultModeId?: string;
	configOptions?: AcpConfigOption[];
	commands?: ExternalSlashCommand[];
	authMethods?: AcpAuthMethod[];
	authRequired?: boolean;
	compatibility?: ExternalCompatibilityInfo;
	lastProbedAt?: string;
	version?: string;
	description?: string;
	icon?: string;
	website?: string;
	repository?: string;
	authors?: string[];
	license?: string;
	installSource?: "registry" | "custom";
	installMethod?: AcpInstallMethod | "custom";
	installDir?: string;
}

export interface AcpBinaryDistributionTarget {
	archive: string;
	cmd: string;
	args?: string[];
	env?: Record<string, string>;
	sha256?: string;
}

export interface AcpPackageDistributionSpec {
	package: string;
	args?: string[];
	env?: Record<string, string>;
}

export interface AcpRegistryDistribution {
	binary?: Record<string, AcpBinaryDistributionTarget>;
	npx?: AcpPackageDistributionSpec;
	uvx?: AcpPackageDistributionSpec;
}

export interface AcpRegistryEntry {
	id: string;
	name: string;
	version: string;
	description: string;
	repository?: string;
	website?: string;
	authors?: string[];
	license?: string;
	license_url?: string;
	icon?: string;
	distribution: AcpRegistryDistribution;
}

export interface AcpStoreItem {
	id: string;
	name: string;
	version: string;
	description: string;
	repository?: string;
	website?: string;
	authors?: string[];
	license?: string;
	hasIcon: boolean;
	supportedMethods: AcpInstallMethod[];
	preferredMethod?: AcpInstallMethod;
	installed: boolean;
	installedVersion?: string;
	installedMethod?: AcpInstallMethod | "custom";
	enabled?: boolean;
	updateAvailable: boolean;
}

export interface AcpStoreCatalog {
	sourceUrl: string;
	fetchedAt: string;
	version: string;
	currentPlatform: string;
	stale?: boolean;
	error?: string;
	agents: AcpStoreItem[];
}

export interface ExternalAgentsConfig {
	version: 1;
	codex: CodexAppServerConfig;
	acp: AcpAgentConfig[];
}

export interface ExternalProbeResult {
	ok: boolean;
	runtime: ExternalRuntimeKind;
	agentName?: string;
	version?: string;
	capabilities?: string[];
	models?: ExternalModelConfig[];
	commands?: ExternalSlashCommand[];
	modes?: AcpModeOption[];
	defaultModeId?: string;
	configOptions?: AcpConfigOption[];
	authMethods?: AcpAuthMethod[];
	authRequired?: boolean;
	authUrl?: string;
	compatibility?: ExternalCompatibilityInfo;
	sessionWarning?: string;
	accountEmail?: string;
	error?: string;
}

export interface AcpPreset {
	id: string;
	name: string;
	command: string;
	args: string[];
	description: string;
}

export const ACP_PRESETS: readonly AcpPreset[] = [
	{
		id: "claude-code",
		name: "Claude Code (ACP)",
		command: "npx",
		args: ["-y", "@zed-industries/claude-code-acp"],
		description: "Claude Code ACP adapter over stdio",
	},
	{
		id: "antigravity",
		name: "Antigravity (ACP)",
		command: "agy",
		args: ["acp"],
		description: "Antigravity CLI in ACP mode",
	},
	{
		id: "copilot",
		name: "GitHub Copilot (ACP)",
		command: "copilot",
		args: ["--acp"],
		description: "GitHub Copilot CLI in ACP mode",
	},
	{
		id: "gemini-cli",
		name: "Gemini CLI (ACP)",
		command: "gemini",
		args: ["--experimental-acp"],
		description: "Gemini CLI in ACP server mode",
	},
	{
		id: "opencode",
		name: "OpenCode (ACP)",
		command: "opencode",
		args: ["acp"],
		description: "OpenCode ACP server mode",
	},
];

export const DEFAULT_CODEX_MODELS: readonly ExternalModelConfig[] = [];

export function defaultExternalAgentsConfig(): ExternalAgentsConfig {
	return {
		version: 1,
		codex: {
			enabled: false,
			command: "codex",
			args: [],
			sandbox: "workspace-write",
			defaultApprovalMode: "ask",
			models: [],
		},
		acp: [],
	};
}

export const externalApprovalModeSchema = Type.Union([
	Type.Literal("read-only"),
	Type.Literal("ask"),
	Type.Literal("auto-edits"),
	Type.Literal("auto"),
]);

export const codexSandboxSchema = Type.Union([
	Type.Literal("read-only"),
	Type.Literal("workspace-write"),
	Type.Literal("danger-full-access"),
]);

export const externalServiceTierSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 120 }),
		name: Type.String({ minLength: 1, maxLength: 120 }),
		description: Type.Optional(Type.String({ maxLength: 500 })),
	},
	{ additionalProperties: false },
);

export const externalModelSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 200 }),
		name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
		description: Type.Optional(Type.String({ maxLength: 1000 })),
		isDefault: Type.Optional(Type.Boolean()),
		thinkingLevels: Type.Optional(
			Type.Array(
				Type.Union([
					Type.Literal("off"),
					Type.Literal("minimal"),
					Type.Literal("low"),
					Type.Literal("medium"),
					Type.Literal("high"),
					Type.Literal("xhigh"),
					Type.Literal("max"),
				]),
				{ maxItems: 16 },
			),
		),
		defaultThinkingLevel: Type.Optional(
			Type.Union([
				Type.Literal("off"),
				Type.Literal("minimal"),
				Type.Literal("low"),
				Type.Literal("medium"),
				Type.Literal("high"),
				Type.Literal("xhigh"),
				Type.Literal("max"),
			]),
		),
		serviceTiers: Type.Optional(Type.Array(externalServiceTierSchema, { maxItems: 16 })),
		defaultServiceTier: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
		contextWindow: Type.Optional(Type.Integer({ minimum: 1024, maximum: 10_000_000 })),
		input: Type.Optional(Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]), { maxItems: 4 })),
	},
	{ additionalProperties: false },
);

export const codexConfigPatchSchema = Type.Object(
	{
		enabled: Type.Optional(Type.Boolean()),
		command: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
		args: Type.Optional(Type.Array(Type.String({ maxLength: 500 }), { maxItems: 64 })),
		codexHome: Type.Optional(Type.String({ maxLength: 500 })),
		env: Type.Optional(Type.Record(Type.String({ minLength: 1, maxLength: 128 }), Type.String({ maxLength: 4096 }))),
		sandbox: Type.Optional(codexSandboxSchema),
		defaultApprovalMode: Type.Optional(externalApprovalModeSchema),
		models: Type.Optional(Type.Array(externalModelSchema, { maxItems: 500 })),
	},
	{ additionalProperties: false },
);

export const acpAgentInputSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 63, pattern: "^[a-z0-9][a-z0-9-]{0,62}$" }),
		name: Type.String({ minLength: 1, maxLength: 120 }),
		enabled: Type.Boolean(),
		command: Type.String({ minLength: 1, maxLength: 500 }),
		args: Type.Array(Type.String({ maxLength: 500 }), { maxItems: 64 }),
		env: Type.Optional(Type.Record(Type.String({ minLength: 1, maxLength: 128 }), Type.String({ maxLength: 4096 }))),
		defaultApprovalMode: externalApprovalModeSchema,
		models: Type.Optional(Type.Array(externalModelSchema, { maxItems: 500 })),
	},
	{ additionalProperties: false },
);

export const externalProbeRequestSchema = Type.Union([
	Type.Object(
		{
			runtime: Type.Literal("codex-app-server"),
			command: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
			args: Type.Optional(Type.Array(Type.String({ maxLength: 500 }), { maxItems: 64 })),
			codexHome: Type.Optional(Type.String({ maxLength: 500 })),
			env: Type.Optional(
				Type.Record(Type.String({ minLength: 1, maxLength: 128 }), Type.String({ maxLength: 4096 })),
			),
			save: Type.Optional(Type.Boolean()),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			runtime: Type.Literal("acp"),
			id: Type.Optional(Type.String({ minLength: 1, maxLength: 63, pattern: "^[a-z0-9][a-z0-9-]{0,62}$" })),
			command: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
			args: Type.Optional(Type.Array(Type.String({ maxLength: 500 }), { maxItems: 64 })),
			env: Type.Optional(
				Type.Record(Type.String({ minLength: 1, maxLength: 128 }), Type.String({ maxLength: 4096 })),
			),
			save: Type.Optional(Type.Boolean()),
		},
		{ additionalProperties: false },
	),
]);

export const acpStoreInstallSchema = Type.Object(
	{
		agentId: Type.String({ minLength: 1, maxLength: 63, pattern: "^[a-z0-9][a-z0-9-]{0,62}$" }),
		method: Type.Optional(Type.Union([Type.Literal("binary"), Type.Literal("npx"), Type.Literal("uvx")])),
		defaultApprovalMode: Type.Optional(externalApprovalModeSchema),
	},
	{ additionalProperties: false },
);

export const acpAuthenticateSchema = Type.Object(
	{
		methodId: Type.String({ minLength: 1, maxLength: 120 }),
	},
	{ additionalProperties: false },
);

export const codexAuthLoginSchema = Type.Object(
	{
		method: Type.Optional(Type.Union([Type.Literal("chatgpt"), Type.Literal("apiKey")])),
		apiKey: Type.Optional(Type.String({ maxLength: 4096 })),
	},
	{ additionalProperties: false },
);

export const codexAuthCancelSchema = Type.Object(
	{
		loginId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	},
	{ additionalProperties: false },
);

export const attachExternalSessionSchema = Type.Object(
	{
		workspaceId: Type.String({ minLength: 1, maxLength: 128 }),
		provider: Type.String({ minLength: 1, maxLength: 128 }),
		externalThreadId: Type.String({ minLength: 1, maxLength: 256 }),
		title: Type.Optional(Type.String({ maxLength: 200 })),
		modelId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	},
	{ additionalProperties: false },
);
