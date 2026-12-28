import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type { ImageContent } from "@hasilan-code/pi-ai";
import type { ExtensionFactory, ModelRuntime, SessionManager, ToolDefinition } from "@hasilan-code/pi-coding-agent";
import type { PromptAttachment } from "../../shared/attachments.ts";
import type { ExternalApprovalMode } from "../../shared/external-agents.ts";
import type { Goal } from "../../shared/goals.ts";
import type { Swarm } from "../../shared/swarm.ts";
import type {
	ExecutionAdapter,
	ModelSelection,
	RegistryPluginHooks,
	SessionDescriptor,
	SessionSnapshot,
} from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import type { ServerHarnessModeContribution } from "./harness-mode.ts";

export interface ExecutionRuntimeContext {
	readonly agentDir: string;
	readonly descriptor: SessionDescriptor;
	readonly manager: SessionManager;
	readonly surfaces: SurfaceManager;
	readonly modelRuntime?: ModelRuntime;
	readonly pluginHooks?: RegistryPluginHooks;
	readonly pluginOwnedTools?: readonly string[];
	readonly customTools?: (descriptor: SessionDescriptor) => ToolDefinition[];
	readonly piExtensions?: (descriptor: SessionDescriptor) => ExtensionFactory[];
	readonly getMinimalTools?: () => readonly string[];
	readonly getHarnessMode?: (id: string) => ServerHarnessModeContribution | undefined;
	readonly readAttachments?: (workspaceId: string, attachments: PromptAttachment[]) => Promise<ImageContent[]>;
	readonly getRuntimeSections: (descriptor: SessionDescriptor) => readonly string[];
	readonly runtimeGoal: (descriptor: Pick<SessionDescriptor, "goal">) => Goal | undefined;
	readonly runtimeSwarm: (descriptor: Pick<SessionDescriptor, "swarm">) => Swarm | undefined;
	readonly isWorkspaceManager: (sessionId: string) => boolean;
	readonly isWorkspaceSpecialist: (sessionId: string) => boolean;
	readonly getDelegatedTools: (sessionId: string) => string[] | undefined;
	readonly setDelegatedTools: (sessionId: string, tools: string[] | undefined) => void;
	readonly consumeResetStandardTools: (sessionId: string) => boolean;
	readonly flushMutations: () => Promise<void>;
	readonly persist: () => Promise<void>;
	readonly changed: (sessionId: string) => void;
}

export interface ExecutionRuntimePlugin {
	readonly id: string;
	readonly priority?: number;
	readonly supportsHarnessMode?: boolean;
	readonly supportsExternalMode?: boolean;
	readonly supportsServiceTier?: boolean;
	readonly isExternal?: boolean;
	matchesProvider(provider: string): boolean;
	createAdapter(ctx: ExecutionRuntimeContext): Promise<ExecutionAdapter>;
	assertReady?(selection: ModelSelection): Promise<void> | void;
	assertSelectable?(selection: ModelSelection): void;
	resolveModelSelection?(selection: ModelSelection): ModelSelection;
	getContextWindow?(selection: ModelSelection): number | undefined;
	getDefaultApprovalMode?(provider: string): ExternalApprovalMode | undefined;
	getDefaultExternalMode?(provider: string): string | undefined;
	getDefaultServiceTier?(selection: ModelSelection): string | undefined;
	getSupportedServiceTiers?(selection: ModelSelection): readonly { id: string }[] | undefined;
	getSupportedThinkingLevels?(
		selection: ModelSelection,
		adapter?: ExecutionAdapter,
	): readonly ThinkingLevel[] | undefined;
	getDefaultThinkingLevel?(selection: ModelSelection): ThinkingLevel | undefined;
	clampThinkingLevel?(selection: ModelSelection, level: ThinkingLevel): ThinkingLevel;
	projectSessionFields?(descriptor: SessionDescriptor, adapter?: ExecutionAdapter): Partial<SessionSnapshot>;
	estimatePendingContextTokens?(
		descriptor: SessionDescriptor,
		manager: SessionManager,
		getRuntimeSections: (descriptor: SessionDescriptor) => readonly string[],
	): number | undefined;
}

export interface ExecutionRuntimeRegistry {
	register(runtime: ExecutionRuntimePlugin): () => void;
	resolve(provider: string): ExecutionRuntimePlugin | undefined;
	list(): readonly ExecutionRuntimePlugin[];
}

export function createExecutionRuntimeRegistry(): ExecutionRuntimeRegistry {
	const runtimes: ExecutionRuntimePlugin[] = [];
	return {
		register(runtime) {
			runtimes.push(runtime);
			return () => {
				const index = runtimes.indexOf(runtime);
				if (index !== -1) runtimes.splice(index, 1);
			};
		},
		resolve(provider) {
			let best: ExecutionRuntimePlugin | undefined;
			let bestPriority = -Infinity;
			for (const runtime of runtimes) {
				if (!runtime.matchesProvider(provider)) continue;
				const priority = runtime.priority ?? 0;
				if (priority >= bestPriority) {
					best = runtime;
					bestPriority = priority;
				}
			}
			return best;
		},
		list() {
			return [...runtimes];
		},
	};
}
