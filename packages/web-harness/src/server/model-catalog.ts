import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import { getSupportedThinkingLevels } from "@hasilan-code/pi-ai";
import type { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import type {
	AcpConfigOption,
	AcpModeOption,
	ExternalCompatibilityInfo,
	ExternalRuntimeKind,
	ExternalServiceTier,
	ExternalSlashCommand,
} from "../shared/external-agents.ts";

export class ModelCatalogValidationError extends Error {
	readonly statusCode = 400;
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
		thinkingLevels?: ThinkingLevel[];
		defaultThinkingLevel?: ThinkingLevel;
		serviceTiers?: ExternalServiceTier[];
		defaultServiceTier?: string;
		input: string[];
		runtime?: "native" | ExternalRuntimeKind;
	}[];
}

export type CatalogModelRuntime = Pick<
	ModelRuntime,
	"getProviders" | "getModels" | "getModelsOfType" | "hasConfiguredAuth" | "saveApiKey"
> & { refresh?: ModelRuntime["refresh"] };

export interface ModelCatalogContributor {
	getEntries(): {
		providers?: ModelCatalog["providers"];
		models?: ModelCatalog["models"];
		classifiers?: ModelCatalog["classifiers"];
	};
	hasPendingDiscovery?(maxAgeMs: number): boolean;
	refreshIfStale?(maxAgeMs: number): Promise<void>;
}

export class ModelCatalogService {
	private readonly modelRuntime: CatalogModelRuntime;
	private readonly contributors = new Set<ModelCatalogContributor>();
	private lastModelRefresh = 0;

	constructor(modelRuntime: CatalogModelRuntime) {
		this.modelRuntime = modelRuntime;
	}

	registerContributor(contributor: ModelCatalogContributor): () => void {
		this.contributors.add(contributor);
		return () => {
			this.contributors.delete(contributor);
		};
	}

	/** Dynamic provider catalogs change without a release; refresh them at most once per interval. */
	async refreshModelsIfStale(maxAgeMs = 5 * 60_000): Promise<void> {
		const contributorPending = [...this.contributors].some((entry) => entry.hasPendingDiscovery?.(maxAgeMs) ?? false);
		const due = Date.now() - this.lastModelRefresh >= maxAgeMs;
		if (!due && !contributorPending) return;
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
			...[...this.contributors].map((entry) => entry.refreshIfStale?.(maxAgeMs).catch(() => undefined)),
		]);
	}

	getModels(): ModelCatalog {
		const extraProviders: ModelCatalog["providers"] = [];
		const extraModels: ModelCatalog["models"] = [];
		const extraClassifiers: ModelCatalog["classifiers"] = [];
		for (const contributor of this.contributors) {
			const entries = contributor.getEntries();
			if (entries.providers) extraProviders.push(...entries.providers);
			if (entries.models) extraModels.push(...entries.models);
			if (entries.classifiers) extraClassifiers.push(...entries.classifiers);
		}
		return {
			classifiers: [
				...this.modelRuntime
					.getModelsOfType("classifier")
					.map(({ provider, id, name }) => ({ provider, id, name })),
				...extraClassifiers,
			],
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
				...extraProviders,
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
				...extraModels,
			],
		};
	}

	async saveApiKey(providerId: string, key: string): Promise<void> {
		if (!this.modelRuntime.getProviders().some((provider) => provider.id === providerId && provider.auth.apiKey))
			throw new ModelCatalogValidationError("Select a model provider that supports API keys");
		if (typeof key !== "string" || !key.trim()) throw new ModelCatalogValidationError("API key must not be empty");
		try {
			await this.modelRuntime.saveApiKey(providerId, key.trim());
		} catch {
			// SDK credential synchronization errors can carry the credential itself.
			throw new Error("API key could not be saved or activated; check provider configuration in Settings");
		}
	}
}
