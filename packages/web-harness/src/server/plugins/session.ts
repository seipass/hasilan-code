import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import type { HarnessMode } from "../../shared/harness-mode.ts";
import type { SessionDescriptor } from "../session-registry.ts";

export interface ToolSession {
	readonly sessionId: string;
	readonly workspaceId: string;
	readonly cwd: string;
	readonly isolated?: boolean;
	readonly selectedTools?: readonly string[];
	readonly harnessMode?: HarnessMode;
}

export type ToolFactory = (session: ToolSession) => readonly ToolDefinition[];
export type RuntimeContextFactory = (session: ToolSession) => readonly string[];

export function pluginSession(descriptor: SessionDescriptor): ToolSession {
	return {
		sessionId: descriptor.sessionId,
		workspaceId: descriptor.workspaceId,
		cwd: descriptor.cwd,
		isolated: !!descriptor.worktree,
		selectedTools: descriptor.tools?.slice(),
		harnessMode: descriptor.harnessMode,
	};
}

export interface BeforeToolCallResult {
	readonly block?: boolean;
	readonly reason?: string;
}

export interface AgentLifecycleHooks {
	readonly beforePrompt?: (ctx: {
		readonly session: ToolSession;
		readonly text: string;
	}) => string | undefined | Promise<string | undefined>;
	readonly afterPrompt?: (ctx: { readonly session: ToolSession; readonly text: string }) => void | Promise<void>;
	readonly beforeToolCall?: (ctx: {
		readonly session: ToolSession;
		readonly toolName: string;
		readonly args: unknown;
	}) => BeforeToolCallResult | undefined | Promise<BeforeToolCallResult | undefined>;
	readonly afterToolCall?: (ctx: {
		readonly session: ToolSession;
		readonly toolName: string;
		readonly isError: boolean;
	}) => void | Promise<void>;
	readonly onCompaction?: (ctx: {
		readonly session: ToolSession;
		readonly instructions?: string;
	}) => string | undefined | Promise<string | undefined>;
}
