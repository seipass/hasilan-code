import type { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import type { AgentWorktrees } from "../agent-worktrees.ts";
import type { ArtifactStore } from "../artifacts.ts";
import type { EventHub } from "../events.ts";
import type { AcpRegistryService } from "../external-agents/registry.ts";
import type { ExternalAgentsService } from "../external-agents/store.ts";
import type { ModelCatalogService } from "../model-catalog.ts";
import type { PrLifecycleManager } from "../pr-lifecycle.ts";
import type { SessionRegistry } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import type { TeamManager } from "../team-manager.ts";
import type { ComputerManager } from "../tools/computer/index.ts";
import type { UiPreferencesStore } from "../ui-preferences.ts";
import type { UpdateChecker } from "../updates.ts";
import type { WorkspaceFiles } from "../workspace-files.ts";
import type { PluginConfigStore } from "./config-store.ts";
import type { ExecutionRuntimeRegistry } from "./execution-runtime.ts";
import { createServiceKey } from "./kernel.ts";

export interface EnvironmentStatusItem {
	readonly ready: boolean;
	readonly error?: string;
	readonly setup?: readonly string[];
}

export interface EnvironmentStatusRegistry {
	register(id: string, provider: () => Promise<EnvironmentStatusItem>): () => void;
	collect(): Promise<Record<string, EnvironmentStatusItem>>;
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
	surfaces: createServiceKey<SurfaceManager>("core:surfaces"),
	registry: createServiceKey<SessionRegistry>("core:registry"),
	teams: createServiceKey<TeamManager>("core:teams"),
	events: createServiceKey<EventHub>("core:events"),
	uiPreferences: createServiceKey<UiPreferencesStore>("core:ui-preferences"),
	prLifecycle: createServiceKey<PrLifecycleManager>("core:pr-lifecycle"),
	environmentStatus: createServiceKey<EnvironmentStatusRegistry>("core:environment-status"),
	externalAgents: createServiceKey<ExternalAgentsService>("plugin:external-agents:store"),
	acpRegistry: createServiceKey<AcpRegistryService>("plugin:external-agents:acp-registry"),
	updateChecker: createServiceKey<UpdateChecker>("plugin:updates:checker"),
	computerManager: createServiceKey<ComputerManager>("plugin:computer-tools:manager"),
} as const;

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
