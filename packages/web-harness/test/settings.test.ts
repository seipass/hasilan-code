import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@hasilan-code/pi-ai";
import { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CatalogModelRuntime,
	ModelCatalogService,
	ModelCatalogValidationError,
} from "../src/server/model-catalog.ts";
import { PluginConfigValidationError } from "../src/server/plugins/config-store.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import { jevComputerPlugin } from "../src/server/plugins/jev-computer.ts";
import { migrateLegacySettings } from "../src/server/plugins/legacy-settings-migration.ts";
import { nativePiRuntimePlugin } from "../src/server/plugins/native-pi-runtime.ts";
import { textTransformPlugin, workspaceRouterPlugin } from "../src/server/plugins/product-features.ts";
import { defineBuiltinPlugin, loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { teamToolsPlugin } from "../src/server/plugins/team-tools.ts";
import { webSearchPlugin } from "../src/server/plugins/web-search.ts";
import {
	COMPUTER_TOOLS_ID,
	JEV_COMPUTER_ID,
	NATIVE_PI_RUNTIME_ID,
	TEAM_TOOLS_ID,
	TEXT_TRANSFORM_ID,
	WEB_SEARCH_ID,
	WORKSPACE_ROUTER_ID,
} from "../src/shared/plugin-profile.ts";

function buildTestBuiltins() {
	return new Map([
		[WEB_SEARCH_ID, defineBuiltinPlugin({ id: WEB_SEARCH_ID, load: () => webSearchPlugin() })],
		[TEXT_TRANSFORM_ID, defineBuiltinPlugin({ id: TEXT_TRANSFORM_ID, load: () => textTransformPlugin() })],
		[WORKSPACE_ROUTER_ID, defineBuiltinPlugin({ id: WORKSPACE_ROUTER_ID, load: () => workspaceRouterPlugin() })],
		[
			COMPUTER_TOOLS_ID,
			defineBuiltinPlugin({
				id: COMPUTER_TOOLS_ID,
				load: () => ({ apiVersion: 2 as const, activate() {} }),
			}),
		],
		[
			JEV_COMPUTER_ID,
			defineBuiltinPlugin({ id: JEV_COMPUTER_ID, requires: [COMPUTER_TOOLS_ID], load: () => jevComputerPlugin() }),
		],
		[TEAM_TOOLS_ID, defineBuiltinPlugin({ id: TEAM_TOOLS_ID, load: () => teamToolsPlugin() })],
		[NATIVE_PI_RUNTIME_ID, defineBuiltinPlugin({ id: NATIVE_PI_RUNTIME_ID, load: () => nativePiRuntimePlugin() })],
	]);
}

describe("Plugin-owned configuration, secrets, legacy migration, and model catalog", () => {
	let directory: string;
	let runtime: CatalogModelRuntime;
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "pi-web-settings-"));
		const catalog = await ModelRuntime.create({
			refreshOnCreate: false,
			modelsPath: null,
			authPath: join(directory, "auth.json"),
		});
		runtime = {
			getProviders: catalog.getProviders.bind(catalog),
			getModels: catalog.getModels.bind(catalog),
			getModelsOfType: catalog.getModelsOfType.bind(catalog),
			hasConfiguredAuth: () => false,
			saveApiKey: vi.fn(async () => undefined),
		};
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(directory, { recursive: true, force: true });
	});

	async function openPlugins(modelRuntime: CatalogModelRuntime = runtime) {
		return await loadServerProfile(directory, buildTestBuiltins(), {
			initialServices: (services) => {
				services.provide(CORE_SERVICES.modelRuntime, modelRuntime as unknown as ModelRuntime);
			},
		});
	}

	it("persists the Jev provider and model independently from secrets and other plugin configs", async () => {
		const plugins = await openPlugins();
		expect(await plugins.configStore.getTransformed(WORKSPACE_ROUTER_ID)).toEqual({ configured: false });
		const model = { provider: "commandcode", id: "typesafe/jev" };
		await plugins.configStore.patch(WORKSPACE_ROUTER_ID, { model });
		await plugins.secretStore.set(WEB_SEARCH_ID, "tavily", "private-tavily");
		await plugins.configStore.patch(TEAM_TOOLS_ID, { maxDepth: 5 });
		await plugins.close();

		const restored = await openPlugins();
		try {
			expect(await restored.configStore.getTransformed(WORKSPACE_ROUTER_ID)).toEqual({ configured: false, model });
			runtime.hasConfiguredAuth = (provider) => provider === "commandcode";
			expect((await restored.configStore.getTransformed(WORKSPACE_ROUTER_ID)).configured).toBe(true);
			expect(JSON.stringify(await restored.configStore.getTransformed(WEB_SEARCH_ID))).not.toContain("private-");
			expect(await readFile(join(directory, "plugin-secrets", `${WEB_SEARCH_ID}.json`), "utf8")).not.toContain(
				"jev",
			);
			await restored.configStore.patch(WORKSPACE_ROUTER_ID, { model: null });
		} finally {
			await restored.close();
		}

		const deleted = await openPlugins();
		try {
			expect((await deleted.configStore.getTransformed(WORKSPACE_ROUTER_ID)).model).toBeUndefined();
			expect((await deleted.configStore.getTransformed(TEAM_TOOLS_ID)).maxDepth).toBe(5);
			expect(await deleted.secretStore.get(WEB_SEARCH_ID, "tavily")).toBe("private-tavily");
		} finally {
			await deleted.close();
		}
	});

	it("persists and validates the independent Jev Computer Use text model", async () => {
		const plugins = await openPlugins();
		const model = runtime.getModels().find((entry) => entry.provider === "commandcode");
		if (!model) throw new Error("Expected Command Code chat model");
		const selection = { provider: model.provider, id: model.id };
		await plugins.configStore.patch(WORKSPACE_ROUTER_ID, { model: { provider: "commandcode", id: "typesafe/jev" } });
		await plugins.configStore.patch(JEV_COMPUTER_ID, { textModel: selection });
		await plugins.close();

		const restored = await openPlugins();
		try {
			expect((await restored.configStore.getTransformed(JEV_COMPUTER_ID)).textModel).toEqual(selection);
			expect((await restored.configStore.getTransformed(WORKSPACE_ROUTER_ID)).model).toEqual({
				provider: "commandcode",
				id: "typesafe/jev",
			});
			await expect(
				restored.configStore.patch(JEV_COMPUTER_ID, { textModel: { provider: "missing", id: "unknown" } }),
			).rejects.toThrow("文章生成モデル");
			expect((await restored.configStore.getTransformed(JEV_COMPUTER_ID)).textModel).toEqual(selection);
			await restored.configStore.patch(JEV_COMPUTER_ID, { textModel: null });
		} finally {
			await restored.close();
		}

		const cleared = await openPlugins();
		try {
			expect((await cleared.configStore.getTransformed(JEV_COMPUTER_ID)).textModel).toBeUndefined();
		} finally {
			await cleared.close();
		}
	});

	it("lists decision models across providers and rejects nonexistent selections", async () => {
		const catalog = new ModelCatalogService(runtime);
		const classifiers = catalog.getModels().classifiers;
		for (const provider of [
			"commandcode",
			"openrouter",
			"opencode",
			"typesafe",
			"vercel-ai-gateway",
			"cloudflare-workers-ai",
		])
			expect(classifiers.some((model) => model.provider === provider)).toBe(true);
		expect(classifiers.some((model) => model.provider === "liquid" && model.id === "d1")).toBe(true);
		expect(classifiers.some((model) => model.provider === "vercel-ai-gateway" && model.id === "liquid/d1.2")).toBe(
			true,
		);
		expect(
			classifiers
				.filter((classifier) => classifier.id.includes("jev"))
				.some((classifier) =>
					catalog
						.getModels()
						.models.some((model) => model.provider === classifier.provider && model.id === classifier.id),
				),
		).toBe(false);

		const plugins = await openPlugins();
		try {
			await expect(
				plugins.configStore.patch(WORKSPACE_ROUTER_ID, { model: { provider: "commandcode", id: "gpt-6.1-sol" } }),
			).rejects.toThrow("判断モデル");
			await expect(
				plugins.configStore.patch(WORKSPACE_ROUTER_ID, { model: { provider: "missing", id: "jev" } }),
			).rejects.toThrow("判断モデル");
			await plugins.configStore.patch(WORKSPACE_ROUTER_ID, { model: { provider: "liquid", id: "d1" } });
			expect((await plugins.configStore.getTransformed(WORKSPACE_ROUTER_ID)).model).toEqual({
				provider: "liquid",
				id: "d1",
			});
			await plugins.configStore.patch(WORKSPACE_ROUTER_ID, { model: null });
			expect((await plugins.configStore.getTransformed(WORKSPACE_ROUTER_ID)).model).toBeUndefined();
		} finally {
			await plugins.close();
		}
	});

	it("persists independent search secrets and configs without exposing credentials", async () => {
		const plugins = await openPlugins();
		expect(await plugins.configStore.getTransformed(TEAM_TOOLS_ID)).toEqual({
			maxConcurrentAgents: 4,
			maxDepth: 3,
		});
		await Promise.all([
			plugins.secretStore.set(WEB_SEARCH_ID, "brave", "private-brave"),
			plugins.secretStore.set(WEB_SEARCH_ID, "tavily", "private-tavily"),
			plugins.secretStore.set(WEB_SEARCH_ID, "exa", "private-exa"),
			plugins.secretStore.set(WEB_SEARCH_ID, "firecrawl", "private-firecrawl"),
		]);
		await plugins.configStore.patch(WEB_SEARCH_ID, { defaultProvider: "firecrawl" });
		await plugins.configStore.patch(TEAM_TOOLS_ID, { maxConcurrentAgents: 1 });
		await plugins.close();

		const restored = await openPlugins();
		try {
			const search = await restored.configStore.getTransformed(WEB_SEARCH_ID);
			expect(search).toEqual({
				defaultProvider: "firecrawl",
				rustxngUrl: "http://127.0.0.1:8888",
				configured: { brave: true, tavily: true, exa: true, firecrawl: true, rustxng: true },
			});
			expect(await restored.configStore.getTransformed(TEAM_TOOLS_ID)).toEqual({
				maxConcurrentAgents: 1,
				maxDepth: 3,
			});
			expect(await restored.secretStore.get(WEB_SEARCH_ID, "firecrawl")).toBe("private-firecrawl");
			expect(JSON.stringify(search)).not.toContain("private-");
			expect(await readFile(join(directory, "plugin-configs", `${WEB_SEARCH_ID}.json`), "utf8")).not.toContain(
				"private-",
			);
			if (process.platform !== "win32")
				expect((await stat(join(directory, "plugin-secrets", `${WEB_SEARCH_ID}.json`))).mode & 0o777).toBe(0o600);
			await restored.secretStore.delete(WEB_SEARCH_ID, "exa");
			expect((await restored.configStore.getTransformed(WEB_SEARCH_ID)).configured).toEqual({
				brave: true,
				tavily: true,
				exa: false,
				firecrawl: true,
				rustxng: true,
			});
		} finally {
			await restored.close();
		}
	});

	it("saves and restores a validated RustXNG endpoint without an API key", async () => {
		const plugins = await openPlugins();
		expect((await plugins.configStore.getTransformed(WEB_SEARCH_ID)).rustxngUrl).toBe("http://127.0.0.1:8888");
		await plugins.configStore.patch(WEB_SEARCH_ID, {
			defaultProvider: "rustxng",
			rustxngUrl: "http://127.0.0.1:9876/search-service/",
		});
		await plugins.close();

		const restored = await openPlugins();
		try {
			expect(await restored.configStore.getTransformed(WEB_SEARCH_ID)).toMatchObject({
				defaultProvider: "rustxng",
				rustxngUrl: "http://127.0.0.1:9876/search-service",
				configured: { rustxng: true },
			});
			for (const rustxngUrl of [
				"file:///etc/passwd",
				"http://user:secret@example.com",
				"http://localhost/?secret=value",
				"not a URL",
			]) {
				await expect(restored.configStore.patch(WEB_SEARCH_ID, { rustxngUrl })).rejects.toThrow("RustXNG");
			}
			expect((await restored.configStore.getTransformed(WEB_SEARCH_ID)).rustxngUrl).toBe(
				"http://127.0.0.1:9876/search-service",
			);
		} finally {
			await restored.close();
		}
	});

	it("validates team limits and returns isolated copies", async () => {
		const plugins = await openPlugins();
		try {
			await expect(plugins.configStore.patch(TEAM_TOOLS_ID, { maxDepth: 9 })).rejects.toThrow("Invalid settings");
			await expect(plugins.configStore.patch(TEAM_TOOLS_ID, { maxDepth: 9 })).rejects.toBeInstanceOf(
				PluginConfigValidationError,
			);
			await plugins.configStore.patch(TEAM_TOOLS_ID, { maxDepth: 2 });
			const snapshot = (await plugins.configStore.getTransformed(TEAM_TOOLS_ID)) as {
				maxConcurrentAgents: number;
				maxDepth: number;
			};
			snapshot.maxConcurrentAgents = 31;
			expect(await plugins.configStore.getTransformed(TEAM_TOOLS_ID)).toEqual({
				maxConcurrentAgents: 4,
				maxDepth: 2,
			});
		} finally {
			await plugins.close();
		}
	});

	it("non-destructively migrates legacy web-harness/settings.json and credentials.json without overwriting existing plugin configs", async () => {
		const legacyDir = join(directory, "web-harness");
		await mkdir(legacyDir, { recursive: true });
		const legacySettings = {
			schemaVersion: 1,
			search: { defaultProvider: "tavily", rustxngUrl: "http://127.0.0.1:9999" },
			translation: { language: "English", model: { provider: "commandcode", id: "gpt-6.1-sol" } },
			jev: { model: { provider: "liquid", id: "d1" } },
			jevComputer: { textModel: { provider: "commandcode", id: "gpt-6.1-sol" } },
			teams: { maxConcurrentAgents: 7, maxDepth: 5 },
			minimalMode: { tools: ["read", "bash"] },
		};
		const legacyCredentials = {
			schemaVersion: 1,
			search: { brave: "legacy-brave-key", tavily: "legacy-tavily-key" },
		};
		await writeFile(join(legacyDir, "settings.json"), JSON.stringify(legacySettings));
		await writeFile(join(legacyDir, "credentials.json"), JSON.stringify(legacyCredentials));

		const migrated = await migrateLegacySettings(directory);
		expect(migrated.configs.sort()).toEqual(
			[
				JEV_COMPUTER_ID,
				NATIVE_PI_RUNTIME_ID,
				TEAM_TOOLS_ID,
				TEXT_TRANSFORM_ID,
				WEB_SEARCH_ID,
				WORKSPACE_ROUTER_ID,
			].sort(),
		);
		expect(migrated.secrets).toEqual([WEB_SEARCH_ID]);

		// Legacy files remain completely intact as backups
		expect(JSON.parse(await readFile(join(legacyDir, "settings.json"), "utf8"))).toEqual(legacySettings);
		expect(JSON.parse(await readFile(join(legacyDir, "credentials.json"), "utf8"))).toEqual(legacyCredentials);

		// Plugins load migrated values automatically
		const plugins = await openPlugins();
		try {
			expect(await plugins.configStore.getTransformed(WEB_SEARCH_ID)).toEqual({
				defaultProvider: "tavily",
				rustxngUrl: "http://127.0.0.1:9999",
				configured: { brave: true, tavily: true, exa: false, firecrawl: false, rustxng: true },
			});
			expect(await plugins.secretStore.get(WEB_SEARCH_ID, "brave")).toBe("legacy-brave-key");
			expect(await plugins.configStore.getTransformed(TEXT_TRANSFORM_ID)).toEqual({
				language: "English",
				model: { provider: "commandcode", id: "gpt-6.1-sol" },
			});
			expect(await plugins.configStore.getTransformed(TEAM_TOOLS_ID)).toEqual({
				maxConcurrentAgents: 7,
				maxDepth: 5,
			});
			expect(await plugins.configStore.getTransformed(NATIVE_PI_RUNTIME_ID)).toEqual({
				tools: ["bash", "read"],
			});

			// Subsequent edits are never overwritten by re-running migration
			await plugins.configStore.patch(TEAM_TOOLS_ID, { maxDepth: 2 });
			const secondRun = await migrateLegacySettings(directory);
			expect(secondRun.configs).toEqual([]);
			expect(secondRun.secrets).toEqual([]);
			expect((await plugins.configStore.getTransformed(TEAM_TOOLS_ID)).maxDepth).toBe(2);
		} finally {
			await plugins.close();
		}
	});

	it("saves SDK keys and redacts credential-bearing failures", async () => {
		const catalog = new ModelCatalogService(runtime);
		const provider = "commandcode";
		await catalog.saveApiKey(provider, " saved-key ");
		expect(runtime.saveApiKey).toHaveBeenCalledWith(provider, "saved-key");
		expect(JSON.stringify(catalog.getModels())).not.toContain("saved-key");
		await expect(catalog.saveApiKey(provider, " ")).rejects.toThrow("must not be empty");
		await expect(catalog.saveApiKey("missing", "saved-key")).rejects.toThrow("supports API keys");
		await expect(catalog.saveApiKey("missing", "saved-key")).rejects.toBeInstanceOf(ModelCatalogValidationError);
		vi.mocked(runtime.saveApiKey).mockRejectedValueOnce(
			Object.assign(new Error("secret-credential"), { credential: { key: "secret-credential" } }),
		);
		let failure: unknown;
		try {
			await catalog.saveApiKey(provider, "secret-credential");
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		expect(String(failure)).not.toContain("secret-credential");
		expect(failure).not.toHaveProperty("cause");
		expect(failure).not.toHaveProperty("credential");
	});

	it("retains keys after recreating the runtime, preserving provider metadata and unrelated credentials", async () => {
		const authPath = join(directory, "auth.json");
		const providerEnv = { CLOUDFLARE_ACCOUNT_ID: "account-id" };
		const other = { type: "api_key", key: "private-other-key" };
		await writeFile(
			authPath,
			JSON.stringify({ commandcode: { type: "api_key", key: "old-key", env: providerEnv }, anthropic: other }),
		);
		const persistent = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
		await persistent.setRuntimeApiKey("commandcode", "old-runtime-key");
		const catalog = new ModelCatalogService(persistent);
		const plugins = await openPlugins(persistent);
		await plugins.configStore.patch(WORKSPACE_ROUTER_ID, { model: { provider: "commandcode", id: "typesafe/jev" } });
		await catalog.saveApiKey("commandcode", "private-persisted-key");
		expect((await persistent.getAuth("commandcode"))?.auth.apiKey).toBe("private-persisted-key");
		expect(persistent.getProviderAuthStatus("commandcode").source).toBe("stored");
		const stored = JSON.parse(await readFile(authPath, "utf8"));
		expect(stored.commandcode).toEqual({ type: "api_key", key: "private-persisted-key", env: providerEnv });
		expect(stored.anthropic).toEqual(other);
		await plugins.close();

		const restarted = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
		await restarted.refresh({ providers: ["commandcode"], allowNetwork: false });
		const restoredCatalog = new ModelCatalogService(restarted);
		const restoredPlugins = await openPlugins(restarted);
		try {
			expect((await restarted.getAuth("commandcode"))?.auth.apiKey).toBe("private-persisted-key");
			expect(
				restoredCatalog.getModels().providers.find((provider) => provider.id === "commandcode")?.configured,
			).toBe(true);
			expect((await restoredPlugins.configStore.getTransformed(WORKSPACE_ROUTER_ID)).configured).toBe(true);
			expect(
				JSON.stringify({
					jev: await restoredPlugins.configStore.getTransformed(WORKSPACE_ROUTER_ID),
					models: restoredCatalog.getModels(),
				}),
			).not.toContain("private-");
			if (process.platform !== "win32") expect((await stat(authPath)).mode & 0o777).toBe(0o600);
		} finally {
			await restoredPlugins.close();
		}
	});

	it("keeps the active and saved keys when a credential write fails", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("commandcode", async () => ({ type: "api_key", key: "previous-key" }));
		const persistent = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
		await persistent.setRuntimeApiKey("commandcode", "active-runtime-key");
		const catalog = new ModelCatalogService(persistent);
		vi.spyOn(credentials, "modify").mockRejectedValueOnce(new Error("private-write-failure"));
		await expect(catalog.saveApiKey("commandcode", "new-key")).rejects.toThrow("could not be saved");
		expect((await persistent.getAuth("commandcode"))?.auth.apiKey).toBe("active-runtime-key");
		expect(await credentials.read("commandcode")).toEqual({ type: "api_key", key: "previous-key" });
	});

	it("reports account and API-key capabilities independently without resolving stored secrets", async () => {
		const template = runtime.getProviders()[0];
		const loadSecret = vi.fn(async () => {
			throw new Error("private-provider-secret");
		});
		runtime.getProviders = () => [
			{
				...template,
				id: "account-only",
				auth: {
					oauth: {
						name: "Account subscription",
						loginLabel: "Sign in with account",
						login: loadSecret,
						refresh: loadSecret,
						toAuth: loadSecret,
					},
				},
			},
			{
				...template,
				id: "key-only",
				auth: { apiKey: { name: "API key", login: loadSecret, resolve: loadSecret } },
			},
			{
				...template,
				id: "both",
				auth: {
					apiKey: { name: "API key", resolve: loadSecret },
					oauth: { name: "Subscription account", login: loadSecret, refresh: loadSecret, toAuth: loadSecret },
				},
			},
		];
		runtime.hasConfiguredAuth = (provider) => provider === "account-only";
		const catalog = new ModelCatalogService(runtime);
		const providers = catalog.getModels().providers;
		const account = providers.find((provider) => provider.id === "account-only");
		expect(account?.apiKey).toBe(false);
		expect(account?.oauth?.label).toBe("Sign in with account");
		expect(account?.configured).toBe(true);
		const key = providers.find((provider) => provider.id === "key-only");
		expect(key?.apiKey).toBe(true);
		expect(key?.oauth).toBeUndefined();
		expect(key?.configured).toBe(false);
		const both = providers.find((provider) => provider.id === "both");
		expect(both?.apiKey).toBe(true);
		expect(both?.oauth?.label).toBe("Subscription account");
		expect(both?.configured).toBe(false);
		expect(loadSecret).not.toHaveBeenCalled();
		expect(JSON.stringify(providers)).not.toContain("private-");
	});
});
