import { type Static, Type } from "typebox";

export const MCP_SERVER_NAME = "hasilan-code";

export const DEFAULT_MCP_TAILSCALE_PORT = 3081;
export const DEFAULT_MCP_TAILSCALE_HTTPS_PORT = 8443;
export const ALLOWED_TAILSCALE_HTTPS_PORTS = [443, 8443, 10000] as const;

export const mcpServerConfigSchema = Type.Object(
	{
		httpEnabled: Type.Optional(Type.Boolean()),
		oauthEnabled: Type.Optional(Type.Boolean()),
		oauthAllowDynamicRegistration: Type.Optional(Type.Boolean()),
		tailscaleEnabled: Type.Optional(Type.Boolean()),
		tailscalePort: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
		tailscaleServeHttps: Type.Optional(Type.Boolean()),
		tailscaleFunnel: Type.Optional(Type.Boolean()),
		tailscaleHttpsPort: Type.Optional(Type.Union([Type.Literal(443), Type.Literal(8443), Type.Literal(10000)])),
	},
	{ additionalProperties: false },
);

export type McpServerConfigInput = Static<typeof mcpServerConfigSchema>;

export interface McpServerConfig {
	readonly httpEnabled: boolean;
	readonly oauthEnabled: boolean;
	readonly oauthAllowDynamicRegistration: boolean;
	readonly tailscaleEnabled: boolean;
	readonly tailscalePort: number;
	readonly tailscaleServeHttps: boolean;
	readonly tailscaleFunnel: boolean;
	readonly tailscaleHttpsPort: 443 | 8443 | 10000;
}

export function isValidTailscaleHttpsPort(value: unknown): value is 443 | 8443 | 10000 {
	return value === 443 || value === 8443 || value === 10000;
}

export function normalizeMcpServerConfig(raw: unknown): McpServerConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return {
			httpEnabled: true,
			oauthEnabled: true,
			oauthAllowDynamicRegistration: true,
			tailscaleEnabled: false,
			tailscalePort: DEFAULT_MCP_TAILSCALE_PORT,
			tailscaleServeHttps: false,
			tailscaleFunnel: false,
			tailscaleHttpsPort: DEFAULT_MCP_TAILSCALE_HTTPS_PORT,
		};
	}
	const rec = raw as Record<string, unknown>;
	const rawPort =
		typeof rec.tailscalePort === "number" && Number.isInteger(rec.tailscalePort)
			? rec.tailscalePort
			: DEFAULT_MCP_TAILSCALE_PORT;
	const clampedPort = rawPort >= 1 && rawPort <= 65535 ? rawPort : DEFAULT_MCP_TAILSCALE_PORT;
	const httpsPort = isValidTailscaleHttpsPort(rec.tailscaleHttpsPort)
		? rec.tailscaleHttpsPort
		: DEFAULT_MCP_TAILSCALE_HTTPS_PORT;
	return {
		httpEnabled: rec.httpEnabled !== false,
		oauthEnabled: rec.oauthEnabled !== false,
		oauthAllowDynamicRegistration: rec.oauthAllowDynamicRegistration !== false,
		tailscaleEnabled: rec.tailscaleEnabled === true,
		tailscalePort: clampedPort,
		tailscaleServeHttps: rec.tailscaleServeHttps === true,
		tailscaleFunnel: rec.tailscaleFunnel === true,
		tailscaleHttpsPort: httpsPort,
	};
}

export const MCP_CLIENT_IDS = [
	"claude-code",
	"codex",
	"cursor",
	"antigravity",
	"gemini-cli",
	"claude-desktop",
	"windsurf",
	"vscode",
] as const;

export type McpClientId = (typeof MCP_CLIENT_IDS)[number];

export function isMcpClientId(value: string): value is McpClientId {
	return (MCP_CLIENT_IDS as readonly string[]).includes(value);
}

export interface McpStdioLaunchCommand {
	readonly command: string;
	readonly args: readonly string[];
	readonly displayCommand: string;
	readonly usesPathBinary: boolean;
}

export interface McpClientStatus {
	readonly id: McpClientId;
	readonly label: string;
	readonly description: string;
	readonly configPath: string;
	readonly format: "json" | "toml";
	readonly detected: boolean;
	readonly installed: boolean;
	readonly error?: string;
}

export interface McpTailscaleEndpoint {
	readonly label: string;
	readonly url: string;
	readonly protocol: "http" | "https";
}

export interface McpTailscaleStatus {
	readonly cliInstalled: boolean;
	readonly detected: boolean;
	readonly running: boolean;
	readonly ips: readonly string[];
	readonly dnsName?: string;
	readonly enabled: boolean;
	readonly listening: boolean;
	readonly port: number;
	readonly serveHttps: boolean;
	readonly funnel: boolean;
	readonly httpsPort: 443 | 8443 | 10000;
	readonly serveActive: boolean;
	readonly funnelActive: boolean;
	readonly serveOAuthReady: boolean;
	readonly serveMountPaths: readonly string[];
	readonly urls: readonly McpTailscaleEndpoint[];
	readonly error?: string;
}

export interface McpOAuthPendingSummary {
	readonly id: string;
	readonly userCode: string;
	readonly clientId: string;
	readonly clientName: string;
	readonly redirectUri: string;
	readonly trustedRedirect: boolean;
	readonly requestedScope: "read-only" | "approve-only" | "full";
	readonly createdAt: string;
	readonly expiresAt: string;
}

export interface McpOAuthClientSummary {
	readonly clientId: string;
	readonly clientName: string;
	readonly redirectUris: readonly string[];
	readonly tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
	readonly createdAt: string;
}

export interface McpOAuthStatus {
	readonly enabled: boolean;
	readonly allowDynamicRegistration: boolean;
	readonly clientCount: number;
	readonly activeGrantCount: number;
	readonly clients: readonly McpOAuthClientSummary[];
	readonly pendingRequests: readonly McpOAuthPendingSummary[];
}

export const mcpOAuthCreateClientSchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 80 }),
		preset: Type.Optional(Type.Union([Type.Literal("chatgpt"), Type.Literal("gemini"), Type.Literal("custom")])),
		redirectUris: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 2048 }), { maxItems: 10 })),
	},
	{ additionalProperties: false },
);

export type McpOAuthCreateClientRequest = Static<typeof mcpOAuthCreateClientSchema>;

export interface McpOAuthCreateClientResponse {
	readonly clientId: string;
	readonly clientSecret: string;
	readonly clientName: string;
	readonly redirectUris: readonly string[];
	readonly mcpUrl?: string;
	readonly authorizationUrl?: string;
	readonly tokenUrl?: string;
	readonly status: McpServerStatusResponse;
}

export const mcpOAuthDecisionSchema = Type.Object(
	{
		decision: Type.Union([Type.Literal("approve"), Type.Literal("deny")]),
		scope: Type.Optional(Type.Union([Type.Literal("read-only"), Type.Literal("approve-only"), Type.Literal("full")])),
	},
	{ additionalProperties: false },
);

export type McpOAuthDecision = Static<typeof mcpOAuthDecisionSchema>;

export interface McpServerStatusResponse {
	readonly httpEnabled: boolean;
	readonly oauth: McpOAuthStatus;
	readonly stdio: McpStdioLaunchCommand;
	readonly httpEndpoints: {
		readonly local?: string;
		readonly tailscale: readonly string[];
	};
	readonly tailscale: McpTailscaleStatus;
	readonly toolCount: number;
	readonly activeTools: readonly string[];
	readonly clients: readonly McpClientStatus[];
	readonly genericStdioJson: string;
	readonly genericCliCommand: string;
}

export interface McpServerTestResult {
	readonly ok: boolean;
	readonly protocolVersion?: string;
	readonly serverName?: string;
	readonly serverVersion?: string;
	readonly toolCount?: number;
	readonly resourceCount?: number;
	readonly latencyMs: number;
	readonly error?: string;
}

export const mcpRemoteTokenRequestSchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 120 }),
		scope: Type.Union([Type.Literal("read-only"), Type.Literal("approve-only"), Type.Literal("full")]),
	},
	{ additionalProperties: false },
);

export type McpRemoteTokenRequest = Static<typeof mcpRemoteTokenRequestSchema>;

export interface McpRemoteHttpSnippet {
	readonly label: string;
	readonly url: string;
	readonly genericHttpJson: string;
	readonly claudeCodeCommand: string;
	readonly codexToml: string;
	readonly stdioBridgeCommand: string;
}

export interface McpRemoteTokenResponse {
	readonly token: string;
	readonly record: {
		readonly id: string;
		readonly name: string;
		readonly scope: "read-only" | "approve-only" | "full";
		readonly createdAt: string;
	};
	readonly snippets: readonly McpRemoteHttpSnippet[];
}

export const mcpTailscaleActionSchema = Type.Object(
	{
		enabled: Type.Optional(Type.Boolean()),
		port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
		serveHttps: Type.Optional(Type.Boolean()),
		funnel: Type.Optional(Type.Boolean()),
		httpsPort: Type.Optional(Type.Union([Type.Literal(443), Type.Literal(8443), Type.Literal(10000)])),
	},
	{ additionalProperties: false },
);

export type McpTailscaleAction = Static<typeof mcpTailscaleActionSchema>;
