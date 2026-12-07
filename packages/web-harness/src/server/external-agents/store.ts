import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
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
	defaultExternalAgentsConfig,
	EXTERNAL_DEFAULT_MODEL_ID,
	type ExternalAgentsConfig,
	type ExternalApprovalMode,
	type ExternalModelConfig,
	type ExternalProbeResult,
	type ExternalRuntimeKind,
	type ExternalServiceTier,
	type ExternalSlashCommand,
	isCodexAppServerProvider,
	isPlaceholderExternalModelId,
	parseAcpProviderId,
} from "../../shared/external-agents.ts";
import { JsonRpcResponseError, JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";
import {
	asRecord,
	parseAcpAuthMethods,
	parseAcpAvailableCommands,
	parseAcpSessionDiscovery,
} from "./message-builder.ts";

export class ExternalAgentsValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ExternalAgentsValidationError";
	}
}

const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function mapCodexEffortToThinkingLevel(effort: unknown): ThinkingLevel | undefined {
	if (typeof effort !== "string") return undefined;
	if (effort === "none") return "off";
	return VALID_THINKING_LEVELS.includes(effort as ThinkingLevel) ? (effort as ThinkingLevel) : undefined;
}

export function mapThinkingLevelToCodexEffort(level: ThinkingLevel | undefined): string | undefined {
	if (!level) return undefined;
	if (level === "off") return "none";
	if (level === "max") return "xhigh";
	return level;
}

function normalizeModelList(raw: unknown, fallback: readonly ExternalModelConfig[]): ExternalModelConfig[] {
	if (!Array.isArray(raw)) {
		return fallback.map((entry) => structuredClone(entry));
	}
	const models: ExternalModelConfig[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const rec = asRecord(entry);
		const id = typeof rec?.id === "string" ? rec.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const thinkingLevels = Array.isArray(rec?.thinkingLevels)
			? rec.thinkingLevels.filter(
					(item): item is ThinkingLevel =>
						typeof item === "string" && VALID_THINKING_LEVELS.includes(item as ThinkingLevel),
				)
			: undefined;
		const defaultThinking =
			typeof rec?.defaultThinkingLevel === "string" &&
			VALID_THINKING_LEVELS.includes(rec.defaultThinkingLevel as ThinkingLevel)
				? (rec.defaultThinkingLevel as ThinkingLevel)
				: undefined;
		const input = Array.isArray(rec?.input)
			? rec.input.filter((item): item is "text" | "image" => item === "text" || item === "image")
			: undefined;
		const serviceTiers = normalizeServiceTiers(rec?.serviceTiers);
		const defaultServiceTier =
			typeof rec?.defaultServiceTier === "string" && rec.defaultServiceTier.trim()
				? rec.defaultServiceTier.trim()
				: undefined;
		models.push({
			id,
			...(typeof rec?.name === "string" && rec.name.trim() ? { name: rec.name.trim() } : { name: id }),
			...(typeof rec?.description === "string" && rec.description.trim()
				? { description: rec.description.trim() }
				: {}),
			...(rec?.isDefault === true ? { isDefault: true } : {}),
			...(thinkingLevels && thinkingLevels.length > 0 ? { thinkingLevels } : {}),
			...(defaultThinking ? { defaultThinkingLevel: defaultThinking } : {}),
			...(serviceTiers && serviceTiers.length > 0 ? { serviceTiers } : {}),
			...(defaultServiceTier ? { defaultServiceTier } : {}),
			...(typeof rec?.contextWindow === "number" && Number.isInteger(rec.contextWindow) && rec.contextWindow > 0
				? { contextWindow: rec.contextWindow }
				: {}),
			...(input && input.length > 0 ? { input } : {}),
		});
	}
	return models.length > 0 ? models : fallback.map((entry) => structuredClone(entry));
}

function normalizeServiceTiers(raw: unknown): ExternalServiceTier[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const tiers: ExternalServiceTier[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry === "string" && entry.trim()) {
			const id = entry.trim();
			if (seen.has(id)) continue;
			seen.add(id);
			tiers.push({ id, name: id });
			continue;
		}
		const rec = asRecord(entry);
		const id = typeof rec?.id === "string" ? rec.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		tiers.push({
			id,
			name: typeof rec?.name === "string" && rec.name.trim() ? rec.name.trim() : id,
			...(typeof rec?.description === "string" && rec.description.trim()
				? { description: rec.description.trim() }
				: {}),
		});
	}
	return tiers.length > 0 ? tiers : undefined;
}

function normalizeModeList(raw: unknown): AcpModeOption[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const modes: AcpModeOption[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const rec = asRecord(entry);
		const id = typeof rec?.id === "string" ? rec.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		modes.push({
			id,
			name: typeof rec?.name === "string" && rec.name.trim() ? rec.name.trim() : id,
			...(typeof rec?.description === "string" && rec.description.trim()
				? { description: rec.description.trim() }
				: {}),
		});
	}
	return modes.length > 0 ? modes : undefined;
}

function normalizeConfigOptions(raw: unknown): AcpConfigOption[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: AcpConfigOption[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const rec = asRecord(entry);
		const id = typeof rec?.id === "string" ? rec.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const name = typeof rec?.name === "string" && rec.name.trim() ? rec.name.trim() : id;
		const description =
			typeof rec?.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
		const category = typeof rec?.category === "string" && rec.category.trim() ? rec.category.trim() : undefined;
		if (rec?.type === "boolean" || typeof rec?.currentValue === "boolean") {
			out.push({
				id,
				name,
				...(description ? { description } : {}),
				...(category ? { category } : {}),
				type: "boolean",
				currentValue: Boolean(rec?.currentValue),
			});
		} else if (Array.isArray(rec?.options)) {
			const choices: { value: string; name: string; description?: string }[] = [];
			for (const opt of rec.options) {
				const o = asRecord(opt);
				const value = typeof o?.value === "string" ? o.value.trim() : "";
				if (!value) continue;
				choices.push({
					value,
					name: typeof o?.name === "string" && o.name.trim() ? o.name.trim() : value,
					...(typeof o?.description === "string" && o.description.trim()
						? { description: o.description.trim() }
						: {}),
				});
			}
			if (choices.length > 0) {
				out.push({
					id,
					name,
					...(description ? { description } : {}),
					...(category ? { category } : {}),
					type: "select",
					currentValue:
						typeof rec.currentValue === "string" && rec.currentValue.trim()
							? rec.currentValue.trim()
							: choices[0].value,
					options: choices,
				});
			}
		}
	}
	return out.length > 0 ? out : undefined;
}

function normalizeAuthMethods(raw: unknown): AcpAuthMethod[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out = parseAcpAuthMethods({ authMethods: raw });
	return out.length > 0 ? out : undefined;
}

function normalizeCommandList(raw: unknown): ExternalSlashCommand[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const commands: ExternalSlashCommand[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const rec = asRecord(entry);
		const name = typeof rec?.name === "string" ? rec.name.trim().replace(/^\/+/, "") : "";
		if (!name || seen.has(name)) continue;
		seen.add(name);
		const source =
			rec?.source === "acp" || rec?.source === "codex-builtin" || rec?.source === "codex-skill"
				? rec.source
				: undefined;
		commands.push({
			name,
			description: typeof rec?.description === "string" ? rec.description.trim() : "",
			...(typeof rec?.inputHint === "string" && rec.inputHint.trim() ? { inputHint: rec.inputHint.trim() } : {}),
			...(source ? { source } : {}),
			...(typeof rec?.path === "string" && rec.path.trim() ? { path: rec.path.trim() } : {}),
		});
	}
	return commands.length > 0 ? commands : undefined;
}

function stripLegacyCodexPlaceholder(models: readonly ExternalModelConfig[]): ExternalModelConfig[] {
	return models.filter((entry) => !isPlaceholderExternalModelId(entry.id));
}

function normalizeApprovalMode(value: unknown, fallback: ExternalApprovalMode): ExternalApprovalMode {
	return value === "auto" || value === "auto-edits" || value === "ask" ? value : fallback;
}

function normalizeSandbox(value: unknown): CodexAppServerConfig["sandbox"] {
	return value === "read-only" || value === "workspace-write" || value === "danger-full-access"
		? value
		: "workspace-write";
}

function normalizeStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function normalizeEnv(value: unknown): Record<string, string> | undefined {
	const rec = asRecord(value);
	if (!rec) return undefined;
	const out: Record<string, string> = {};
	for (const [key, val] of Object.entries(rec)) {
		if (key.trim() && typeof val === "string") out[key.trim()] = val;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeStoredConfig(raw: unknown): ExternalAgentsConfig {
	const defaults = defaultExternalAgentsConfig();
	const rec = asRecord(raw);
	if (!rec) return defaults;
	const rawCodex = asRecord(rec.codex);
	const codexSkills = normalizeCommandList(rawCodex?.skills);
	const codex: CodexAppServerConfig = {
		enabled: Boolean(rawCodex?.enabled),
		command: typeof rawCodex?.command === "string" && rawCodex.command.trim() ? rawCodex.command.trim() : "codex",
		args: normalizeStringArray(rawCodex?.args),
		sandbox: normalizeSandbox(rawCodex?.sandbox),
		defaultApprovalMode: normalizeApprovalMode(rawCodex?.defaultApprovalMode, "ask"),
		models: stripLegacyCodexPlaceholder(normalizeModelList(rawCodex?.models, [])),
		...(codexSkills ? { skills: codexSkills } : {}),
		...(typeof rawCodex?.accountEmail === "string" && rawCodex.accountEmail.trim()
			? { accountEmail: rawCodex.accountEmail.trim() }
			: {}),
		...(typeof rawCodex?.lastProbedAt === "string" ? { lastProbedAt: rawCodex.lastProbedAt } : {}),
	};

	const acp: AcpAgentConfig[] = [];
	const seenIds = new Set<string>();
	if (Array.isArray(rec.acp)) {
		for (const item of rec.acp) {
			const agent = asRecord(item);
			const id = typeof agent?.id === "string" ? agent.id.trim() : "";
			const name = typeof agent?.name === "string" ? agent.name.trim() : "";
			const command = typeof agent?.command === "string" ? agent.command.trim() : "";
			if (!id || !ACP_AGENT_ID_PATTERN.test(id) || seenIds.has(id) || !name || !command) continue;
			seenIds.add(id);
			const defaultModels: ExternalModelConfig[] = [
				{ id: EXTERNAL_DEFAULT_MODEL_ID, name, contextWindow: 200_000, thinkingLevels: ["off"] },
			];
			const modes = normalizeModeList(agent?.modes);
			const configOptions = normalizeConfigOptions(agent?.configOptions);
			const commands = normalizeCommandList(agent?.commands);
			const authMethods = normalizeAuthMethods(agent?.authMethods);
			acp.push({
				id,
				name,
				enabled: agent?.enabled !== false,
				command,
				args: normalizeStringArray(agent?.args),
				env: normalizeEnv(agent?.env),
				defaultApprovalMode: normalizeApprovalMode(agent?.defaultApprovalMode, "ask"),
				models: normalizeModelList(agent?.models, defaultModels),
				...(typeof agent?.modelConfigId === "string" ? { modelConfigId: agent.modelConfigId } : {}),
				...(typeof agent?.thoughtConfigId === "string" ? { thoughtConfigId: agent.thoughtConfigId } : {}),
				...(typeof agent?.modeConfigId === "string" ? { modeConfigId: agent.modeConfigId } : {}),
				...(modes ? { modes } : {}),
				...(typeof agent?.defaultModeId === "string" && agent.defaultModeId.trim()
					? { defaultModeId: agent.defaultModeId.trim() }
					: {}),
				...(configOptions ? { configOptions } : {}),
				...(commands ? { commands } : {}),
				...(authMethods ? { authMethods } : {}),
				...(agent?.authRequired === true ? { authRequired: true } : {}),
				...(typeof agent?.lastProbedAt === "string" ? { lastProbedAt: agent.lastProbedAt } : {}),
				...(typeof agent?.version === "string" ? { version: agent.version } : {}),
				...(typeof agent?.description === "string" ? { description: agent.description } : {}),
				...(typeof agent?.icon === "string" ? { icon: agent.icon } : {}),
				...(typeof agent?.website === "string" ? { website: agent.website } : {}),
				...(typeof agent?.repository === "string" ? { repository: agent.repository } : {}),
				...(Array.isArray(agent?.authors)
					? { authors: agent.authors.filter((item): item is string => typeof item === "string") }
					: {}),
				...(typeof agent?.license === "string" ? { license: agent.license } : {}),
				...(agent?.installSource === "registry" || agent?.installSource === "custom"
					? { installSource: agent.installSource }
					: {}),
				...(agent?.installMethod === "binary" ||
				agent?.installMethod === "npx" ||
				agent?.installMethod === "uvx" ||
				agent?.installMethod === "custom"
					? { installMethod: agent.installMethod }
					: {}),
				...(typeof agent?.installDir === "string" ? { installDir: agent.installDir } : {}),
			});
		}
	}
	return { version: 1, codex, acp };
}

async function writeAtomicJson(path: string, data: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		await chmod(temporary, 0o600);
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

function resolveDefaultCodexHome(explicit?: string): string | undefined {
	if (explicit !== undefined) return explicit || undefined;
	if (process.env.VITEST) return undefined;
	return process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
}

async function readCodexLocalModelsCache(codexHome?: string): Promise<{
	models: ExternalModelConfig[];
	contextWindowById: Map<string, number>;
}> {
	const contextWindowById = new Map<string, number>();
	if (!codexHome) return { models: [], contextWindowById };
	try {
		const raw = JSON.parse(await readFile(join(codexHome, "models_cache.json"), "utf8"));
		const rec = asRecord(raw);
		const rawModels = Array.isArray(rec?.models) ? rec.models : [];
		const ranked: Array<{ priority: number; model: ExternalModelConfig }> = [];
		const seen = new Set<string>();
		for (const item of rawModels) {
			const m = asRecord(item);
			const id =
				typeof m?.slug === "string" && m.slug.trim() ? m.slug.trim() : typeof m?.id === "string" ? m.id.trim() : "";
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const ctx =
				typeof m?.context_window === "number" && Number.isInteger(m.context_window) && m.context_window > 0
					? m.context_window
					: undefined;
			if (ctx) contextWindowById.set(id, ctx);
			if (m?.visibility === "hide" || m?.visibility === "hidden") continue;
			const rawLevels = Array.isArray(m?.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
			const efforts: ThinkingLevel[] = [];
			for (const entry of rawLevels) {
				const mapped = mapCodexEffortToThinkingLevel(asRecord(entry)?.effort);
				if (mapped && !efforts.includes(mapped)) efforts.push(mapped);
			}
			const defaultThinkingLevel = mapCodexEffortToThinkingLevel(m?.default_reasoning_level);
			if (defaultThinkingLevel && !efforts.includes(defaultThinkingLevel)) {
				efforts.unshift(defaultThinkingLevel);
			}
			const input = Array.isArray(m?.input_modalities)
				? m.input_modalities.filter((v): v is "text" | "image" => v === "text" || v === "image")
				: (["text", "image"] as const);
			ranked.push({
				priority:
					typeof m?.priority === "number" && Number.isFinite(m.priority) ? m.priority : Number.MAX_SAFE_INTEGER,
				model: {
					id,
					name: typeof m?.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : id,
					...(typeof m?.description === "string" && m.description.trim()
						? { description: m.description.trim() }
						: {}),
					...(efforts.length > 0 ? { thinkingLevels: efforts } : {}),
					...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
					contextWindow: ctx ?? 200_000,
					input: input.length > 0 ? [...input] : ["text"],
				},
			});
		}
		ranked.sort((a, b) => a.priority - b.priority);
		const models = ranked.map((entry, index) => (index === 0 ? { ...entry.model, isDefault: true } : entry.model));
		return { models, contextWindowById };
	} catch {
		return { models: [], contextWindowById };
	}
}

export function mapCodexServerModel(
	raw: unknown,
	contextWindowById?: ReadonlyMap<string, number>,
): ExternalModelConfig | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const id =
		typeof rec.model === "string" && rec.model.trim()
			? rec.model.trim()
			: typeof rec.id === "string" && rec.id.trim()
				? rec.id.trim()
				: "";
	if (!id) return undefined;
	const name = typeof rec.displayName === "string" && rec.displayName.trim() ? rec.displayName.trim() : id;
	const description =
		typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
	const rawEfforts = Array.isArray(rec.supportedReasoningEfforts) ? rec.supportedReasoningEfforts : [];
	const efforts: ThinkingLevel[] = [];
	for (const entry of rawEfforts) {
		const option = asRecord(entry);
		const mapped = mapCodexEffortToThinkingLevel(option?.reasoningEffort);
		if (mapped && !efforts.includes(mapped)) efforts.push(mapped);
	}
	const defaultThinkingLevel = mapCodexEffortToThinkingLevel(rec.defaultReasoningEffort);
	if (defaultThinkingLevel && !efforts.includes(defaultThinkingLevel)) {
		efforts.unshift(defaultThinkingLevel);
	}
	const input: ("text" | "image")[] = Array.isArray(rec.inputModalities)
		? rec.inputModalities.filter((item): item is "text" | "image" => item === "text" || item === "image")
		: ["text", "image"];
	const rawWindow =
		typeof rec.contextWindow === "number" && Number.isInteger(rec.contextWindow) && rec.contextWindow > 0
			? rec.contextWindow
			: (contextWindowById?.get(id) ?? 200_000);
	const serviceTiers = normalizeServiceTiers(rec.serviceTiers) ?? normalizeServiceTiers(rec.additionalSpeedTiers);
	const defaultServiceTier =
		typeof rec.defaultServiceTier === "string" && rec.defaultServiceTier.trim()
			? rec.defaultServiceTier.trim()
			: undefined;
	return {
		id,
		name,
		...(description ? { description } : {}),
		...(rec.isDefault === true ? { isDefault: true } : {}),
		...(efforts.length > 0 ? { thinkingLevels: efforts } : {}),
		...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
		...(serviceTiers && serviceTiers.length > 0 ? { serviceTiers } : {}),
		...(defaultServiceTier ? { defaultServiceTier } : {}),
		contextWindow: rawWindow,
		input: input.length > 0 ? input : ["text"],
	};
}

export async function listCodexSkillsFromTransport(
	transport: JsonRpcStdioTransport,
	cwd: string,
	timeoutMs = 6_000,
): Promise<ExternalSlashCommand[]> {
	try {
		const resp = asRecord(await transport.request("skills/list", { cwds: [cwd] }, { timeoutMs }));
		const entries = Array.isArray(resp?.data) ? resp.data : [];
		const out: ExternalSlashCommand[] = [];
		const seen = new Set<string>();
		for (const entry of entries) {
			const rec = asRecord(entry);
			const skills = Array.isArray(rec?.skills) ? rec.skills : [];
			for (const rawSkill of skills) {
				const skill = asRecord(rawSkill);
				if (!skill || skill.enabled === false) continue;
				const name = typeof skill.name === "string" ? skill.name.trim().replace(/^\/+/, "") : "";
				const path = typeof skill.path === "string" ? skill.path.trim() : "";
				if (!name || seen.has(name)) continue;
				seen.add(name);
				const iface = asRecord(skill.interface);
				const description =
					typeof iface?.shortDescription === "string" && iface.shortDescription.trim()
						? iface.shortDescription.trim()
						: typeof skill.shortDescription === "string" && skill.shortDescription.trim()
							? skill.shortDescription.trim()
							: typeof skill.description === "string"
								? skill.description.trim()
								: "";
				out.push({
					name,
					description,
					source: "codex-skill",
					...(path ? { path } : {}),
				});
			}
		}
		return out;
	} catch {
		return [];
	}
}

export async function readCodexAccountEmailFromTransport(
	transport: JsonRpcStdioTransport,
	timeoutMs = 4_000,
): Promise<string | undefined> {
	try {
		const resp = asRecord(await transport.request("account/read", {}, { timeoutMs }));
		const account = asRecord(resp?.account);
		if (typeof account?.email === "string" && account.email.trim()) return account.email.trim();
		if (typeof account?.type === "string" && account.type.trim()) return account.type.trim();
		return undefined;
	} catch {
		return undefined;
	}
}

export async function listCodexModelsFromTransport(
	transport: JsonRpcStdioTransport,
	contextWindowById?: ReadonlyMap<string, number>,
): Promise<ExternalModelConfig[]> {
	const discovered: ExternalModelConfig[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 5; page++) {
		const resp = asRecord(await transport.request("model/list", cursor ? { cursor } : {}));
		const items = Array.isArray(resp?.data) ? resp.data : [];
		for (const item of items) {
			const rec = asRecord(item);
			if (rec?.hidden === true) continue;
			const mapped = mapCodexServerModel(rec, contextWindowById);
			if (mapped && !discovered.some((existing) => existing.id === mapped.id)) {
				discovered.push(mapped);
			}
		}
		cursor = typeof resp?.nextCursor === "string" && resp.nextCursor ? resp.nextCursor : undefined;
		if (!cursor) break;
	}
	return discovered;
}

export class ExternalAgentsService {
	private readonly filePath: string;
	private readonly codexHome?: string;
	private config: ExternalAgentsConfig;
	private queue: Promise<void> = Promise.resolve();
	private codexRefreshPromise?: Promise<ExternalModelConfig[] | undefined>;
	private lastCodexRefreshAttemptMs = 0;
	private readonly acpRefreshPromises = new Map<string, Promise<void>>();
	private readonly lastAcpRefreshAttemptById = new Map<string, number>();

	private constructor(filePath: string, config: ExternalAgentsConfig, codexHome?: string) {
		this.filePath = filePath;
		this.config = config;
		this.codexHome = codexHome;
	}

	static async open(agentDir: string, options?: { codexHome?: string }): Promise<ExternalAgentsService> {
		const filePath = join(agentDir, "web-harness", "external-agents.json");
		const codexHome = resolveDefaultCodexHome(options?.codexHome);
		let config: ExternalAgentsConfig;
		let dirty = false;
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
				throw error;
			}
		}
		const service = new ExternalAgentsService(filePath, config, codexHome);
		await service.applyLocalCodexCache({ forcePopulate: Boolean(options?.codexHome), persistIfChanged: dirty });
		return service;
	}

	private async readLocalCacheForCurrentCommand() {
		if (!this.codexHome) return undefined;
		// Avoid leaking host ~/.codex models when tests or users configure a non-codex custom wrapper binary.
		const cmdBase = this.config.codex.command.trim().split(/[\\/]/).pop();
		if (cmdBase !== "codex" && this.codexHome === resolveDefaultCodexHome()) return undefined;
		return readCodexLocalModelsCache(this.codexHome);
	}

	private async applyLocalCodexCache(options?: {
		forcePopulate?: boolean;
		persistIfChanged?: boolean;
	}): Promise<boolean> {
		const cache = await this.readLocalCacheForCurrentCommand();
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
		const next = this.queue.then(op);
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
			const nextEnabled = patch.enabled ?? current.enabled;
			const commandChanged =
				command !== current.command || JSON.stringify(nextArgs) !== JSON.stringify(current.args);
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
				sandbox: patch.sandbox !== undefined ? normalizeSandbox(patch.sandbox) : current.sandbox,
				defaultApprovalMode: patch.defaultApprovalMode ?? current.defaultApprovalMode,
				models: nextModels,
				...(current.lastProbedAt && !commandChanged ? { lastProbedAt: current.lastProbedAt } : {}),
			};
			const nextConfig: ExternalAgentsConfig = { ...this.config, codex: nextCodex };
			await writeAtomicJson(this.filePath, nextConfig);
			this.config = nextConfig;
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
				!!existing && (command !== existing.command || JSON.stringify(nextArgs) !== JSON.stringify(existing.args));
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
			const installDir = input.installDir ?? existing?.installDir;
			const nextAgent: AcpAgentConfig = {
				id,
				name,
				enabled: input.enabled,
				command,
				args: nextArgs,
				env: normalizeEnv(input.env),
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
				...(!commandChanged && existing?.commands ? { commands: existing.commands } : {}),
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
			if (
				resolvedId &&
				!isPlaceholderExternalModelId(resolvedId) &&
				agent.models.length > 0 &&
				!agent.models.some((model) => model.id === resolvedId)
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
			return {
				contextWindow: found.contextWindow ?? 200_000,
				thinkingLevels:
					found.thinkingLevels && found.thinkingLevels.length > 0 ? [...found.thinkingLevels] : ["off"],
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
			});
			if (agent.enabled) {
				for (const model of agent.models) {
					models.push({
						provider,
						id: model.id,
						name: model.name ?? agent.name,
						...(model.isDefault ? { isDefault: true } : {}),
						contextWindow: model.contextWindow ?? 200_000,
						thinkingLevels:
							model.thinkingLevels && model.thinkingLevels.length > 0 ? [...model.thinkingLevels] : ["off"],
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
			modelConfigId?: string;
			thoughtConfigId?: string;
			modeConfigId?: string;
			modes?: AcpModeOption[];
			defaultModeId?: string;
			configOptions?: AcpConfigOption[];
			commands?: ExternalSlashCommand[];
			authMethods?: AcpAuthMethod[];
			authRequired?: boolean;
			markProbed?: boolean;
		},
	): Promise<void> {
		await this.enqueue(async () => {
			const existing = this.getAcpAgent(agentId);
			if (!existing) return;
			const nextModels =
				discovery.models && discovery.models.length > 0
					? normalizeModelList(discovery.models, existing.models)
					: existing.models;
			const nextCommands =
				discovery.commands !== undefined ? normalizeCommandList(discovery.commands) : existing.commands;
			const nextModes = discovery.modes !== undefined ? normalizeModeList(discovery.modes) : existing.modes;
			const nextConfigOptions =
				discovery.configOptions !== undefined
					? normalizeConfigOptions(discovery.configOptions)
					: existing.configOptions;
			const nextAuthMethods =
				discovery.authMethods !== undefined ? normalizeAuthMethods(discovery.authMethods) : existing.authMethods;
			const nextAgent: AcpAgentConfig = {
				...existing,
				models: nextModels,
				...(discovery.modelConfigId ? { modelConfigId: discovery.modelConfigId } : {}),
				...(discovery.thoughtConfigId ? { thoughtConfigId: discovery.thoughtConfigId } : {}),
				...(discovery.modeConfigId ? { modeConfigId: discovery.modeConfigId } : {}),
				...(nextModes ? { modes: nextModes } : {}),
				...(discovery.defaultModeId ? { defaultModeId: discovery.defaultModeId } : {}),
				...(nextConfigOptions ? { configOptions: nextConfigOptions } : {}),
				...(nextCommands ? { commands: nextCommands } : {}),
				...(nextAuthMethods ? { authMethods: nextAuthMethods } : {}),
				...(discovery.authRequired !== undefined ? { authRequired: discovery.authRequired } : {}),
				...(discovery.markProbed ? { lastProbedAt: new Date().toISOString() } : {}),
			};
			if (discovery.commands !== undefined && nextCommands === undefined) {
				delete nextAgent.commands;
			}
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
	}

	async recordCodexModels(
		models: ExternalModelConfig[],
		extras?: { skills?: ExternalSlashCommand[]; accountEmail?: string },
	): Promise<void> {
		const cleaned = stripLegacyCodexPlaceholder(models);
		if (cleaned.length === 0 && !extras?.skills && !extras?.accountEmail) return;
		const localCache = cleaned.length > 0 ? await this.readLocalCacheForCurrentCommand() : undefined;
		const enriched = cleaned.map((entry) => {
			const cachedWindow = localCache?.contextWindowById.get(entry.id);
			if (cachedWindow && (entry.contextWindow === undefined || entry.contextWindow === 200_000)) {
				return { ...entry, contextWindow: cachedWindow };
			}
			return entry;
		});
		await this.enqueue(async () => {
			const nextSkills =
				extras?.skills !== undefined ? normalizeCommandList(extras.skills) : this.config.codex.skills;
			const nextCodex: CodexAppServerConfig = {
				...this.config.codex,
				...(enriched.length > 0 ? { models: normalizeModelList(enriched, []) } : {}),
				...(nextSkills ? { skills: nextSkills } : {}),
				...(extras?.accountEmail ? { accountEmail: extras.accountEmail } : {}),
				lastProbedAt: new Date().toISOString(),
			};
			if (extras?.skills !== undefined && nextSkills === undefined) {
				delete nextCodex.skills;
			}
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
		return !hasRealModels || agent.commands === undefined;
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

		await Promise.allSettled(
			targets.map((agent) => {
				const running = this.acpRefreshPromises.get(agent.id);
				if (running) return running;
				this.lastAcpRefreshAttemptById.set(agent.id, Date.now());
				const task = this.probe({ runtime: "acp", id: agent.id, save: true }, cwd, timeoutMs)
					.then(() => undefined)
					.catch(() => undefined)
					.finally(() => {
						this.acpRefreshPromises.delete(agent.id);
					});
				this.acpRefreshPromises.set(agent.id, task);
				return task;
			}),
		);
	}

	private async runTerminalAuthCommand(
		command: string,
		args: readonly string[],
		cwd: string,
		env: Record<string, string> | undefined,
		timeoutMs: number,
	): Promise<{ ok: boolean; error?: string }> {
		return new Promise((resolveRun) => {
			const child = spawn(command, [...args], {
				cwd,
				env: { ...process.env, ...env },
				stdio: ["ignore", "pipe", "pipe"],
				shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(command),
			});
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
					clientCapabilities: {
						fs: { readTextFile: true, writeTextFile: true },
						terminal: true,
						elicitation: { form: {}, url: {} },
						auth: { terminal: true },
						_meta: { "terminal-auth": true },
					},
					clientInfo: { name: "hasilan-code", title: "Hasilan Code", version: "0.1.0" },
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

	async probe(
		request:
			| { runtime: "codex-app-server"; command?: string; args?: string[]; save?: boolean }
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
			if (!command) {
				return { ok: false, runtime: "codex-app-server", error: "Codex コマンドが空です。" };
			}
			const transport = new JsonRpcStdioTransport({
				command,
				args: [...args, "app-server", "--stdio"],
				cwd,
				omitJsonrpcHeader: true,
				defaultTimeoutMs: timeoutMs,
			});
			try {
				const init = asRecord(
					await transport.request("initialize", {
						clientInfo: { name: "hasilan-code", title: "Hasilan Code", version: "0.1.0" },
						capabilities: { experimentalApi: true },
					}),
				);
				const localCache = await this.readLocalCacheForCurrentCommand();
				const [discovered, skills, accountEmail] = await Promise.all([
					listCodexModelsFromTransport(transport, localCache?.contextWindowById),
					listCodexSkillsFromTransport(transport, cwd),
					readCodexAccountEmailFromTransport(transport),
				]);
				if ((discovered.length > 0 || skills.length > 0 || accountEmail) && request.save !== false) {
					await this.recordCodexModels(discovered, { skills, accountEmail });
				}
				return {
					ok: true,
					runtime: "codex-app-server",
					agentName: "Codex App Server",
					version: typeof init?.userAgent === "string" ? init.userAgent : undefined,
					models: discovered,
					commands: [...CODEX_BUILTIN_COMMANDS, ...skills],
					...(accountEmail ? { accountEmail } : {}),
				};
			} catch (error) {
				return {
					ok: false,
					runtime: "codex-app-server",
					error: error instanceof Error ? error.message : String(error),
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
					const parsed = parseAcpSessionDiscovery(update, { contextWindow: discoveredContextWindow });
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
					clientCapabilities: {
						fs: { readTextFile: true, writeTextFile: true },
						terminal: true,
						elicitation: { form: {}, url: {} },
						auth: { terminal: true },
						_meta: { "terminal-auth": true },
					},
					clientInfo: { name: "hasilan-code", title: "Hasilan Code", version: "0.1.0" },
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
			if (sessionCaps?.close) capabilities.push("close");
			if (sessionCaps?.delete) capabilities.push("delete");
			if (sessionCaps?.list) capabilities.push("list");
			const promptCaps = asRecord(capsRec?.promptCapabilities);
			const supportsImages = promptCaps?.image === true;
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
					await transport.request(
						"authenticate",
						{ methodId: request.authenticateMethodId },
						{ timeoutMs: Math.max(45_000, timeoutMs) },
					);
				}
			}

			let authRequired = false;
			let sessionWarning: string | undefined;
			try {
				const created = await transport.request(
					"session/new",
					{ cwd, mcpServers: [] },
					{ timeoutMs: Math.min(12_000, timeoutMs) },
				);
				if (discoveredCommands === undefined || discoveredContextWindow === undefined) {
					await new Promise<void>((resolveWait) => {
						resolveNotificationsWait = resolveWait;
						setTimeout(resolveWait, 500).unref();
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

			if (savedAgent && request.save !== false) {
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
					authRequired,
					markProbed: true,
				});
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
				version: typeof agentInfo?.version === "string" ? agentInfo.version : undefined,
				capabilities,
				...(discoveredModels.length > 0 ? { models: discoveredModels } : {}),
				...(discoveredCommands !== undefined ? { commands: discoveredCommands } : {}),
				...(discoveredModes?.length ? { modes: discoveredModes } : {}),
				...(defaultModeId ? { defaultModeId } : {}),
				...(discoveredConfigOptions?.length ? { configOptions: discoveredConfigOptions } : {}),
				...(authMethods.length > 0 ? { authMethods } : {}),
				...(authRequired ? { authRequired: true } : {}),
				...(sessionWarning ? { sessionWarning } : {}),
			};
		} catch (error) {
			return {
				ok: false,
				runtime: "acp",
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			transport.dispose();
		}
	}
}
