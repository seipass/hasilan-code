import { Fragment, type ReactNode } from "react";
import type { AcpModeOption } from "../../shared/external-agents.ts";
import type { GoalAction } from "../../shared/goals.ts";
import {
	CANVAS_ID,
	GOAL_ID,
	HYAKKI_ID,
	LAYOUT_SWITCHER_ID,
	MULTI_SESSION_TRAY_ID,
	PLAN_EXECUTION_ID,
	PLUGIN_MANAGER_ID,
	type PluginProfile,
	SESSION_IMPORT_ID,
	WORK_OVERVIEW_ID,
} from "../../shared/plugin-profile.ts";
import { Icon } from "../Icon.tsx";
import { LayoutSwitcherOverlay, type WorkbenchLayoutPreset } from "../LayoutSwitcherOverlay.tsx";
import { Presence } from "../Motion.tsx";
import { MultiSessionTray } from "../MultiSessionTray.tsx";
import { PlanImplementationBar } from "../PlanImplementationBar.tsx";
import { SessionImportDialog } from "../SessionImportDialog.tsx";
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
	readonly slots?: Readonly<Partial<Record<PluginSlotName, (context: PluginSlotContext) => ReactNode>>>;
}

export const BUILTIN_CLIENT_PLUGINS: readonly ClientPlugin[] = [
	{
		id: CANVAS_ID,
		order: 10,
		workspacePanel: canvasPanel,
	},
	{
		id: PLUGIN_MANAGER_ID,
		order: 20,
		workspacePanel: pluginManagerPanel,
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

export function resolveActiveClientPlugins(
	activeIds: readonly string[],
	plugins: readonly ClientPlugin[] = BUILTIN_CLIENT_PLUGINS,
): readonly ClientPlugin[] {
	const active = new Set(activeIds);
	return plugins
		.filter((plugin) => active.has(plugin.id))
		.sort((left, right) => (left.order ?? 100) - (right.order ?? 100));
}

export function resolveActiveWorkspacePanels(
	profile: PluginProfile | undefined,
	plugins: readonly ClientPlugin[] = BUILTIN_CLIENT_PLUGINS,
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

export function renderPluginSlotNodes(
	slot: PluginSlotName,
	context: PluginSlotContext,
	activeIds: readonly string[],
	plugins: readonly ClientPlugin[] = BUILTIN_CLIENT_PLUGINS,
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
	plugins: readonly ClientPlugin[] = BUILTIN_CLIENT_PLUGINS,
): ReactNode | undefined {
	const profile = usePluginProfile();
	if (!profile) return undefined;
	const nodes = renderPluginSlotNodes(slot, context, profile.activeIds, plugins);
	return nodes.length > 0 ? <>{nodes}</> : undefined;
}

export function PluginSlot({
	name,
	context,
	plugins = BUILTIN_CLIENT_PLUGINS,
}: {
	name: PluginSlotName;
	context: PluginSlotContext;
	plugins?: readonly ClientPlugin[];
}) {
	const content = usePluginSlot(name, context, plugins);
	return content ?? null;
}
