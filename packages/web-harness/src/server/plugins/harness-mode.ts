import type { AgentMessage } from "@hasilan-code/pi-agent-core";
import type { Api, Model } from "@hasilan-code/pi-ai";
import type { AgentSession, ExtensionFactory, SessionManager, ToolDefinition } from "@hasilan-code/pi-coding-agent";
import type { Goal } from "../../shared/goals.ts";
import { HARNESS_MODES, isValidHarnessModeId } from "../../shared/harness-mode.ts";
import type { HarnessModeDescriptor } from "../../shared/plugin-profile.ts";
import type { Swarm } from "../../shared/swarm.ts";
import type { SessionDescriptor } from "../session-registry.ts";
import type { CommandSandboxService } from "./core-services.ts";

const RESERVED_HARNESS_MODES = new Set<string>(HARNESS_MODES);

export interface HarnessModeSetupContext {
	readonly agentDir: string;
	readonly descriptor: SessionDescriptor;
	readonly manager: SessionManager;
	readonly model: Model<Api>;
	readonly runtimeGoal: () => Goal | undefined;
	readonly runtimeSwarm: () => Swarm | undefined;
	readonly getCommandSandbox?: () => CommandSandboxService | undefined;
}

export interface HarnessModeRuntimeContext extends HarnessModeSetupContext {
	readonly session: AgentSession;
	readonly getContextUsage: () => ReturnType<AgentSession["getContextUsage"]>;
}

export interface HarnessModeSessionHandle {
	readonly prepareRequest?: (
		messages: AgentMessage[],
		signal?: AbortSignal,
	) => Promise<AgentMessage[]> | AgentMessage[];
	readonly onDispose?: () => void | Promise<void>;
}

export type HarnessSystemPromptPolicy =
	| {
			/** Structured Pi prompt with explicit toggles for optional sections. */
			readonly kind: "structured";
			readonly preamble?: string | ((ctx: HarnessModeSetupContext) => string);
			readonly includeDefaultGuidelines?: boolean;
			readonly includeProjectContext?: boolean;
			readonly includeSkills?: boolean;
			readonly addendum?: string | ((ctx: HarnessModeSetupContext) => string | undefined);
	  }
	| {
			/** Exact full system prompt replacement with zero Pi scaffolding sections. */
			readonly kind: "exact";
			readonly build: (ctx: HarnessModeSetupContext) => string;
	  };

export function suppressesDefaultPromptGuidelines(policy: HarnessSystemPromptPolicy | undefined): boolean {
	if (!policy) return false;
	return policy.kind === "exact" || policy.includeDefaultGuidelines === false;
}

export interface HarnessModeRuntimeHooks {
	readonly promptPolicy?: HarnessSystemPromptPolicy;
	readonly suppressDefaultRuntimeContext?: boolean;
	readonly suppressStandardExtensions?: boolean;
	readonly disableAutoCompaction?: boolean;
	readonly inheritInChildSessions?: boolean;
	readonly allowedTools?: readonly string[];
	readonly lockActiveTools?: boolean;
	readonly customTools?: (ctx: HarnessModeSetupContext) => ToolDefinition[];
	readonly piExtensions?: (ctx: HarnessModeSetupContext) => ExtensionFactory[];
	readonly createSessionHook?: (
		ctx: HarnessModeRuntimeContext,
	) => Promise<HarnessModeSessionHandle> | HarnessModeSessionHandle;
}

export interface ServerHarnessModeContribution {
	readonly id: string;
	readonly label: string;
	readonly description: string;
	readonly order?: number;
	readonly runtime?: HarnessModeRuntimeHooks;
}

export interface HarnessModeRegistry {
	register(mode: ServerHarnessModeContribution): () => void;
	get(id: string): ServerHarnessModeContribution | undefined;
	list(): readonly ServerHarnessModeContribution[];
	descriptors(): HarnessModeDescriptor[];
}

export function createHarnessModeRegistry(): HarnessModeRegistry {
	const modes = new Map<string, ServerHarnessModeContribution>();

	function sortedModes(): ServerHarnessModeContribution[] {
		return [...modes.values()].sort((a, b) => {
			const orderDiff = (a.order ?? 100) - (b.order ?? 100);
			if (orderDiff !== 0) return orderDiff;
			return a.label.localeCompare(b.label, "ja");
		});
	}

	return {
		register(mode) {
			if (!isValidHarnessModeId(mode.id)) {
				throw new Error(`Invalid harness mode id "${mode.id}": must match ^[a-z][a-z0-9-]*$ (1-64 chars)`);
			}
			if (RESERVED_HARNESS_MODES.has(mode.id)) {
				throw new Error(`Harness mode id "${mode.id}" is reserved`);
			}
			if (modes.has(mode.id)) {
				throw new Error(`Harness mode "${mode.id}" is already registered`);
			}
			modes.set(mode.id, mode);
			return () => {
				if (modes.get(mode.id) === mode) {
					modes.delete(mode.id);
				}
			};
		},
		get(id) {
			return modes.get(id);
		},
		list() {
			return sortedModes();
		},
		descriptors() {
			return sortedModes().map((mode) => ({
				id: mode.id,
				label: mode.label,
				description: mode.description,
				...(mode.order !== undefined ? { order: mode.order } : {}),
			}));
		},
	};
}
