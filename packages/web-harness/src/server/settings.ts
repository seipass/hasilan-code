import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import { getSupportedThinkingLevels } from "@hasilan-code/pi-ai";
import type { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { type AgentModels, agentModelsSchema } from "../shared/agent-categories.ts";
import type {
	AcpConfigOption,
	AcpModeOption,
	ExternalRuntimeKind,
	ExternalServiceTier,
	ExternalSlashCommand,
} from "../shared/external-agents.ts";
import {
	MINIMAL_TOOL_IDS,
	type MinimalModeSettings,
	minimalModeSettingsSchema,
	normalizeMinimalTools,
} from "../shared/harness-mode.ts";
import { type JevSelection, type JevStatus, jevSelectionSchema } from "../shared/workspace-routing.ts";
import type { ExternalAgentsService } from "./external-agents/store.ts";

export const searchProviderSchema = Type.Union([
	Type.Literal("brave"),
	Type.Literal("tavily"),
	Type.Literal("exa"),
	Type.Literal("firecrawl"),
	Type.Literal("rustxng"),
]);
export type SearchProviderId = Static<typeof searchProviderSchema>;
export const DEFAULT_RUSTXNG_URL = "http://127.0.0.1:8888";
export class SettingsValidationError extends Error {}

function normalizeRustxngUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		throw new SettingsValidationError("RustXNGの接続先にはHTTPまたはHTTPSのURLを指定してください。");
	}
	if (
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new SettingsValidationError("RustXNGの接続先には認証情報・クエリ・フラグメントを含めないでください。");
	return url.href.replace(/\/$/, "");
}
export const settingsPatchSchema = Type.Object(
	{
		agentModels: Type.Optional(agentModelsSchema),
		jev: Type.Optional(
			Type.Object({ model: Type.Union([jevSelectionSchema, Type.Null()]) }, { additionalProperties: false }),
		),
		jevComputer: Type.Optional(
			Type.Object({ textModel: Type.Union([jevSelectionSchema, Type.Null()]) }, { additionalProperties: false }),
		),
		translation: Type.Optional(
			Type.Object(
				{
					language: Type.String({ minLength: 1, maxLength: 80 }),
					model: Type.Union([jevSelectionSchema, Type.Null()]),
				},
				{ additionalProperties: false },
			),
		),
		search: Type.Optional(
			Type.Object(
				{
					defaultProvider: Type.Optional(searchProviderSchema),
					rustxngUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
				},
				{ additionalProperties: false },
			),
		),
		teams: Type.Optional(
			Type.Object(
				{
					maxConcurrentAgents: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
					maxDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
				},
				{ additionalProperties: false },
			),
		),
		minimalMode: Type.Optional(minimalModeSettingsSchema),
	},
	{ additionalProperties: false },
);
export type SettingsPatch = Static<typeof settingsPatchSchema>;
export interface HarnessSettings {
	agentModels?: AgentModels;
	jev?: { model?: JevSelection };
	jevComputer?: { textModel: JevSelection };
	translation?: { language: string; model?: JevSelection };
	search: { defaultProvider: SearchProviderId; rustxngUrl?: string };
	teams: { maxConcurrentAgents: number; maxDepth: number };
	minimalMode?: MinimalModeSettings;
}
export interface SettingsSnapshot extends HarnessSettings {
	search: HarnessSettings["search"] & { configured: Record<SearchProviderId, boolean> };
	jev: JevStatus;
	minimalMode: MinimalModeSettings;
}
export interface ModelCatalog {
	classifiers: { provider: string; id: string; name: string }[];
	providers: {
		id: string;
		name: string;
		configured: boolean;
		apiKey?: boolean;
		oauth?: { label: string };
		runtime?: "native" | ExternalRuntimeKind;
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
		thinkingLevels?: ThinkingLevel[];
		defaultThinkingLevel?: ThinkingLevel;
		serviceTiers?: ExternalServiceTier[];
		defaultServiceTier?: string;
		input: string[];
		runtime?: "native" | ExternalRuntimeKind;
	}[];
}
/** Exposes catalogue and credential writes without access to saved secrets. */
export type SettingsModelRuntime = Pick<
	ModelRuntime,
	"getProviders" | "getModels" | "getModelsOfType" | "hasConfiguredAuth" | "saveApiKey"
> & { refresh?: ModelRuntime["refresh"] };

const settingsFileSchema = Type.Object(
	{
		schemaVersion: Type.Literal(1),
		agentModels: Type.Optional(agentModelsSchema),
		jev: Type.Optional(Type.Object({ model: jevSelectionSchema }, { additionalProperties: false })),
		jevComputer: Type.Optional(Type.Object({ textModel: jevSelectionSchema }, { additionalProperties: false })),
		translation: Type.Optional(
			Type.Object(
				{ language: Type.String({ minLength: 1, maxLength: 80 }), model: Type.Optional(jevSelectionSchema) },
				{ additionalProperties: false },
			),
		),
		search: Type.Object(
			{
				defaultProvider: searchProviderSchema,
				rustxngUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
			},
			{ additionalProperties: false },
		),
		teams: Type.Object(
			{
				maxConcurrentAgents: Type.Integer({ minimum: 1, maximum: 32 }),
				maxDepth: Type.Integer({ minimum: 1, maximum: 8 }),
			},
			{ additionalProperties: false },
		),
		minimalMode: Type.Optional(minimalModeSettingsSchema),
	},
	{ additionalProperties: true },
);
const KNOWN_SETTINGS_KEYS: ReadonlySet<string> = new Set([
	"schemaVersion",
	"agentModels",
	"jev",
	"jevComputer",
	"translation",
	"search",
	"teams",
	"minimalMode",
]);
const credentialsSchema = Type.Object(
	{
		schemaVersion: Type.Literal(1),
		search: Type.Object(
			{
				brave: Type.Optional(Type.String({ minLength: 1 })),
				tavily: Type.Optional(Type.String({ minLength: 1 })),
				exa: Type.Optional(Type.String({ minLength: 1 })),
				firecrawl: Type.Optional(Type.String({ minLength: 1 })),
			},
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false },
);

async function readJson(path: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw new Error(`Cannot read ${path}; repair the file before starting the Web harness`);
	}
}

async function saveJson(path: string, data: unknown): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

export class SettingsService {
	private readonly directory: string;
	private readonly cwd?: string;
	private readonly modelRuntime: SettingsModelRuntime;
	private readonly getExternalAgents?: () => ExternalAgentsService | undefined;
	private settings: HarnessSettings;
	private readonly extraFields: Record<string, unknown>;
	private credentials: Partial<Record<SearchProviderId, string>>;
	private queue: Promise<void> = Promise.resolve();

	private get externalAgents(): ExternalAgentsService | undefined {
		return this.getExternalAgents?.();
	}

	private constructor(
		directory: string,
		modelRuntime: SettingsModelRuntime,
		settings: HarnessSettings,
		credentials: Partial<Record<SearchProviderId, string>>,
		extraFields: Record<string, unknown>,
		externalAgents?: ExternalAgentsService | (() => ExternalAgentsService | undefined),
		cwd?: string,
	) {
		this.directory = directory;
		this.cwd = cwd;
		this.modelRuntime = modelRuntime;
		this.getExternalAgents = typeof externalAgents === "function" ? externalAgents : () => externalAgents;
		this.settings = settings;
		this.credentials = credentials;
		this.extraFields = extraFields;
	}

	static async open(
		agentDir: string,
		modelRuntime: SettingsModelRuntime,
		externalAgents?: ExternalAgentsService | (() => ExternalAgentsService | undefined),
		cwd?: string,
	): Promise<SettingsService> {
		const directory = join(agentDir, "web-harness");
		// Windows inherits the private application's directory ACL.
		await mkdir(directory, { recursive: true, mode: 0o700 });
		if (process.platform !== "win32") await chmod(directory, 0o700);
		const [storedSettings, savedCredentials] = await Promise.all([
			readJson(join(directory, "settings.json")),
			readJson(join(directory, "credentials.json")),
		]);
		let savedSettings = storedSettings;
		if (savedSettings && typeof savedSettings === "object" && "llm" in savedSettings) {
			// Retire the saved model default without changing the remaining settings format.
			const currentSettings: Record<string, unknown> = { ...savedSettings };
			delete currentSettings.llm;
			savedSettings = currentSettings;
		}
		if (savedSettings !== undefined && !Check(settingsFileSchema, savedSettings))
			throw new Error("Invalid Web harness settings.json; repair the file before starting");
		if (savedCredentials !== undefined && !Check(credentialsSchema, savedCredentials))
			throw new Error("Invalid Web harness credentials.json; repair the file before starting");
		if (savedSettings?.search.rustxngUrl) normalizeRustxngUrl(savedSettings.search.rustxngUrl);
		const settings: HarnessSettings =
			savedSettings === undefined
				? {
						search: { defaultProvider: "brave" },
						teams: { maxConcurrentAgents: 4, maxDepth: 3 },
					}
				: {
						...(savedSettings.agentModels ? { agentModels: savedSettings.agentModels } : {}),
						search: savedSettings.search,
						...(savedSettings.translation ? { translation: savedSettings.translation } : {}),
						teams: savedSettings.teams,
						...(savedSettings.minimalMode
							? { minimalMode: { tools: normalizeMinimalTools(savedSettings.minimalMode.tools) } }
							: {}),
						...(savedSettings.jev ? { jev: savedSettings.jev } : {}),
						...(savedSettings.jevComputer ? { jevComputer: savedSettings.jevComputer } : {}),
					};
		const extraFields: Record<string, unknown> = {};
		if (savedSettings && typeof savedSettings === "object") {
			for (const [key, value] of Object.entries(savedSettings)) {
				if (!KNOWN_SETTINGS_KEYS.has(key)) extraFields[key] = value;
			}
		}
		if (savedCredentials !== undefined && process.platform !== "win32")
			await chmod(join(directory, "credentials.json"), 0o600);
		if (savedSettings !== storedSettings)
			await saveJson(join(directory, "settings.json"), { ...extraFields, schemaVersion: 1, ...settings });
		return new SettingsService(
			directory,
			modelRuntime,
			settings,
			savedCredentials?.search ?? {},
			extraFields,
			externalAgents,
			cwd,
		);
	}

	get(): SettingsSnapshot {
		return {
			...(this.settings.agentModels ? { agentModels: structuredClone(this.settings.agentModels) } : {}),
			translation: {
				...(this.settings.translation ?? { language: "日本語" }),
				...(this.settings.translation?.model ? { model: { ...this.settings.translation.model } } : {}),
			},
			search: {
				...this.settings.search,
				rustxngUrl: this.settings.search.rustxngUrl ?? DEFAULT_RUSTXNG_URL,
				configured: {
					brave: Boolean(this.credentials.brave),
					tavily: Boolean(this.credentials.tavily),
					exa: Boolean(this.credentials.exa),
					firecrawl: Boolean(this.credentials.firecrawl),
					rustxng: true,
				},
			},
			teams: { ...this.settings.teams },
			minimalMode: { tools: normalizeMinimalTools(this.settings.minimalMode?.tools) },
			...(this.settings.jevComputer
				? { jevComputer: { textModel: { ...this.settings.jevComputer.textModel } } }
				: {}),
			jev: {
				...(this.settings.jev?.model ? { model: { ...this.settings.jev.model } } : {}),
				configured:
					!!this.settings.jev?.model && this.modelRuntime.hasConfiguredAuth(this.settings.jev.model.provider),
			},
		};
	}

	patch(patch: unknown): Promise<SettingsSnapshot> {
		if (!Check(settingsPatchSchema, patch))
			return Promise.reject(
				new SettingsValidationError("Invalid settings; concurrency must be 1..32 and depth 1..8"),
			);
		return this.enqueue(async () => {
			for (const selection of Object.values(patch.agentModels ?? {})) {
				const model = this.modelRuntime
					.getModels()
					.find((entry) => entry.provider === selection.provider && entry.id === selection.id);
				if (
					!model ||
					!this.modelRuntime.hasConfiguredAuth(model.provider) ||
					!getSupportedThinkingLevels(model).includes(selection.thinkingLevel)
				) {
					throw new SettingsValidationError("認証済みのモデルと、対応するThinkingレベルを選択してください。");
				}
			}
			const rustxngUrl =
				patch.search?.rustxngUrl === undefined ? undefined : normalizeRustxngUrl(patch.search.rustxngUrl);
			if (patch.translation && !patch.translation.language.trim())
				throw new SettingsValidationError("母国語を入力してください。");
			if (
				patch.translation?.model &&
				!this.modelRuntime
					.getModels()
					.some(
						(model) =>
							model.provider === patch.translation?.model?.provider && model.id === patch.translation?.model?.id,
					)
			)
				throw new SettingsValidationError("利用できる翻訳・要約モデルを選択してください。");
			if (
				patch.jevComputer?.textModel &&
				!this.modelRuntime
					.getModels()
					.some(
						(model) =>
							model.provider === patch.jevComputer?.textModel?.provider &&
							model.id === patch.jevComputer?.textModel?.id,
					)
			)
				throw new SettingsValidationError("利用できる文章生成モデルを選択してください。");
			if (
				patch.jev?.model &&
				!this.modelRuntime
					.getModelsOfType("classifier")
					.some((model) => model.provider === patch.jev?.model?.provider && model.id === patch.jev?.model?.id)
			)
				throw new SettingsValidationError("利用できる判断モデルを選択してください。");
			if (patch.minimalMode?.tools.some((tool) => !MINIMAL_TOOL_IDS.has(tool)))
				throw new SettingsValidationError("Minimal モードに指定できないツールが含まれています。");
			const next: HarnessSettings = {
				...(patch.agentModels
					? { agentModels: patch.agentModels }
					: this.settings.agentModels
						? { agentModels: this.settings.agentModels }
						: {}),
				...(patch.translation
					? {
							translation: {
								language: patch.translation.language.trim(),
								...(patch.translation.model ? { model: patch.translation.model } : {}),
							},
						}
					: this.settings.translation
						? { translation: this.settings.translation }
						: {}),
				...(this.settings.jev ? { jev: this.settings.jev } : {}),
				...(this.settings.jevComputer ? { jevComputer: this.settings.jevComputer } : {}),
				search: { ...this.settings.search, ...patch.search, ...(rustxngUrl !== undefined ? { rustxngUrl } : {}) },
				teams: { ...this.settings.teams, ...patch.teams },
				...(patch.minimalMode
					? { minimalMode: { tools: normalizeMinimalTools(patch.minimalMode.tools) } }
					: this.settings.minimalMode
						? { minimalMode: { tools: normalizeMinimalTools(this.settings.minimalMode.tools) } }
						: {}),
			};
			if (patch.jev) {
				if (patch.jev.model) next.jev = { model: { ...patch.jev.model } };
				else delete next.jev;
			}
			if (patch.jevComputer) {
				if (patch.jevComputer.textModel) next.jevComputer = { textModel: { ...patch.jevComputer.textModel } };
				else delete next.jevComputer;
			}
			await saveJson(join(this.directory, "settings.json"), { ...this.extraFields, schemaVersion: 1, ...next });
			this.settings = next;
			return this.get();
		});
	}

	/** Host-only: never serialize this value into HTTP, WS, tool details, or logs. */
	getSearchKey(provider: SearchProviderId): string | undefined {
		return this.credentials[provider];
	}

	setSearchKey(provider: SearchProviderId, key: string): Promise<void> {
		if (provider !== "brave" && provider !== "tavily" && provider !== "exa" && provider !== "firecrawl")
			return Promise.reject(new SettingsValidationError("Unknown search provider"));
		if (typeof key !== "string" || !key.trim())
			return Promise.reject(
				new SettingsValidationError("API key must not be empty; use Delete to remove a saved key"),
			);
		return this.enqueue(async () => {
			const next = { ...this.credentials, [provider]: key.trim() };
			await saveJson(join(this.directory, "credentials.json"), { schemaVersion: 1, search: next });
			this.credentials = next;
		});
	}

	deleteSearchKey(provider: SearchProviderId): Promise<void> {
		if (provider !== "brave" && provider !== "tavily" && provider !== "exa" && provider !== "firecrawl")
			return Promise.reject(new Error("Unknown search provider"));
		return this.enqueue(async () => {
			const next = { ...this.credentials };
			delete next[provider];
			await saveJson(join(this.directory, "credentials.json"), { schemaVersion: 1, search: next });
			this.credentials = next;
		});
	}

	private lastModelRefresh = 0;
	/** Dynamic provider catalogs change without a release; refresh them at most once per interval. */
	async refreshModelsIfStale(maxAgeMs = 5 * 60_000): Promise<void> {
		const codexMissing =
			this.externalAgents?.getConfig().codex.enabled && this.externalAgents.getConfig().codex.models.length === 0;
		const acpPending = this.externalAgents?.hasAcpPendingDiscovery(maxAgeMs) ?? false;
		const due = Date.now() - this.lastModelRefresh >= maxAgeMs;
		if (!due && !codexMissing && !acpPending) return;
		if (due) this.lastModelRefresh = Date.now();
		await Promise.all([
			due
				? (async () => {
						try {
							// Force: an earlier empty/failed publication must not suppress the next attempt.
							await this.modelRuntime.refresh?.({ force: true });
						} catch {
							// Keep the last known catalog; the generated baseline still works.
						}
					})()
				: Promise.resolve(),
			this.externalAgents
				?.refreshCodexModels(this.cwd ?? process.cwd(), {
					minIntervalMs: maxAgeMs,
					timeoutMs: codexMissing ? 8_000 : 5_000,
				})
				.catch(() => undefined) ?? Promise.resolve(),
			this.externalAgents
				?.refreshAcpAgents(this.cwd ?? process.cwd(), {
					minIntervalMs: maxAgeMs,
					timeoutMs: 12_000,
				})
				.catch(() => undefined) ?? Promise.resolve(),
		]);
	}

	getModels(): ModelCatalog {
		const external = this.externalAgents?.toCatalogEntries();
		return {
			classifiers: this.modelRuntime
				.getModelsOfType("classifier")
				.map(({ provider, id, name }) => ({ provider, id, name })),
			providers: [
				...this.modelRuntime.getProviders().map((provider) => ({
					id: provider.id,
					name: provider.name,
					configured: this.modelRuntime.hasConfiguredAuth(provider.id),
					apiKey: Boolean(provider.auth.apiKey),
					...(provider.auth.oauth
						? { oauth: { label: provider.auth.oauth.loginLabel ?? provider.auth.oauth.name } }
						: {}),
					runtime: "native" as const,
				})),
				...(external?.providers ?? []),
			],
			models: [
				...this.modelRuntime.getModels().map((model) => ({
					provider: model.provider,
					id: model.id,
					name: model.name,
					contextWindow: model.contextWindow,
					thinkingLevels: getSupportedThinkingLevels(model),
					input: [...model.input],
					runtime: "native" as const,
				})),
				...(external?.models ?? []),
			],
		};
	}

	async saveApiKey(providerId: string, key: string): Promise<void> {
		if (!this.modelRuntime.getProviders().some((provider) => provider.id === providerId && provider.auth.apiKey))
			throw new SettingsValidationError("Select a model provider that supports API keys");
		if (typeof key !== "string" || !key.trim()) throw new SettingsValidationError("API key must not be empty");
		try {
			await this.modelRuntime.saveApiKey(providerId, key.trim());
		} catch {
			// SDK credential synchronization errors can carry the credential itself.
			throw new Error("API key could not be saved or activated; check provider configuration in Settings");
		}
	}

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.queue.then(operation);
		this.queue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
}
