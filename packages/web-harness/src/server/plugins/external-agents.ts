import type { PromptAttachment } from "../../shared/attachments.ts";
import {
	CODEX_APP_SERVER_PROVIDER,
	CODEX_BUILTIN_COMMANDS,
	isCodexAppServerProvider,
	parseAcpProviderId,
} from "../../shared/external-agents.ts";
import { AcpAgentAdapter } from "../external-agents/acp-adapter.ts";
import { registerExternalApprovalSurfaceHandler } from "../external-agents/approval-surface.ts";
import { CodexAppServerAdapter } from "../external-agents/codex-adapter.ts";
import { CodexAuthLoginManager } from "../external-agents/external-agent-auth.ts";
import { buildExternalContextHandoff } from "../external-agents/message-builder.ts";
import { AcpRegistryService } from "../external-agents/registry.ts";
import { ExternalAgentsService, ExternalAgentsValidationError } from "../external-agents/store.ts";
import { sendJson } from "../http-host.ts";
import { handleExternalAgentsRoute } from "../routes/external-agents.ts";
import { HarnessError } from "../session-registry.ts";
import { CORE_SERVICES, type SudoAskpassService } from "./core-services.ts";
import type { ExecutionRuntimeContext, ExecutionRuntimePlugin, ExecutionRuntimeRegistry } from "./execution-runtime.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const EXTERNAL_AGENTS_META = {
	label: "外部エージェント連携",
	description: "Codex や ACP 対応の外部AIエージェントを接続・管理します。",
	category: "tools",
} as const;

function makeThreadIdSaver(ctx: ExecutionRuntimeContext): (threadId: string) => void {
	const { descriptor } = ctx;
	return (threadId: string) => {
		if (descriptor.externalThreadId === threadId) return;
		descriptor.externalThreadId = threadId;
		void ctx.persist().catch((error: unknown) => {
			console.error(`[hCode] Failed to persist externalThreadId for session ${descriptor.sessionId}:`, error);
			setTimeout(() => {
				if (descriptor.externalThreadId === threadId) {
					void ctx.persist().catch((retryError: unknown) => {
						console.error(
							`[hCode] Retry failed to persist externalThreadId for session ${descriptor.sessionId}:`,
							retryError,
						);
					});
				}
			}, 1_000).unref();
		});
	};
}

function assertExternalReady(externalAgents: ExternalAgentsService, provider: string, modelId: string): void {
	try {
		externalAgents.assertReady(provider, modelId);
	} catch (error) {
		if (error instanceof ExternalAgentsValidationError) throw new HarnessError(error.message, 409);
		throw error;
	}
}

export function createCodexRuntimePlugin(
	externalAgents: ExternalAgentsService,
	getSudoAskpass?: () => SudoAskpassService | undefined,
): ExecutionRuntimePlugin {
	return {
		id: "codex-app-server",
		priority: 10,
		isExternal: true,
		supportsServiceTier: true,
		matchesProvider: (provider) => isCodexAppServerProvider(provider),
		resolveModelSelection: (selection) => ({
			provider: selection.provider,
			id: externalAgents.resolveCodexModelId(selection.id),
		}),
		assertSelectable: (selection) => assertExternalReady(externalAgents, selection.provider, selection.id),
		assertReady: (selection) => assertExternalReady(externalAgents, selection.provider, selection.id),
		getContextWindow: (selection) => externalAgents.getModelInfo(selection.provider, selection.id)?.contextWindow,
		getDefaultApprovalMode: (provider) => externalAgents.getDefaultApprovalMode(provider),
		getDefaultServiceTier: (selection) =>
			externalAgents.getModelInfo(selection.provider, selection.id)?.defaultServiceTier,
		getSupportedServiceTiers: (selection) =>
			externalAgents.getModelInfo(selection.provider, selection.id)?.serviceTiers,
		getSupportedThinkingLevels: (selection) =>
			externalAgents.getModelInfo(selection.provider, selection.id)?.thinkingLevels,
		getDefaultThinkingLevel: (selection) =>
			externalAgents.getModelInfo(selection.provider, selection.id)?.defaultThinkingLevel,
		projectSessionFields: (descriptor, adapter) => {
			const availableCommands = adapter?.getAvailableCommands?.() ?? [
				...CODEX_BUILTIN_COMMANDS,
				...(externalAgents.getConfig().codex.skills ?? []),
			];
			const adapterServiceTier = adapter?.getServiceTier?.();
			const serviceTier = adapterServiceTier !== undefined ? adapterServiceTier : descriptor.serviceTier;
			const externalSubagents = adapter?.getExternalSubagents?.();
			const externalPlanProposed = adapter?.hasProposedExternalPlan?.();
			return {
				...(serviceTier !== undefined ? { serviceTier } : {}),
				...(availableCommands ? { availableCommands: [...availableCommands] } : {}),
				...(externalSubagents && externalSubagents.length > 0
					? { externalSubagents: structuredClone([...externalSubagents]) }
					: {}),
				...(externalPlanProposed ? { externalPlanProposed: true } : {}),
			};
		},
		estimatePendingContextTokens: (descriptor, manager, getRuntimeSections) => {
			if (descriptor.externalThreadId) return undefined;
			const handoff = buildExternalContextHandoff(manager, {
				role: descriptor.role,
				systemPrompt: descriptor.systemPrompt,
				runtimeSections: getRuntimeSections(descriptor),
			});
			return handoff ? Math.ceil(handoff.length / 4) : 0;
		},
		async createAdapter(ctx) {
			const { descriptor } = ctx;
			if (!descriptor.model) throw new HarnessError("No model selected; choose a model in the composer");
			assertExternalReady(externalAgents, descriptor.model.provider, descriptor.model.id);
			const resolvedId = externalAgents.resolveCodexModelId(descriptor.model.id);
			if (resolvedId !== descriptor.model.id) {
				descriptor.model = { ...descriptor.model, id: resolvedId };
				void ctx.persist().catch(() => undefined);
			}
			const approvalMode =
				descriptor.approvalMode ?? externalAgents.getDefaultApprovalMode(descriptor.model.provider);
			descriptor.approvalMode = approvalMode;
			const modelInfo = externalAgents.getModelInfo(descriptor.model.provider, descriptor.model.id);
			const bindAttachments = ctx.readAttachments
				? (attachments: PromptAttachment[]) => ctx.readAttachments!(descriptor.workspaceId, attachments)
				: undefined;
			return new CodexAppServerAdapter({
				sessionId: descriptor.sessionId,
				cwd: descriptor.cwd,
				config: externalAgents.getConfig().codex,
				modelId: descriptor.model.id,
				contextWindow: modelInfo?.contextWindow,
				getModelWindow: (modelId) => externalAgents.getModelInfo(CODEX_APP_SERVER_PROVIDER, modelId)?.contextWindow,
				thinkingLevel: descriptor.thinkingLevel,
				serviceTier: descriptor.serviceTier,
				approvalMode,
				externalThreadId: descriptor.externalThreadId,
				role: descriptor.role,
				systemPrompt: descriptor.systemPrompt,
				manager: ctx.manager,
				surfaces: ctx.surfaces,
				readAttachments: bindAttachments,
				getRuntimeSections: () => ctx.getRuntimeSections(descriptor),
				onThreadId: makeThreadIdSaver(ctx),
				onModelResolved: (resolvedModelId) => {
					if (
						descriptor.model &&
						isCodexAppServerProvider(descriptor.model.provider) &&
						descriptor.model.id !== resolvedModelId
					) {
						descriptor.model = { ...descriptor.model, id: resolvedModelId };
						void ctx.persist().catch(() => undefined);
						ctx.changed(descriptor.sessionId);
					}
				},
				onModelsDiscovered: (models) => {
					void externalAgents.recordCodexModels(models).catch(() => undefined);
				},
				onSkillsDiscovered: (skills) => {
					void externalAgents.recordCodexModels([], { skills: [...skills] }).catch(() => undefined);
					ctx.changed(descriptor.sessionId);
				},
				onAccountEmailDiscovered: (accountEmail) => {
					void externalAgents.recordCodexModels([], { accountEmail }).catch(() => undefined);
				},
				onModelRerouted: (reroutedModelId) => {
					if (
						descriptor.model &&
						isCodexAppServerProvider(descriptor.model.provider) &&
						descriptor.model.id !== reroutedModelId
					) {
						descriptor.model = { ...descriptor.model, id: reroutedModelId };
						void ctx.persist().catch(() => undefined);
						ctx.changed(descriptor.sessionId);
					}
				},
				onUsageLimitsUpdated: (limits) => {
					externalAgents.recordCodexUsageLimits(limits);
				},
				onSubagentsUpdated: () => {
					ctx.changed(descriptor.sessionId);
				},
				getSudoAskpass,
			});
		},
	};
}

export function createAcpRuntimePlugin(
	externalAgents: ExternalAgentsService,
	getSudoAskpass?: () => SudoAskpassService | undefined,
): ExecutionRuntimePlugin {
	return {
		id: "acp",
		priority: 10,
		isExternal: true,
		supportsExternalMode: true,
		matchesProvider: (provider) => Boolean(parseAcpProviderId(provider)),
		resolveModelSelection: (selection) => {
			const acpId = parseAcpProviderId(selection.provider);
			return acpId
				? { provider: selection.provider, id: externalAgents.resolveAcpModelId(acpId, selection.id) }
				: selection;
		},
		assertSelectable: (selection) => assertExternalReady(externalAgents, selection.provider, selection.id),
		assertReady: (selection) => assertExternalReady(externalAgents, selection.provider, selection.id),
		getContextWindow: (selection) => externalAgents.getModelInfo(selection.provider, selection.id)?.contextWindow,
		getDefaultApprovalMode: (provider) => externalAgents.getDefaultApprovalMode(provider),
		getDefaultExternalMode: (provider) => {
			const acpId = parseAcpProviderId(provider);
			return acpId ? externalAgents.getAcpAgent(acpId)?.defaultModeId : undefined;
		},
		getSupportedThinkingLevels: (selection, adapter) => {
			const liveLevels = adapter?.getAvailableThinkingLevels?.();
			if (liveLevels && liveLevels.length > 0) return liveLevels;
			return externalAgents.getModelInfo(selection.provider, selection.id)?.thinkingLevels;
		},
		getDefaultThinkingLevel: (selection) =>
			externalAgents.getModelInfo(selection.provider, selection.id)?.defaultThinkingLevel,
		projectSessionFields: (descriptor, adapter) => {
			const acpId = descriptor.model ? parseAcpProviderId(descriptor.model.provider) : undefined;
			const acpConfig = acpId ? externalAgents.getAcpAgent(acpId) : undefined;
			const availableCommands = adapter?.getAvailableCommands?.() ?? acpConfig?.commands;
			const adapterModes = adapter?.getAvailableModes?.();
			const availableModes = adapterModes && adapterModes.length > 0 ? adapterModes : acpConfig?.modes;
			const adapterThinkingLevels = adapter?.getAvailableThinkingLevels?.();
			const availableThinkingLevels =
				adapterThinkingLevels && adapterThinkingLevels.length > 0 ? adapterThinkingLevels : undefined;
			const externalMode = adapter?.getExternalMode?.() ?? descriptor.externalMode ?? acpConfig?.defaultModeId;
			const adapterConfigOptions = adapter?.getConfigOptions?.();
			const externalConfigOptions =
				adapterConfigOptions && adapterConfigOptions.length > 0 ? adapterConfigOptions : acpConfig?.configOptions;
			const externalSubagents = adapter?.getExternalSubagents?.();
			return {
				...(externalMode ? { externalMode } : {}),
				...(availableCommands ? { availableCommands: [...availableCommands] } : {}),
				...(availableModes && availableModes.length > 0 ? { availableModes: [...availableModes] } : {}),
				...(availableThinkingLevels ? { availableThinkingLevels: [...availableThinkingLevels] } : {}),
				...(externalConfigOptions && externalConfigOptions.length > 0
					? { externalConfigOptions: structuredClone([...externalConfigOptions]) }
					: {}),
				...(externalSubagents && externalSubagents.length > 0
					? { externalSubagents: structuredClone([...externalSubagents]) }
					: {}),
			};
		},
		estimatePendingContextTokens: (descriptor, manager, getRuntimeSections) => {
			if (descriptor.externalThreadId) return undefined;
			const handoff = buildExternalContextHandoff(manager, {
				role: descriptor.role,
				systemPrompt: descriptor.systemPrompt,
				runtimeSections: getRuntimeSections(descriptor),
			});
			return handoff ? Math.ceil(handoff.length / 4) : 0;
		},
		async createAdapter(ctx) {
			const { descriptor } = ctx;
			if (!descriptor.model) throw new HarnessError("No model selected; choose a model in the composer");
			assertExternalReady(externalAgents, descriptor.model.provider, descriptor.model.id);
			const acpId = parseAcpProviderId(descriptor.model.provider);
			const resolvedId = acpId ? externalAgents.resolveAcpModelId(acpId, descriptor.model.id) : descriptor.model.id;
			if (resolvedId !== descriptor.model.id) {
				descriptor.model = { ...descriptor.model, id: resolvedId };
				void ctx.persist().catch(() => undefined);
			}
			const agent = acpId ? externalAgents.getAcpAgent(acpId) : undefined;
			if (!agent) throw new HarnessError("ACP エージェントが見つかりません。", 409);
			const approvalMode =
				descriptor.approvalMode ?? externalAgents.getDefaultApprovalMode(descriptor.model.provider);
			descriptor.approvalMode = approvalMode;
			const modelInfo = externalAgents.getModelInfo(descriptor.model.provider, descriptor.model.id);
			const bindAttachments = ctx.readAttachments
				? (attachments: PromptAttachment[]) => ctx.readAttachments!(descriptor.workspaceId, attachments)
				: undefined;
			return new AcpAgentAdapter({
				sessionId: descriptor.sessionId,
				cwd: descriptor.cwd,
				agentDir: ctx.agentDir,
				agent,
				modelId: descriptor.model.id,
				contextWindow: modelInfo?.contextWindow,
				thinkingLevel: descriptor.thinkingLevel,
				externalMode: descriptor.externalMode,
				approvalMode,
				externalThreadId: descriptor.externalThreadId,
				role: descriptor.role,
				systemPrompt: descriptor.systemPrompt,
				manager: ctx.manager,
				surfaces: ctx.surfaces,
				readAttachments: bindAttachments,
				getRuntimeSections: () => ctx.getRuntimeSections(descriptor),
				onThreadId: makeThreadIdSaver(ctx),
				onModelResolved: (resolvedModelId) => {
					if (
						descriptor.model &&
						parseAcpProviderId(descriptor.model.provider) === agent.id &&
						descriptor.model.id !== resolvedModelId
					) {
						descriptor.model = { ...descriptor.model, id: resolvedModelId };
						void ctx.persist().catch(() => undefined);
						ctx.changed(descriptor.sessionId);
					}
				},
				onThinkingLevelChanged: (level) => {
					if (descriptor.thinkingLevel !== level) {
						descriptor.thinkingLevel = level;
						void ctx.persist().catch(() => undefined);
						ctx.changed(descriptor.sessionId);
					}
				},
				onModeChanged: (modeId) => {
					if (descriptor.externalMode !== modeId) {
						descriptor.externalMode = modeId;
						void ctx.persist().catch(() => undefined);
					}
					ctx.changed(descriptor.sessionId);
				},
				onConfigOptionsUpdated: () => {
					ctx.changed(descriptor.sessionId);
				},
				onTitleUpdated: (title) => {
					const trimmed = title.trim().slice(0, 200);
					if (!descriptor.title && trimmed) {
						descriptor.title = trimmed;
						void ctx.persist().catch(() => undefined);
						ctx.changed(descriptor.sessionId);
					}
				},
				onDiscovery: (discovery) => {
					void externalAgents
						.recordAcpDiscovery(agent.id, { ...discovery, markProbed: true })
						.catch(() => undefined);
					ctx.changed(descriptor.sessionId);
				},
				onCommandsUpdated: () => {
					ctx.changed(descriptor.sessionId);
				},
				onSubagentsUpdated: () => {
					ctx.changed(descriptor.sessionId);
				},
				coordinator: externalAgents.coordinator,
				getSudoAskpass,
			});
		},
	};
}

export function registerExternalAgentRuntimes(
	runtimes: ExecutionRuntimeRegistry,
	externalAgents: ExternalAgentsService,
	getSudoAskpass?: () => SudoAskpassService | undefined,
): () => void {
	const disposeCodex = runtimes.register(createCodexRuntimePlugin(externalAgents, getSudoAskpass));
	const disposeAcp = runtimes.register(createAcpRuntimePlugin(externalAgents, getSudoAskpass));
	return () => {
		disposeCodex();
		disposeAcp();
	};
}

export function externalAgentsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: EXTERNAL_AGENTS_META,
		hotReloadable: true,
		async activate(ctx) {
			const cwd = ctx.getService(CORE_SERVICES.cwd) ?? process.cwd();
			const externalAgents = await ExternalAgentsService.open(ctx.agentDir);
			const acpRegistry = new AcpRegistryService({ agentDir: ctx.agentDir, store: externalAgents });
			const codexAuthManager = new CodexAuthLoginManager({
				onAuthenticated: (accountEmail) => {
					if (accountEmail) {
						void externalAgents.recordCodexModels([], { accountEmail }).catch(() => undefined);
					}
					ctx.getService(CORE_SERVICES.registry)?.resetIdleExternalAdapters(CODEX_APP_SERVER_PROVIDER);
					void externalAgents.refreshCodexModels(cwd, { force: true, timeoutMs: 8_000 }).catch(() => undefined);
				},
			});
			ctx.scope.onDispose(() => codexAuthManager.dispose());
			ctx.provideService(CORE_SERVICES.externalAgents, externalAgents);
			ctx.provideService(CORE_SERVICES.acpRegistry, acpRegistry);

			ctx.onServiceAvailable(CORE_SERVICES.executionRuntimes, (runtimes) =>
				registerExternalAgentRuntimes(runtimes, externalAgents, () => ctx.getService(CORE_SERVICES.sudoAskpass)),
			);
			ctx.onServiceAvailable(CORE_SERVICES.surfaces, (surfaces) => registerExternalApprovalSurfaceHandler(surfaces));

			ctx.onServiceAvailable(CORE_SERVICES.modelCatalog, (catalog) =>
				catalog.registerContributor({
					getEntries: () => externalAgents.toCatalogEntries(),
					hasPendingDiscovery: (maxAgeMs) =>
						(externalAgents.getConfig().codex.enabled && externalAgents.getConfig().codex.models.length === 0) ||
						externalAgents.hasAcpPendingDiscovery(maxAgeMs),
					refreshIfStale: async (maxAgeMs) => {
						const codexMissing =
							externalAgents.getConfig().codex.enabled && externalAgents.getConfig().codex.models.length === 0;
						await Promise.all([
							externalAgents
								.refreshCodexModels(cwd, {
									minIntervalMs: maxAgeMs,
									timeoutMs: codexMissing ? 8_000 : 5_000,
								})
								.catch(() => undefined),
							externalAgents
								.refreshAcpAgents(cwd, {
									minIntervalMs: maxAgeMs,
									timeoutMs: 12_000,
								})
								.catch(() => undefined),
						]);
					},
				}),
			);

			// Refresh external models lazily only when this plugin is active.
			void externalAgents
				.refreshCodexModels(cwd, { minIntervalMs: 60_000, timeoutMs: 8_000 })
				.catch(() => undefined);
			void externalAgents.refreshAcpAgents(cwd, { minIntervalMs: 60_000, timeoutMs: 12_000 }).catch(() => undefined);

			ctx.registerApi(async (request, response, url, parts) => {
				if (parts[1] !== "external-agents") return false;
				return await handleExternalAgentsRoute({
					request,
					response,
					url,
					method: request.method,
					parts,
					cwd,
					externalAgents,
					acpRegistry,
					codexAuthManager,
					modelCatalog: ctx.requireService(CORE_SERVICES.modelCatalog),
					registry: ctx.requireService(CORE_SERVICES.registry),
					reply: (data, status = 200) => {
						sendJson(response, status, data);
						return true;
					},
				});
			});
		},
	});
}
