import type { AgentSessionEvent, ExtensionFactory, ToolDefinition } from "@hasilan-code/pi-coding-agent";
import type { HarnessMode } from "../../shared/harness-mode.ts";
import type { SessionDescriptor } from "../session-registry.ts";

export interface ToolSession {
	readonly sessionId: string;
	readonly workspaceId: string;
	readonly parentSessionId?: string;
	readonly cwd: string;
	readonly isolated?: boolean;
	readonly selectedTools?: readonly string[];
	readonly harnessMode?: HarnessMode;
}

export type ToolFactory = (session: ToolSession) => readonly ToolDefinition[];
export type RuntimeContextFactory = (session: ToolSession) => readonly string[];
export type PiExtensionFactory = (session: ToolSession) => ExtensionFactory | undefined;

export function pluginSession(descriptor: SessionDescriptor): ToolSession {
	return {
		sessionId: descriptor.sessionId,
		workspaceId: descriptor.workspaceId,
		parentSessionId: descriptor.parentSessionId,
		cwd: descriptor.cwd,
		isolated: !!descriptor.worktree,
		selectedTools: descriptor.tools?.slice(),
		harnessMode: descriptor.harnessMode,
	};
}

export interface BeforeToolCallResult {
	readonly block?: boolean;
	readonly reason?: string;
	readonly updatedArgs?: Record<string, unknown>;
}

export interface AfterToolCallResult {
	readonly appendText?: string;
}

export interface BeforeTurnResult {
	readonly activeTools?: readonly string[];
}

export interface PermissionRequestResult {
	readonly decision?: "allow" | "deny";
	readonly reason?: string;
}

export interface AgentLifecycleHooks {
	readonly beforePrompt?: (ctx: {
		readonly session: ToolSession;
		readonly text: string;
	}) => string | undefined | Promise<string | undefined>;
	readonly afterPrompt?: (ctx: { readonly session: ToolSession; readonly text: string }) => void | Promise<void>;
	readonly beforeTurn?: (ctx: {
		readonly session: ToolSession;
		readonly runId: string;
	}) => BeforeTurnResult | undefined | Promise<BeforeTurnResult | undefined>;
	readonly afterTurn?: (ctx: {
		readonly session: ToolSession;
		readonly runId: string;
		readonly aborted: boolean;
		readonly result?: string;
		readonly error?: string;
	}) => void | Promise<void>;
	readonly beforeToolCall?: (ctx: {
		readonly session: ToolSession;
		readonly toolName: string;
		readonly args: unknown;
	}) => BeforeToolCallResult | undefined | Promise<BeforeToolCallResult | undefined>;
	readonly afterToolCall?: (ctx: {
		readonly session: ToolSession;
		readonly toolName: string;
		readonly args?: unknown;
		readonly result?: unknown;
		readonly isError: boolean;
		// biome-ignore lint/suspicious/noConfusingVoidType: hook handlers may omit return value
	}) => AfterToolCallResult | void | Promise<AfterToolCallResult | void>;
	readonly afterToolCallSettled?: (ctx: {
		readonly session: ToolSession;
		readonly toolName: string;
		readonly args?: unknown;
		readonly result?: unknown;
		readonly isError: boolean;
		readonly appendedText?: string;
	}) => void | Promise<void>;
	readonly onCompaction?: (ctx: {
		readonly session: ToolSession;
		readonly instructions?: string;
	}) => string | undefined | Promise<string | undefined>;
	readonly onSessionCreate?: (ctx: { readonly session: ToolSession }) => void | Promise<void>;
	readonly onSessionDelete?: (ctx: { readonly sessionId: string }) => void | Promise<void>;
	readonly onSessionAbort?: (ctx: { readonly sessionId: string }) => void | Promise<void>;
	readonly onExecutionEvent?: (ctx: {
		readonly sessionId: string;
		readonly event: AgentSessionEvent;
	}) => void | Promise<void>;
	readonly systemPromptGuidelines?: (ctx: {
		readonly session: ToolSession;
		readonly modelId?: string;
	}) => readonly string[] | undefined;
	readonly onPermissionRequest?: (ctx: {
		readonly session: ToolSession;
		readonly toolName: string;
		readonly args: unknown;
	}) => PermissionRequestResult | undefined | Promise<PermissionRequestResult | undefined>;
}
