import type { IncomingMessage, ServerResponse } from "node:http";
import type { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import type { CompactionSummaryResponse } from "../../shared/context-window.ts";
import type { PluginProfile } from "../../shared/plugin-profile.ts";
import type { AgentWorktrees } from "../agent-worktrees.ts";
import type { ArtifactStore } from "../artifacts.ts";
import type { AuthLoginManager } from "../auth-login.ts";
import type { CustomProviders } from "../custom-providers.ts";
import type { DeviceTokenScope, DeviceTokenStore } from "../device-tokens.ts";
import type { EventHub } from "../events.ts";
import type { AcpRegistryService } from "../external-agents/registry.ts";
import type { ExternalAgentsService } from "../external-agents/store.ts";
import type { LspManager } from "../lsp/manager.ts";
import type { ModelCatalogService } from "../model-catalog.ts";
import type { PrLifecycleManager } from "../pr-lifecycle.ts";
import type { SessionRegistry } from "../session-registry.ts";
import type { SplitDecision } from "../session-splitter.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import type { TeamManager } from "../team-manager.ts";
import type { TerminalManager } from "../terminal-manager.ts";
import type { ComputerManager } from "../tools/computer/index.ts";
import type { UiPreferencesStore } from "../ui-preferences.ts";
import type { UpdateChecker } from "../updates.ts";
import type { WorkspaceFiles } from "../workspace-files.ts";
import type { PluginConfigStore } from "./config-store.ts";
import type { ExecutionRuntimeRegistry } from "./execution-runtime.ts";
import type { GoalEngine } from "./goal-engine.ts";
import type { HarnessModeRegistry } from "./harness-mode.ts";
import type { HyakkiEngine } from "./hyakki-engine.ts";
import { createServiceKey } from "./kernel.ts";
import type { ToolSession } from "./session.ts";

export interface CompactionStrategy {
	compact(sessionId: string, customInstructions?: string): Promise<CompactionSummaryResponse>;
}

export interface SplitClassifierService {
	checkSteerSplit(
		sessionId: string,
		incomingText: string,
	): Promise<{ surfaceId: string; decision: SplitDecision } | undefined>;
}

export interface EnvironmentStatusItem {
	readonly ready: boolean;
	readonly error?: string;
	readonly setup?: readonly string[];
}

export interface EnvironmentStatusRegistry {
	register(id: string, provider: () => Promise<EnvironmentStatusItem>): () => void;
	collect(): Promise<Record<string, EnvironmentStatusItem>>;
}

export interface AstBlockResolver {
	resolveBlock(path: string, lines: readonly string[], startLine: number): { start: number; end: number } | undefined;
}

export type CommandSandboxMode = "off" | "workspace-write" | "read-only";

export interface CommandSandboxService {
	getMode(): CommandSandboxMode;
	wrapCommand(command: string, options: { cwd: string; mode?: Exclude<CommandSandboxMode, "off"> }): Promise<string>;
}

export type SessionRunOrigin = "gui" | "mcp";

export interface SudoAskpassService {
	prepareSessionEnv(
		sessionId: string,
		cwd: string,
		baseEnv?: NodeJS.ProcessEnv,
	): Promise<Record<string, string> | undefined>;
	setSessionOrigin(sessionId: string, origin: SessionRunOrigin): void;
	getSessionOrigin(sessionId: string): SessionRunOrigin;
	clearCachedPassword(sessionId: string): void;
}

export interface PublicHttpHandler {
	handleRequest(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		getAuthenticatedScope: () => DeviceTokenScope | undefined,
	): boolean | Promise<boolean>;
	getUnauthorizedChallenge?(request: IncomingMessage, url: URL): string | undefined;
}

export interface PublicHttpRegistry {
	register(id: string, handler: PublicHttpHandler): () => void;
	handleRequest(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		getAuthenticatedScope: () => DeviceTokenScope | undefined,
	): Promise<boolean>;
	getUnauthorizedChallenge(request: IncomingMessage, url: URL): string | undefined;
}

export interface HostRuntimeService {
	getOrigin(): string | undefined;
	getLanOrigins(): readonly string[];
	getLaunchUrl(): string | undefined;
	getDeviceTokens(): DeviceTokenStore | undefined;
	getRequestScope(request: IncomingMessage): DeviceTokenScope | undefined;
	getPluginProfile(): PluginProfile;
	onPluginProfileChanged(listener: () => void): () => void;
}

export const CORE_SERVICES = {
	cwd: createServiceKey<string>("core:cwd"),
	agentDir: createServiceKey<string>("core:agent-dir"),
	artifacts: createServiceKey<ArtifactStore>("core:artifacts"),
	files: createServiceKey<WorkspaceFiles>("core:files"),
	isolatedFiles: createServiceKey<WorkspaceFiles>("core:isolated-files"),
	agentWorktrees: createServiceKey<AgentWorktrees>("core:agent-worktrees"),
	modelRuntime: createServiceKey<ModelRuntime>("core:model-runtime"),
	modelCatalog: createServiceKey<ModelCatalogService>("core:model-catalog"),
	configStore: createServiceKey<PluginConfigStore>("core:config-store"),
	executionRuntimes: createServiceKey<ExecutionRuntimeRegistry>("core:execution-runtimes"),
	harnessModes: createServiceKey<HarnessModeRegistry>("core:harness-modes"),
	surfaces: createServiceKey<SurfaceManager>("core:surfaces"),
	registry: createServiceKey<SessionRegistry>("core:registry"),
	teams: createServiceKey<TeamManager>("core:teams"),
	events: createServiceKey<EventHub>("core:events"),
	uiPreferences: createServiceKey<UiPreferencesStore>("core:ui-preferences"),
	getDeviceId: createServiceKey<() => string>("core:device-id"),
	runOnCompaction:
		createServiceKey<(session: ToolSession, instructions?: string) => Promise<string | undefined>>(
			"core:run-on-compaction",
		),
	prLifecycle: createServiceKey<PrLifecycleManager>("plugin:pr-lifecycle:manager"),
	compactionStrategy: createServiceKey<CompactionStrategy>("plugin:compaction:strategy"),
	splitClassifier: createServiceKey<SplitClassifierService>("plugin:session-split:classifier"),
	authLogin: createServiceKey<AuthLoginManager>("plugin:auth-providers:login"),
	customProviders: createServiceKey<CustomProviders>("plugin:auth-providers:custom"),
	customProvidersReady: createServiceKey<Promise<void>>("plugin:auth-providers:ready"),
	environmentStatus: createServiceKey<EnvironmentStatusRegistry>("core:environment-status"),
	externalAgents: createServiceKey<ExternalAgentsService>("plugin:external-agents:store"),
	acpRegistry: createServiceKey<AcpRegistryService>("plugin:external-agents:acp-registry"),
	updateChecker: createServiceKey<UpdateChecker>("plugin:updates:checker"),
	computerManager: createServiceKey<ComputerManager>("plugin:computer-tools:manager"),
	goalEngine: createServiceKey<GoalEngine>("plugin:goal:engine"),
	hyakkiEngine: createServiceKey<HyakkiEngine>("plugin:hyakki:engine"),
	lspManager: createServiceKey<LspManager>("plugin:lsp:manager"),
	astBlockResolver: createServiceKey<AstBlockResolver>("plugin:ast-tools:block-resolver"),
	commandSandbox: createServiceKey<CommandSandboxService>("plugin:sandbox:command"),
	sudoAskpass: createServiceKey<SudoAskpassService>("plugin:sudo-askpass:service"),
	terminals: createServiceKey<TerminalManager>("plugin:terminal:manager"),
	hostRuntime: createServiceKey<HostRuntimeService>("core:host-runtime"),
	publicHttp: createServiceKey<PublicHttpRegistry>("core:public-http"),
} as const;

export function createPublicHttpRegistry(): PublicHttpRegistry {
	const handlers = new Map<string, PublicHttpHandler>();
	return {
		register(id, handler) {
			handlers.set(id, handler);
			return () => {
				if (handlers.get(id) === handler) handlers.delete(id);
			};
		},
		async handleRequest(request, response, url, getAuthenticatedScope) {
			for (const handler of [...handlers.values()]) {
				if (await handler.handleRequest(request, response, url, getAuthenticatedScope)) {
					return true;
				}
			}
			return false;
		},
		getUnauthorizedChallenge(request, url) {
			for (const handler of [...handlers.values()]) {
				const challenge = handler.getUnauthorizedChallenge?.(request, url);
				if (challenge) return challenge;
			}
			return undefined;
		},
	};
}

export function createEnvironmentStatusRegistry(): EnvironmentStatusRegistry {
	const providers = new Map<string, () => Promise<EnvironmentStatusItem>>();
	return {
		register(id, provider) {
			providers.set(id, provider);
			return () => {
				if (providers.get(id) === provider) providers.delete(id);
			};
		},
		async collect() {
			const entries = await Promise.all(
				[...providers.entries()].map(async ([id, provider]) => {
					try {
						return [id, await provider()] as const;
					} catch (error) {
						return [id, { ready: false, error: error instanceof Error ? error.message : String(error) }] as const;
					}
				}),
			);
			return Object.fromEntries(entries);
		},
	};
}
