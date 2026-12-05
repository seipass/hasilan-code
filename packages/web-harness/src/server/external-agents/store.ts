import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import {
	ACP_AGENT_ID_PATTERN,
	type AcpAgentConfig,
	type AcpInstallMethod,
	acpProviderId,
	CODEX_APP_SERVER_PROVIDER,
	type CodexAppServerConfig,
	DEFAULT_CODEX_MODELS,
	defaultExternalAgentsConfig,
	type ExternalAgentsConfig,
	type ExternalApprovalMode,
	type ExternalModelConfig,
	type ExternalProbeResult,
	type ExternalRuntimeKind,
	isCodexAppServerProvider,
	parseAcpProviderId,
} from "../../shared/external-agents.ts";
import { JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";
import { asRecord } from "./message-builder.ts";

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
		models.push({
			id,
			...(typeof rec?.name === "string" && rec.name.trim() ? { name: rec.name.trim() } : { name: id }),
			...(typeof rec?.description === "string" && rec.description.trim()
				? { description: rec.description.trim() }
				: {}),
			...(thinkingLevels && thinkingLevels.length > 0 ? { thinkingLevels } : {}),
			...(defaultThinking ? { defaultThinkingLevel: defaultThinking } : {}),
			...(typeof rec?.contextWindow === "number" && Number.isInteger(rec.contextWindow) && rec.contextWindow > 0
				? { contextWindow: rec.contextWindow }
				: {}),
			...(input && input.length > 0 ? { input } : {}),
		});
	}
	return models.length > 0 ? models : fallback.map((entry) => structuredClone(entry));
}

function normalizeApprovalMode(value: unknown, fallback: ExternalApprovalMode): ExternalApprovalMode {
	return value === "auto" || value === "ask" ? value : fallback;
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
	const codex: CodexAppServerConfig = {
		enabled: Boolean(rawCodex?.enabled),
		command: typeof rawCodex?.command === "string" && rawCodex.command.trim() ? rawCodex.command.trim() : "codex",
		args: normalizeStringArray(rawCodex?.args),
		sandbox: normalizeSandbox(rawCodex?.sandbox),
		defaultApprovalMode: normalizeApprovalMode(rawCodex?.defaultApprovalMode, "ask"),
		models: normalizeModelList(rawCodex?.models, DEFAULT_CODEX_MODELS),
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
				{ id: "default", name, contextWindow: 200_000, thinkingLevels: ["off"] },
			];
			acp.push({
				id,
				name,
				enabled: agent?.enabled !== false,
				command,
				args: normalizeStringArray(agent?.args),
				env: normalizeEnv(agent?.env),
				defaultApprovalMode: normalizeApprovalMode(agent?.defaultApprovalMode, "ask"),
				models: normalizeModelList(agent?.models, defaultModels),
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

export function mapCodexServerModel(raw: unknown): ExternalModelConfig | undefined {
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
	return {
		id,
		name,
		...(description ? { description } : {}),
		...(efforts.length > 0 ? { thinkingLevels: efforts } : {}),
		...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
		contextWindow: 200_000,
		input: input.length > 0 ? input : ["text"],
	};
}

export class ExternalAgentsService {
	private readonly filePath: string;
	private config: ExternalAgentsConfig;
	private queue: Promise<void> = Promise.resolve();

	private constructor(filePath: string, config: ExternalAgentsConfig) {
		this.filePath = filePath;
		this.config = config;
	}

	static async open(agentDir: string): Promise<ExternalAgentsService> {
		const filePath = join(agentDir, "web-harness", "external-agents.json");
		let parsed: unknown;
		try {
			const text = await readFile(filePath, "utf8");
			parsed = JSON.parse(text);
		} catch (error) {
			if (
				typeof error === "object" &&
				error !== null &&
				"code" in error &&
				(error as { code?: string }).code === "ENOENT"
			) {
				return new ExternalAgentsService(filePath, defaultExternalAgentsConfig());
			}
			throw error;
		}
		return new ExternalAgentsService(filePath, normalizeStoredConfig(parsed));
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

	async updateCodex(patch: {
		enabled?: boolean;
		command?: string;
		args?: string[];
		sandbox?: CodexAppServerConfig["sandbox"];
		defaultApprovalMode?: ExternalApprovalMode;
		models?: ExternalModelConfig[];
	}): Promise<ExternalAgentsConfig> {
		return this.enqueue(async () => {
			const current = this.config.codex;
			const command = patch.command !== undefined ? patch.command.trim() : current.command;
			if (!command) throw new ExternalAgentsValidationError("Codex コマンドを入力してください。");
			const nextCodex: CodexAppServerConfig = {
				enabled: patch.enabled ?? current.enabled,
				command,
				args: patch.args !== undefined ? normalizeStringArray(patch.args) : [...current.args],
				sandbox: patch.sandbox !== undefined ? normalizeSandbox(patch.sandbox) : current.sandbox,
				defaultApprovalMode: patch.defaultApprovalMode ?? current.defaultApprovalMode,
				models:
					patch.models !== undefined ? normalizeModelList(patch.models, DEFAULT_CODEX_MODELS) : current.models,
				...(current.lastProbedAt ? { lastProbedAt: current.lastProbedAt } : {}),
			};
			const nextConfig: ExternalAgentsConfig = { ...this.config, codex: nextCodex };
			await writeAtomicJson(this.filePath, nextConfig);
			this.config = nextConfig;
			return this.getConfig();
		});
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
			const defaultModels: ExternalModelConfig[] = [
				{ id: "default", name, contextWindow: 200_000, thinkingLevels: ["off"] },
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
				args: normalizeStringArray(input.args),
				env: normalizeEnv(input.env),
				defaultApprovalMode: input.defaultApprovalMode,
				models:
					input.models !== undefined
						? normalizeModelList(input.models, defaultModels)
						: (existing?.models ?? defaultModels),
				...(existing?.lastProbedAt ? { lastProbedAt: existing.lastProbedAt } : {}),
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
			if (modelId && agent.models.length > 0 && !agent.models.some((model) => model.id === modelId)) {
				throw new ExternalAgentsValidationError(`ACP モデル (${modelId}) が見つかりません。`);
			}
			return;
		}
		throw new ExternalAgentsValidationError(`不明な外部エージェントプロバイダーです: ${provider}`);
	}

	getModelInfo(
		provider: string,
		modelId: string,
	): { contextWindow: number; thinkingLevels: ThinkingLevel[]; runtime: ExternalRuntimeKind } | undefined {
		if (isCodexAppServerProvider(provider)) {
			if (!this.config.codex.enabled) return undefined;
			const found =
				this.config.codex.models.find((entry) => entry.id === modelId) ??
				this.config.codex.models[0] ??
				DEFAULT_CODEX_MODELS[0];
			return {
				contextWindow: found.contextWindow ?? 200_000,
				thinkingLevels:
					found.thinkingLevels && found.thinkingLevels.length > 0
						? [...found.thinkingLevels]
						: ["low", "medium", "high", "xhigh"],
				runtime: "codex-app-server",
			};
		}
		const acpId = parseAcpProviderId(provider);
		if (acpId) {
			const agent = this.getAcpAgent(acpId);
			if (!agent || !agent.enabled) return undefined;
			const found = agent.models.find((entry) => entry.id === modelId);
			if (!found) return undefined;
			return {
				contextWindow: found.contextWindow ?? 200_000,
				thinkingLevels:
					found.thinkingLevels && found.thinkingLevels.length > 0 ? [...found.thinkingLevels] : ["off"],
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
		}[];
		models: {
			provider: string;
			id: string;
			name: string;
			contextWindow: number;
			thinkingLevels: ThinkingLevel[];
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
		}[] = [];
		const models: {
			provider: string;
			id: string;
			name: string;
			contextWindow: number;
			thinkingLevels: ThinkingLevel[];
			input: ("text" | "image")[];
			runtime: ExternalRuntimeKind;
		}[] = [];

		providers.push({
			id: CODEX_APP_SERVER_PROVIDER,
			name: "Codex App Server",
			configured: this.config.codex.enabled,
			runtime: "codex-app-server",
			description: `${this.config.codex.command} app-server`,
		});
		if (this.config.codex.enabled) {
			for (const model of this.config.codex.models) {
				models.push({
					provider: CODEX_APP_SERVER_PROVIDER,
					id: model.id,
					name: model.name ?? model.id,
					contextWindow: model.contextWindow ?? 200_000,
					thinkingLevels:
						model.thinkingLevels && model.thinkingLevels.length > 0
							? [...model.thinkingLevels]
							: ["low", "medium", "high", "xhigh"],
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
			});
			if (agent.enabled) {
				for (const model of agent.models) {
					models.push({
						provider,
						id: model.id,
						name: model.name ?? agent.name,
						contextWindow: model.contextWindow ?? 200_000,
						thinkingLevels:
							model.thinkingLevels && model.thinkingLevels.length > 0 ? [...model.thinkingLevels] : ["off"],
						input: model.input ? [...model.input] : ["text"],
						runtime: "acp",
					});
				}
			}
		}
		return { providers, models };
	}

	async recordCodexModels(models: ExternalModelConfig[]): Promise<void> {
		if (models.length === 0) return;
		await this.enqueue(async () => {
			const nextConfig: ExternalAgentsConfig = {
				...this.config,
				codex: {
					...this.config.codex,
					models: normalizeModelList(models, DEFAULT_CODEX_MODELS),
					lastProbedAt: new Date().toISOString(),
				},
			};
			await writeAtomicJson(this.filePath, nextConfig);
			this.config = nextConfig;
		});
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
			  },
		cwd: string,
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
				defaultTimeoutMs: 15_000,
			});
			try {
				const init = asRecord(
					await transport.request("initialize", {
						clientInfo: { name: "hasilan-code", title: "Hasilan Code", version: "0.1.0" },
						capabilities: { experimentalApi: true },
					}),
				);
				const discovered: ExternalModelConfig[] = [];
				let cursor: string | null | undefined;
				for (let page = 0; page < 5; page++) {
					const resp = asRecord(await transport.request("model/list", cursor ? { cursor } : {}));
					const items = Array.isArray(resp?.data) ? resp.data : [];
					for (const item of items) {
						const rec = asRecord(item);
						if (rec?.hidden === true) continue;
						const mapped = mapCodexServerModel(rec);
						if (mapped && !discovered.some((existing) => existing.id === mapped.id)) {
							discovered.push(mapped);
						}
					}
					cursor = typeof resp?.nextCursor === "string" && resp.nextCursor ? resp.nextCursor : undefined;
					if (!cursor) break;
				}
				const modelsToSave = discovered.length > 0 ? discovered : undefined;
				if (modelsToSave && request.save !== false) {
					await this.recordCodexModels(modelsToSave);
				}
				return {
					ok: true,
					runtime: "codex-app-server",
					agentName: "Codex App Server",
					version: typeof init?.userAgent === "string" ? init.userAgent : undefined,
					models: discovered,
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
			defaultTimeoutMs: 15_000,
		});
		try {
			const init = asRecord(
				await transport.request("initialize", {
					protocolVersion: 1,
					clientCapabilities: {
						fs: { readTextFile: true, writeTextFile: true },
						terminal: true,
					},
					clientInfo: { name: "hasilan-code", title: "Hasilan Code", version: "0.1.0" },
				}),
			);
			const agentInfo = asRecord(init?.agentInfo);
			const capsRec = asRecord(init?.agentCapabilities);
			const capabilities: string[] = [];
			if (capsRec?.loadSession === true) capabilities.push("loadSession");
			const promptCaps = asRecord(capsRec?.promptCapabilities);
			if (promptCaps?.image === true) capabilities.push("image");
			if (promptCaps?.embeddedContext === true) capabilities.push("embeddedContext");
			const mcpCaps = asRecord(capsRec?.mcpCapabilities);
			if (mcpCaps?.http === true) capabilities.push("mcp:http");
			if (mcpCaps?.sse === true) capabilities.push("mcp:sse");
			if (savedAgent && request.save !== false) {
				await this.enqueue(async () => {
					const nextConfig: ExternalAgentsConfig = {
						...this.config,
						acp: this.config.acp.map((entry) =>
							entry.id === savedAgent.id ? { ...entry, lastProbedAt: new Date().toISOString() } : entry,
						),
					};
					await writeAtomicJson(this.filePath, nextConfig);
					this.config = nextConfig;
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
