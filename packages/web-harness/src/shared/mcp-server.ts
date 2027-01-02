import { type Static, Type } from "typebox";

export const MCP_SERVER_NAME = "hasilan-code";

export const mcpServerConfigSchema = Type.Object(
	{
		httpEnabled: Type.Boolean(),
	},
	{ additionalProperties: false },
);

export type McpServerConfig = Static<typeof mcpServerConfigSchema>;

export function normalizeMcpServerConfig(raw: unknown): McpServerConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { httpEnabled: true };
	}
	const rec = raw as Record<string, unknown>;
	return {
		httpEnabled: rec.httpEnabled !== false,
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

export interface McpServerStatusResponse {
	readonly httpEnabled: boolean;
	readonly stdio: McpStdioLaunchCommand;
	readonly httpEndpoints: {
		readonly local?: string;
		readonly tailscale: readonly string[];
	};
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
