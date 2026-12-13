import { describe, expect, it } from "vitest";
import {
	BUILTIN_CLIENT_PLUGINS,
	type ClientPlugin,
	type PluginSlotContext,
	registerClientPlugin,
	renderPluginSlotNodes,
	resolveActiveClientPlugins,
	resolveActiveCommandPlugins,
	resolveActiveDetailCapabilities,
	resolveActiveSettingsTabs,
	resolveActiveWorkspacePanels,
} from "../src/client/plugins/registry.tsx";
import {
	ACCOUNT_USAGE_ID,
	BROWSER_ADJUSTMENTS_ID,
	CANVAS_ID,
	EXTERNAL_AGENTS_ID,
	GOAL_ID,
	HYAKKI_ID,
	LAYOUT_SWITCHER_ID,
	MULTI_SESSION_TRAY_ID,
	PLAN_EXECUTION_ID,
	PLUGIN_MANAGER_ID,
	type PluginProfile,
	SESSION_ARCHIVE_ID,
	TERMINAL_ID,
	UPDATES_ID,
	WORK_OVERVIEW_ID,
	WORKSPACE_FILES_ID,
} from "../src/shared/plugin-profile.ts";

function stubContext(overrides: Partial<PluginSlotContext> = {}): PluginSlotContext {
	return {
		sessionConnected: true,
		persistentSessions: true,
		canvasMode: false,
		canvasAvailable: true,
		traySessions: [],
		onSelectSession: () => true,
		showPlanImplementationBar: false,
		availableExternalModes: [],
		onImplementPlan: async () => {},
		onDismissPlanBar: () => {},
		workOpen: false,
		onOpenWork: () => {},
		onCloseWork: () => {},
		layoutSwitcherOpen: false,
		currentLayoutPreset: "standard",
		onToggleLayoutSwitcher: () => {},
		onCloseLayoutSwitcher: () => {},
		onSelectLayoutPreset: () => {},
		onGoalAction: async () => {},
		onPauseSwarm: async () => {},
		onContinueSwarm: async () => {},
		onOpenTeamBoard: () => {},
		importOpen: false,
		thinkingLevel: "off",
		onFile: () => {},
		onCloseImport: () => {},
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

	it("resolves workspace panels from active built-in client plugins", () => {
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

		const canvasOnly = resolveActiveWorkspacePanels({ ...profile, activeIds: [CANVAS_ID] }, BUILTIN_CLIENT_PLUGINS);
		expect(canvasOnly?.map((entry) => entry.id)).toEqual([CANVAS_ID]);
	});

	it("resolves settings tabs, detail capabilities, and command plugins declaratively", () => {
		const allTabs = [
			{ id: "providers" },
			{ id: "external" },
			{ id: "usage" },
			{ id: "archive" },
			{ id: "updates" },
		] as const;

		const profile: PluginProfile = {
			activeIds: [EXTERNAL_AGENTS_ID, ACCOUNT_USAGE_ID, SESSION_ARCHIVE_ID, UPDATES_ID, WORKSPACE_FILES_ID, GOAL_ID],
			panels: [],
			clientModules: [],
			themes: [],
			plugins: [],
			persistentSessions: false,
			application: { kind: "built-in" },
		};

		// archive requires persistentSessions === true
		expect(resolveActiveSettingsTabs(profile, allTabs, BUILTIN_CLIENT_PLUGINS).map((t) => t.id)).toEqual([
			"providers",
			"external",
			"usage",
			"updates",
		]);
		expect(
			resolveActiveSettingsTabs({ ...profile, persistentSessions: true }, allTabs, BUILTIN_CLIENT_PLUGINS).map(
				(t) => t.id,
			),
		).toEqual(["providers", "external", "usage", "archive", "updates"]);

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

		expect(resolveActiveCommandPlugins([GOAL_ID, HYAKKI_ID, CANVAS_ID], BUILTIN_CLIENT_PLUGINS)).toEqual({
			goal: true,
			swarm: true,
			canvas: true,
		});
		expect(resolveActiveCommandPlugins([GOAL_ID], BUILTIN_CLIENT_PLUGINS)).toEqual({ goal: true });
	});

	it("supports dynamic external client plugin registration and cleanup", () => {
		const dispose = registerClientPlugin({
			id: "ext-widget",
			order: 5,
			slots: {
				cornerActions: () => <span>ext</span>,
			},
		});
		try {
			const nodes = renderPluginSlotNodes("cornerActions", stubContext(), ["ext-widget"]);
			expect(nodes).toHaveLength(1);
		} finally {
			dispose();
		}
		expect(renderPluginSlotNodes("cornerActions", stubContext(), ["ext-widget"])).toHaveLength(0);
	});
});
