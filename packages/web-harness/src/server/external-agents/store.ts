import { readFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import {
	ACP_AGENT_ID_PATTERN,
	type AcpAgentConfig,
	type AcpAuthMethod,
	type AcpConfigOption,
	type AcpInstallMethod,
	type AcpModeOption,
	type AcpRemoteSessionSummary,
	acpProviderId,
	CODEX_APP_SERVER_PROVIDER,
	CODEX_BUILTIN_COMMANDS,
	type CodexAppServerConfig,
	type CodexRemoteThreadSummary,
	defaultExternalAgentsConfig,
	EXTERNAL_DEFAULT_MODEL_ID,
	type ExternalAgentHealthSummary,
	type ExternalAgentsConfig,
	type ExternalApprovalMode,
	type ExternalCompatibilityInfo,
	type ExternalModelConfig,
	type ExternalProbeResult,
	type ExternalRuntimeKind,
	type ExternalServiceTier,
	type ExternalSlashCommand,
	isCodexAppServerProvider,
	isPlaceholderExternalModelId,
	parseAcpProviderId,
} from "../../shared/external-agents.ts";
import { asRecord, stringArraysEqual, stringRecordsEqual } from "../../shared/object-utils.ts";
import { AcpRuntimeCoordinator } from "./acp-coordinator.ts";
import { buildAcpClientCapabilities, isAntigravityAgent } from "./antigravity-acp.ts";
import { buildCodexAppServerArgs } from "./codex-compat.ts";
import {
	buildCodexProcessEnv,
	listCodexModelsFromTransport,
	listCodexSkillsFromTransport,
	listCodexThreadsFromTransport,
	mapCodexEffortToThinkingLevel,
	mapCodexServerModel,
	mapThinkingLevelToCodexEffort,
	readCodexAccountEmailFromTransport,
	readCodexLocalModelsCache,
	readCodexRateLimitsFromTransport,
	resolveDefaultCodexHome,
} from "./codex-discovery.ts";
import type { NormalizedCodexUsageLimits } from "./codex-usage-limits.ts";
import {
	normalizeAuthMethods,
	normalizeCommandList,
	normalizeCompatibility,
	normalizeConfigOptions,
	normalizeEnv,
	normalizeModeList,
	normalizeModelList,
	normalizeSandbox,
	normalizeStoredConfig,
	normalizeStringArray,
	stripLegacyCodexPlaceholder,
	VALID_THINKING_LEVELS,
	writeAtomicJson,
} from "./config-normalizer.ts";
import { JsonRpcResponseError, JsonRpcStdioTransport, spawnExternalCommand } from "./jsonrpc-stdio.ts";
import { type LearnedModelBindingInput, LearnedModelOptionsCache } from "./learned-model-options.ts";
import { parseAcpAuthMethods, parseAcpAvailableCommands, parseAcpSessionDiscovery } from "./message-builder.ts";
import { assessProviderCompatibility, type ProviderCompatibilityAssessment } from "./provider-compatibility.ts";
import { ProviderStatusCacheStore } from "./status-cache.ts";

export {
	listCodexModelsFromTransport,
	listCodexSkillsFromTransport,
	mapCodexEffortToThinkingLevel,
	mapCodexServerModel,
	mapThinkingLevelToCodexEffort,
	readCodexAccountEmailFromTransport,
};

const DEFAULT_ACP_THOUGHT_LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high"];

function toCompatibilityInfo(assessment: ProviderCompatibilityAssessment): ExternalCompatibilityInfo {
	return {
		status: assessment.status,
		...(assessment.parsedVersion ? { parsedVersion: assessment.parsedVersion } : {}),
		...(assessment.recommendedVersion ? { recommendedVersion: assessment.recommendedVersion } : {}),
		...(assessment.advisory ? { advisory: assessment.advisory } : {}),
	};
}

function bindingForAcpAgent(
	agent: Pick<AcpAgentConfig, "id" | "command" | "args" | "installSource" | "installMethod">,
): LearnedModelBindingInput {
	return {
		source: agent.installSource ?? "custom",
		agentId: agent.id,
		commandPath: agent.command,
		commandArgs: agent.args,
		...(agent.installMethod ? { distribution: agent.installMethod } : {}),
	};
}

function resolveAcpModelThinkingLevels(
	agent: Pick<AcpAgentConfig, "thoughtConfigId">,
	model: Pick<ExternalModelConfig, "thinkingLevels">,
	learned?: readonly string[],
): ThinkingLevel[] {
	if (model.thinkingLevels && model.thinkingLevels.length > 0) return [...model.thinkingLevels];
	if (learned && learned.length > 0) {
		const valid = learned.filter((lvl): lvl is ThinkingLevel => VALID_THINKING_LEVELS.includes(lvl as ThinkingLevel));
		if (valid.length > 0) return valid;
	}
	return agent.thoughtConfigId ? [...DEFAULT_ACP_THOUGHT_LEVELS] : ["off"];
}

export class ExternalAgentsValidationError extends Error {
	readonly statusCode = 400;
	constructor(message: string) {
		super(message);
		this.name = "ExternalAgentsValidationError";
	}
}

export class ExternalAgentsService {
	private readonly filePath: string;
	private readonly codexHome?: string;
	private config: ExternalAgentsConfig;
	private queue: Promise<void> = Promise.resolve();
	private codexRefreshPromise?: Promise<ExternalModelConfig[] | undefined>;
	private lastCodexRefreshAttemptMs = 0;
	private readonly acpRefreshPromises = new Map<string, Promise<ExternalProbeResult | undefined>>();
	private readonly lastAcpRefreshAttemptById = new Map<string, number>();
	private readonly loadError?: string;
	private latestCodexUsageLimits?: NormalizedCodexUsageLimits;
	readonly coordinator = new AcpRuntimeCoordinator();
	readonly learnedModelOptions: LearnedModelOptionsCache;
	readonly statusCache: ProviderStatusCacheStore;

	private constructor(
		filePath: string,
		agentDir: string,
		config: ExternalAgentsConfig,
		codexHome?: string,
		loadError?: string,
	) {
		this.filePath = filePath;
		this.config = config;
		this.codexHome = codexHome;
		this.loadError = loadError;
		this.learnedModelOptions = new LearnedModelOptionsCache(agentDir);
		this.statusCache = new ProviderStatusCacheStore(agentDir);
	}

	assessCompatibility(providerId: string, rawVersion: string | undefined): ProviderCompatibilityAssessment {
		return assessProviderCompatibility(providerId, rawVersion);
	}

	recordCodexUsageLimits(limits: NormalizedCodexUsageLimits): void {
		this.latestCodexUsageLimits = limits;
	}

	getLatestCodexUsageLimits(): NormalizedCodexUsageLimits | undefined {
		return this.latestCodexUsageLimits;
	}

	async clearCodexAccountEmail(): Promise<void> {
		this.latestCodexUsageLimits = undefined;
		await this.enqueue(async () => {
			if (!this.config.codex.accountEmail) return;
			const nextCodex: CodexAppServerConfig = { ...this.config.codex };
			delete nextCodex.accountEmail;
			const nextConfig: ExternalAgentsConfig = { ...this.config, codex: nextCodex };
			await writeAtomicJson(this.filePath, nextConfig);
			this.config = nextConfig;
		});
	}

	getLoadError(): string | undefined {
		return this.loadError;
	}

	static async open(agentDir: string, options?: { codexHome?: string }): Promise<ExternalAgentsService> {
		const filePath = join(agentDir, "web-harness", "external-agents.json");
		const codexHome = resolveDefaultCodexHome(options?.codexHome);
		let config: ExternalAgentsConfig;
		let dirty = false;
		let loadError: string | undefined;
		try {
			const text = await readFile(filePath, "utf8");
			const parsed: unknown = JSON.parse(text);
			config = normalizeStoredConfig(parsed);
			const rawCodexModels = asRecord(asRecord(parsed)?.codex)?.models;
			if (
				Array.isArray(rawCodexModels) &&
				rawCodexModels.some((entry) => asRecord(entry)?.id === EXTERNAL_DEFAULT_MODEL_ID)
			) {
				dirty = true;
			}
		} catch (error) {
			if (
				typeof error === "object" &&
				error !== null &&
				"code" in error &&
				(error as { code?: string }).code === "ENOENT"
			) {
				config = defaultExternalAgentsConfig();
			} else {
				const reason = error instanceof Error ? error.message : String(error);
				loadError = `外部エージェント設定ファイル (${filePath}) の読み込みに失敗しました: ${reason}`;
				console.error(`[hCode] ${loadError}`);
				config = defaultExternalAgentsConfig();
			}
		}
		const service = new ExternalAgentsService(filePath, agentDir, config, codexHome, loadError);
		await service.learnedModelOptions.load();
		if (!loadError) {
			await service.applyLocalCodexCache({ forcePopulate: Boolean(options?.codexHome), persistIfChanged: dirty });
		}
		return service;
	}

	private async readLocalCacheForCommand(
		command = this.config.codex.command,
		codexHomeOverride = this.config.codex.codexHome,
	) {
		const effectiveHome = codexHomeOverride?.trim() || this.codexHome;
		if (!effectiveHome) return undefined;
		// Avoid leaking host ~/.codex models when tests or users configure a non-codex custom wrapper binary.
		const cmdBase = command
			.trim()
			.split(/[\\/]/)
			.pop()
			?.toLowerCase()
			.replace(/\.(?:exe|cmd|bat)$/, "");
		if (cmdBase !== "codex" && !codexHomeOverride?.trim() && effectiveHome === resolveDefaultCodexHome())
			return undefined;
		return readCodexLocalModelsCache(effectiveHome);
	}

	private async applyLocalCodexCache(options?: {
		forcePopulate?: boolean;
		persistIfChanged?: boolean;
	}): Promise<boolean> {
		const cache = await this.readLocalCacheForCommand();
		let changed = Boolean(options?.persistIfChanged);
		let nextModels = this.config.codex.models;
		if (cache) {
			if (
				nextModels.length === 0 &&
				(this.config.codex.enabled || options?.forcePopulate) &&
				cache.models.length > 0
			) {
				nextModels = cache.models;
				changed = true;
			} else if (nextModels.length > 0 && cache.contextWindowById.size > 0) {
				nextModels = nextModels.map((entry, idx) => {
					const cachedWindow = cache.contextWindowById.get(entry.id);
					const nextWindow =
						cachedWindow && (entry.contextWindow === undefined || entry.contextWindow === 200_000)
							? cachedWindow
							: entry.contextWindow;
					const cachedModel = cache.models.find((m) => m.id === entry.id);
					const nextDefault = entry.isDefault ?? (cachedModel?.isDefault && idx === 0 ? true : undefined);
					if (nextWindow !== entry.contextWindow || nextDefault !== entry.isDefault) {
						changed = true;
						return {
							...entry,
							...(nextWindow ? { contextWindow: nextWindow } : {}),
							...(nextDefault !== undefined ? { isDefault: nextDefault } : {}),
						};
					}
					return entry;
				});
			}
		}
		if (changed) {
			this.config = { ...this.config, codex: { ...this.config.codex, models: nextModels } };
			if (this.config.codex.enabled || options?.persistIfChanged) {
				await writeAtomicJson(this.filePath, this.config).catch(() => undefined);
			}
		}
		return changed;
	}

	getConfig(): ExternalAgentsConfig {
		return structuredClone(this.config);
	}

	private enqueue<T>(op: () => Promise<T>): Promise<T> {
		const guarded = async () => {
			if (this.loadError) {
				throw new ExternalAgentsValidationError(
					`${this.loadError} ファイルを修復または退避してから再起動してください。`,
				);
			}
			return op();
		};
		const next = this.queue.then(guarded);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	resolveDefaultCodexModel(): ExternalModelConfig | undefined {
		return this.config.codex.models.find((entry) => entry.isDefault) ?? this.config.codex.models[0];
	}

	resolveCodexModelId(modelId: string): string {
		if (isPlaceholderExternalModelId(modelId)) {
			return this.resolveDefaultCodexModel()?.id ?? EXTERNAL_DEFAULT_MODEL_ID;
		}
		return modelId;
	}

	async updateCodex(
		patch: {
			enabled?: boolean;
			command?: string;
			args?: string[];
			codexHome?: string;
			env?: Record<string, string>;
			sandbox?: CodexAppServerConfig["sandbox"];
			defaultApprovalMode?: ExternalApprovalMode;
			models?: ExternalModelConfig[];
		},
		options?: { cwd?: string },
	): Promise<ExternalAgentsConfig> {
		let shouldAutoDiscover = false;
		await this.enqueue(async () => {
			const current = this.config.codex;
			const command = patch.command !== undefined ? patch.command.trim() : current.command;
			if (!command) throw new ExternalAgentsValidationError("Codex コマンドを入力してください。");
			const nextArgs = patch.args !== undefined ? normalizeStringArray(patch.args) : [...current.args];
			const nextCodexHome = patch.codexHome !== undefined ? patch.codexHome.trim() || undefined : current.codexHome;
			const nextEnv = patch.env !== undefined ? normalizeEnv(patch.env) : current.env;
			const nextEnabled = patch.enabled ?? current.enabled;
			const commandChanged =
				command !== current.command ||
				!stringArraysEqual(nextArgs, current.args) ||
				nextCodexHome !== current.codexHome ||
				!stringRecordsEqual(nextEnv, current.env);
			const nextModels =
				patch.models !== undefined
					? stripLegacyCodexPlaceholder(normalizeModelList(patch.models, []))
					: commandChanged
						? []
						: current.models;
			shouldAutoDiscover =
				nextEnabled &&
				patch.models === undefined &&
				(!current.enabled || commandChanged || nextModels.length === 0);
			const nextCodex: CodexAppServerConfig = {
				enabled: nextEnabled,
				command,
				args: nextArgs,
				...(nextCodexHome ? { codexHome: nextCodexHome } : {}),
				...(nextEnv ? { env: nextEnv } : {}),
				sandbox: patch.sandbox !== undefined ? normalizeSandbox(patch.sandbox) : current.sandbox,
				defaultApprovalMode: patch.defaultApprovalMode ?? current.defaultApprovalMode,
				models: nextModels,
				...(!commandChanged && current.skills !== undefined ? { skills: current.skills } : {}),
				...(!commandChanged && current.accountEmail ? { accountEmail: current.accountEmail } : {}),
				...(!commandChanged && current.version ? { version: current.version } : {}),
				...(!commandChanged && current.compatibility ? { compatibility: current.compatibility } : {}),
				...(current.lastProbedAt && !commandChanged ? { lastProbedAt: current.lastProbedAt } : {}),
			};
			const nextConfig: ExternalAgentsConfig = { ...this.config, codex: nextCodex };
			await writeAtomicJson(this.filePath, nextConfig);
			this.config = nextConfig;
			if (commandChanged) this.latestCodexUsageLimits = undefined;
		});
		if (shouldAutoDiscover) {
			await this.refreshCodexModels(options?.cwd ?? process.cwd(), { force: true, timeoutMs: 8_000 }).catch(
				() => undefined,
			);
		}
		return this.getConfig();
	}

	async upsertAcpAgent(input: {
		id: string;
		name: string;
		enabled: boolean;
		command: string;
		args: string[];
		env?: Record<string, string>;
		defaultApprovalMode: ExternalApprovalMode;
		models?: ExternalModelConfig[];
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
	}): Promise<ExternalAgentsConfig> {
		return this.enqueue(async () => {
			const id = input.id.trim();
			const name = input.name.trim();
			const command = input.command.trim();
			if (!ACP_AGENT_ID_PATTERN.test(id)) {
				throw new ExternalAgentsValidationError(
					"ACP エージェント ID は英小文字・数字・ハイフンで入力してください。",
				);
			}
			if (!name) throw new ExternalAgentsValidationError("表示名を入力してください。");
			if (!command) throw new ExternalAgentsValidationError("起動コマンドを入力してください。");
			const existing = this.config.acp.find((entry) => entry.id === id);
			const nextArgs = normalizeStringArray(input.args);
			const commandChanged =
				!!existing && (command !== existing.command || !stringArraysEqual(nextArgs, existing.args));
			const defaultModels: ExternalModelConfig[] = [
				{ id: EXTERNAL_DEFAULT_MODEL_ID, name, contextWindow: 200_000, thinkingLevels: ["off"] },
			];
			const version = input.version ?? existing?.version;
			const description = input.description ?? existing?.description;
			const icon = input.icon ?? existing?.icon;
			const website = input.website ?? existing?.website;
			const repository = input.repository ?? existing?.repository;
			const authors = input.authors ?? existing?.authors;
			const license = input.license ?? existing?.license;
			const installSource = input.installSource ?? existing?.installSource;
			const installMethod = input.installMethod ?? existing?.installMethod;
			const clearManagedInstallDir =
				(input.installMethod !== undefined && input.installMethod !== "binary") ||
				(commandChanged && input.installDir === undefined);
			const installDir = clearManagedInstallDir ? undefined : (input.installDir ?? existing?.installDir);
			const nextEnv = input.env !== undefined ? normalizeEnv(input.env) : existing?.env;
			const envChanged = !!existing && !stringRecordsEqual(nextEnv, existing.env);
			const nextAgent: AcpAgentConfig = {
				id,
				name,
				enabled: input.enabled,
				command,
				args: nextArgs,
				...(nextEnv ? { env: nextEnv } : {}),
				defaultApprovalMode: input.defaultApprovalMode,
				models:
					input.models !== undefined
						? normalizeModelList(input.models, defaultModels)
						: commandChanged
							? defaultModels
							: (existing?.models ?? defaultModels),
				...(!commandChanged && existing?.modelConfigId ? { modelConfigId: existing.modelConfigId } : {}),
				...(!commandChanged && existing?.thoughtConfigId ? { thoughtConfigId: existing.thoughtConfigId } : {}),
				...(!commandChanged && existing?.modeConfigId ? { modeConfigId: existing.modeConfigId } : {}),
				...(!commandChanged && existing?.modes ? { modes: existing.modes } : {}),
				...(!commandChanged && existing?.defaultModeId ? { defaultModeId: existing.defaultModeId } : {}),
				...(!commandChanged && existing?.configOptions ? { configOptions: existing.configOptions } : {}),
				...(!commandChanged && existing?.commands !== undefined ? { commands: existing.commands } : {}),
				...(!commandChanged && existing?.authMethods ? { authMethods: existing.authMethods } : {}),
				...(!commandChanged && existing?.authRequired ? { authRequired: existing.authRequired } : {}),
				...(!commandChanged && existing?.lastProbedAt ? { lastProbedAt: existing.lastProbedAt } : {}),
				...(version ? { version } : {}),
				...(description ? { description } : {}),
				...(icon ? { icon } : {}),
				...(website ? { website } : {}),
				...(repository ? { repository } : {}),
				...(authors?.length ? { authors: [...authors] } : {}),
				...(license ? { license } : {}),
				...(installSource ? { installSource } : {}),
				...(installMethod ? { installMethod } : {}),
				...(installDir ? { installDir } : {}),
			};
			const nextAcp = existing
				? this.config.acp.map((entry) => (entry.id === id ? nextAgent : entry))
				: [...this.config.acp, nextAgent];
			const nextConfig: ExternalAgentsConfig = { ...this.config, acp: nextAcp };
			await writeAtomicJson(this.filePath, nextConfig);
			this.config = nextConfig;
			if (!existing || commandChanged || envChanged) {
				this.lastAcpRefreshAttemptById.delete(id);
			}
			if (existing?.installDir && existing.installDir !== installDir) {
				const managedRoot = resolve(dirname(this.filePath), "acp-agents");
				const resolvedInstallDir = resolve(existing.installDir);
				const rel = relative(managedRoot, resolvedInstallDir);
				if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
					await rm(resolvedInstallDir, { recursive: true, force: true }).catch(() => undefined);
				}
			}
			return this.getConfig();
		});
	}

	async deleteAcpAgent(id: string): Promise<ExternalAgentsConfig> {
		return this.enqueue(async () => {
			const trimmed = id.trim();
			const target = this.config.acp.find((entry) => entry.id === trimmed);
			if (!target) {
				throw new ExternalAgentsValidationError("指定された ACP エージェントが見つかりません。");
			}
			const nextConfig: ExternalAgentsConfig = {
				...this.config,
				acp: this.config.acp.filter((entry) => entry.id !== trimmed),
			};
			await writeAtomicJson(this.filePath, nextConfig);
			this.config = nextConfig;
			if (target.installDir) {
				const managedRoot = resolve(dirname(this.filePath), "acp-agents");
				const resolvedInstallDir = resolve(target.installDir);
				const rel = relative(managedRoot, resolvedInstallDir);
				if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
					await rm(resolvedInstallDir, { recursive: true, force: true }).catch(() => undefined);
				}
			}
			return this.getConfig();
		});
	}

	getAcpAgent(id: string): AcpAgentConfig | undefined {
		return this.config.acp.find((entry) => entry.id === id);
	}

	getDefaultApprovalMode(provider: string | undefined): ExternalApprovalMode {
		if (isCodexAppServerProvider(provider)) return this.config.codex.defaultApprovalMode;
		const acpId = parseAcpProviderId(provider);
		if (acpId) return this.getAcpAgent(acpId)?.defaultApprovalMode ?? "ask";
		return "ask";
	}

	resolveAcpDefaultModel(agentId: string): ExternalModelConfig | undefined {
		const agent = this.getAcpAgent(agentId);
		if (!agent) return undefined;
		const real = agent.models.filter((entry) => !isPlaceholderExternalModelId(entry.id));
		const candidates = real.length > 0 ? real : agent.models;
		return candidates.find((entry) => entry.isDefault) ?? candidates[0];
	}

	resolveAcpModelId(agentId: string, modelId: string): string {
		if (isPlaceholderExternalModelId(modelId)) {
			return this.resolveAcpDefaultModel(agentId)?.id ?? EXTERNAL_DEFAULT_MODEL_ID;
		}
		return modelId;
	}

	assertReady(provider: string, modelId?: string): void {
		if (isCodexAppServerProvider(provider)) {
			if (!this.config.codex.enabled) {
				throw new ExternalAgentsValidationError("Codex App Server は設定で無効になっています。");
			}
			if (!this.config.codex.command.trim()) {
				throw new ExternalAgentsValidationError("Codex App Server のコマンドが未設定です。");
			}
			return;
		}
		const acpId = parseAcpProviderId(provider);
		if (acpId) {
			const agent = this.getAcpAgent(acpId);
			if (!agent) {
				throw new ExternalAgentsValidationError(`ACP エージェント (${acpId}) が設定されていません。`);
			}
			if (!agent.enabled) {
				throw new ExternalAgentsValidationError(`ACP エージェント (${agent.name}) は無効になっています。`);
			}
			const resolvedId = modelId ? this.resolveAcpModelId(acpId, modelId) : undefined;
			const realModels = agent.models.filter((model) => !isPlaceholderExternalModelId(model.id));
			if (
				resolvedId &&
				!isPlaceholderExternalModelId(resolvedId) &&
				realModels.length > 0 &&
				!realModels.some((model) => model.id === resolvedId)
			) {
				throw new ExternalAgentsValidationError(`ACP モデル (${resolvedId}) が見つかりません。`);
			}
			return;
		}
		throw new ExternalAgentsValidationError(`不明な外部エージェントプロバイダーです: ${provider}`);
	}

	getModelInfo(
		provider: string,
		modelId: string,
	):
		| {
				contextWindow: number;
				thinkingLevels: ThinkingLevel[];
				defaultThinkingLevel?: ThinkingLevel;
				serviceTiers?: ExternalServiceTier[];
				defaultServiceTier?: string;
				runtime: ExternalRuntimeKind;
		  }
		| undefined {
		if (isCodexAppServerProvider(provider)) {
			if (!this.config.codex.enabled) return undefined;
			const resolvedId = this.resolveCodexModelId(modelId);
			const found =
				this.config.codex.models.find((entry) => entry.id === resolvedId) ?? this.resolveDefaultCodexModel();
			if (!found) {
				return {
					contextWindow: 200_000,
					thinkingLevels: ["low", "medium", "high", "xhigh"],
					defaultThinkingLevel: "medium",
					runtime: "codex-app-server",
				};
			}
			return {
				contextWindow: found.contextWindow ?? 200_000,
				thinkingLevels:
					found.thinkingLevels && found.thinkingLevels.length > 0
						? [...found.thinkingLevels]
						: ["low", "medium", "high", "xhigh"],
				...(found.defaultThinkingLevel ? { defaultThinkingLevel: found.defaultThinkingLevel } : {}),
				...(found.serviceTiers?.length ? { serviceTiers: structuredClone(found.serviceTiers) } : {}),
				...(found.defaultServiceTier ? { defaultServiceTier: found.defaultServiceTier } : {}),
				runtime: "codex-app-server",
			};
		}
		const acpId = parseAcpProviderId(provider);
		if (acpId) {
			const agent = this.getAcpAgent(acpId);
			if (!agent || !agent.enabled) return undefined;
			const resolvedId = this.resolveAcpModelId(acpId, modelId);
			const found = agent.models.find((entry) => entry.id === resolvedId) ?? this.resolveAcpDefaultModel(acpId);
			if (!found) return undefined;
			const learned = agent.version
				? this.learnedModelOptions.getForModel(bindingForAcpAgent(agent), agent.version, found.id)
				: undefined;
			return {
				contextWindow: found.contextWindow ?? 200_000,
				thinkingLevels: resolveAcpModelThinkingLevels(agent, found, learned?.thoughtLevels),
				...(found.defaultThinkingLevel ? { defaultThinkingLevel: found.defaultThinkingLevel } : {}),
				runtime: "acp",
			};
		}
		return undefined;
	}

	toCatalogEntries(): {
		providers: {
			id: string;
			name: string;
			configured: boolean;
			runtime: ExternalRuntimeKind;
			description?: string;
			commands?: ExternalSlashCommand[];
			modes?: AcpModeOption[];
			defaultModeId?: string;
			configOptions?: AcpConfigOption[];
			authRequired?: boolean;
			version?: string;
			compatibility?: ExternalCompatibilityInfo;
			iconUrl?: string;
		}[];
		models: {
			provider: string;
			id: string;
			name: string;
			isDefault?: boolean;
			contextWindow: number;
			thinkingLevels: ThinkingLevel[];
			defaultThinkingLevel?: ThinkingLevel;
			serviceTiers?: ExternalServiceTier[];
			defaultServiceTier?: string;
			input: ("text" | "image")[];
			runtime: ExternalRuntimeKind;
		}[];
	} {
		const providers: {
			id: string;
			name: string;
			configured: boolean;
			runtime: ExternalRuntimeKind;
			description?: string;
			commands?: ExternalSlashCommand[];
			modes?: AcpModeOption[];
			defaultModeId?: string;
			configOptions?: AcpConfigOption[];
			authRequired?: boolean;
			version?: string;
			compatibility?: ExternalCompatibilityInfo;
			iconUrl?: string;
		}[] = [];
		const models: {
			provider: string;
			id: string;
			name: string;
			isDefault?: boolean;
			contextWindow: number;
			thinkingLevels: ThinkingLevel[];
			defaultThinkingLevel?: ThinkingLevel;
			serviceTiers?: ExternalServiceTier[];
			defaultServiceTier?: string;
			input: ("text" | "image")[];
			runtime: ExternalRuntimeKind;
		}[] = [];

		const codexCommands: ExternalSlashCommand[] = [
			...CODEX_BUILTIN_COMMANDS.map((entry) => ({ ...entry })),
			...(this.config.codex.skills ?? []).map((entry) => ({ ...entry })),
		];
		providers.push({
			id: CODEX_APP_SERVER_PROVIDER,
			name: "Codex App Server",
			configured: this.config.codex.enabled,
			runtime: "codex-app-server",
			description: `${this.config.codex.command} app-server`,
			commands: codexCommands,
			...(this.config.codex.version ? { version: this.config.codex.version } : {}),
			...(this.config.codex.compatibility
				? { compatibility: structuredClone(this.config.codex.compatibility) }
				: {}),
		});
		if (this.config.codex.enabled) {
			for (const model of this.config.codex.models) {
				models.push({
					provider: CODEX_APP_SERVER_PROVIDER,
					id: model.id,
					name: model.name ?? model.id,
					...(model.isDefault ? { isDefault: true } : {}),
					contextWindow: model.contextWindow ?? 200_000,
					thinkingLevels:
						model.thinkingLevels && model.thinkingLevels.length > 0
							? [...model.thinkingLevels]
							: ["low", "medium", "high", "xhigh"],
					...(model.defaultThinkingLevel ? { defaultThinkingLevel: model.defaultThinkingLevel } : {}),
					...(model.serviceTiers?.length ? { serviceTiers: structuredClone(model.serviceTiers) } : {}),
					...(model.defaultServiceTier ? { defaultServiceTier: model.defaultServiceTier } : {}),
					input: model.input ? [...model.input] : ["text", "image"],
					runtime: "codex-app-server",
				});
			}
		}

		for (const agent of this.config.acp) {
			const provider = acpProviderId(agent.id);
			const iconKey = agent.icon || agent.installSource === "registry" ? agent.id : undefined;
			const learnedMap = agent.version
				? this.learnedModelOptions.getAllForBinding(bindingForAcpAgent(agent), agent.version)
				: {};
			providers.push({
				id: provider,
				name: agent.name,
				configured: agent.enabled,
				runtime: "acp",
				description: [agent.command, ...agent.args].join(" "),
				...(agent.commands?.length ? { commands: structuredClone(agent.commands) } : {}),
				...(agent.modes?.length ? { modes: structuredClone(agent.modes) } : {}),
				...(agent.defaultModeId ? { defaultModeId: agent.defaultModeId } : {}),
				...(agent.configOptions?.length ? { configOptions: structuredClone(agent.configOptions) } : {}),
				...(agent.authRequired ? { authRequired: true } : {}),
				...(agent.version ? { version: agent.version } : {}),
				...(agent.compatibility ? { compatibility: structuredClone(agent.compatibility) } : {}),
				...(iconKey ? { iconUrl: `/api/external-agents/acp/icon/${encodeURIComponent(iconKey)}` } : {}),
			});
			if (agent.enabled) {
				for (const model of agent.models) {
					const learned = learnedMap[model.id];
					models.push({
						provider,
						id: model.id,
						name: model.name ?? agent.name,
						...(model.isDefault ? { isDefault: true } : {}),
						contextWindow: model.contextWindow ?? 200_000,
						thinkingLevels: resolveAcpModelThinkingLevels(agent, model, learned?.thoughtLevels),
						...(model.defaultThinkingLevel ? { defaultThinkingLevel: model.defaultThinkingLevel } : {}),
						input: model.input ? [...model.input] : ["text"],
						runtime: "acp",
					});
				}
			}
		}
		return { providers, models };
	}

	async recordAcpDiscovery(
		agentId: string,
		discovery: {
			models?: ExternalModelConfig[];
			modelThinkingUpdate?: {
				modelId: string;
				thinkingLevels: ThinkingLevel[];
				defaultThinkingLevel?: ThinkingLevel;
			};
			modelConfigId?: string;
			thoughtConfigId?: string;
			modeConfigId?: string;
			modes?: AcpModeOption[];
			defaultModeId?: string;
			configOptions?: AcpConfigOption[];
			commands?: ExternalSlashCommand[];
			authMethods?: AcpAuthMethod[];
			authRequired?: boolean;
			version?: string;
			compatibility?: ExternalCompatibilityInfo;
			markProbed?: boolean;
		},
	): Promise<void> {
		let learnedToPersist:
			| {
					binding: LearnedModelBindingInput;
					agentVersion: string;
					entries: Array<{ modelId: string; thoughtLevels: readonly string[] }>;
			  }
			| undefined;
		await this.enqueue(async () => {
			const existing = this.getAcpAgent(agentId);
			if (!existing) return;
			const resolvedVersion = discovery.version?.trim() || existing.version;
			const binding = bindingForAcpAgent(existing);
			const learnedMap = resolvedVersion ? this.learnedModelOptions.getAllForBinding(binding, resolvedVersion) : {};
			const existingById = new Map(existing.models.map((entry) => [entry.id, entry]));
			let nextModels =
				discovery.models && discovery.models.length > 0
					? normalizeModelList(discovery.models, existing.models).map((entry) => {
							if (entry.thinkingLevels && entry.thinkingLevels.length > 0) return entry;
							const prev = existingById.get(entry.id);
							if (prev?.thinkingLevels && prev.thinkingLevels.length > 0) {
								return {
									...entry,
									thinkingLevels: [...prev.thinkingLevels],
									...(entry.defaultThinkingLevel
										? {}
										: prev.defaultThinkingLevel
											? { defaultThinkingLevel: prev.defaultThinkingLevel }
											: {}),
								};
							}
							const learnedLevels = learnedMap[entry.id]?.thoughtLevels?.filter((lvl): lvl is ThinkingLevel =>
								VALID_THINKING_LEVELS.includes(lvl as ThinkingLevel),
							);
							if (learnedLevels && learnedLevels.length > 0) {
								return { ...entry, thinkingLevels: learnedLevels };
							}
							return entry;
						})
					: existing.models;
			if (discovery.modelThinkingUpdate && discovery.modelThinkingUpdate.thinkingLevels.length > 0) {
				const { modelId, thinkingLevels, defaultThinkingLevel } = discovery.modelThinkingUpdate;
				nextModels = nextModels.map((entry) =>
					entry.id === modelId
						? {
								...entry,
								thinkingLevels: [...thinkingLevels],
								...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
							}
						: entry,
				);
			}
			if (resolvedVersion) {
				const entries: Array<{ modelId: string; thoughtLevels: readonly string[] }> = [];
				if (discovery.modelThinkingUpdate && discovery.modelThinkingUpdate.thinkingLevels.length > 0) {
					entries.push({
						modelId: discovery.modelThinkingUpdate.modelId,
						thoughtLevels: discovery.modelThinkingUpdate.thinkingLevels,
					});
				}
				for (const m of nextModels) {
					if (!isPlaceholderExternalModelId(m.id) && m.thinkingLevels && m.thinkingLevels.length > 1) {
						if (!entries.some((e) => e.modelId === m.id)) {
							entries.push({ modelId: m.id, thoughtLevels: m.thinkingLevels });
						}
					}
				}
				if (entries.length > 0) {
					learnedToPersist = { binding, agentVersion: resolvedVersion, entries };
				}
			}
			const nextCommands =
				discovery.commands !== undefined ? (normalizeCommandList(discovery.commands) ?? []) : existing.commands;
			const nextModes = discovery.modes !== undefined ? normalizeModeList(discovery.modes) : existing.modes;
			const nextConfigOptions =
				discovery.configOptions !== undefined
					? normalizeConfigOptions(discovery.configOptions)
					: existing.configOptions;
			const nextAuthMethods =
				discovery.authMethods !== undefined ? normalizeAuthMethods(discovery.authMethods) : existing.authMethods;
			const nextCompatibility =
				discovery.compatibility !== undefined
					? normalizeCompatibility(discovery.compatibility)
					: existing.compatibility;
			const nextAgent: AcpAgentConfig = {
				...existing,
				models: nextModels,
				...(discovery.modelConfigId ? { modelConfigId: discovery.modelConfigId } : {}),
				...(discovery.thoughtConfigId ? { thoughtConfigId: discovery.thoughtConfigId } : {}),
				...(discovery.modeConfigId ? { modeConfigId: discovery.modeConfigId } : {}),
				...(nextModes ? { modes: nextModes } : {}),
				...(discovery.defaultModeId ? { defaultModeId: discovery.defaultModeId } : {}),
				...(nextConfigOptions ? { configOptions: nextConfigOptions } : {}),
				...(nextCommands !== undefined ? { commands: nextCommands } : {}),
				...(nextAuthMethods ? { authMethods: nextAuthMethods } : {}),
				...(discovery.authRequired !== undefined ? { authRequired: discovery.authRequired } : {}),
				...(resolvedVersion ? { version: resolvedVersion } : {}),
				...(nextCompatibility ? { compatibility: nextCompatibility } : {}),
				...(discovery.markProbed ? { lastProbedAt: new Date().toISOString() } : {}),
			};
			if (discovery.configOptions !== undefined && nextConfigOptions === undefined) {
				delete nextAgent.configOptions;
			}
			if (discovery.authRequired === false) {
				delete nextAgent.authRequired;
			}
			const nextConfig: ExternalAgentsConfig = {
				...this.config,
				acp: this.config.acp.map((entry) => (entry.id === agentId ? nextAgent : entry)),
			};
			await writeAtomicJson(this.filePath, nextConfig);
			this.config = nextConfig;
		});
		if (learnedToPersist) {
			for (const entry of learnedToPersist.entries) {
				await this.learnedModelOptions
					.recordModelOptions(learnedToPersist.binding, learnedToPersist.agentVersion, {
						modelId: entry.modelId,
						thoughtLevels: entry.thoughtLevels,
					})
					.catch(() => undefined);
			}
		}
	}

	async recordCodexModels(
		models: ExternalModelConfig[],
		extras?: {
			skills?: ExternalSlashCommand[];
			accountEmail?: string;
			version?: string;
			compatibility?: ExternalCompatibilityInfo;
		},
	): Promise<void> {
		const cleaned = stripLegacyCodexPlaceholder(models);
		if (
			cleaned.length === 0 &&
			extras?.skills === undefined &&
			!extras?.accountEmail &&
			!extras?.version &&
			!extras?.compatibility
		) {
			return;
		}
		const localCache = cleaned.length > 0 ? await this.readLocalCacheForCommand() : undefined;
		const enriched = cleaned.map((entry) => {
			const cachedWindow = localCache?.contextWindowById.get(entry.id);
			if (cachedWindow && (entry.contextWindow === undefined || entry.contextWindow === 200_000)) {
				return { ...entry, contextWindow: cachedWindow };
			}
			return entry;
		});
		await this.enqueue(async () => {
			const nextSkills =
				extras?.skills !== undefined ? (normalizeCommandList(extras.skills) ?? []) : this.config.codex.skills;
			const nextCodex: CodexAppServerConfig = {
				...this.config.codex,
				...(enriched.length > 0 ? { models: normalizeModelList(enriched, []) } : {}),
				...(nextSkills !== undefined ? { skills: nextSkills } : {}),
				...(extras?.accountEmail ? { accountEmail: extras.accountEmail } : {}),
				...(extras?.version ? { version: extras.version } : {}),
				...(extras?.compatibility ? { compatibility: extras.compatibility } : {}),
				lastProbedAt: new Date().toISOString(),
			};
			const nextConfig: ExternalAgentsConfig = {
				...this.config,
				codex: nextCodex,
			};
			await writeAtomicJson(this.filePath, nextConfig);
			this.config = nextConfig;
		});
	}

	async refreshCodexModels(
		cwd: string,
		options?: { force?: boolean; timeoutMs?: number; minIntervalMs?: number },
	): Promise<ExternalModelConfig[] | undefined> {
		if (!this.config.codex.enabled || !this.config.codex.command.trim()) return undefined;
		const minInterval = options?.minIntervalMs ?? 5 * 60_000;
		const lastProbedMs = this.config.codex.lastProbedAt ? Date.parse(this.config.codex.lastProbedAt) : 0;
		const now = Date.now();
		if (
			!options?.force &&
			this.config.codex.models.length > 0 &&
			(now - this.lastCodexRefreshAttemptMs < minInterval ||
				(Number.isFinite(lastProbedMs) && now - lastProbedMs < minInterval))
		) {
			return this.config.codex.models;
		}
		if (this.codexRefreshPromise) return this.codexRefreshPromise;
		this.lastCodexRefreshAttemptMs = now;
		this.codexRefreshPromise = (async () => {
			const res = await this.probe({ runtime: "codex-app-server", save: true }, cwd, options?.timeoutMs ?? 8_000);
			if (res.ok && res.models && res.models.length > 0) return res.models;
			await this.applyLocalCodexCache({ forcePopulate: true });
			return this.config.codex.models.length > 0 ? this.config.codex.models : undefined;
		})().finally(() => {
			this.codexRefreshPromise = undefined;
		});
		return this.codexRefreshPromise;
	}

	private acpNeedsDiscovery(agent: AcpAgentConfig): boolean {
		if (!agent.enabled || !agent.command.trim()) return false;
		const hasRealModels = agent.models.some((entry) => !isPlaceholderExternalModelId(entry.id));
		const missingThoughtLevels =
			Boolean(agent.thoughtConfigId) && !agent.models.some((entry) => (entry.thinkingLevels?.length ?? 0) > 1);
		return !hasRealModels || agent.commands === undefined || missingThoughtLevels;
	}

	hasAcpPendingDiscovery(minIntervalMs = 5 * 60_000): boolean {
		const now = Date.now();
		return this.config.acp.some((agent) => {
			if (!this.acpNeedsDiscovery(agent)) return false;
			const lastAttempt = this.lastAcpRefreshAttemptById.get(agent.id) ?? 0;
			if (now - lastAttempt < minIntervalMs) return false;
			const lastProbed = agent.lastProbedAt ? Date.parse(agent.lastProbedAt) : 0;
			if (Number.isFinite(lastProbed) && lastProbed > 0 && now - lastProbed < minIntervalMs) return false;
			return true;
		});
	}

	private runDeduplicatedAcpProbe(
		agentId: string,
		cwd: string,
		timeoutMs: number,
	): Promise<ExternalProbeResult | undefined> {
		const running = this.acpRefreshPromises.get(agentId);
		if (running) return running;
		this.lastAcpRefreshAttemptById.set(agentId, Date.now());
		const task = this.coordinator
			.runBackgroundProbe(agentId, () => this.probe({ runtime: "acp", id: agentId, save: true }, cwd, timeoutMs))
			.catch(() => undefined)
			.finally(() => {
				if (this.acpRefreshPromises.get(agentId) === task) {
					this.acpRefreshPromises.delete(agentId);
				}
			});
		this.acpRefreshPromises.set(agentId, task);
		return task;
	}

	async refreshAcpAgent(
		agentId: string,
		cwd: string,
		options?: { force?: boolean; timeoutMs?: number },
	): Promise<ExternalProbeResult | undefined> {
		const agent = this.getAcpAgent(agentId);
		if (!agent || !agent.enabled || !agent.command.trim()) return undefined;
		if (!options?.force && !this.acpNeedsDiscovery(agent)) return undefined;
		return this.runDeduplicatedAcpProbe(agent.id, cwd, options?.timeoutMs ?? 12_000);
	}

	async refreshAcpAgents(
		cwd: string,
		options?: { ids?: readonly string[]; force?: boolean; timeoutMs?: number; minIntervalMs?: number },
	): Promise<void> {
		const minInterval = options?.minIntervalMs ?? 5 * 60_000;
		const timeoutMs = options?.timeoutMs ?? 12_000;
		const idFilter = options?.ids ? new Set(options.ids) : undefined;
		const now = Date.now();
		const targets = this.config.acp.filter((agent) => {
			if (!agent.enabled || !agent.command.trim()) return false;
			if (idFilter && !idFilter.has(agent.id)) return false;
			if (options?.force) return true;
			if (!this.acpNeedsDiscovery(agent)) return false;
			const lastAttempt = this.lastAcpRefreshAttemptById.get(agent.id) ?? 0;
			if (now - lastAttempt < minInterval) return false;
			const lastProbed = agent.lastProbedAt ? Date.parse(agent.lastProbedAt) : 0;
			if (Number.isFinite(lastProbed) && lastProbed > 0 && now - lastProbed < minInterval) return false;
			return true;
		});
		if (targets.length === 0) return;

		await Promise.allSettled(targets.map((agent) => this.runDeduplicatedAcpProbe(agent.id, cwd, timeoutMs)));
	}

	private async runTerminalAuthCommand(
		command: string,
		args: readonly string[],
		cwd: string,
		env: Record<string, string> | undefined,
		timeoutMs: number,
	): Promise<{ ok: boolean; error?: string }> {
		return new Promise((resolveRun) => {
			const child = spawnExternalCommand(command, args, {
				cwd,
				env: { ...process.env, ...env },
			});
			child.stdin.on("error", () => {
				// Ignore broken pipe on unused stdin.
			});
			child.stdin.end();
			let output = "";
			const append = (chunk: Buffer | string) => {
				if (output.length >= 8192) return;
				output += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			};
			child.stdout.on("data", append);
			child.stderr.on("data", append);
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				try {
					child.kill("SIGTERM");
				} catch {
					// Ignore kill failure.
				}
				resolveRun({ ok: false, error: "認証コマンドがタイムアウトしました。" });
			}, timeoutMs);
			timer.unref();
			child.on("error", (err) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolveRun({ ok: false, error: err.message });
			});
			child.on("close", (code) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (code === 0) {
					resolveRun({ ok: true });
				} else {
					const detail = output.trim();
					resolveRun({
						ok: false,
						error: detail
							? `認証コマンドが終了コード ${code ?? -1} で失敗しました: ${detail}`
							: `認証コマンドが終了コード ${code ?? -1} で失敗しました。`,
					});
				}
			});
		});
	}

	async authenticateAcpAgent(agentId: string, methodId: string, cwd: string): Promise<ExternalProbeResult> {
		const agent = this.getAcpAgent(agentId);
		if (!agent) {
			throw new ExternalAgentsValidationError(`ACP エージェント (${agentId}) が見つかりません。`);
		}
		const cachedMethod = agent.authMethods?.find((method) => method.id === methodId);
		if (
			cachedMethod?.type === "terminal" &&
			(cachedMethod.command || (cachedMethod.args && cachedMethod.args.length > 0))
		) {
			const cmd = cachedMethod.command ?? agent.command;
			const args = cachedMethod.args ?? [];
			const run = await this.runTerminalAuthCommand(cmd, args, cwd, { ...agent.env, ...cachedMethod.env }, 60_000);
			if (!run.ok) {
				return { ok: false, runtime: "acp", error: run.error ?? "認証に失敗しました。" };
			}
			return this.probe({ runtime: "acp", id: agent.id, save: true }, cwd, 30_000);
		}
		return this.probe(
			{
				runtime: "acp",
				id: agent.id,
				save: true,
				authenticateMethodId: methodId,
			},
			cwd,
			60_000,
		);
	}

	async listAcpSessions(
		agentId: string,
		cwd: string,
		timeoutMs = 15_000,
	): Promise<{ supported: boolean; sessions: AcpRemoteSessionSummary[] }> {
		const agent = this.getAcpAgent(agentId);
		if (!agent) {
			throw new ExternalAgentsValidationError(`ACP エージェント (${agentId}) が見つかりません。`);
		}
		const transport = new JsonRpcStdioTransport({
			command: agent.command,
			args: [...agent.args],
			cwd,
			env: agent.env,
			omitJsonrpcHeader: false,
			defaultTimeoutMs: timeoutMs,
		});
		try {
			const init = asRecord(
				await transport.request("initialize", {
					protocolVersion: 1,
					clientCapabilities: buildAcpClientCapabilities(isAntigravityAgent(agent.id, agent.name)),
					clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
				}),
			);
			const capsRec = asRecord(init?.agentCapabilities);
			const sessionCaps = asRecord(capsRec?.sessionCapabilities ?? capsRec?.session_capabilities);
			if (!sessionCaps?.list) {
				return { supported: false, sessions: [] };
			}
			const listed = asRecord(await transport.request("session/list", { cwd }, { timeoutMs }));
			const rawSessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
			const sessions: AcpRemoteSessionSummary[] = [];
			for (const entry of rawSessions) {
				const rec = asRecord(entry);
				const sessionId = typeof rec?.sessionId === "string" ? rec.sessionId.trim() : "";
				if (!sessionId) continue;
				sessions.push({
					sessionId,
					...(typeof rec?.cwd === "string" && rec.cwd.trim() ? { cwd: rec.cwd.trim() } : {}),
					...(typeof rec?.title === "string" && rec.title.trim() ? { title: rec.title.trim() } : {}),
					...(typeof rec?.updatedAt === "string" && rec.updatedAt.trim()
						? { updatedAt: rec.updatedAt.trim() }
						: {}),
				});
			}
			return { supported: true, sessions };
		} finally {
			transport.dispose();
		}
	}

	async listCodexThreads(
		cwd: string,
		timeoutMs = 12_000,
	): Promise<{ supported: boolean; threads: CodexRemoteThreadSummary[] }> {
		const codex = this.config.codex;
		if (!codex.command.trim()) {
			return { supported: false, threads: [] };
		}
		const transport = new JsonRpcStdioTransport({
			command: codex.command,
			args: buildCodexAppServerArgs(codex.args, codex.version),
			cwd,
			env: buildCodexProcessEnv(codex),
			omitJsonrpcHeader: true,
			defaultTimeoutMs: timeoutMs,
		});
		try {
			await transport.request("initialize", {
				clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
				capabilities: { experimentalApi: true },
			});
			transport.notify("initialized", {});
			return await listCodexThreadsFromTransport(transport, { cwd, timeoutMs });
		} catch {
			return { supported: false, threads: [] };
		} finally {
			transport.dispose();
		}
	}

	async probeCodexUsageLimits(cwd: string, timeoutMs = 8_000): Promise<NormalizedCodexUsageLimits | undefined> {
		if (!this.config.codex.enabled || !this.config.codex.command.trim()) return undefined;
		const cached = this.latestCodexUsageLimits;
		if (cached && Date.now() - Date.parse(cached.updatedAt) < 60_000) {
			return cached;
		}
		const transport = new JsonRpcStdioTransport({
			command: this.config.codex.command,
			args: buildCodexAppServerArgs(this.config.codex.args, this.config.codex.version),
			cwd,
			env: buildCodexProcessEnv(this.config.codex),
			omitJsonrpcHeader: true,
			defaultTimeoutMs: timeoutMs,
		});
		try {
			await transport.request("initialize", {
				clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
				capabilities: { experimentalApi: true },
			});
			transport.notify("initialized", {});
			const limits = await readCodexRateLimitsFromTransport(transport, timeoutMs);
			if (limits) this.latestCodexUsageLimits = limits;
			return limits ?? cached;
		} catch {
			return cached;
		} finally {
			transport.dispose();
		}
	}

	async getHealthSummaries(): Promise<ExternalAgentHealthSummary[]> {
		const summaries: ExternalAgentHealthSummary[] = [];
		const codex = this.config.codex;
		const codexCached = await this.statusCache.read(CODEX_APP_SERVER_PROVIDER);
		const codexLimits = this.latestCodexUsageLimits;
		summaries.push({
			providerId: CODEX_APP_SERVER_PROVIDER,
			runtime: "codex-app-server",
			name: "Codex App Server",
			enabled: codex.enabled,
			installed: codexCached?.installed ?? (codex.models.length > 0 || Boolean(codex.lastProbedAt)),
			status: !codex.enabled
				? "unconfigured"
				: codexCached?.status === "error"
					? "error"
					: codex.models.length > 0 || codexCached?.status === "ready"
						? "ready"
						: "unknown",
			...((codex.version ?? codexCached?.version) ? { version: codex.version ?? codexCached?.version } : {}),
			...(codex.accountEmail ? { accountEmail: codex.accountEmail } : {}),
			...(codex.compatibility ? { compatibility: codex.compatibility } : {}),
			...(codexLimits?.windows.length
				? {
						usageWindows: codexLimits.windows.map((w) => ({
							id: w.id,
							kind: w.kind,
							label: w.label,
							usedPercent: w.usedPercent,
							...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
							...(w.windowDurationMins ? { windowDurationMins: w.windowDurationMins } : {}),
						})),
					}
				: {}),
			...(codexLimits?.rateLimitReachedType ? { rateLimitReached: true } : {}),
			...((codex.lastProbedAt ?? codexCached?.checkedAt)
				? { checkedAt: codex.lastProbedAt ?? codexCached?.checkedAt }
				: {}),
			...(codexCached?.message ? { message: codexCached.message } : {}),
		});

		for (const agent of this.config.acp) {
			const providerId = acpProviderId(agent.id);
			const cached = await this.statusCache.read(providerId);
			const status: ExternalAgentHealthSummary["status"] = !agent.enabled
				? "unconfigured"
				: agent.authRequired
					? "auth_required"
					: cached?.status === "error"
						? "error"
						: agent.lastProbedAt || cached?.status === "ready"
							? "ready"
							: "unknown";
			summaries.push({
				providerId,
				runtime: "acp",
				name: agent.name,
				enabled: agent.enabled,
				installed: cached?.installed ?? true,
				status,
				...((agent.version ?? cached?.version) ? { version: agent.version ?? cached?.version } : {}),
				...(agent.authRequired ? { authRequired: true } : {}),
				...(agent.compatibility ? { compatibility: agent.compatibility } : {}),
				...((agent.lastProbedAt ?? cached?.checkedAt)
					? { checkedAt: agent.lastProbedAt ?? cached?.checkedAt }
					: {}),
				...(cached?.message ? { message: cached.message } : {}),
			});
		}
		return summaries;
	}

	async probe(
		request:
			| {
					runtime: "codex-app-server";
					command?: string;
					args?: string[];
					codexHome?: string;
					env?: Record<string, string>;
					save?: boolean;
			  }
			| {
					runtime: "acp";
					id?: string;
					command?: string;
					args?: string[];
					env?: Record<string, string>;
					save?: boolean;
					authenticateMethodId?: string;
			  },
		cwd: string,
		timeoutMs = 15_000,
	): Promise<ExternalProbeResult> {
		if (request.runtime === "codex-app-server") {
			const command = (request.command ?? this.config.codex.command).trim();
			const args = request.args !== undefined ? normalizeStringArray(request.args) : this.config.codex.args;
			const probeCodexHome =
				request.codexHome !== undefined ? request.codexHome.trim() || undefined : this.config.codex.codexHome;
			const probeEnv = request.env !== undefined ? normalizeEnv(request.env) : this.config.codex.env;
			if (!command) {
				return { ok: false, runtime: "codex-app-server", error: "Codex コマンドが空です。" };
			}
			const transport = new JsonRpcStdioTransport({
				command,
				args: buildCodexAppServerArgs(args, this.config.codex.version),
				cwd,
				env: buildCodexProcessEnv({ codexHome: probeCodexHome, env: probeEnv }),
				omitJsonrpcHeader: true,
				defaultTimeoutMs: timeoutMs,
			});
			try {
				const init = asRecord(
					await transport.request("initialize", {
						clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
						capabilities: { experimentalApi: true },
					}),
				);
				transport.notify("initialized", {});
				const version = typeof init?.userAgent === "string" ? init.userAgent : undefined;
				const compatibility = toCompatibilityInfo(this.assessCompatibility("codex", version));
				const localCache = await this.readLocalCacheForCommand(command, probeCodexHome);
				const [discovered, skills, accountEmail, rateLimits] = await Promise.all([
					listCodexModelsFromTransport(transport, localCache?.contextWindowById),
					listCodexSkillsFromTransport(transport, cwd),
					readCodexAccountEmailFromTransport(transport),
					readCodexRateLimitsFromTransport(transport, 3_000),
				]);
				if (rateLimits) this.latestCodexUsageLimits = rateLimits;
				if ((discovered.length > 0 || skills.length > 0 || accountEmail || version) && request.save !== false) {
					await this.recordCodexModels(discovered, { skills, accountEmail, version, compatibility });
				}
				await this.statusCache
					.write({
						instanceId: CODEX_APP_SERVER_PROVIDER,
						driver: "codex-app-server",
						enabled: this.config.codex.enabled,
						installed: true,
						...(version ? { version } : {}),
						status: "ready",
						checkedAt: new Date().toISOString(),
						models: discovered.map((m) => ({ slug: m.id, ...(m.name ? { name: m.name } : {}) })),
						slashCommands: [...CODEX_BUILTIN_COMMANDS, ...skills].map((c) => c.name),
					})
					.catch(() => undefined);
				return {
					ok: true,
					runtime: "codex-app-server",
					agentName: "Codex App Server",
					version,
					compatibility,
					models: discovered,
					commands: [...CODEX_BUILTIN_COMMANDS, ...skills],
					...(accountEmail ? { accountEmail } : {}),
				};
			} catch (error) {
				const errMsg = error instanceof Error ? error.message : String(error);
				await this.statusCache
					.write({
						instanceId: CODEX_APP_SERVER_PROVIDER,
						driver: "codex-app-server",
						enabled: this.config.codex.enabled,
						installed: !/ENOENT/i.test(errMsg),
						status: "error",
						checkedAt: new Date().toISOString(),
						message: errMsg,
						models: [],
					})
					.catch(() => undefined);
				return {
					ok: false,
					runtime: "codex-app-server",
					error: errMsg,
				};
			} finally {
				transport.dispose();
			}
		}

		const savedAgent = request.id ? this.getAcpAgent(request.id) : undefined;
		const command = (request.command ?? savedAgent?.command ?? "").trim();
		const args = request.args !== undefined ? normalizeStringArray(request.args) : [...(savedAgent?.args ?? [])];
		const env = request.env !== undefined ? normalizeEnv(request.env) : savedAgent?.env;
		if (!command) {
			return { ok: false, runtime: "acp", error: "ACP 起動コマンドを入力してください。" };
		}
		const transport = new JsonRpcStdioTransport({
			command,
			args,
			cwd,
			env,
			omitJsonrpcHeader: false,
			defaultTimeoutMs: Math.max(15_000, timeoutMs),
		});
		let probedSessionId: string | undefined;
		let canCloseProbedSession = false;
		let canDeleteProbedSession = false;
		try {
			let discoveredModels: ExternalModelConfig[] = [];
			let modelConfigId: string | undefined;
			let thoughtConfigId: string | undefined;
			let modeConfigId: string | undefined;
			let discoveredModes: AcpModeOption[] | undefined;
			let defaultModeId: string | undefined;
			let discoveredConfigOptions: AcpConfigOption[] | undefined;
			let discoveredCommands: ExternalSlashCommand[] | undefined;
			let discoveredContextWindow: number | undefined;
			let supportsImages = false;
			let resolveNotificationsWait: (() => void) | undefined;

			transport.onNotification((method, params) => {
				if (method !== "session/update") return;
				const update = asRecord(asRecord(params)?.update);
				if (!update) return;
				if (update.sessionUpdate === "available_commands_update") {
					discoveredCommands = parseAcpAvailableCommands(update);
					if (discoveredContextWindow !== undefined) resolveNotificationsWait?.();
				} else if (update.sessionUpdate === "usage_update") {
					if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
						discoveredContextWindow = Math.floor(update.size);
						if (discoveredCommands !== undefined) resolveNotificationsWait?.();
					}
				} else if (update.sessionUpdate === "config_option_update") {
					const parsed = parseAcpSessionDiscovery(update, {
						supportsImages,
						contextWindow: discoveredContextWindow,
					});
					if (parsed.models.length > 0) discoveredModels = parsed.models;
					if (parsed.modelConfigId) modelConfigId = parsed.modelConfigId;
					if (parsed.thoughtConfigId) thoughtConfigId = parsed.thoughtConfigId;
					if (parsed.modeConfigId) modeConfigId = parsed.modeConfigId;
					if (parsed.modes?.length) discoveredModes = parsed.modes;
					if (parsed.currentModeId) defaultModeId = parsed.currentModeId;
					if (parsed.configOptions) discoveredConfigOptions = parsed.configOptions;
				}
			});

			const init = asRecord(
				await transport.request("initialize", {
					protocolVersion: 1,
					clientCapabilities: buildAcpClientCapabilities(
						isAntigravityAgent(savedAgent?.id ?? request.id, savedAgent?.name ?? command),
					),
					clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
				}),
			);
			const agentInfo = asRecord(init?.agentInfo);
			const capsRec = asRecord(init?.agentCapabilities);
			const authMethods = parseAcpAuthMethods(init);
			const capabilities: string[] = [];
			if (capsRec?.loadSession === true) capabilities.push("loadSession");
			const sessionCaps = asRecord(capsRec?.sessionCapabilities ?? capsRec?.session_capabilities);
			if (sessionCaps?.resume) capabilities.push("resume");
			if (sessionCaps?.fork) capabilities.push("fork");
			if (sessionCaps?.close) {
				capabilities.push("close");
				canCloseProbedSession = true;
			}
			if (sessionCaps?.delete) {
				capabilities.push("delete");
				canDeleteProbedSession = true;
			}
			if (sessionCaps?.list) capabilities.push("list");
			const promptCaps = asRecord(capsRec?.promptCapabilities);
			supportsImages = promptCaps?.image === true;
			if (supportsImages) capabilities.push("image");
			if (promptCaps?.audio === true) capabilities.push("audio");
			if (promptCaps?.embeddedContext === true) capabilities.push("embeddedContext");
			const mcpCaps = asRecord(capsRec?.mcpCapabilities);
			if (mcpCaps?.http === true) capabilities.push("mcp:http");
			if (mcpCaps?.sse === true) capabilities.push("mcp:sse");
			const steeringSupported =
				asRecord(asRecord(capsRec?._meta)?.steering)?.supported === true ||
				asRecord(asRecord(init?._meta)?.steering)?.supported === true;
			if (steeringSupported) capabilities.push("steering");

			let authUrl: string | undefined;
			if (request.authenticateMethodId) {
				const liveMethod = authMethods.find((method) => method.id === request.authenticateMethodId);
				if (
					liveMethod?.type === "terminal" &&
					(liveMethod.command || (liveMethod.args && liveMethod.args.length > 0))
				) {
					const run = await this.runTerminalAuthCommand(
						liveMethod.command ?? command,
						liveMethod.args ?? [],
						cwd,
						{ ...env, ...liveMethod.env },
						Math.max(45_000, timeoutMs),
					);
					if (!run.ok) {
						return { ok: false, runtime: "acp", error: run.error ?? "認証に失敗しました。" };
					}
				} else {
					const authRes = asRecord(
						await transport.request(
							"authenticate",
							{ methodId: request.authenticateMethodId },
							{ timeoutMs: Math.max(45_000, timeoutMs) },
						),
					);
					authUrl =
						(typeof authRes?.authUrl === "string" && authRes.authUrl.trim()) ||
						(typeof authRes?.url === "string" && authRes.url.trim()) ||
						undefined;
				}
			}

			const probeStartMs = Date.now();
			let authRequired = false;
			let sessionWarning: string | undefined;
			try {
				const created = await transport.request(
					"session/new",
					{ cwd, mcpServers: [] },
					{ timeoutMs: Math.min(12_000, timeoutMs) },
				);
				const createdSessionId = asRecord(created)?.sessionId;
				if (typeof createdSessionId === "string" && createdSessionId.trim()) {
					probedSessionId = createdSessionId.trim();
				}
				if (discoveredCommands === undefined || discoveredContextWindow === undefined) {
					await new Promise<void>((resolveWait) => {
						resolveNotificationsWait = resolveWait;
						setTimeout(resolveWait, 1_500).unref();
					});
					resolveNotificationsWait = undefined;
				}
				const sessionDiscovery = parseAcpSessionDiscovery(created, {
					supportsImages,
					contextWindow: discoveredContextWindow,
				});
				if (sessionDiscovery.models.length > 0) discoveredModels = sessionDiscovery.models;
				if (sessionDiscovery.modelConfigId) modelConfigId = sessionDiscovery.modelConfigId;
				if (sessionDiscovery.thoughtConfigId) thoughtConfigId = sessionDiscovery.thoughtConfigId;
				if (sessionDiscovery.modeConfigId) modeConfigId = sessionDiscovery.modeConfigId;
				if (sessionDiscovery.modes?.length) discoveredModes = sessionDiscovery.modes;
				if (sessionDiscovery.currentModeId) defaultModeId = sessionDiscovery.currentModeId;
				if (sessionDiscovery.configOptions) discoveredConfigOptions = sessionDiscovery.configOptions;
			} catch (sessionError) {
				const msg = sessionError instanceof Error ? sessionError.message : String(sessionError);
				const isAuthErr =
					(sessionError instanceof JsonRpcResponseError && sessionError.code === -32000) ||
					/\bauth(?:entication|orization)?\b|login|unauthenticated/i.test(msg);
				if (isAuthErr) {
					authRequired = true;
					sessionWarning = "認証が必要です。エージェントのログインを完了してから再接続してください。";
				} else {
					sessionWarning = msg;
				}
			}

			const agentVersion = typeof agentInfo?.version === "string" ? agentInfo.version : savedAgent?.version;
			const compatProviderId = savedAgent?.id ?? request.id ?? command;
			const compatibility = toCompatibilityInfo(this.assessCompatibility(compatProviderId, agentVersion));
			const liveSnapshot = savedAgent ? this.coordinator.getLiveConfiguration(savedAgent.id) : undefined;
			const liveConfigNewer = Boolean(liveSnapshot && liveSnapshot.updatedAt > probeStartMs);

			if (savedAgent && request.save !== false && !liveConfigNewer) {
				await this.recordAcpDiscovery(savedAgent.id, {
					...(discoveredModels.length > 0 ? { models: discoveredModels } : {}),
					...(modelConfigId ? { modelConfigId } : {}),
					...(thoughtConfigId ? { thoughtConfigId } : {}),
					...(modeConfigId ? { modeConfigId } : {}),
					...(discoveredModes ? { modes: discoveredModes } : {}),
					...(defaultModeId ? { defaultModeId } : {}),
					...(discoveredConfigOptions !== undefined ? { configOptions: discoveredConfigOptions } : {}),
					...(discoveredCommands !== undefined ? { commands: discoveredCommands } : {}),
					...(authMethods.length > 0 ? { authMethods } : {}),
					...(agentVersion ? { version: agentVersion } : {}),
					compatibility,
					authRequired,
					markProbed: true,
				});
			}
			if (savedAgent) {
				await this.statusCache
					.write({
						instanceId: acpProviderId(savedAgent.id),
						driver: "acp",
						enabled: savedAgent.enabled,
						installed: true,
						...(agentVersion ? { version: agentVersion } : {}),
						status: authRequired ? "unconfigured" : "ready",
						checkedAt: new Date().toISOString(),
						...(sessionWarning ? { message: sessionWarning } : {}),
						models: discoveredModels.map((m) => ({ slug: m.id, ...(m.name ? { name: m.name } : {}) })),
						...(discoveredCommands ? { slashCommands: discoveredCommands.map((c) => c.name) } : {}),
					})
					.catch(() => undefined);
			}
			return {
				ok: true,
				runtime: "acp",
				agentName:
					typeof agentInfo?.title === "string"
						? agentInfo.title
						: typeof agentInfo?.name === "string"
							? agentInfo.name
							: savedAgent?.name,
				version: agentVersion,
				capabilities,
				compatibility,
				...(discoveredModels.length > 0 ? { models: discoveredModels } : {}),
				...(discoveredCommands !== undefined ? { commands: discoveredCommands } : {}),
				...(discoveredModes?.length ? { modes: discoveredModes } : {}),
				...(defaultModeId ? { defaultModeId } : {}),
				...(discoveredConfigOptions?.length ? { configOptions: discoveredConfigOptions } : {}),
				...(authMethods.length > 0 ? { authMethods } : {}),
				...(authRequired ? { authRequired: true } : {}),
				...(authUrl ? { authUrl } : {}),
				...(sessionWarning ? { sessionWarning } : {}),
			};
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error);
			if (savedAgent) {
				await this.statusCache
					.write({
						instanceId: acpProviderId(savedAgent.id),
						driver: "acp",
						enabled: savedAgent.enabled,
						installed: !/ENOENT/i.test(errMsg),
						status: "error",
						checkedAt: new Date().toISOString(),
						message: errMsg,
						models: [],
					})
					.catch(() => undefined);
			}
			return {
				ok: false,
				runtime: "acp",
				error: errMsg,
			};
		} finally {
			if (probedSessionId && !transport.isClosed) {
				const cleanupMethod = canDeleteProbedSession
					? "session/delete"
					: canCloseProbedSession
						? "session/close"
						: undefined;
				if (cleanupMethod) {
					await transport
						.request(cleanupMethod, { sessionId: probedSessionId }, { timeoutMs: 1_500 })
						.catch(() => undefined);
				}
			}
			transport.dispose();
		}
	}
}
