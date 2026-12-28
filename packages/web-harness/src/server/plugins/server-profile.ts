import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Provider } from "@hasilan-code/pi-ai";
import type { AgentSessionEvent, ExtensionFactory, ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Check } from "typebox/value";
import {
	type ExternalPanelEntry,
	type PluginChoice,
	type PluginManifestMeta,
	type PluginProfile,
	type PluginStatus,
	type ThemePlugin,
	themePluginSchema,
	WORKSPACE_UI_ID,
} from "../../shared/plugin-profile.ts";
import { validateState } from "../session-registry.ts";
import {
	createPluginConfigStore,
	type PluginConfigHandler,
	type PluginConfigStore,
	PluginConfigValidationError,
} from "./config-store.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { createHarnessModeRegistry, type HarnessModeRegistry } from "./harness-mode.ts";
import {
	type BuiltinPluginSpec,
	createEffectScope,
	createPluginServiceRegistry,
	type EffectScope,
	type PanelDeclaration,
	type PluginApi,
	type PluginContext,
	type PluginServiceRegistry,
	type PluginWebSocketHandler,
	type ServerPlugin,
	scopePluginConfig,
} from "./kernel.ts";
import { migrateLegacySettings } from "./legacy-settings-migration.ts";
import { readPluginChoices } from "./profile-config.ts";
import { createPluginSecretStore, type PluginSecretStore, scopePluginSecrets } from "./secret-store.ts";
import type {
	AfterToolCallResult,
	AgentLifecycleHooks,
	BeforeToolCallResult,
	BeforeTurnResult,
	PermissionRequestResult,
	PiExtensionFactory,
	RuntimeContextFactory,
	ToolFactory,
	ToolSession,
} from "./session.ts";
import type { SessionPersistence } from "./session-storage.ts";

export type {
	BuiltinPluginSpec,
	EffectScope,
	PanelDeclaration,
	PluginApi,
	PluginContext,
	PluginServiceRegistry,
	PluginWebSocketHandler,
	ServerPlugin,
	ServiceKey,
} from "./kernel.ts";
export { createPluginServiceRegistry, createServiceKey, defineBuiltinPlugin, defineServerPlugin } from "./kernel.ts";
export { type PluginConfigHandler, PluginConfigValidationError };

const SAFE_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

function isProvider(value: unknown): value is Provider {
	if (!value || typeof value !== "object") return false;
	const provider = value as Partial<Provider>;
	return (
		typeof provider.id === "string" &&
		!!provider.id.trim() &&
		typeof provider.name === "string" &&
		!!provider.name.trim() &&
		!!provider.auth &&
		typeof provider.auth === "object" &&
		!!(provider.auth.apiKey || provider.auth.oauth) &&
		typeof provider.getModels === "function" &&
		typeof provider.stream === "function" &&
		typeof provider.streamSimple === "function"
	);
}

function isEsmPath(filePath: string): boolean {
	const ext = extname(filePath).toLowerCase();
	if (ext === ".mjs") return true;
	if (ext === ".cjs") return false;
	if (ext !== ".js" && ext !== ".ts") return false;
	let current = dirname(filePath);
	while (true) {
		const pkgPath = join(current, "package.json");
		if (existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { type?: unknown };
				return pkg.type === "module";
			} catch {
				return false;
			}
		}
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

export function resolveExternalPluginEntry(agentDir: string, moduleSpec: string): string {
	const base = resolve(agentDir, moduleSpec);
	if (existsSync(base) && statSync(base).isDirectory()) {
		const pkgPath = join(base, "package.json");
		if (existsSync(pkgPath)) {
			const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { hcodePlugin?: unknown; main?: unknown };
			const entry =
				typeof pkg.hcodePlugin === "string" ? pkg.hcodePlugin : typeof pkg.main === "string" ? pkg.main : undefined;
			if (entry) return resolve(base, entry);
		}
		for (const candidate of ["index.mjs", "index.cjs", "index.js"]) {
			const full = join(base, candidate);
			if (existsSync(full)) return full;
		}
	}
	const requirePlugin = createRequire(join(agentDir, "plugins.json"));
	return requirePlugin.resolve(base);
}

let externalLoadEpoch = 0;

const BUILTIN_PLUGINS_DIR_URL = new URL("./", import.meta.url);
const BUILTIN_RUNTIME_EXT = extname(fileURLToPath(import.meta.url));

/**
 * Dynamically loads a built-in plugin module by stem (e.g. "canvas") using the same
 * runtime loader as external plugins, so disabled built-ins are never evaluated at startup.
 */
export async function importBuiltinPluginModule<T extends Record<string, unknown>>(stem: string): Promise<T> {
	const url = new URL(`${stem}${BUILTIN_RUNTIME_EXT}`, BUILTIN_PLUGINS_DIR_URL).href;
	return (await import(url)) as T;
}

async function importExternalModule(agentDir: string, modulePath: string): Promise<unknown> {
	const realPath = realpathSync(modulePath);
	if (isEsmPath(realPath)) {
		const url = `${pathToFileURL(realPath).href}?v=${++externalLoadEpoch}`;
		const loaded = (await import(url)) as Record<string, unknown>;
		return loaded &&
			typeof loaded === "object" &&
			"default" in loaded &&
			loaded.default &&
			typeof loaded.default === "object"
			? loaded.default
			: loaded;
	}
	const requirePlugin = createRequire(join(agentDir, "plugins.json"));
	delete requirePlugin.cache[realPath];
	delete requirePlugin.cache[modulePath];
	const loaded: unknown = requirePlugin(realPath);
	if (
		loaded &&
		typeof loaded === "object" &&
		"default" in loaded &&
		loaded.default &&
		typeof loaded.default === "object"
	) {
		return loaded.default;
	}
	return loaded;
}

function validateServerPlugin(plugin: unknown, isExternal: boolean): ServerPlugin {
	if (!plugin || typeof plugin !== "object") {
		throw new Error("expected apiVersion 2 plugin object");
	}
	const candidate = plugin as Record<string, unknown>;
	if (candidate.apiVersion !== 2) {
		throw new Error("expected apiVersion 2");
	}
	if (typeof candidate.activate !== "function") {
		throw new Error("expected activate(ctx) function");
	}
	if (
		isExternal &&
		("bundledApplication" in candidate ||
			"bundledModelProviders" in candidate ||
			"clientFeature" in candidate ||
			"locked" in candidate)
	) {
		throw new Error("external plugins cannot declare bundled host flags");
	}
	if ("requires" in candidate && candidate.requires !== undefined) {
		if (
			!Array.isArray(candidate.requires) ||
			candidate.requires.some((name: unknown) => typeof name !== "string" || !name.trim())
		) {
			throw new Error("requires must be a list of plugin IDs");
		}
	}
	return candidate as unknown as ServerPlugin;
}

interface ActivePluginRecord {
	readonly id: string;
	readonly source: "built-in" | "external";
	readonly plugin: ServerPlugin;
	readonly modulePath?: string;
	readonly scope: EffectScope;
	readonly tools: ToolFactory[];
	readonly piExtensions: PiExtensionFactory[];
	readonly contexts: RuntimeContextFactory[];
	readonly hooks: AgentLifecycleHooks[];
	readonly apis: PluginApi[];
	readonly webSockets: ((url: URL) => PluginWebSocketHandler | undefined)[];
	readonly sessionClosers: ((sessionId: string) => void | Promise<void>)[];
	readonly activityReporters: Map<string, () => number>;
	readonly providerIds: string[];
	panel?: ExternalPanelEntry;
	panelScriptPath?: string;
	clientModulePath?: string;
	theme?: ThemePlugin;
	hasSessionStorage: boolean;
}

export interface LoadServerProfileOptions {
	readonly onProfileChanged?: () => void;
	readonly report?: (message: string) => void;
	readonly initialServices?: (services: PluginServiceRegistry) => void;
	readonly recoveryMode?: boolean;
	readonly recoveryReason?: string;
}

export async function loadServerProfile(
	agentDir: string,
	builtins: ReadonlyMap<string, BuiltinPluginSpec>,
	reportOrOptions?: ((message: string) => void) | LoadServerProfileOptions,
) {
	const report =
		typeof reportOrOptions === "function"
			? reportOrOptions
			: (reportOrOptions?.report ?? ((message: string) => console.error(message)));
	let profileChangedListener = typeof reportOrOptions === "object" ? reportOrOptions.onProfileChanged : undefined;
	const explicitRecoveryMode = typeof reportOrOptions === "object" ? Boolean(reportOrOptions.recoveryMode) : false;
	const explicitRecoveryReason = typeof reportOrOptions === "object" ? reportOrOptions.recoveryReason : undefined;

	const profilePath = join(agentDir, "plugins.json");
	let choices = new Map<string, PluginChoice>();
	let pluginsJsonError: string | undefined;
	try {
		choices = readPluginChoices(profilePath, report);
	} catch (error) {
		pluginsJsonError = error instanceof Error ? error.message : String(error);
		report(`Cannot read plugins.json: ${pluginsJsonError}`);
	}
	const recoveryMode = explicitRecoveryMode || pluginsJsonError !== undefined;
	const recoveryReason = explicitRecoveryReason;

	const services: PluginServiceRegistry = createPluginServiceRegistry(report);
	if (typeof reportOrOptions === "object") {
		reportOrOptions.initialServices?.(services);
	}
	const configStore: PluginConfigStore = createPluginConfigStore(agentDir);
	const secretStore: PluginSecretStore = createPluginSecretStore(agentDir);
	const harnessModeRegistry: HarnessModeRegistry = createHarnessModeRegistry();
	services.provide(CORE_SERVICES.configStore, configStore);
	services.provide(CORE_SERVICES.harnessModes, harnessModeRegistry);
	try {
		await migrateLegacySettings(agentDir);
	} catch (error) {
		report(`Legacy settings migration failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	try {
		await configStore.preload();
	} catch (error) {
		report(`Plugin config preload failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	const inventory = new Map<string, PluginStatus>();
	const active = new Map<string, ActivePluginRecord>();
	const providers = new Map<string, Provider>();
	const persistence: { selected: SessionPersistence | null; ownerId: string | null } = {
		selected: null,
		ownerId: null,
	};
	const loadedPlugins = new Map<string, { plugin: ServerPlugin; modulePath?: string }>();

	function notifyProfileChanged(): void {
		try {
			profileChangedListener?.();
		} catch (error) {
			report(`Profile change listener failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	function recordPluginError(id: string, context: string, error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		const status = inventory.get(id);
		if (status) {
			status.lastError = `${context}: ${message}`;
			status.errorCount = (status.errorCount ?? 0) + 1;
		}
		report(`Plugin ${id} ${context}: ${message}`);
	}

	function resolveScriptInsidePlugin(modulePath: string | undefined, script: string, label: string): string {
		if (!modulePath) throw new Error(`${label} is only supported for external plugins`);
		if (!/\.(?:m?js)$/.test(script)) throw new Error(`invalid ${label} extension`);
		const directory = dirname(realpathSync(modulePath));
		const resolvedScript = realpathSync(resolve(directory, script));
		const fromModule = relative(directory, resolvedScript);
		if (!fromModule || isAbsolute(fromModule) || fromModule === ".." || fromModule.startsWith(`..${sep}`)) {
			throw new Error(`${label} must be inside the plugin directory`);
		}
		return resolvedScript;
	}

	async function loadPluginDefinition(
		id: string,
		choice: PluginChoice | undefined,
	): Promise<{ plugin: ServerPlugin; modulePath?: string }> {
		const existing = loadedPlugins.get(id);
		if (existing && !choice?.module) return existing;
		if (choice?.module) {
			const modulePath = resolveExternalPluginEntry(agentDir, choice.module);
			const raw = await importExternalModule(agentDir, modulePath);
			const plugin = validateServerPlugin(raw, true);
			const entry = { plugin, modulePath };
			loadedPlugins.set(id, entry);
			return entry;
		}
		const spec = builtins.get(id);
		if (!spec) throw new Error("plugin module is not registered");
		const raw = await spec.load();
		const plugin = validateServerPlugin(raw, false);
		const entry = { plugin };
		loadedPlugins.set(id, entry);
		return entry;
	}

	function isLocked(id: string): boolean {
		return builtins.get(id)?.locked === true;
	}

	function ensureStatus(id: string): PluginStatus {
		let status = inventory.get(id);
		if (!status) {
			const choice = choices.get(id);
			const spec = builtins.get(id);
			const locked = spec?.locked === true;
			status = {
				id,
				title: spec?.meta?.label ?? id,
				source: !locked && (choice?.module || !spec) ? "external" : "built-in",
				status: "disabled",
				requires: spec?.requires ? [...new Set(spec.requires)] : [],
				...(locked ? { locked: true } : {}),
			};
			inventory.set(id, status);
		}
		return status;
	}

	for (const id of new Set([...builtins.keys(), ...choices.keys()])) {
		ensureStatus(id);
	}

	const visiting = new Set<string>();

	async function activatePlugin(id: string, options?: { allowRetry?: boolean }): Promise<boolean> {
		if (active.has(id)) return true;
		const locked = isLocked(id);
		const choice = locked ? undefined : choices.get(id);
		if (!choice?.module && !builtins.has(id)) {
			return false;
		}
		const status = ensureStatus(id);
		if (recoveryMode && !locked) {
			status.status = "disabled";
			status.reason = "リカバリーモードで起動中のため一時停止しています";
			return false;
		}
		if (!options?.allowRetry && (status.status === "blocked" || status.status === "failed")) {
			return false;
		}
		if (!locked && choice?.enabled === false) {
			status.status = "disabled";
			status.reason = undefined;
			return false;
		}

		let loaded: { plugin: ServerPlugin; modulePath?: string };
		try {
			loaded = await loadPluginDefinition(id, choice);
		} catch (error) {
			status.status = "failed";
			status.reason = error instanceof Error ? error.message : String(error);
			report(`Plugin ${id} failed to load: ${status.reason}`);
			return false;
		}

		const spec = builtins.get(id);
		const requires = [...new Set(loaded.plugin.requires ?? spec?.requires ?? [])];
		status.requires = requires;
		status.source = choice?.module || !spec ? "external" : "built-in";

		visiting.add(id);
		for (const dependency of requires) {
			const cycle = visiting.has(dependency);
			if (!cycle && (await activatePlugin(dependency))) continue;
			status.status = "blocked";
			status.reason = cycle
				? `Dependency cycle involving ${dependency}`
				: `Required plugin ${dependency} is unavailable`;
			report(`Plugin ${id} could not activate: ${status.reason}`);
			visiting.delete(id);
			return false;
		}
		visiting.delete(id);

		const scope = createEffectScope((error) => {
			recordPluginError(id, "failed to clean up", error);
		});
		const record: ActivePluginRecord = {
			id,
			source: status.source,
			plugin: loaded.plugin,
			modulePath: loaded.modulePath,
			scope,
			tools: [],
			piExtensions: [],
			contexts: [],
			hooks: [],
			apis: [],
			webSockets: [],
			sessionClosers: [],
			activityReporters: new Map(),
			providerIds: [],
			hasSessionStorage: false,
		};

		const ctx: PluginContext = {
			pluginId: id,
			agentDir,
			scope,
			config: scopePluginConfig(configStore, id),
			secrets: scopePluginSecrets(secretStore, id),
			provideService(key, value) {
				const release = services.provide(key, value, id);
				return scope.onDispose(release);
			},
			getService(key) {
				return services.get(key);
			},
			requireService(key) {
				return services.require(key);
			},
			onServiceAvailable(key, listener) {
				const release = services.onAvailable(key, listener, id);
				return scope.onDispose(release);
			},
			registerTools(factory) {
				if (typeof factory !== "function") throw new Error("tools must be a function");
				record.tools.push(factory);
				return scope.onDispose(() => {
					const idx = record.tools.indexOf(factory);
					if (idx !== -1) record.tools.splice(idx, 1);
				});
			},
			registerPiExtension(factory) {
				if (typeof factory !== "function") throw new Error("piExtension must be a function");
				record.piExtensions.push(factory);
				return scope.onDispose(() => {
					const idx = record.piExtensions.indexOf(factory);
					if (idx !== -1) record.piExtensions.splice(idx, 1);
				});
			},
			registerContext(factory) {
				if (typeof factory !== "function") throw new Error("context must be a function");
				record.contexts.push(factory);
				return scope.onDispose(() => {
					const idx = record.contexts.indexOf(factory);
					if (idx !== -1) record.contexts.splice(idx, 1);
				});
			},
			registerHooks(hooks) {
				record.hooks.push(hooks);
				return scope.onDispose(() => {
					const idx = record.hooks.indexOf(hooks);
					if (idx !== -1) record.hooks.splice(idx, 1);
				});
			},
			registerApi(handler) {
				if (typeof handler !== "function") throw new Error("handleApi must be a function");
				record.apis.push(handler);
				return scope.onDispose(() => {
					const idx = record.apis.indexOf(handler);
					if (idx !== -1) record.apis.splice(idx, 1);
				});
			},
			registerWebSocket(matcher) {
				if (typeof matcher !== "function") throw new Error("webSocket must be a function");
				record.webSockets.push(matcher);
				return scope.onDispose(() => {
					const idx = record.webSockets.indexOf(matcher);
					if (idx !== -1) record.webSockets.splice(idx, 1);
				});
			},
			registerProviders(contributed) {
				if (!Array.isArray(contributed) || !contributed.every(isProvider)) {
					throw new Error("providers must be a list of Pi providers");
				}
				const added: string[] = [];
				for (const provider of contributed) {
					if (providers.has(provider.id) || added.includes(provider.id)) {
						throw new Error(`Duplicate model provider: ${provider.id}`);
					}
					added.push(provider.id);
				}
				for (const provider of contributed) {
					providers.set(provider.id, provider);
					record.providerIds.push(provider.id);
				}
				return scope.onDispose(() => {
					for (const providerId of added) {
						providers.delete(providerId);
						const idx = record.providerIds.indexOf(providerId);
						if (idx !== -1) record.providerIds.splice(idx, 1);
					}
				});
			},
			async registerSessionStorage(storage) {
				if (
					!storage ||
					typeof storage.sessionsDirectory !== "string" ||
					!isAbsolute(storage.sessionsDirectory) ||
					typeof storage.importAssetsDirectory !== "string" ||
					!isAbsolute(storage.importAssetsDirectory) ||
					typeof storage.readState !== "function" ||
					typeof storage.writeState !== "function"
				) {
					throw new Error("sessionStorage must declare absolute directories and provide readState and writeState");
				}
				if (persistence.selected) {
					throw new Error("A session storage plugin is already active");
				}
				const state = await storage.readState();
				if (state !== undefined) validateState(state);
				persistence.selected = { storage, restoredState: state };
				persistence.ownerId = id;
				record.hasSessionStorage = true;
				return scope.onDispose(() => {
					if (persistence.ownerId === id) {
						persistence.selected = null;
						persistence.ownerId = null;
					}
					record.hasSessionStorage = false;
				});
			},
			registerTheme(theme) {
				if (!SAFE_PLUGIN_ID.test(id) || !Check(themePluginSchema, theme)) {
					throw new Error("invalid theme declaration");
				}
				record.theme = theme;
				return scope.onDispose(() => {
					if (record.theme === theme) record.theme = undefined;
				});
			},
			registerPanel(panel: PanelDeclaration) {
				if (
					!loaded.modulePath ||
					id === "chat" ||
					!SAFE_PLUGIN_ID.test(id) ||
					!panel ||
					typeof panel !== "object" ||
					typeof panel.title !== "string" ||
					!panel.title.trim() ||
					panel.title.length > 100 ||
					typeof panel.script !== "string" ||
					(panel.scope !== undefined && panel.scope !== "application")
				) {
					throw new Error("invalid panel declaration");
				}
				const scriptPath = resolveScriptInsidePlugin(loaded.modulePath, panel.script, "panel script");
				const entry: ExternalPanelEntry = {
					id,
					title: panel.title.trim(),
					...(panel.scope === "application" ? { scope: "application" as const } : {}),
				};
				record.panel = entry;
				record.panelScriptPath = scriptPath;
				return scope.onDispose(() => {
					if (record.panel === entry) {
						record.panel = undefined;
						record.panelScriptPath = undefined;
					}
				});
			},
			registerClientModule(script) {
				if (!SAFE_PLUGIN_ID.test(id) || typeof script !== "string") {
					throw new Error("invalid client module declaration");
				}
				const scriptPath = resolveScriptInsidePlugin(loaded.modulePath, script, "client module");
				record.clientModulePath = scriptPath;
				return scope.onDispose(() => {
					if (record.clientModulePath === scriptPath) record.clientModulePath = undefined;
				});
			},
			registerActivityReporter(activityId, count) {
				if (typeof count !== "function") throw new Error("activity reporter must be a function");
				record.activityReporters.set(activityId, count);
				return scope.onDispose(() => {
					if (record.activityReporters.get(activityId) === count) record.activityReporters.delete(activityId);
				});
			},
			registerConfigHandler(handler) {
				const release = configStore.registerHandler(id, handler);
				return scope.onDispose(release);
			},
			registerHarnessMode(mode) {
				const unregister = harnessModeRegistry.register(mode);
				services.get(CORE_SERVICES.registry)?.resetIdleHarnessModeAdapters(mode.id);
				notifyProfileChanged();
				return scope.onDispose(() => {
					unregister();
					services.get(CORE_SERVICES.registry)?.resetIdleHarnessModeAdapters(mode.id);
					notifyProfileChanged();
				});
			},
			onSessionClose(handler) {
				if (typeof handler !== "function") throw new Error("onSessionClose handler must be a function");
				record.sessionClosers.push(handler);
				return scope.onDispose(() => {
					const idx = record.sessionClosers.indexOf(handler);
					if (idx !== -1) record.sessionClosers.splice(idx, 1);
				});
			},
		};

		try {
			await loaded.plugin.activate(ctx);
		} catch (error) {
			await scope.dispose();
			services.removeOwnedBy(id);
			status.status = "failed";
			status.reason = error instanceof Error ? error.message : String(error);
			report(`Plugin ${id} could not activate: ${status.reason}`);
			return false;
		}

		status.title = record.panel?.title ?? record.theme?.title ?? loaded.plugin.meta?.label ?? spec?.meta?.label ?? id;
		status.status = "enabled";
		status.reason = undefined;
		active.set(id, record);
		return true;
	}

	async function deactivatePlugin(id: string, reason?: string): Promise<void> {
		const record = active.get(id);
		if (!record) return;
		active.delete(id);
		await record.scope.dispose();
		services.removeOwnedBy(id);
		const status = inventory.get(id);
		if (status) {
			status.status = reason ? "blocked" : "disabled";
			status.reason = reason;
		}
	}

	for (const id of inventory.keys()) {
		await activatePlugin(id);
	}

	function computeProfile(): PluginProfile {
		const panels: ExternalPanelEntry[] = [];
		const clientModules: string[] = [];
		const themes: PluginProfile["themes"] = [];
		let bundledApplication = false;

		for (const record of active.values()) {
			if (record.panel) panels.push(record.panel);
			if (record.clientModulePath) clientModules.push(record.id);
			if (record.theme) {
				themes.push({ id: record.id, customizable: record.source === "built-in", ...record.theme });
			}
			if (record.id === WORKSPACE_UI_ID && record.plugin.bundledApplication === true) {
				bundledApplication = true;
			}
		}

		const applicationPanels = panels.filter((panel) => panel.scope === "application");
		const applicationPanel =
			applicationPanels.find((panel) => panel.id === WORKSPACE_UI_ID) ??
			(bundledApplication ? undefined : applicationPanels[0]);
		const application: PluginProfile["application"] = applicationPanel
			? { kind: "external", panel: applicationPanel }
			: bundledApplication
				? { kind: "built-in" }
				: null;

		return {
			activeIds: [...active.keys()],
			panels,
			clientModules,
			themes,
			plugins: [...inventory.values()],
			persistentSessions: persistence.ownerId !== null,
			application,
			harnessModes: harnessModeRegistry.descriptors(),
			...(recoveryMode ? { recoveryMode: true } : {}),
		};
	}

	function canHotReloadRecord(record: ActivePluginRecord | undefined): boolean {
		if (!record) return false;
		if (
			isLocked(record.id) ||
			record.plugin.locked ||
			record.hasSessionStorage ||
			record.providerIds.length > 0 ||
			record.panel?.scope === "application" ||
			record.plugin.bundledApplication ||
			record.plugin.bundledModelProviders
		) {
			return false;
		}
		if (record.source === "external") return record.plugin.hotReloadable !== false;
		return record.plugin.clientFeature === true || record.plugin.hotReloadable === true;
	}

	function isHotReloadable(id: string): boolean {
		if (isLocked(id)) return false;
		const running = active.get(id);
		if (running) return canHotReloadRecord(running);
		const spec = builtins.get(id);
		if (spec) {
			if (spec.bundledApplication || spec.bundledModelProviders) return false;
			return spec.clientFeature === true || spec.hotReloadable === true;
		}
		const choice = choices.get(id);
		if (choice?.module) {
			const cached = loadedPlugins.get(id)?.plugin;
			return cached ? cached.hotReloadable !== false : true;
		}
		return false;
	}

	function activeDependentsOf(targetId: string): string[] {
		const ordered: string[] = [];
		const visited = new Set<string>();
		function visit(id: string): void {
			for (const [otherId] of active) {
				if (otherId === id || visited.has(otherId)) continue;
				const status = inventory.get(otherId);
				if (status?.requires.includes(id)) {
					visited.add(otherId);
					visit(otherId);
					ordered.push(otherId);
				}
			}
		}
		visit(targetId);
		return ordered;
	}

	async function togglePlugin(id: string, enabled: boolean): Promise<{ appliedLive: boolean }> {
		if (isLocked(id)) return { appliedLive: false };
		const status = ensureStatus(id);
		if (!enabled) {
			const running = active.get(id);
			if (!running) {
				if (!isHotReloadable(id)) return { appliedLive: false };
				status.status = "disabled";
				status.reason = undefined;
				const prev = choices.get(id);
				choices.set(id, prev?.module ? { module: prev.module, enabled: false } : { enabled: false });
				notifyProfileChanged();
				return { appliedLive: true };
			}
			if (!canHotReloadRecord(running)) return { appliedLive: false };
			const dependents = activeDependentsOf(id);
			if (dependents.some((depId) => !canHotReloadRecord(active.get(depId)))) {
				return { appliedLive: false };
			}
			for (const depId of dependents) {
				await deactivatePlugin(depId, `Required plugin ${id} is unavailable`);
			}
			await deactivatePlugin(id);
			const prev = choices.get(id);
			choices.set(id, prev?.module ? { module: prev.module, enabled: false } : { enabled: false });
			notifyProfileChanged();
			return { appliedLive: true };
		}

		if (active.has(id)) {
			if (!canHotReloadRecord(active.get(id))) return { appliedLive: false };
			const prev = choices.get(id);
			if (prev?.module) choices.set(id, { module: prev.module, enabled: true });
			else choices.delete(id);
			notifyProfileChanged();
			return { appliedLive: true };
		}

		if (!isHotReloadable(id)) return { appliedLive: false };
		const prev = choices.get(id);
		if (prev?.module) choices.set(id, { module: prev.module, enabled: true });
		else choices.delete(id);
		const activated = await activatePlugin(id, { allowRetry: true });
		if (!activated) {
			if (prev) choices.set(id, prev);
			else choices.delete(id);
			return { appliedLive: false };
		}

		// Re-activate any previously blocked plugins whose dependencies are now satisfied.
		let progressed = true;
		while (progressed) {
			progressed = false;
			for (const [otherId, otherStatus] of inventory) {
				if (otherStatus.status === "blocked" && choices.get(otherId)?.enabled !== false) {
					if (await activatePlugin(otherId, { allowRetry: true })) progressed = true;
				}
			}
		}
		notifyProfileChanged();
		return { appliedLive: true };
	}

	async function addPlugin(id: string, moduleSpec: string): Promise<{ appliedLive: boolean }> {
		if (isLocked(id)) return { appliedLive: false };
		const previousChoice = choices.get(id);
		const previousActive = active.get(id);
		if (previousActive && !canHotReloadRecord(previousActive)) {
			return { appliedLive: false };
		}
		if (previousActive) {
			const dependents = activeDependentsOf(id);
			if (dependents.some((depId) => !canHotReloadRecord(active.get(depId)))) {
				return { appliedLive: false };
			}
			for (const depId of dependents) {
				await deactivatePlugin(depId, `Required plugin ${id} is unavailable`);
			}
			await deactivatePlugin(id);
		}
		loadedPlugins.delete(id);
		choices.set(id, { module: moduleSpec, enabled: true });
		const activated = await activatePlugin(id, { allowRetry: true });
		if (!activated) {
			notifyProfileChanged();
			return { appliedLive: true };
		}
		const newlyActive = active.get(id);
		if (newlyActive && !canHotReloadRecord(newlyActive)) {
			// Requires restart for application panels / storage / model providers; keep pending until restart.
			await deactivatePlugin(id);
			if (previousChoice) choices.set(id, previousChoice);
			else choices.delete(id);
			const status = inventory.get(id);
			if (status) status.status = "disabled";
			return { appliedLive: false };
		}
		notifyProfileChanged();
		return { appliedLive: true };
	}

	async function removePlugin(id: string): Promise<{ appliedLive: boolean }> {
		if (isLocked(id)) return { appliedLive: false };
		const running = active.get(id);
		if (running && !canHotReloadRecord(running)) {
			return { appliedLive: false };
		}
		if (running) {
			const dependents = activeDependentsOf(id);
			if (dependents.some((depId) => !canHotReloadRecord(active.get(depId)))) {
				return { appliedLive: false };
			}
			for (const depId of dependents) {
				await deactivatePlugin(depId, `Required plugin ${id} is unavailable`);
			}
			await deactivatePlugin(id);
		}
		loadedPlugins.delete(id);
		choices.delete(id);
		if (!builtins.has(id)) {
			inventory.delete(id);
		} else {
			await activatePlugin(id, { allowRetry: true });
		}
		notifyProfileChanged();
		return { appliedLive: true };
	}

	function getManifest(id: string): PluginManifestMeta | undefined {
		return active.get(id)?.plugin.meta ?? loadedPlugins.get(id)?.plugin.meta ?? builtins.get(id)?.meta;
	}

	async function runBeforePrompt(session: ToolSession, text: string): Promise<string> {
		let current = text;
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.beforePrompt;
				if (!hook) continue;
				try {
					const next = await hook({ session, text: current });
					if (typeof next === "string") current = next;
				} catch (error) {
					recordPluginError(id, "beforePrompt hook failed", error);
				}
			}
		}
		return current;
	}

	async function runAfterPrompt(session: ToolSession, text: string): Promise<void> {
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.afterPrompt;
				if (!hook) continue;
				try {
					await hook({ session, text });
				} catch (error) {
					recordPluginError(id, "afterPrompt hook failed", error);
				}
			}
		}
	}

	async function runBeforeTurn(session: ToolSession, runId: string): Promise<BeforeTurnResult> {
		let activeTools: readonly string[] | undefined;
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.beforeTurn;
				if (!hook) continue;
				try {
					const result = await hook({ session, runId });
					if (result?.activeTools) activeTools = result.activeTools;
				} catch (error) {
					recordPluginError(id, "beforeTurn hook failed", error);
				}
			}
		}
		return activeTools ? { activeTools } : {};
	}

	async function runAfterTurn(
		session: ToolSession,
		runId: string,
		outcome: { aborted: boolean; result?: string; error?: string },
	): Promise<void> {
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.afterTurn;
				if (!hook) continue;
				try {
					await hook({ session, runId, ...outcome });
				} catch (error) {
					recordPluginError(id, "afterTurn hook failed", error);
				}
			}
		}
	}

	async function runBeforeToolCall(
		session: ToolSession,
		toolName: string,
		args: unknown,
	): Promise<BeforeToolCallResult> {
		let currentArgs = args;
		let updatedArgs: Record<string, unknown> | undefined;
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.beforeToolCall;
				if (!hook) continue;
				try {
					const result = await hook({ session, toolName, args: currentArgs });
					if (result?.block) return result;
					if (result?.updatedArgs !== undefined) {
						currentArgs = result.updatedArgs;
						updatedArgs = result.updatedArgs;
					}
				} catch (error) {
					recordPluginError(id, "beforeToolCall hook failed", error);
				}
			}
		}
		return updatedArgs !== undefined ? { updatedArgs } : {};
	}

	async function runAfterToolCall(
		session: ToolSession,
		toolName: string,
		isError: boolean,
		args?: unknown,
		result?: unknown,
	): Promise<AfterToolCallResult> {
		const appendParts: string[] = [];
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.afterToolCall;
				if (!hook) continue;
				try {
					const hookResult = await hook({ session, toolName, args, result, isError });
					if (hookResult?.appendText && hookResult.appendText.length > 0) {
						appendParts.push(hookResult.appendText);
					}
				} catch (error) {
					recordPluginError(id, "afterToolCall hook failed", error);
				}
			}
		}
		const appendedText = appendParts.length > 0 ? appendParts.join("\n\n") : undefined;
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.afterToolCallSettled;
				if (!hook) continue;
				try {
					await hook({ session, toolName, args, result, isError, appendedText });
				} catch (error) {
					recordPluginError(id, "afterToolCallSettled hook failed", error);
				}
			}
		}
		return appendedText !== undefined ? { appendText: appendedText } : {};
	}

	async function runOnCompaction(session: ToolSession, instructions?: string): Promise<string | undefined> {
		let current = instructions;
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.onCompaction;
				if (!hook) continue;
				try {
					const next = await hook({ session, instructions: current });
					if (typeof next === "string") current = next;
				} catch (error) {
					recordPluginError(id, "onCompaction hook failed", error);
				}
			}
		}
		return current;
	}

	async function runOnSessionCreate(session: ToolSession): Promise<void> {
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.onSessionCreate;
				if (!hook) continue;
				try {
					await hook({ session });
				} catch (error) {
					recordPluginError(id, "onSessionCreate hook failed", error);
				}
			}
		}
	}

	async function runOnSessionDelete(sessionId: string): Promise<void> {
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.onSessionDelete;
				if (!hook) continue;
				try {
					await hook({ sessionId });
				} catch (error) {
					recordPluginError(id, "onSessionDelete hook failed", error);
				}
			}
		}
	}

	async function runOnSessionAbort(sessionId: string): Promise<void> {
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.onSessionAbort;
				if (!hook) continue;
				try {
					await hook({ sessionId });
				} catch (error) {
					recordPluginError(id, "onSessionAbort hook failed", error);
				}
			}
		}
	}

	async function runOnExecutionEvent(sessionId: string, event: AgentSessionEvent): Promise<void> {
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.onExecutionEvent;
				if (!hook) continue;
				try {
					await hook({ sessionId, event });
				} catch (error) {
					recordPluginError(id, "onExecutionEvent hook failed", error);
				}
			}
		}
	}

	function collectSystemPromptGuidelines(session: ToolSession, modelId?: string): string[] {
		const guidelines: string[] = [];
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.systemPromptGuidelines;
				if (!hook) continue;
				try {
					const items = hook({ session, modelId });
					if (!items) continue;
					for (const item of items) {
						if (typeof item === "string" && item.trim()) guidelines.push(item);
					}
				} catch (error) {
					recordPluginError(id, "systemPromptGuidelines hook failed", error);
				}
			}
		}
		return guidelines;
	}

	async function runOnPermissionRequest(
		session: ToolSession,
		toolName: string,
		args: unknown,
	): Promise<PermissionRequestResult> {
		for (const [id, record] of active) {
			for (const hooks of record.hooks) {
				const hook = hooks.onPermissionRequest;
				if (!hook) continue;
				try {
					const result = await hook({ session, toolName, args });
					if (result?.decision) return result;
				} catch (error) {
					recordPluginError(id, "onPermissionRequest hook failed", error);
				}
			}
		}
		return {};
	}

	function getPiExtensions(session: ToolSession): ExtensionFactory[] {
		const factories: ExtensionFactory[] = [];
		for (const [id, record] of active) {
			for (const factory of record.piExtensions) {
				try {
					const ext = factory(session);
					if (typeof ext === "function") {
						factories.push(ext);
					} else if (ext !== undefined) {
						throw new Error("piExtension factory must return a function or undefined");
					}
				} catch (error) {
					recordPluginError(id, "could not provide Pi extension", error);
				}
			}
		}
		return factories;
	}

	function toolsForSession(session: ToolSession, options?: { wrapToolHooks?: boolean }) {
		const wrapToolHooks = options?.wrapToolHooks !== false;
		const tools = new Map<string, ToolDefinition>();
		for (const [id, record] of active) {
			for (const factory of record.tools) {
				try {
					const contributed = [...factory(session)];
					const names = new Set<string>();
					for (const tool of contributed) {
						if (!tool?.name || typeof tool.execute !== "function" || !tool.parameters) {
							throw new Error("invalid tool definition");
						}
						if (tools.has(tool.name) || names.has(tool.name)) {
							throw new Error(`duplicate tool name: ${tool.name}`);
						}
						names.add(tool.name);
					}
					for (const tool of contributed) {
						if (!wrapToolHooks) {
							tools.set(tool.name, tool);
							continue;
						}
						const originalExecute = tool.execute;
						const wrapped: ToolDefinition = {
							...tool,
							async execute(toolCallId, params, signal, onUpdate, ctx) {
								const decision = await runBeforeToolCall(session, tool.name, params);
								if (decision.block) {
									throw new Error(decision.reason || `Tool ${tool.name} was blocked by a plugin hook.`);
								}
								const effectiveParams = (decision.updatedArgs ?? params) as typeof params;
								let isError = false;
								let result: unknown;
								try {
									result = await originalExecute.call(
										tool,
										toolCallId,
										effectiveParams,
										signal,
										onUpdate,
										ctx,
									);
								} catch (error) {
									isError = true;
									await runAfterToolCall(session, tool.name, true, effectiveParams, error);
									throw error;
								}
								const afterResult = await runAfterToolCall(
									session,
									tool.name,
									isError,
									effectiveParams,
									result,
								);
								if (
									afterResult.appendText &&
									result &&
									typeof result === "object" &&
									Array.isArray((result as { content?: unknown }).content)
								) {
									const typed = result as { content: unknown[] } & Record<string, unknown>;
									return {
										...typed,
										content: [...typed.content, { type: "text", text: afterResult.appendText }],
									} as Awaited<ReturnType<ToolDefinition["execute"]>>;
								}
								return result as Awaited<ReturnType<ToolDefinition["execute"]>>;
							},
						};
						tools.set(tool.name, wrapped);
					}
				} catch (error) {
					recordPluginError(id, "could not provide tools", error);
				}
			}
		}
		return [...tools.values()];
	}

	const contextForSession: RuntimeContextFactory = (session) => {
		const sections: string[] = [];
		for (const [id, record] of active) {
			for (const factory of record.contexts) {
				try {
					const result = factory(session);
					if (!Array.isArray(result) || result.some((section: unknown) => typeof section !== "string")) {
						throw new Error("context must return a list of strings");
					}
					for (const section of result) {
						if (section.trim()) sections.push(section);
					}
				} catch (error) {
					recordPluginError(id, "could not provide context", error);
				}
			}
		}
		return sections;
	};

	const handleApi: PluginApi = async (request, response, url, parts) => {
		for (const [id, record] of active) {
			for (const handler of record.apis) {
				try {
					if (await handler(request, response, url, parts)) return true;
				} catch (error) {
					// Preserve intentional HTTP / domain errors while still isolating unexpected faults.
					if (error && typeof error === "object" && ("status" in error || "statusCode" in error)) {
						throw error;
					}
					recordPluginError(id, "API handler failed", error);
					if (response.headersSent) return true;
					throw error;
				}
			}
		}
		return false;
	};

	function runningActivities(): Record<string, number> {
		const totals: Record<string, number> = {};
		for (const [id, record] of active) {
			for (const [activityId, reporter] of record.activityReporters) {
				try {
					const count = reporter();
					if (!Number.isSafeInteger(count) || count < 0)
						throw new Error(`invalid activity count for ${activityId}`);
					totals[activityId] = (totals[activityId] ?? 0) + count;
				} catch (error) {
					recordPluginError(id, "could not report activity", error);
				}
			}
		}
		return totals;
	}

	return {
		get profile(): PluginProfile {
			return computeProfile();
		},
		setProfileChangedListener(listener: (() => void) | undefined) {
			profileChangedListener = listener;
		},
		services,
		configStore,
		secretStore,
		getManifest,
		isHotReloadable,
		isLocked,
		recoveryMode,
		recoveryReason,
		pluginsJsonError,
		togglePlugin,
		addPlugin,
		removePlugin,
		runBeforePrompt,
		runAfterPrompt,
		runBeforeTurn,
		runAfterTurn,
		runBeforeToolCall,
		runAfterToolCall,
		runOnCompaction,
		runOnSessionCreate,
		runOnSessionDelete,
		runOnSessionAbort,
		runOnExecutionEvent,
		collectSystemPromptGuidelines,
		runOnPermissionRequest,
		choices,
		builtinIds: [...builtins.keys()],
		get includeBuiltinProviders(): boolean {
			return [...active.values()].some((record) => record.plugin.bundledModelProviders === true);
		},
		get providers(): Provider[] {
			return [...providers.values()];
		},
		takePersistence() {
			const selected = persistence.selected;
			persistence.selected = null;
			return selected;
		},
		isBuiltinActive: (id: string) => inventory.get(id)?.source === "built-in" && active.has(id),
		getPiExtensions,
		toolsForSession,
		contextForSession,
		getHarnessMode: (id: string) => harnessModeRegistry.get(id),
		listHarnessModes: () => harnessModeRegistry.list(),
		handleApi,
		webSocketHandler(url: URL) {
			for (const [id, record] of active) {
				for (const matcher of record.webSockets) {
					try {
						const handler = matcher(url);
						if (handler === undefined) continue;
						if (typeof handler !== "function") throw new Error("invalid WebSocket handler");
						return handler;
					} catch (error) {
						recordPluginError(id, "could not route WebSocket", error);
					}
				}
			}
			return undefined;
		},
		runningActivities,
		runningTerminals() {
			return runningActivities().terminals ?? 0;
		},
		async closeSession(sessionId: string) {
			for (const [id, record] of [...active].reverse()) {
				for (const closer of [...record.sessionClosers].reverse()) {
					try {
						await closer(sessionId);
					} catch (error) {
						recordPluginError(id, "failed to clean up", error);
					}
				}
			}
		},
		async close() {
			for (const [id, record] of [...active].reverse()) {
				active.delete(id);
				await record.scope.dispose();
				services.removeOwnedBy(id);
			}
		},
		async panelScript(id: string) {
			const path = active.get(id)?.panelScriptPath;
			return path ? readFile(path) : undefined;
		},
		async clientScript(id: string) {
			const path = active.get(id)?.clientModulePath;
			return path ? readFile(path) : undefined;
		},
	};
}
