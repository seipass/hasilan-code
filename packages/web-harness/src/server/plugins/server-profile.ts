import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Provider } from "@hasilan-code/pi-ai";
import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Check } from "typebox/value";
import type { WebSocket } from "ws";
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
import { BUILTIN_PLUGIN_MANIFESTS } from "./builtin-manifests.ts";
import { createPluginConfigStore, type PluginConfigStore } from "./config-store.ts";
import { readPluginChoices } from "./profile-config.ts";
import type {
	AgentLifecycleHooks,
	BeforeToolCallResult,
	RuntimeContextFactory,
	ToolFactory,
	ToolSession,
} from "./session.ts";
import type { SessionPersistence, SessionStorage } from "./session-storage.ts";

export type PluginApi = (
	request: IncomingMessage,
	response: ServerResponse,
	url: URL,
	parts: readonly string[],
) => boolean | Promise<boolean>;

export type PluginWebSocketHandler = (socket: WebSocket, request: IncomingMessage) => void;

export interface PluginServiceRegistry {
	provide<T>(key: string, value: T): void;
	get<T>(key: string): T | undefined;
	has(key: string): boolean;
	delete(key: string): boolean;
}

export function createPluginServiceRegistry(): PluginServiceRegistry {
	const store = new Map<string, unknown>();
	return {
		provide<T>(key: string, value: T) {
			store.set(key, value);
		},
		get<T>(key: string): T | undefined {
			return store.get(key) as T | undefined;
		},
		has(key: string): boolean {
			return store.has(key);
		},
		delete(key: string): boolean {
			return store.delete(key);
		},
	};
}

export interface ServerPlugin {
	readonly apiVersion: 1;
	readonly meta?: PluginManifestMeta;
	readonly requires?: readonly string[];
	readonly tools?: ToolFactory;
	readonly context?: RuntimeContextFactory;
	readonly hooks?: AgentLifecycleHooks;
	readonly services?: (registry: PluginServiceRegistry) => void;
	readonly providers?: readonly Provider[];
	readonly sessionStorage?: SessionStorage;
	readonly handleApi?: PluginApi;
	readonly webSocket?: (url: URL) => PluginWebSocketHandler | undefined;
	readonly runningTerminals?: () => number;
	readonly panel?: { readonly title: string; readonly script: string; readonly scope?: "application" };
	readonly bundledApplication?: true;
	readonly bundledModelProviders?: true;
	readonly clientFeature?: true;
	readonly hotReloadable?: true;
	readonly theme?: ThemePlugin;
	readonly closeSession?: (sessionId: string) => void | Promise<void>;
	readonly close?: () => void | Promise<void>;
}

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

export async function loadServerProfile(
	agentDir: string,
	builtins: ReadonlyMap<string, () => ServerPlugin>,
	report = (message: string) => console.error(message),
) {
	const profilePath = join(agentDir, "plugins.json");
	let choices = new Map<string, PluginChoice>();
	try {
		choices = readPluginChoices(profilePath, report);
	} catch (error) {
		report(`Cannot read plugins.json: ${error instanceof Error ? error.message : String(error)}`);
	}

	const requirePlugin = createRequire(profilePath);
	const candidates = new Map<
		string,
		{
			plugin: ServerPlugin;
			panel?: ExternalPanelEntry;
			script?: string;
			theme?: ThemePlugin;
		}
	>();
	const inventory = new Map<string, PluginStatus>();
	const panels: PluginProfile["panels"] = [];
	const themes: PluginProfile["themes"] = [];
	const scripts = new Map<string, string>();
	for (const id of new Set([...builtins.keys(), ...choices.keys()])) {
		const choice = choices.get(id);
		const status: PluginStatus = {
			id,
			title: id,
			source: choice?.module || !builtins.has(id) ? "external" : "built-in",
			status: "disabled",
			requires: [],
		};
		inventory.set(id, status);
		if (choice?.enabled === false) continue;
		try {
			const modulePath = choice?.module ? requirePlugin.resolve(resolve(agentDir, choice.module)) : undefined;
			const plugin: unknown = modulePath ? requirePlugin(modulePath) : builtins.get(id)?.();
			if (
				!plugin ||
				typeof plugin !== "object" ||
				!("apiVersion" in plugin) ||
				plugin.apiVersion !== 1 ||
				("tools" in plugin && typeof plugin.tools !== "function") ||
				("context" in plugin && typeof plugin.context !== "function") ||
				("handleApi" in plugin && typeof plugin.handleApi !== "function") ||
				("webSocket" in plugin && typeof plugin.webSocket !== "function") ||
				("runningTerminals" in plugin && typeof plugin.runningTerminals !== "function") ||
				("closeSession" in plugin && typeof plugin.closeSession !== "function") ||
				("close" in plugin && typeof plugin.close !== "function") ||
				("bundledApplication" in plugin && (modulePath || plugin.bundledApplication !== true)) ||
				("bundledModelProviders" in plugin && (modulePath || plugin.bundledModelProviders !== true)) ||
				("clientFeature" in plugin && (modulePath || plugin.clientFeature !== true)) ||
				!(
					"tools" in plugin ||
					"context" in plugin ||
					"providers" in plugin ||
					"sessionStorage" in plugin ||
					"handleApi" in plugin ||
					"webSocket" in plugin ||
					"panel" in plugin ||
					"theme" in plugin ||
					"bundledApplication" in plugin ||
					"bundledModelProviders" in plugin ||
					"clientFeature" in plugin ||
					"hooks" in plugin ||
					"services" in plugin
				)
			)
				throw new Error("expected apiVersion 1 and a supported plugin contribution");
			if ("providers" in plugin && (!Array.isArray(plugin.providers) || !plugin.providers.every(isProvider)))
				throw new Error("providers must be a list of Pi providers");
			if ("sessionStorage" in plugin) {
				const storage = plugin.sessionStorage as Partial<SessionStorage> | undefined;
				if (
					!storage ||
					typeof storage.sessionsDirectory !== "string" ||
					!isAbsolute(storage.sessionsDirectory) ||
					typeof storage.importAssetsDirectory !== "string" ||
					!isAbsolute(storage.importAssetsDirectory) ||
					typeof storage.readState !== "function" ||
					typeof storage.writeState !== "function"
				)
					throw new Error("sessionStorage must declare absolute directories and provide readState and writeState");
			}
			const requires = "requires" in plugin ? plugin.requires : [];
			if (!Array.isArray(requires) || requires.some((name: unknown) => typeof name !== "string" || !name.trim()))
				throw new Error("requires must be a list of plugin IDs");
			status.requires = [...new Set(requires)];
			const theme = "theme" in plugin ? plugin.theme : undefined;
			if ("theme" in plugin && (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id) || !Check(themePluginSchema, theme)))
				throw new Error("invalid theme declaration");
			let entry: ExternalPanelEntry | undefined;
			let script: string | undefined;
			if ("panel" in plugin) {
				const panel = plugin.panel;
				if (
					!modulePath ||
					id === "chat" ||
					!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id) ||
					!panel ||
					typeof panel !== "object" ||
					!("title" in panel) ||
					typeof panel.title !== "string" ||
					!panel.title.trim() ||
					panel.title.length > 100 ||
					!("script" in panel) ||
					typeof panel.script !== "string" ||
					!/\.(?:m?js)$/.test(panel.script) ||
					("scope" in panel && panel.scope !== "application")
				)
					throw new Error("invalid panel declaration");
				const directory = dirname(realpathSync(modulePath));
				script = realpathSync(resolve(directory, panel.script));
				const fromModule = relative(directory, script);
				if (!fromModule || isAbsolute(fromModule) || fromModule === ".." || fromModule.startsWith(`..${sep}`))
					throw new Error("panel script must be inside the plugin directory");
				entry = { id, title: panel.title.trim(), ...("scope" in panel ? { scope: "application" as const } : {}) };
			}
			const palette = Check(themePluginSchema, theme) ? theme : undefined;
			status.title = entry?.title ?? palette?.title ?? id;
			candidates.set(id, { plugin: plugin as ServerPlugin, panel: entry, script, theme: palette });
		} catch (error) {
			status.status = "failed";
			status.reason = error instanceof Error ? error.message : String(error);
			report(`Plugin ${id} failed to load: ${status.reason}`);
		}
	}
	const services = createPluginServiceRegistry();
	const configStore: PluginConfigStore = createPluginConfigStore(agentDir);
	const active = new Map<string, ServerPlugin>();
	const providers = new Map<string, Provider>();
	const persistence: { selected: SessionPersistence | null } = { selected: null };
	const visiting = new Set<string>();
	async function activate(id: string): Promise<boolean> {
		const candidate = candidates.get(id);
		const status = inventory.get(id);
		if (!candidate || !status || status.status === "blocked" || status.status === "failed") return false;
		if (active.has(id)) return true;
		visiting.add(id);
		for (const dependency of status.requires) {
			const cycle = visiting.has(dependency);
			if (!cycle && (await activate(dependency))) continue;
			status.status = "blocked";
			status.reason = cycle
				? `Dependency cycle involving ${dependency}`
				: `Required plugin ${dependency} is unavailable`;
			report(`Plugin ${id} could not activate: ${status.reason}`);
			visiting.delete(id);
			return false;
		}
		visiting.delete(id);
		const contributedProviders = new Map<string, Provider>();
		for (const provider of candidate.plugin.providers ?? []) {
			if (providers.has(provider.id) || contributedProviders.has(provider.id)) {
				status.status = "failed";
				status.reason = `Duplicate model provider: ${provider.id}`;
				report(`Plugin ${id} could not activate: ${status.reason}`);
				return false;
			}
			contributedProviders.set(provider.id, provider);
		}
		const storage = candidate.plugin.sessionStorage;
		if (storage) {
			try {
				if (persistence.selected) throw new Error("A session storage plugin is already active");
				const state = await storage.readState();
				if (state !== undefined) validateState(state);
				persistence.selected = { storage, restoredState: state };
			} catch (error) {
				status.status = "failed";
				status.reason = error instanceof Error ? error.message : String(error);
				report(`Plugin ${id} could not activate: ${status.reason}`);
				try {
					await candidate.plugin.close?.();
				} catch (cleanupError) {
					report(
						`Plugin ${id} failed to clean up: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
					);
				}
				return false;
			}
		}
		for (const [providerId, provider] of contributedProviders) providers.set(providerId, provider);
		try {
			candidate.plugin.services?.(services);
		} catch (error) {
			status.status = "failed";
			status.reason = error instanceof Error ? error.message : String(error);
			report(`Plugin ${id} failed to register services: ${status.reason}`);
			return false;
		}
		status.status = "enabled";
		active.set(id, candidate.plugin);
		if (candidate.panel && candidate.script) {
			panels.push(candidate.panel);
			scripts.set(id, candidate.script);
		}
		if (candidate.theme) themes.push({ id, customizable: status.source === "built-in", ...candidate.theme });
		return true;
	}
	for (const id of candidates.keys()) await activate(id);
	const applicationPanels = panels.filter((panel) => panel.scope === "application");
	const bundledApplication = active.get(WORKSPACE_UI_ID)?.bundledApplication === true;
	const applicationPanel =
		applicationPanels.find((panel) => panel.id === WORKSPACE_UI_ID) ??
		(bundledApplication ? undefined : applicationPanels[0]);
	const application: PluginProfile["application"] = applicationPanel
		? { kind: "external", panel: applicationPanel }
		: bundledApplication
			? { kind: "built-in" }
			: null;
	function toolsForSession(session: ToolSession) {
		const tools = new Map<string, ToolDefinition>();
		for (const [id, plugin] of active) {
			if (!plugin.tools) continue;
			try {
				const contributed = [...plugin.tools(session)];
				const names = new Set<string>();
				for (const tool of contributed) {
					if (!tool?.name || typeof tool.execute !== "function" || !tool.parameters)
						throw new Error("invalid tool definition");
					if (tools.has(tool.name) || names.has(tool.name)) throw new Error(`duplicate tool name: ${tool.name}`);
					names.add(tool.name);
				}
				for (const tool of contributed) {
					const originalExecute = tool.execute;
					const wrapped: ToolDefinition = {
						...tool,
						async execute(toolCallId, params, signal, onUpdate, ctx) {
							const decision = await runBeforeToolCall(session, tool.name, params);
							if (decision.block) {
								throw new Error(decision.reason || `Tool ${tool.name} was blocked by a plugin hook.`);
							}
							let isError = false;
							try {
								return await originalExecute.call(tool, toolCallId, params, signal, onUpdate, ctx);
							} catch (error) {
								isError = true;
								throw error;
							} finally {
								await runAfterToolCall(session, tool.name, isError);
							}
						},
					};
					tools.set(tool.name, wrapped);
				}
			} catch (error) {
				report(`Plugin ${id} could not provide tools: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return [...tools.values()];
	}
	const contextForSession: RuntimeContextFactory = (session) => {
		const sections: string[] = [];
		for (const [id, plugin] of active) {
			if (!plugin.context) continue;
			try {
				const result = plugin.context(session);
				if (!Array.isArray(result) || result.some((section: unknown) => typeof section !== "string"))
					throw new Error("context must return a list of strings");
				for (const section of result) if (section.trim()) sections.push(section);
			} catch (error) {
				report(`Plugin ${id} could not provide context: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return sections;
	};
	async function runBeforePrompt(session: ToolSession, text: string): Promise<string> {
		let current = text;
		for (const [id, plugin] of active) {
			const hook = plugin.hooks?.beforePrompt;
			if (!hook) continue;
			try {
				const next = await hook({ session, text: current });
				if (typeof next === "string") current = next;
			} catch (error) {
				report(`Plugin ${id} beforePrompt hook failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return current;
	}
	async function runAfterPrompt(session: ToolSession, text: string): Promise<void> {
		for (const [id, plugin] of active) {
			const hook = plugin.hooks?.afterPrompt;
			if (!hook) continue;
			try {
				await hook({ session, text });
			} catch (error) {
				report(`Plugin ${id} afterPrompt hook failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	async function runBeforeToolCall(
		session: ToolSession,
		toolName: string,
		args: unknown,
	): Promise<BeforeToolCallResult> {
		for (const [id, plugin] of active) {
			const hook = plugin.hooks?.beforeToolCall;
			if (!hook) continue;
			try {
				const result = await hook({ session, toolName, args });
				if (result?.block) return result;
			} catch (error) {
				report(
					`Plugin ${id} beforeToolCall hook failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		return {};
	}
	async function runAfterToolCall(session: ToolSession, toolName: string, isError: boolean): Promise<void> {
		for (const [id, plugin] of active) {
			const hook = plugin.hooks?.afterToolCall;
			if (!hook) continue;
			try {
				await hook({ session, toolName, isError });
			} catch (error) {
				report(`Plugin ${id} afterToolCall hook failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	async function runOnCompaction(session: ToolSession, instructions?: string): Promise<string | undefined> {
		let current = instructions;
		for (const [id, plugin] of active) {
			const hook = plugin.hooks?.onCompaction;
			if (!hook) continue;
			try {
				const next = await hook({ session, instructions: current });
				if (typeof next === "string") current = next;
			} catch (error) {
				report(`Plugin ${id} onCompaction hook failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return current;
	}
	function canHotReload(plugin: ServerPlugin | undefined): boolean {
		if (!plugin) return false;
		if (
			plugin.sessionStorage ||
			plugin.providers?.length ||
			plugin.bundledApplication ||
			plugin.bundledModelProviders
		) {
			return false;
		}
		return plugin.clientFeature === true || plugin.hotReloadable === true;
	}
	function isHotReloadable(id: string): boolean {
		const existing = active.get(id) ?? candidates.get(id)?.plugin;
		if (existing) return canHotReload(existing);
		const factory = builtins.get(id);
		if (!factory) return false;
		try {
			return canHotReload(factory());
		} catch {
			return false;
		}
	}
	async function togglePlugin(id: string, enabled: boolean): Promise<{ appliedLive: boolean }> {
		const status = inventory.get(id);
		if (!status || status.source !== "built-in") return { appliedLive: false };
		if (!enabled) {
			const running = active.get(id);
			if (!running) {
				if (!isHotReloadable(id)) return { appliedLive: false };
				status.status = "disabled";
				choices.set(id, { enabled: false });
				return { appliedLive: true };
			}
			if (!canHotReload(running)) return { appliedLive: false };
			// Refuse live disable if another active plugin depends on this plugin
			for (const [otherId] of active) {
				if (otherId !== id && inventory.get(otherId)?.requires.includes(id)) {
					return { appliedLive: false };
				}
			}
			active.delete(id);
			status.status = "disabled";
			status.reason = undefined;
			choices.set(id, { enabled: false });
			try {
				await running.close?.();
			} catch (error) {
				report(
					`Plugin ${id} failed to clean up on disable: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return { appliedLive: true };
		}
		if (active.has(id)) {
			if (!canHotReload(active.get(id))) return { appliedLive: false };
			choices.delete(id);
			return { appliedLive: true };
		}
		const factory = builtins.get(id);
		if (!factory) return { appliedLive: false };
		const instance = candidates.get(id)?.plugin ?? factory();
		if (!canHotReload(instance)) return { appliedLive: false };
		const reqs = instance.requires ?? [];
		if (reqs.some((dep) => !active.has(dep))) return { appliedLive: false };
		try {
			instance.services?.(services);
		} catch (error) {
			report(
				`Plugin ${id} failed to register services on live enable: ${error instanceof Error ? error.message : String(error)}`,
			);
			return { appliedLive: false };
		}
		candidates.set(id, { plugin: instance });
		active.set(id, instance);
		status.status = "enabled";
		status.reason = undefined;
		choices.delete(id);
		return { appliedLive: true };
	}
	function getManifest(id: string): PluginManifestMeta | undefined {
		const loaded = active.get(id) ?? candidates.get(id)?.plugin;
		return loaded?.meta ?? BUILTIN_PLUGIN_MANIFESTS[id];
	}
	const handleApi: PluginApi = async (request, response, url, parts) => {
		for (const plugin of active.values()) {
			if (plugin.handleApi && (await plugin.handleApi(request, response, url, parts))) return true;
		}
		return false;
	};
	async function dispose(action: (plugin: ServerPlugin) => void | Promise<void>) {
		for (const [id, plugin] of [...active].reverse()) {
			try {
				await action(plugin);
			} catch (error) {
				report(`Plugin ${id} failed to clean up: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	const persistentSessions = persistence.selected !== null;
	return {
		get profile(): PluginProfile {
			return {
				activeIds: [...active.keys()],
				panels,
				themes,
				plugins: [...inventory.values()],
				persistentSessions,
				application,
			};
		},
		services,
		configStore,
		getManifest,
		isHotReloadable,
		togglePlugin,
		runBeforePrompt,
		runAfterPrompt,
		runBeforeToolCall,
		runAfterToolCall,
		runOnCompaction,
		choices,
		builtinIds: [...builtins.keys()],
		includeBuiltinProviders: [...active.values()].some((plugin) => plugin.bundledModelProviders === true),
		providers: [...providers.values()],
		takePersistence() {
			const selected = persistence.selected;
			persistence.selected = null;
			return selected;
		},
		isBuiltinActive: (id: string) => inventory.get(id)?.source === "built-in" && active.has(id),
		toolsForSession,
		contextForSession,
		handleApi,
		webSocketHandler(url: URL) {
			for (const [id, plugin] of active) {
				try {
					const handler = plugin.webSocket?.(url);
					if (handler === undefined) continue;
					if (typeof handler !== "function") throw new Error("invalid WebSocket handler");
					return handler;
				} catch (error) {
					report(
						`Plugin ${id} could not route WebSocket: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		},
		runningTerminals() {
			let total = 0;
			for (const [id, plugin] of active) {
				try {
					const count = plugin.runningTerminals?.() ?? 0;
					if (!Number.isSafeInteger(count) || count < 0) throw new Error("invalid terminal count");
					total += count;
				} catch (error) {
					report(
						`Plugin ${id} could not report terminal activity: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			return total;
		},
		closeSession: (sessionId: string) => dispose((plugin) => plugin.closeSession?.(sessionId)),
		close: () => dispose((plugin) => plugin.close?.()),
		async panelScript(id: string) {
			const path = scripts.get(id);
			return path ? readFile(path) : undefined;
		},
	};
}
