import { Fragment, type ReactNode, useSyncExternalStore } from "react";
import type { AcpModeOption } from "../../shared/external-agents.ts";
import type { GoalAction } from "../../shared/goals.ts";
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
	SESSION_IMPORT_ID,
	TERMINAL_ID,
	UPDATES_ID,
	WORK_OVERVIEW_ID,
	WORKSPACE_FILES_ID,
} from "../../shared/plugin-profile.ts";
import { matchesAppKeybinding } from "../app-keybindings.ts";
import { Icon } from "../Icon.tsx";
import { LayoutSwitcherOverlay, type WorkbenchLayoutPreset } from "../LayoutSwitcherOverlay.tsx";
import { Presence } from "../Motion.tsx";
import { MultiSessionTray } from "../MultiSessionTray.tsx";
import { PlanImplementationBar } from "../PlanImplementationBar.tsx";
import { SessionImportDialog } from "../SessionImportDialog.tsx";
import type { ComposerCommandPlugins } from "../slash-command.ts";
import { Tooltip } from "../Tooltip.tsx";
import type { Model, SessionDetail, SessionSummary, TeamSnapshot, ThinkingLevel, Workspace } from "../types.ts";
import { WorkOverview } from "../WorkOverview.tsx";
import { canvasPanel } from "./canvas.tsx";
import { externalPanel } from "./external-panel.tsx";
import { GoalControl } from "./goal.tsx";
import { HyakkiControl } from "./hyakki.tsx";
import { pluginManagerPanel } from "./manager.tsx";
import { usePluginProfile } from "./profile.tsx";
import type { WorkspacePanel } from "./workspace-panels.ts";

export type PluginSlotName =
	| "composerDock"
	| "cornerActions"
	| "goalControl"
	| "swarmControl"
	| "overlays";

export type DetailTabCapability = "file" | "terminal" | "browser";

export interface PluginSettingsTabRule {
	readonly tabId: string;
	readonly requiresPersistentSessions?: boolean;
}

export interface PluginKeybindingRule {
	readonly action: Parameters<typeof matchesAppKeybinding>[1];
	readonly run: (context: PluginSlotContext) => void;
}

export interface PluginSlotContext {
	// Session & workspace state
	session?: SessionDetail;
	sessionId?: string;
	workspace?: Workspace;
	team?: TeamSnapshot;
	sessionConnected: boolean;
	persistentSessions: boolean;
	canvasMode: boolean;
	canvasAvailable: boolean;
	// Multi-session tray
	traySessions: readonly SessionSummary[];
	onSelectSession: (sessionId: string, workspaceId?: string) => boolean | undefined;
	// Plan execution bar
	showPlanImplementationBar: boolean;
	availableExternalModes: readonly AcpModeOption[];
	defaultExternalModeId?: string;
	onImplementPlan: (targetModeId: string) => Promise<void>;
	onDismissPlanBar: () => void;
	// Work overview
	workOpen: boolean;
	onOpenWork: () => void;
	onCloseWork: () => void;
	// Layout switcher
	layoutSwitcherOpen: boolean;
	currentLayoutPreset: WorkbenchLayoutPreset;
	onToggleLayoutSwitcher: () => void;
	onCloseLayoutSwitcher: () => void;
	onSelectLayoutPreset: (preset: WorkbenchLayoutPreset) => void;
	// Goal & Hyakki
	onGoalAction: (action: GoalAction) => Promise<void>;
	onPauseSwarm: (sessionId: string) => Promise<void>;
	onContinueSwarm: (sessionId: string) => Promise<void>;
	onOpenTeamBoard: () => void;
	// Session import
	importOpen: boolean;
	model?: Model;
	thinkingLevel?: ThinkingLevel;
	onFile: (path: string, line?: number) => void;
	onCloseImport: () => void;
	onImported: (imported: SessionSummary, folder: Workspace) => void;
}

export interface ClientPlugin {
	readonly id: string;
	readonly order?: number;
	readonly workspacePanel?: WorkspacePanel;
	readonly detailTab?: DetailTabCapability;
	readonly settingsTab?: PluginSettingsTabRule;
	readonly commandPlugin?: keyof ComposerCommandPlugins;
	readonly keybindings?: readonly PluginKeybindingRule[];
	readonly slots?: Readonly<Partial<Record<PluginSlotName, (context: PluginSlotContext) => ReactNode>>>;
}

export const BUILTIN_CLIENT_PLUGINS: readonly ClientPlugin[] = [
	{
		id: CANVAS_ID,
		order: 10,
		workspacePanel: canvasPanel,
		commandPlugin: "canvas",
	},
	{
		id: PLUGIN_MANAGER_ID,
		order: 20,
		workspacePanel: pluginManagerPanel,
	},
	{
		id: WORKSPACE_FILES_ID,
		order: 10,
		detailTab: "file",
	},
	{
		id: TERMINAL_ID,
		order: 20,
		detailTab: "terminal",
	},
	{
		id: BROWSER_ADJUSTMENTS_ID,
		order: 30,
		detailTab: "browser",
	},
	{
		id: EXTERNAL_AGENTS_ID,
		order: 10,
		settingsTab: { tabId: "external" },
	},
	{
		id: ACCOUNT_USAGE_ID,
		order: 20,
		settingsTab: { tabId: "usage" },
	},
	{
		id: SESSION_ARCHIVE_ID,
		order: 30,
		settingsTab: { tabId: "archive", requiresPersistentSessions: true },
	},
	{
		id: UPDATES_ID,
		order: 40,
		settingsTab: { tabId: "updates" },
	},
	{
		id: MULTI_SESSION_TRAY_ID,
		order: 10,
		slots: {
			composerDock: (ctx) =>
				ctx.traySessions.length >= 2 ? (
					<MultiSessionTray
						sessions={[...ctx.traySessions]}
						activeSessionId={ctx.sessionId}
						onSelect={ctx.onSelectSession}
					/>
				) : null,
		},
	},
	{
		id: PLAN_EXECUTION_ID,
		order: 20,
		slots: {
			composerDock: (ctx) =>
				ctx.showPlanImplementationBar ? (
					<PlanImplementationBar
						modes={ctx.availableExternalModes}
						defaultModeId={ctx.defaultExternalModeId}
						disabled={!ctx.sessionConnected}
						onImplement={ctx.onImplementPlan}
						onDismiss={ctx.onDismissPlanBar}
					/>
				) : null,
		},
	},
	{
		id: WORK_OVERVIEW_ID,
		order: 10,
		slots: {
			cornerActions: (ctx) =>
				!ctx.canvasMode ? (
					<Tooltip label="作業一覧">
						<button
							type="button"
							className="quiet-button detail-toggle pane-corner-btn"
							aria-label="作業一覧"
							onClick={ctx.onOpenWork}
						>
							<Icon name="list" size="control" />
						</button>
					</Tooltip>
				) : null,
			overlays: (ctx) =>
				ctx.workOpen ? (
					<WorkOverview
						onClose={ctx.onCloseWork}
						onSession={(id, folder) => {
							if (ctx.onSelectSession(id, folder)) ctx.onCloseWork();
						}}
					/>
				) : null,
		},
	},
	{
		id: LAYOUT_SWITCHER_ID,
		order: 20,
		keybindings: [
			{
				action: "layout.switcher",
				run: (ctx) => ctx.onToggleLayoutSwitcher(),
			},
		],
		slots: {
			cornerActions: (ctx) => (
				<Tooltip label="レイアウトを切り替え">
					<button
						type="button"
						className="quiet-button detail-toggle pane-corner-btn"
						aria-label="レイアウトを切り替え"
						aria-expanded={ctx.layoutSwitcherOpen}
						onClick={ctx.onToggleLayoutSwitcher}
					>
						<Icon name="dock" size="control" />
					</button>
				</Tooltip>
			),
			overlays: (ctx) => (
				<LayoutSwitcherOverlay
					open={ctx.layoutSwitcherOpen}
					current={ctx.currentLayoutPreset}
					canvasEnabled={ctx.canvasAvailable}
					onSelect={ctx.onSelectLayoutPreset}
					onClose={ctx.onCloseLayoutSwitcher}
				/>
			),
		},
	},
	{
		id: SESSION_IMPORT_ID,
		order: 30,
		slots: {
			overlays: (ctx) =>
				ctx.persistentSessions ? (
					<Presence show={ctx.importOpen && !!ctx.workspace}>
						<div className="motion-contents">
							{ctx.workspace && (
								<SessionImportDialog
									key={ctx.workspace.workspaceId}
									workspace={ctx.workspace}
									model={ctx.model}
									thinkingLevel={ctx.thinkingLevel}
									onFile={ctx.onFile}
									onClose={ctx.onCloseImport}
									onImported={ctx.onImported}
								/>
							)}
						</div>
					</Presence>
				) : null,
		},
	},
	{
		id: GOAL_ID,
		order: 10,
		commandPlugin: "goal",
		slots: {
			goalControl: (ctx) =>
				ctx.session?.goal && !ctx.session.parentSessionId ? (
					<GoalControl
						session={ctx.session}
						connected={ctx.sessionConnected}
						onAction={ctx.onGoalAction}
					/>
				) : null,
		},
	},
	{
		id: HYAKKI_ID,
		order: 10,
		commandPlugin: "swarm",
		slots: {
			swarmControl: (ctx) =>
				ctx.session?.swarm && !ctx.session.parentSessionId ? (
					<HyakkiControl
						session={ctx.session}
						team={ctx.team}
						connected={ctx.sessionConnected}
						onPause={() => ctx.onPauseSwarm(ctx.session!.sessionId)}
						onContinue={() => ctx.onContinueSwarm(ctx.session!.sessionId)}
						onOpenBoard={ctx.onOpenTeamBoard}
					/>
				) : null,
		},
	},
];

// External / dynamic client plugin registration store
const dynamicPlugins = new Map<string, ClientPlugin>();
const dynamicListeners = new Set<() => void>();
let dynamicSnapshot: readonly ClientPlugin[] = BUILTIN_CLIENT_PLUGINS;

function rebuildDynamicSnapshot() {
	dynamicSnapshot = [...BUILTIN_CLIENT_PLUGINS, ...dynamicPlugins.values()];
	for (const listener of dynamicListeners) listener();
}

export function registerClientPlugin(plugin: ClientPlugin): () => void {
	dynamicPlugins.set(plugin.id, plugin);
	rebuildDynamicSnapshot();
	return () => {
		if (dynamicPlugins.get(plugin.id) === plugin) {
			dynamicPlugins.delete(plugin.id);
			rebuildDynamicSnapshot();
		}
	};
}

function subscribeDynamicPlugins(listener: () => void): () => void {
	dynamicListeners.add(listener);
	return () => dynamicListeners.delete(listener);
}

export function getRegisteredClientPlugins(): readonly ClientPlugin[] {
	return dynamicSnapshot;
}

export function useRegisteredClientPlugins(): readonly ClientPlugin[] {
	return useSyncExternalStore(subscribeDynamicPlugins, getRegisteredClientPlugins, getRegisteredClientPlugins);
}

declare global {
	interface Window {
		__HCODE_PLUGIN_HOST__?: {
			readonly registerClientPlugin: typeof registerClientPlugin;
		};
	}
}

if (typeof window !== "undefined") {
	window.__HCODE_PLUGIN_HOST__ = { registerClientPlugin };
}

export function resolveActiveClientPlugins(
	activeIds: readonly string[],
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): readonly ClientPlugin[] {
	const active = new Set(activeIds);
	return plugins
		.filter((plugin) => active.has(plugin.id))
		.sort((left, right) => (left.order ?? 100) - (right.order ?? 100));
}

export function resolveActiveWorkspacePanels(
	profile: PluginProfile | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): readonly WorkspacePanel[] | undefined {
	if (!profile) return undefined;
	const external = new Map(
		profile.panels
			.filter((entry) => entry.scope !== "application")
			.map((entry) => [entry.id, externalPanel(entry)]),
	);
	const builtins = new Map<string, WorkspacePanel>();
	for (const plugin of plugins) {
		if (plugin.workspacePanel) builtins.set(plugin.id, plugin.workspacePanel);
	}
	return profile.activeIds.flatMap((id) => {
		const panel = external.get(id) ?? builtins.get(id);
		return panel ? [panel] : [];
	});
}

export function resolveActiveDetailCapabilities(
	profile: PluginProfile | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): Readonly<Record<DetailTabCapability, boolean>> {
	if (!profile) return { file: false, terminal: false, browser: false };
	const caps: Record<DetailTabCapability, boolean> = { file: false, terminal: false, browser: false };
	for (const plugin of resolveActiveClientPlugins(profile.activeIds, plugins)) {
		if (plugin.detailTab) caps[plugin.detailTab] = true;
	}
	return caps;
}

export function resolveActiveSettingsTabs<T extends { readonly id: string }>(
	profile: PluginProfile | undefined,
	allTabs: readonly T[],
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): readonly T[] {
	const tabToPlugin = new Map<string, ClientPlugin>();
	for (const plugin of plugins) {
		if (plugin.settingsTab) tabToPlugin.set(plugin.settingsTab.tabId, plugin);
	}
	const active = new Set(profile?.activeIds ?? []);
	return allTabs.filter((tab) => {
		const owner = tabToPlugin.get(tab.id);
		if (!owner?.settingsTab) return true;
		if (!active.has(owner.id)) return false;
		if (owner.settingsTab.requiresPersistentSessions && !profile?.persistentSessions) return false;
		return true;
	});
}

export function resolveActiveCommandPlugins(
	activeIds: readonly string[] | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): ComposerCommandPlugins {
	if (!activeIds) return {};
	const result: ComposerCommandPlugins = {};
	for (const plugin of resolveActiveClientPlugins(activeIds, plugins)) {
		if (plugin.commandPlugin) result[plugin.commandPlugin] = true;
	}
	return result;
}

export function dispatchPluginKeybinding(
	event: KeyboardEvent,
	activeIds: readonly string[] | undefined,
	context: PluginSlotContext,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): boolean {
	if (!activeIds) return false;
	for (const plugin of resolveActiveClientPlugins(activeIds, plugins)) {
		for (const binding of plugin.keybindings ?? []) {
			if (matchesAppKeybinding(event, binding.action)) {
				event.preventDefault();
				binding.run(context);
				return true;
			}
		}
	}
	return false;
}

export function renderPluginSlotNodes(
	slot: PluginSlotName,
	context: PluginSlotContext,
	activeIds: readonly string[],
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): ReactNode[] {
	const nodes: ReactNode[] = [];
	for (const plugin of resolveActiveClientPlugins(activeIds, plugins)) {
		const render = plugin.slots?.[slot];
		if (!render) continue;
		const content = render(context);
		if (content !== null && content !== undefined && content !== false) {
			nodes.push(<Fragment key={plugin.id}>{content}</Fragment>);
		}
	}
	return nodes;
}

export function usePluginSlot(
	slot: PluginSlotName,
	context: PluginSlotContext,
	plugins?: readonly ClientPlugin[],
): ReactNode | undefined {
	const profile = usePluginProfile();
	const registered = useRegisteredClientPlugins();
	if (!profile) return undefined;
	const nodes = renderPluginSlotNodes(slot, context, profile.activeIds, plugins ?? registered);
	return nodes.length > 0 ? <>{nodes}</> : undefined;
}

export function PluginSlot({
	name,
	context,
	plugins,
}: {
	name: PluginSlotName;
	context: PluginSlotContext;
	plugins?: readonly ClientPlugin[];
}) {
	const content = usePluginSlot(name, context, plugins);
	return content ?? null;
}
