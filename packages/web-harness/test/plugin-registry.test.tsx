import { describe, expect, it } from "vitest";
import {
	BUILTIN_CLIENT_PLUGINS,
	type ClientPlugin,
	type PluginSlotContext,
	renderPluginSlotNodes,
	resolveActiveClientPlugins,
	resolveActiveWorkspacePanels,
} from "../src/client/plugins/registry.tsx";
import {
	CANVAS_ID,
	LAYOUT_SWITCHER_ID,
	MULTI_SESSION_TRAY_ID,
	PLAN_EXECUTION_ID,
	PLUGIN_MANAGER_ID,
	type PluginProfile,
	WORK_OVERVIEW_ID,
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
});
