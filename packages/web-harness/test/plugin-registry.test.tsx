import { describe, expect, it } from "vitest";
import { createClientEventBus, type PluginOverlayStack } from "../src/client/plugins/host.ts";
import {
	BUILTIN_CLIENT_PLUGINS,
	type ClientPlugin,
	type PluginSlotContext,
	registerClientPlugin,
	renderPluginSlotNodes,
	resolveActiveClientPlugins,
	resolveActiveCommandPlugins,
	resolveActiveDetailCapabilities,
	resolveActiveDetailTabContributions,
	resolveActiveDetailViewContributions,
	resolveActiveHomeWidgets,
	resolveActiveKeybindingDescriptors,
	resolveActiveSettingsTabContributions,
	resolveActiveSettingsTabs,
	resolveActiveSlashCommands,
	resolveActiveSurfaceRenderer,
	resolveActiveToolRenderer,
	resolveActiveWorkspacePanels,
} from "../src/client/plugins/registry.tsx";
import { parseComposerCommand, resolveComposerCommands } from "../src/client/slash-command.ts";
import {
	ACCOUNT_USAGE_ID,
	ACTION_PLAN_ID,
	AUTH_PROVIDERS_ID,
	BROWSER_ADJUSTMENTS_ID,
	CANVAS_ID,
	COMPACTION_ID,
	EXTERNAL_AGENTS_ID,
	GOAL_ID,
	HYAKKI_ID,
	LAYOUT_SWITCHER_ID,
	MCP_SERVER_ID,
	MCP_TOOLS_ID,
	MULTI_SESSION_TRAY_ID,
	PLAN_EXECUTION_ID,
	PLUGIN_MANAGER_ID,
	type PluginProfile,
	PR_LIFECYCLE_ID,
	SESSION_ARCHIVE_ID,
	SESSION_SEARCH_ID,
	SESSION_SPLIT_ID,
	SUDO_ASKPASS_ID,
	TERMINAL_ID,
	TEXT_TRANSFORM_ID,
	UPDATES_ID,
	WEB_SEARCH_ID,
	WORK_OVERVIEW_ID,
	WORKSPACE_FILES_ID,
} from "../src/shared/plugin-profile.ts";

function stubOverlays(openIds: readonly string[] = []): PluginOverlayStack {
	const stack = [...openIds];
	return {
		get activeIds() {
			return stack;
		},
		isOpen: (id) => stack.includes(id),
		open: (id) => {
			if (!stack.includes(id)) stack.push(id);
		},
		close: (id) => {
			const idx = stack.indexOf(id);
			if (idx >= 0) stack.splice(idx, 1);
		},
		toggle: (id) => {
			const idx = stack.indexOf(id);
			if (idx >= 0) stack.splice(idx, 1);
			else stack.push(id);
		},
		closeTop: () => stack.pop() !== undefined,
	};
}

function stubContext(overrides: Partial<PluginSlotContext> = {}): PluginSlotContext {
	return {
		sessionConnected: true,
		persistentSessions: true,
		canvasMode: false,
		canvasAvailable: true,
		overlays: stubOverlays(),
		events: createClientEventBus(),
		traySessions: [],
		onSelectSession: () => true,
		showPlanImplementationBar: false,
		availableExternalModes: [],
		onImplementPlan: async () => {},
		onDismissPlanBar: () => {},
		currentLayoutPreset: "standard",
		onSelectLayoutPreset: () => {},
		onGoalAction: async () => {},
		onPauseSwarm: async () => {},
		onContinueSwarm: async () => {},
		onOpenTeamBoard: () => {},
		thinkingLevel: "off",
		onFile: () => {},
		onImported: () => {},
		...overrides,
	};
}

describe("client plugin registry & slots", () => {
	it("filters and orders active client plugins strictly by activeIds", () => {
		const custom: readonly ClientPlugin[] = [
			{ id: "beta", order: 20 },
			{ id: "alpha", order: 10 },
			{ id: "gamma", order: 30 },
		];
		const active = resolveActiveClientPlugins(["gamma", "alpha"], custom);
		expect(active.map((entry) => entry.id)).toEqual(["alpha", "gamma"]);
	});

	it("renders cornerActions only for enabled workbench plugins", () => {
		const ctx = stubContext();
		const both = renderPluginSlotNodes("cornerActions", ctx, [WORK_OVERVIEW_ID, LAYOUT_SWITCHER_ID]);
		expect(both).toHaveLength(2);

		const onlyLayout = renderPluginSlotNodes("cornerActions", ctx, [LAYOUT_SWITCHER_ID]);
		expect(onlyLayout).toHaveLength(1);

		const none = renderPluginSlotNodes("cornerActions", ctx, []);
		expect(none).toHaveLength(0);
	});

	it("gates composerDock slots by multi-session-tray and plan-execution plugin ids", () => {
		const ctx = stubContext({
			showPlanImplementationBar: true,
			availableExternalModes: [
				{ id: "plan", name: "Plan" },
				{ id: "code", name: "Code" },
			],
		});
		expect(renderPluginSlotNodes("composerDock", ctx, [PLAN_EXECUTION_ID])).toHaveLength(1);
		expect(renderPluginSlotNodes("composerDock", ctx, [MULTI_SESSION_TRAY_ID])).toHaveLength(0);
		expect(renderPluginSlotNodes("composerDock", ctx, [])).toHaveLength(0);
	});

	it("resolves workspace panels from active built-in client plugins with hideComposer metadata", () => {
		const profile: PluginProfile = {
			activeIds: [CANVAS_ID, PLUGIN_MANAGER_ID],
			panels: [],
			clientModules: [],
			themes: [],
			plugins: [],
			persistentSessions: true,
			application: { kind: "built-in" },
		};
		const panels = resolveActiveWorkspacePanels(profile, BUILTIN_CLIENT_PLUGINS);
		expect(panels?.map((entry) => entry.id)).toEqual([CANVAS_ID, PLUGIN_MANAGER_ID]);
		expect(panels?.every((entry) => entry.hideComposer === true)).toBe(true);

		const canvasOnly = resolveActiveWorkspacePanels({ ...profile, activeIds: [CANVAS_ID] }, BUILTIN_CLIENT_PLUGINS);
		expect(canvasOnly?.map((entry) => entry.id)).toEqual([CANVAS_ID]);
	});

	it("resolves settings tabs, detail capabilities, and command plugins declaratively", () => {
		const allTabs = [
			{ id: "providers" },
			{ id: "external" },
			{ id: "usage" },
			{ id: "archive" },
			{ id: "search" },
			{ id: "translation" },
			{ id: "appearance" },
			{ id: "updates" },
		] as const;

		const profile: PluginProfile = {
			activeIds: [
				AUTH_PROVIDERS_ID,
				EXTERNAL_AGENTS_ID,
				ACCOUNT_USAGE_ID,
				SESSION_ARCHIVE_ID,
				WEB_SEARCH_ID,
				UPDATES_ID,
				WORKSPACE_FILES_ID,
				GOAL_ID,
			],
			panels: [],
			clientModules: [],
			themes: [],
			plugins: [],
			persistentSessions: false,
			application: { kind: "built-in" },
		};

		// archive requires persistentSessions === true; translation is inactive because TEXT_TRANSFORM_ID is absent
		expect(resolveActiveSettingsTabs(profile, allTabs, BUILTIN_CLIENT_PLUGINS).map((t) => t.id)).toEqual([
			"providers",
			"external",
			"usage",
			"search",
			"appearance",
			"updates",
		]);
		expect(
			resolveActiveSettingsTabs(
				{ ...profile, activeIds: [...profile.activeIds, TEXT_TRANSFORM_ID], persistentSessions: true },
				allTabs,
				BUILTIN_CLIENT_PLUGINS,
			).map((t) => t.id),
		).toEqual(["providers", "external", "usage", "archive", "search", "translation", "appearance", "updates"]);

		expect(resolveActiveDetailCapabilities(profile, BUILTIN_CLIENT_PLUGINS)).toEqual({
			file: true,
			terminal: false,
			browser: false,
		});
		expect(
			resolveActiveDetailCapabilities(
				{ ...profile, activeIds: [TERMINAL_ID, BROWSER_ADJUSTMENTS_ID] },
				BUILTIN_CLIENT_PLUGINS,
			),
		).toEqual({
			file: false,
			terminal: true,
			browser: true,
		});

		expect(
			resolveActiveCommandPlugins(
				[GOAL_ID, HYAKKI_ID, CANVAS_ID, ACTION_PLAN_ID, COMPACTION_ID, SESSION_SPLIT_ID, PR_LIFECYCLE_ID],
				BUILTIN_CLIENT_PLUGINS,
			),
		).toEqual({
			goal: true,
			swarm: true,
			canvas: true,
			plan: true,
			compact: true,
			split: true,
			pr: true,
		});
		expect(resolveActiveCommandPlugins([GOAL_ID], BUILTIN_CLIENT_PLUGINS)).toEqual({
			goal: true,
			swarm: false,
			canvas: false,
			plan: false,
			compact: false,
			split: false,
			pr: false,
		});
	});

	it("isolates throwing slot renderers instead of crashing sibling plugins", () => {
		const plugins: readonly ClientPlugin[] = [
			{
				id: "broken-plugin",
				order: 1,
				slots: {
					cornerActions: () => {
						throw new Error("boom");
					},
				},
			},
			{
				id: "healthy-plugin",
				order: 2,
				slots: {
					cornerActions: () => <span>ok</span>,
				},
			},
		];
		const nodes = renderPluginSlotNodes("cornerActions", stubContext(), ["broken-plugin", "healthy-plugin"], plugins);
		expect(nodes).toHaveLength(2);
	});

	it("supports dynamic external client plugin contributions (settingsTabs, detailTabs, detailViews, slashCommands, keybindings, toolRenderers, surfaceRenderers, homeWidgets) and cleanup", () => {
		let disposed = false;
		const dispose = registerClientPlugin({
			id: "ext-full",
			order: 5,
			settingsTabs: [{ id: "ext-settings", label: "外部設定", render: () => <div>settings</div> }],
			detailTabs: [{ tabType: "ext-tab", label: "外部タブ", render: () => <div>tab</div> }],
			detailViews: [{ id: "ext-view", label: "外部ビュー", icon: "panel", render: () => <div>view</div> }],
			slashCommands: [
				{
					command: "/hello",
					syntax: "/hello 名前",
					description: "挨拶を返す",
					requiresArg: true,
					execute: async (args) => ({ notice: `Hello ${args}` }),
				},
			],
			keybindings: [
				{
					action: "ext.ping",
					label: "Ping",
					description: "外部Ping",
					defaultKeys: ["ctrl+alt+p"],
					run: () => {},
				},
			],
			toolRenderers: [
				{
					toolNames: ["sample_tool"],
					label: "Sample Tool",
					kind: "custom",
					summarize: () => "summary",
				},
			],
			surfaceRenderers: [
				{
					kind: "plugin_custom",
					pluginId: "ext-full",
					surfaceType: "approval",
					render: () => <div>approval</div>,
				},
			],
			homeWidgets: [{ id: "ext-widget", render: () => <section>widget</section> }],
			slots: { cornerActions: () => <span>ext</span> },
			dispose: () => {
				disposed = true;
			},
		});
		const profile: PluginProfile = {
			activeIds: ["ext-full", SESSION_SEARCH_ID],
			panels: [],
			clientModules: ["ext-full"],
			themes: [],
			plugins: [],
			persistentSessions: true,
			application: { kind: "built-in" },
		};
		try {
			expect(renderPluginSlotNodes("cornerActions", stubContext(), profile.activeIds)).toHaveLength(1);
			expect(resolveActiveSettingsTabContributions(profile).map((t) => t.id)).toEqual(["ext-settings"]);
			expect(resolveActiveDetailTabContributions(profile).map((t) => t.tabType)).toEqual(["ext-tab"]);
			expect(resolveActiveDetailViewContributions(profile).map((v) => v.id)).toEqual(["ext-view"]);
			expect(resolveActiveHomeWidgets(profile).map((w) => w.id)).toEqual(["ext-widget"]);
			expect(resolveActiveKeybindingDescriptors(profile.activeIds).map((k) => k.id)).toEqual([
				"ext.ping",
				"session.search",
			]);
			expect(resolveActiveToolRenderer("sample_tool", profile.activeIds)?.label).toBe("Sample Tool");
			expect(
				resolveActiveSurfaceRenderer(
					{
						kind: "plugin_custom",
						surfaceId: "s1",
						sessionId: "sess1",
						pluginId: "ext-full",
						surfaceType: "approval",
						payload: {},
						createdAt: "",
						updatedAt: "",
					},
					profile.activeIds,
				)?.pluginId,
			).toBe("ext-full");

			const extraCommands = resolveActiveSlashCommands(profile.activeIds);
			expect(resolveComposerCommands({ extraCommands }).some((c) => c.command === "/hello")).toBe(true);
			expect(parseComposerCommand("/hello world", { extraCommands })).toEqual({
				kind: "plugin",
				pluginId: "ext-full",
				command: "/hello",
				args: "world",
			});
		} finally {
			dispose();
		}
		expect(disposed).toBe(true);
		expect(renderPluginSlotNodes("cornerActions", stubContext(), ["ext-full"])).toHaveLength(0);
		expect(resolveActiveSettingsTabContributions(profile)).toHaveLength(0);
	});

	it("delivers typed events over ClientEventBus with listener isolation", () => {
		const bus = createClientEventBus();
		const received: string[] = [];
		const off1 = bus.on<string>("ping", () => {
			throw new Error("listener failure");
		});
		const off2 = bus.on<string>("ping", (value) => {
			received.push(value);
		});
		bus.emit("ping", "hello");
		expect(received).toEqual(["hello"]);
		off1();
		off2();
		bus.emit("ping", "after");
		expect(received).toEqual(["hello"]);
	});

	it("exposes shared mcp settings tab for mcp-server / mcp-tools and sudo_auth surface renderer for sudo-askpass", () => {
		const baseProfile: PluginProfile = {
			activeIds: [],
			panels: [],
			clientModules: [],
			themes: [],
			plugins: [],
			persistentSessions: true,
			application: { kind: "built-in" },
		};
		const tabs = [{ id: "mcp" }] as const;
		expect(resolveActiveSettingsTabs(baseProfile, tabs, BUILTIN_CLIENT_PLUGINS)).toHaveLength(0);
		expect(
			resolveActiveSettingsTabs({ ...baseProfile, activeIds: [MCP_SERVER_ID] }, tabs, BUILTIN_CLIENT_PLUGINS).map(
				(t) => t.id,
			),
		).toEqual(["mcp"]);
		expect(
			resolveActiveSettingsTabs({ ...baseProfile, activeIds: [MCP_TOOLS_ID] }, tabs, BUILTIN_CLIENT_PLUGINS).map(
				(t) => t.id,
			),
		).toEqual(["mcp"]);
		expect(
			resolveActiveSettingsTabContributions(
				{ ...baseProfile, activeIds: [MCP_SERVER_ID, MCP_TOOLS_ID] },
				BUILTIN_CLIENT_PLUGINS,
			).filter((t) => t.id === "mcp"),
		).toHaveLength(1);

		const sudoSurface = {
			kind: "plugin_custom" as const,
			surfaceId: "sudo-1",
			sessionId: "sess-1",
			pluginId: SUDO_ASKPASS_ID,
			surfaceType: "sudo_auth",
			title: "sudo パスワード入力",
			status: "pending",
			payload: { command: "sudo apt update", cwd: "/tmp", attempt: 1, cacheTtlSeconds: 300, timeoutSeconds: 120 },
			createdAt: "",
			updatedAt: "",
		};
		expect(resolveActiveSurfaceRenderer(sudoSurface, [SUDO_ASKPASS_ID], BUILTIN_CLIENT_PLUGINS)?.pluginId).toBe(
			SUDO_ASKPASS_ID,
		);
		expect(resolveActiveSurfaceRenderer(sudoSurface, [], BUILTIN_CLIENT_PLUGINS)).toBeUndefined();
	});
});
