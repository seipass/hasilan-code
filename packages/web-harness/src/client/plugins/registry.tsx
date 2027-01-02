import {
	Component,
	createElement,
	type ErrorInfo,
	Fragment,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { AcpModeOption, ExternalCompatibilityInfo } from "../../shared/external-agents.ts";
import type { GoalAction } from "../../shared/goals.ts";
import {
	ACCOUNT_USAGE_ID,
	ACTION_PLAN_ID,
	AUTH_PROVIDERS_ID,
	BROWSER_ADJUSTMENTS_ID,
	BROWSER_TOOLS_ID,
	CANVAS_ID,
	CODEMODE_TOOLS_ID,
	COMPACTION_ID,
	COMPUTER_TOOLS_ID,
	EXTERNAL_AGENTS_ID,
	FREEHAND_ID,
	GIT_REVIEW_ID,
	GOAL_ID,
	type HarnessModeDescriptor,
	HYAKKI_ID,
	JEV_COMPUTER_ID,
	LAYOUT_SWITCHER_ID,
	MCP_SERVER_ID,
	MCP_TOOLS_ID,
	MEMORY_ID,
	MULTI_SESSION_TRAY_ID,
	NATIVE_PI_RUNTIME_ID,
	PLAN_EXECUTION_ID,
	PLUGIN_MANAGER_ID,
	type PluginProfile,
	PR_LIFECYCLE_ID,
	REMOTE_ACCESS_UI_ID,
	SESSION_ARCHIVE_ID,
	SESSION_CHECKPOINTS_ID,
	SESSION_IMPORT_ID,
	SESSION_SEARCH_ID,
	SESSION_SPLIT_ID,
	SESSION_TODO_ID,
	SUDO_ASKPASS_ID,
	TEAM_TOOLS_ID,
	TERMINAL_ID,
	TEXT_TRANSFORM_ID,
	UPDATES_ID,
	WEB_SEARCH_ID,
	WORK_OVERVIEW_ID,
	WORKSPACE_FILES_ID,
	WORKSPACE_POLICY_ID,
	WORKSPACE_ROUTER_ID,
} from "../../shared/plugin-profile.ts";
import type { SessionSurface, SurfaceAction } from "../../shared/surfaces.ts";
import { SUDO_AUTH_SURFACE_TYPE } from "../../shared/sudo-askpass.ts";
import type { ComposerSendResult } from "../../shared/workspace-routing.ts";
import { api, command } from "../api.ts";
import {
	type AppKeybindingDescriptor,
	getDefaultKeysForAction,
	matchesAppKeybinding,
	registerAppKeybindingDefaults,
} from "../app-keybindings.ts";
import {
	CheckpointBar,
	CHECKPOINTS_TOGGLE_EVENT,
	ForkMessageButton,
	runHandoffCommand,
} from "../CheckpointControls.tsx";
import { ExternalAgentSettings } from "../ExternalAgentSettings.tsx";
import { ExternalStatusBanner } from "../ExternalStatusBanner.tsx";
import { ExternalSubagentsBar } from "../ExternalSubagentsBar.tsx";
import { record } from "../Content.tsx";
import { DeviceTokensSettings } from "../DeviceTokensSettings.tsx";
import { Icon, type IconName } from "../Icon.tsx";
import { LayoutSwitcherOverlay, type WorkbenchLayoutPreset } from "../LayoutSwitcherOverlay.tsx";
import { McpSettings } from "../McpSettings.tsx";
import { MemorySettings } from "../MemorySettings.tsx";
import { Presence } from "../Motion.tsx";
import { MultiSessionTray } from "../MultiSessionTray.tsx";
import { PlanImplementationBar } from "../PlanImplementationBar.tsx";
import { ProjectPolicySettings } from "../ProjectPolicySettings.tsx";
import { SessionArchivePanel } from "../SessionArchivePanel.tsx";
import { SessionImportDialog, SessionImportNoticeBanner } from "../SessionImportDialog.tsx";
import { SessionTodoBar } from "../SessionTodoBar.tsx";
import { SudoAskpassCard } from "../SudoAskpassCard.tsx";
import type {
	ComposerCommandEntry,
	ComposerCommandPlugin,
	ComposerCommandPlugins,
	ComposerRuntime,
	PluginSlashCommandSpec,
} from "../slash-command.ts";
import { MetaChips, type ToolDetails, type ToolView } from "../tools/tool-view.tsx";
import { Tooltip } from "../Tooltip.tsx";
import type {
	Model,
	ModelCatalog,
	SessionDetail,
	SessionSummary,
	Settings,
	TeamSnapshot,
	ThinkingLevel,
	Workspace,
} from "../types.ts";
import { UpdateSettings } from "../UpdateSettings.tsx";
import type { UpdateController } from "../updates.ts";
import { WorkOverview } from "../WorkOverview.tsx";
import { canvasPanel } from "./canvas.tsx";
import { externalPanel } from "./external-panel.tsx";
import { GoalControl } from "./goal.tsx";
import { type ClientEventBus, clientEventBus, type PluginOverlayStack } from "./host.ts";
import { HyakkiControl } from "./hyakki.tsx";
import { pluginManagerPanel } from "./manager.tsx";
import { usePluginProfile } from "./profile.tsx";
import { type SessionBodyMatch, SessionSearchInput } from "./session-search.tsx";
import { AgentsSettingsTab } from "./settings-tabs/AgentsSettingsTab.tsx";
import { EnvironmentSettingsTab } from "./settings-tabs/EnvironmentSettingsTab.tsx";
import { ProvidersSettingsTab } from "./settings-tabs/ProvidersSettingsTab.tsx";
import { SearchSettingsTab } from "./settings-tabs/SearchSettingsTab.tsx";
import { TranslationSettingsTab } from "./settings-tabs/TranslationSettingsTab.tsx";
import { UsageSettingsTab } from "./settings-tabs/UsageSettingsTab.tsx";
import type { WorkspacePanel } from "./workspace-panels.ts";

export type PluginSlotName =
	| "sidebarActions"
	| "sidebarSearch"
	| "cornerActions"
	| "composerHeader"
	| "composerDock"
	| "composerControls"
	| "conversationHeader"
	| "sessionOverviewBelow"
	| "messageActions"
	| "homeWidgets"
	| "goalControl"
	| "swarmControl"
	| "overlays";

export type DetailTabCapability = "file" | "terminal" | "browser";

export interface PluginSettingsTabRule {
	readonly tabId: string;
	readonly requiresPersistentSessions?: boolean;
}

export interface PluginSettingsTabContext {
	readonly busy: boolean;
	readonly onNotice: (message: string) => void;
	readonly clearNotice?: () => void;
	readonly onError: (message: string) => void;
	readonly onSaved: () => void;
	readonly perform?: (operation: () => Promise<void>, success: string, failure: string) => Promise<void>;
	readonly isActive?: boolean;
	readonly setActiveTab?: (tabId: string) => void;
	readonly catalog?: ModelCatalog;
	readonly setCatalog?: (
		next: ModelCatalog | undefined | ((current: ModelCatalog | undefined) => ModelCatalog | undefined),
	) => void;
	readonly settings?: Settings;
	readonly savedSettings?: Settings;
	readonly setSettings?: (next: Settings | ((current: Settings | undefined) => Settings | undefined)) => void;
	readonly setSavedSettings?: (next: Settings | ((current: Settings | undefined) => Settings | undefined)) => void;
	readonly hasPlugin?: (pluginId: string) => boolean;
	readonly hasExplicitPlugin?: (pluginId: string) => boolean;
	readonly selectedProviderId?: string;
	readonly selectProvider?: (providerId: string) => void;
	readonly onSessionRestored?: () => Promise<void>;
	readonly onOpenSession?: (sessionId: string, workspaceId?: string) => void;
	readonly updater?: UpdateController;
	readonly workspaceId?: string;
	readonly workspaces?: readonly Workspace[];
}

export interface PluginSettingsTabContribution {
	readonly id: string;
	readonly label: string;
	readonly icon?: IconName;
	readonly order?: number;
	readonly keepMounted?: boolean;
	readonly requiresSettings?: boolean;
	readonly requiresPersistentSessions?: boolean;
	readonly badgeDot?: (context: PluginSettingsTabContext) => boolean;
	readonly render: (context: PluginSettingsTabContext) => ReactNode;
}

export interface PluginDetailTabRenderProps {
	readonly tabId: string;
	readonly workspaceId: string;
	readonly visible: boolean;
	readonly state?: Record<string, unknown>;
	readonly onStateChange: (next: Record<string, unknown>, title?: string) => void;
	readonly onOpenFile: (path: string, line?: number) => void;
}

export interface PluginDetailTabContribution {
	readonly tabType: string;
	readonly label: string;
	readonly icon?: IconName;
	readonly glyph?: string;
	readonly create?: (workspaceId: string) => { title?: string; state?: Record<string, unknown> };
	readonly render: (props: PluginDetailTabRenderProps) => ReactNode;
}

export interface PluginDetailViewContext {
	readonly workspaceId: string;
	readonly visible: boolean;
	readonly onOpenFile: (path: string, line?: number) => void;
}

export interface PluginDetailViewContribution {
	readonly id: string;
	readonly label: string;
	readonly icon: IconName;
	readonly order?: number;
	readonly render: (context: PluginDetailViewContext) => ReactNode;
}

export interface PluginSlashCommandExecutionContext {
	readonly sessionId?: string;
	readonly workspaceId?: string;
	readonly openPanel: (id: string) => void;
	readonly openOverlay: (id: string) => void;
	readonly sendPrompt: (text: string) => Promise<void>;
}

export interface PluginSlashCommandContribution extends ComposerCommandEntry {
	readonly runtimes?: readonly ComposerRuntime[];
	readonly execute: (
		args: string,
		context: PluginSlashCommandExecutionContext,
	) => Promise<ComposerSendResult | undefined> | ComposerSendResult | undefined;
}

export interface PluginKeybindingRule {
	readonly action: string;
	readonly label?: string;
	readonly description?: string;
	readonly defaultKeys?: readonly string[];
	readonly run: (context: PluginSlotContext) => void;
}

export interface PluginToolRendererContribution {
	readonly toolNames: readonly string[];
	readonly label?: string;
	readonly kind?: string;
	readonly summarize?: (
		input: Record<string, unknown> | undefined,
		result?: Record<string, unknown>,
		details?: Record<string, unknown>,
	) => string | undefined;
	readonly resultNote?: (
		result?: Record<string, unknown>,
		details?: Record<string, unknown>,
		structured?: Record<string, unknown>,
	) => string | undefined;
	readonly render?: (details: ToolDetails) => ToolView | undefined;
}

export interface PluginSurfaceRenderProps {
	readonly surface: SessionSurface;
	readonly onAction?: (surfaceId: string, action: SurfaceAction) => Promise<void>;
	readonly onFile: (path: string, line?: number) => void;
	readonly onSelectSession?: (sessionId: string) => void;
}

export interface PluginSurfaceRendererContribution {
	readonly kind: SessionSurface["kind"];
	readonly pluginId?: string;
	readonly surfaceType?: string;
	readonly anchored?: boolean;
	readonly render: (props: PluginSurfaceRenderProps) => ReactNode;
}

export interface PluginHomeWidgetContext {
	readonly sessions: SessionSummary[];
	readonly workspaces: Workspace[];
	readonly onSession: (sessionId: string) => void;
}

export interface PluginHomeWidgetContribution {
	readonly id: string;
	readonly order?: number;
	readonly render: (context: PluginHomeWidgetContext) => ReactNode;
}

export interface PluginSlotContext {
	// Session & workspace state
	session?: SessionDetail;
	sessionId?: string;
	workspace?: Workspace;
	team?: TeamSnapshot;
	sessionConnected: boolean;
	persistentSessions: boolean;
	narrowViewport?: boolean;
	rightOpen?: boolean;
	activeConversationReady?: boolean;
	canvasMode: boolean;
	canvasAvailable: boolean;
	// Sidebar session search
	historyQuery?: string;
	onHistoryQueryChange?: (next: string) => void;
	onBodyMatchesChange?: (matches: SessionBodyMatch[]) => void;
	searchInputRef?: RefObject<HTMLInputElement | null>;
	// Generic overlay stack & event bus
	overlays: PluginOverlayStack;
	events: ClientEventBus;
	// Multi-session tray
	traySessions: readonly SessionSummary[];
	onSelectSession: (sessionId: string, workspaceId?: string) => boolean | undefined;
	// Plan execution bar & external agent status
	showPlanImplementationBar: boolean;
	codexPlanProposed?: boolean;
	availableExternalModes: readonly AcpModeOption[];
	defaultExternalModeId?: string;
	selectedExternalProvider?: {
		readonly id: string;
		readonly name: string;
		readonly authRequired?: boolean;
		readonly compatibility?: ExternalCompatibilityInfo;
	};
	onImplementPlan: (targetModeId?: string) => Promise<void>;
	onDismissPlanBar: () => void;
	// Layout switcher
	currentLayoutPreset: WorkbenchLayoutPreset;
	onSelectLayoutPreset: (preset: WorkbenchLayoutPreset) => void;
	// Goal & Hyakki
	onGoalAction: (action: GoalAction) => Promise<void>;
	onPauseSwarm: (sessionId: string) => Promise<void>;
	onContinueSwarm: (sessionId: string) => Promise<void>;
	onOpenTeamBoard: () => void;
	// Navigation & workbench helpers
	onFocusSearch?: () => void;
	onOpenQuickFile?: () => void;
	onOpenSettings?: (tab?: string) => void;
	onCloseSidebar?: () => void;
	updater?: UpdateController;
	// Session import
	model?: Model;
	thinkingLevel?: ThinkingLevel;
	// Message-level slot target (when rendered per message)
	messageEntryId?: string;
	onFile: (path: string, line?: number) => void;
	onImported: (imported: SessionSummary, folder: Workspace) => void;
}

export interface PluginHarnessModeContribution {
	readonly id: string;
	readonly label: string;
	readonly title?: string;
	readonly order?: number;
}

export interface ClientPlugin {
	readonly id: string;
	readonly order?: number;
	readonly workspacePanel?: WorkspacePanel;
	readonly detailTab?: DetailTabCapability;
	readonly detailTabs?: readonly PluginDetailTabContribution[];
	readonly detailViews?: readonly PluginDetailViewContribution[];
	readonly settingsTab?: PluginSettingsTabRule;
	readonly settingsTabs?: readonly PluginSettingsTabContribution[];
	readonly commandPlugin?: ComposerCommandPlugin;
	readonly slashCommands?: readonly PluginSlashCommandContribution[];
	readonly keybindings?: readonly PluginKeybindingRule[];
	readonly toolRenderers?: readonly PluginToolRendererContribution[];
	readonly surfaceRenderers?: readonly PluginSurfaceRendererContribution[];
	readonly homeWidgets?: readonly PluginHomeWidgetContribution[];
	readonly harnessModes?: readonly PluginHarnessModeContribution[];
	readonly slots?: Readonly<Partial<Record<PluginSlotName, (context: PluginSlotContext) => ReactNode>>>;
	readonly dispose?: () => void;
}

export class PluginErrorBoundary extends Component<
	{ readonly pluginId: string; readonly area?: string; readonly children: ReactNode },
	{ hasError: boolean; message?: string }
> {
	state: { hasError: boolean; message?: string } = { hasError: false };

	static getDerivedStateFromError(error: unknown) {
		return {
			hasError: true,
			message: error instanceof Error ? error.message : String(error),
		};
	}

	componentDidCatch(error: Error, info: ErrorInfo) {
		console.error(`[plugin-ui:${this.props.pluginId}${this.props.area ? `/${this.props.area}` : ""}]`, error, info);
	}

	render() {
		if (this.state.hasError) {
			return (
				<span className="plugin-error-fallback" role="alert" data-plugin-error={this.props.pluginId}>
					プラグイン UI エラー ({this.props.pluginId})
				</span>
			);
		}
		return this.props.children;
	}
}

interface CodemodeNestedCallView {
	readonly id: string;
	readonly name: string;
	readonly args: string;
	readonly status: string;
	readonly durationMs?: number;
	readonly error?: string;
}

function parseCodemodeCalls(details: Record<string, unknown> | undefined): CodemodeNestedCallView[] {
	if (!details || !Array.isArray(details.calls)) return [];
	const calls: CodemodeNestedCallView[] = [];
	for (const entry of details.calls) {
		if (!record(entry)) continue;
		if (typeof entry.id !== "string" || typeof entry.name !== "string") continue;
		calls.push({
			id: entry.id,
			name: entry.name,
			args: typeof entry.args === "string" ? entry.args : "",
			status: typeof entry.status === "string" ? entry.status : "unknown",
			durationMs: typeof entry.durationMs === "number" ? entry.durationMs : undefined,
			error: typeof entry.error === "string" ? entry.error : undefined,
		});
	}
	return calls;
}

function renderCodemodeToolView(details: ToolDetails): ToolView | undefined {
	const code = typeof details.input?.code === "string" ? details.input.code : undefined;
	const calls = parseCodemodeCalls(details.details);
	if (!code && calls.length === 0) return undefined;
	return {
		meta: calls.length > 0 ? <MetaChips items={[`${calls.length} nested call${calls.length === 1 ? "" : "s"}`]} /> : undefined,
		body: (
			<>
				{code && (
					<details className="tool-secondary" open={calls.length === 0}>
						<summary>Script</summary>
						<pre className="tool-code">{code}</pre>
					</details>
				)}
				{calls.length > 0 && (
					<details className="tool-secondary" open>
						<summary>Nested Calls ({calls.length})</summary>
						<ul className="tool-meta">
							{calls.map((call) => (
								<li key={call.id}>
									<span>
										<strong>{call.name}</strong> ({call.status}
										{call.durationMs !== undefined ? `, ${Math.round(call.durationMs)}ms` : ""})
									</span>
									{call.args && <code> {call.args}</code>}
									{call.error && <span> — {call.error}</span>}
								</li>
							))}
						</ul>
					</details>
				)}
			</>
		),
	};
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
		id: ACTION_PLAN_ID,
		order: 10,
		commandPlugin: "plan",
	},
	{
		id: COMPACTION_ID,
		order: 15,
		commandPlugin: "compact",
	},
	{
		id: SESSION_SPLIT_ID,
		order: 20,
		commandPlugin: "split",
	},
	{
		id: PR_LIFECYCLE_ID,
		order: 25,
		commandPlugin: "pr",
	},
	{
		id: WORKSPACE_FILES_ID,
		order: 10,
		detailTab: "file",
		keybindings: [
			{
				action: "files.quickOpen",
				label: "ファイルをすばやく開く",
				description: "ワークスペース内のファイルを検索して開きます。",
				defaultKeys: ["ctrl+p", "meta+p"],
				run: (ctx) => ctx.onOpenQuickFile?.(),
			},
		],
	},
	{
		id: SESSION_SEARCH_ID,
		order: 15,
		keybindings: [
			{
				action: "session.search",
				label: "会話を検索",
				description: "サイドバーの会話検索にフォーカスします。",
				defaultKeys: ["ctrl+k", "meta+k"],
				run: (ctx) => ctx.onFocusSearch?.(),
			},
		],
		slots: {
			sidebarSearch: (ctx) =>
				ctx.onHistoryQueryChange && ctx.onBodyMatchesChange ? (
					<SessionSearchInput
						query={ctx.historyQuery ?? ""}
						onQueryChange={ctx.onHistoryQueryChange}
						onBodyMatchesChange={ctx.onBodyMatchesChange}
						inputRef={ctx.searchInputRef}
					/>
				) : null,
		},
	},
	{
		id: GIT_REVIEW_ID,
		order: 3,
		slots: {
			cornerActions: (ctx) =>
				ctx.narrowViewport && ctx.activeConversationReady && !ctx.rightOpen ? (
					<button
						type="button"
						className="quiet-button detail-toggle pane-corner-btn"
						aria-label="変更をレビュー"
						onClick={() => window.dispatchEvent(new Event("hasilan:git-review"))}
					>
						<Icon name="pencil" size="control" />
					</button>
				) : null,
		},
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
		id: AUTH_PROVIDERS_ID,
		order: 5,
		settingsTab: { tabId: "providers" },
		settingsTabs: [
			{
				id: "providers",
				label: "プロバイダー",
				icon: "graph",
				order: 10,
				keepMounted: true,
				requiresSettings: true,
				render: (ctx) => <ProvidersSettingsTab context={ctx} />,
			},
		],
	},
	{
		id: EXTERNAL_AGENTS_ID,
		order: 10,
		settingsTab: { tabId: "external" },
		settingsTabs: [
			{
				id: "external",
				label: "外部エージェント",
				icon: "external",
				order: 20,
				render: (ctx) => (
					<ExternalAgentSettings
						busy={ctx.busy}
						workspaceId={ctx.workspaceId}
						onCatalogUpdated={(nextCatalog) => {
							ctx.setCatalog?.(nextCatalog);
							ctx.onSaved();
						}}
						onOpenSession={ctx.onOpenSession}
						onNotice={ctx.onNotice}
						onError={ctx.onError}
					/>
				),
			},
		],
		slots: {
			composerDock: (ctx) => {
				const subagents = ctx.session?.externalSubagents;
				const provider = ctx.selectedExternalProvider;
				const hasBanner = Boolean(
					provider &&
						(provider.authRequired ||
							provider.compatibility?.status === "unsupported" ||
							provider.compatibility?.status === "broken"),
				);
				const hasSubagents = Boolean(subagents && subagents.length > 0);
				if (!hasBanner && !hasSubagents) return null;
				return (
					<>
						{hasBanner && provider && (
							<ExternalStatusBanner
								providerId={provider.id}
								providerName={provider.name}
								authRequired={provider.authRequired}
								compatibility={provider.compatibility}
								onOpenExternalSettings={() => ctx.onOpenSettings?.("external")}
							/>
						)}
						{hasSubagents && subagents && <ExternalSubagentsBar subagents={subagents} />}
					</>
				);
			},
		},
	},
	...([MCP_SERVER_ID, MCP_TOOLS_ID] as const).map(
		(pluginId, index): ClientPlugin => ({
			id: pluginId,
			order: 11 + index,
			settingsTab: { tabId: "mcp" },
			settingsTabs: [
				{
					id: "mcp",
					label: "MCP",
					icon: "plug",
					order: 25,
					render: (ctx) => (
						<McpSettings
							busy={ctx.busy}
							onNotice={ctx.onNotice}
							onError={ctx.onError}
							showServerSection={ctx.hasPlugin ? ctx.hasPlugin(MCP_SERVER_ID) : true}
							showClientSection={ctx.hasPlugin ? ctx.hasPlugin(MCP_TOOLS_ID) : true}
							onOpenRemoteSettings={ctx.setActiveTab ? () => ctx.setActiveTab?.("remote") : undefined}
						/>
					),
				},
			],
		}),
	),
	{
		id: CODEMODE_TOOLS_ID,
		order: 13,
		toolRenderers: [
			{
				toolNames: ["codemode"],
				label: "CodeMode",
				kind: "terminal",
				summarize: (input) => {
					const code = typeof input?.code === "string" ? input.code.trim().split(/\r?\n/, 1)[0] : undefined;
					if (!code) return undefined;
					return code.length > 120 ? `${code.slice(0, 120)}…` : code;
				},
				resultNote: (_result, details) => {
					const calls = parseCodemodeCalls(details);
					if (calls.length === 0) return undefined;
					return `${calls.length} call${calls.length === 1 ? "" : "s"}`;
				},
				render: renderCodemodeToolView,
			},
		],
	},
	{
		id: ACCOUNT_USAGE_ID,
		order: 20,
		settingsTab: { tabId: "usage" },
		settingsTabs: [
			{
				id: "usage",
				label: "使用量",
				icon: "gauge",
				order: 30,
				requiresSettings: true,
				render: (ctx) => <UsageSettingsTab context={ctx} />,
			},
		],
	},
	{
		id: SESSION_ARCHIVE_ID,
		order: 30,
		settingsTab: { tabId: "archive", requiresPersistentSessions: true },
		settingsTabs: [
			{
				id: "archive",
				label: "アーカイブ",
				icon: "folder",
				order: 40,
				requiresPersistentSessions: true,
				render: (ctx) => <SessionArchivePanel onRestored={ctx.onSessionRestored} />,
			},
		],
	},
	{
		id: WEB_SEARCH_ID,
		order: 35,
		settingsTab: { tabId: "search" },
		settingsTabs: [
			{
				id: "search",
				label: "検索",
				icon: "search",
				order: 50,
				keepMounted: true,
				requiresSettings: true,
				render: (ctx) => <SearchSettingsTab context={ctx} />,
			},
		],
	},
	...([NATIVE_PI_RUNTIME_ID, TEAM_TOOLS_ID, WORKSPACE_ROUTER_ID, JEV_COMPUTER_ID] as const).map(
		(pluginId, index): ClientPlugin => ({
			id: pluginId,
			order: 36 + index,
			settingsTabs: [
				{
					id: "agents",
					label: "エージェント",
					icon: "list",
					order: 60,
					keepMounted: true,
					requiresSettings: true,
					render: (ctx) => <AgentsSettingsTab context={ctx} />,
				},
			],
		}),
	),
	{
		id: TEXT_TRANSFORM_ID,
		order: 42,
		settingsTab: { tabId: "translation" },
		settingsTabs: [
			{
				id: "translation",
				label: "翻訳・要約",
				icon: "copy",
				order: 70,
				keepMounted: true,
				requiresSettings: true,
				render: (ctx) => <TranslationSettingsTab context={ctx} />,
			},
		],
	},
	...([BROWSER_TOOLS_ID, COMPUTER_TOOLS_ID] as const).map(
		(pluginId, index): ClientPlugin => ({
			id: pluginId,
			order: 44 + index,
			settingsTabs: [
				{
					id: "environment",
					label: "環境",
					icon: "settings",
					order: 90,
					keepMounted: true,
					requiresSettings: true,
					render: (ctx) => <EnvironmentSettingsTab context={ctx} />,
				},
			],
		}),
	),
	{
		id: UPDATES_ID,
		order: 5,
		settingsTab: { tabId: "updates" },
		settingsTabs: [
			{
				id: "updates",
				label: "アップデート",
				icon: "refresh",
				order: 100,
				badgeDot: (ctx) =>
					ctx.updater?.state?.status === "available" || ctx.updater?.state?.status === "downloaded",
				render: (ctx) => (ctx.updater ? <UpdateSettings updater={ctx.updater} /> : null),
			},
		],
		slots: {
			cornerActions: (ctx) => {
				const state = ctx.updater?.state;
				if (!state) return null;
				if (state.status === "downloaded") {
					return (
						<Tooltip label={`hCode v${state.latestVersion ?? ""} を再起動して適用`}>
							<button type="button" className="topbar-update-pill is-ready" onClick={ctx.updater?.install}>
								<Icon name="refresh" size="inline" />
								<span>再起動して更新</span>
							</button>
						</Tooltip>
					);
				}
				if (state.status === "downloading") {
					return (
						<Tooltip label={`hCode v${state.latestVersion ?? ""} をダウンロード中`}>
							<button
								type="button"
								className="topbar-update-pill is-downloading"
								onClick={() => ctx.onOpenSettings?.("updates")}
							>
								<Icon name="refresh" size="inline" />
								<span>更新中 {Math.round(state.progress?.percent ?? 0)}%</span>
							</button>
						</Tooltip>
					);
				}
				if (state.status === "available") {
					return (
						<Tooltip label={`hCode v${state.latestVersion ?? ""} が利用可能です`}>
							<button
								type="button"
								className="topbar-update-pill is-available"
								onClick={() => ctx.onOpenSettings?.("updates")}
							>
								<Icon name="refresh" size="inline" />
								<span>v{state.latestVersion} あり</span>
							</button>
						</Tooltip>
					);
				}
				return null;
			},
		},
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
						codexDirect={ctx.codexPlanProposed}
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
							onClick={() => ctx.overlays.open(WORK_OVERVIEW_ID)}
						>
							<Icon name="list" size="control" />
						</button>
					</Tooltip>
				) : null,
			overlays: (ctx) =>
				ctx.overlays.isOpen(WORK_OVERVIEW_ID) ? (
					<WorkOverview
						onClose={() => ctx.overlays.close(WORK_OVERVIEW_ID)}
						onSession={(id, folder) => {
							if (ctx.onSelectSession(id, folder)) ctx.overlays.close(WORK_OVERVIEW_ID);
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
				label: "レイアウト切替",
				description: "集中・標準・エディタ・チームなどの表示構成を切り替えます。",
				defaultKeys: ["ctrl+alt+l", "meta+alt+l"],
				run: (ctx) => ctx.overlays.toggle(LAYOUT_SWITCHER_ID),
			},
		],
		slots: {
			cornerActions: (ctx) => (
				<Tooltip label="レイアウトを切り替え">
					<button
						type="button"
						className="quiet-button detail-toggle pane-corner-btn"
						aria-label="レイアウトを切り替え"
						aria-expanded={ctx.overlays.isOpen(LAYOUT_SWITCHER_ID)}
						onClick={() => ctx.overlays.toggle(LAYOUT_SWITCHER_ID)}
					>
						<Icon name="dock" size="control" />
					</button>
				</Tooltip>
			),
			overlays: (ctx) => (
				<LayoutSwitcherOverlay
					open={ctx.overlays.isOpen(LAYOUT_SWITCHER_ID)}
					current={ctx.currentLayoutPreset}
					canvasEnabled={ctx.canvasAvailable}
					onSelect={ctx.onSelectLayoutPreset}
					onClose={() => ctx.overlays.close(LAYOUT_SWITCHER_ID)}
				/>
			),
		},
	},
	{
		id: SESSION_IMPORT_ID,
		order: 30,
		slots: {
			sidebarActions: (ctx) =>
				ctx.persistentSessions ? (
					<Tooltip label="セッションを引き継ぐ">
						<button
							type="button"
							className="session-import-trigger"
							aria-label="セッションを引き継ぐ"
							disabled={!ctx.workspace}
							onClick={() => {
								if (ctx.narrowViewport) ctx.onCloseSidebar?.();
								ctx.overlays.open(SESSION_IMPORT_ID);
							}}
						>
							<svg viewBox="0 0 24 24" aria-hidden="true">
								<path d="M14 4h5a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-5M3 12h12m-4-4 4 4-4 4" />
							</svg>
						</button>
					</Tooltip>
				) : null,
			conversationHeader: (ctx) =>
				ctx.persistentSessions ? <SessionImportNoticeBanner sessionId={ctx.sessionId} /> : null,
			overlays: (ctx) =>
				ctx.persistentSessions ? (
					<Presence show={ctx.overlays.isOpen(SESSION_IMPORT_ID) && !!ctx.workspace}>
						<div className="motion-contents">
							{ctx.workspace && (
								<SessionImportDialog
									key={ctx.workspace.workspaceId}
									workspace={ctx.workspace}
									model={ctx.model}
									thinkingLevel={ctx.thinkingLevel}
									open={ctx.overlays.isOpen(SESSION_IMPORT_ID) && !!ctx.workspace}
									onFile={ctx.onFile}
									onSelectExisting={(id, folder) => {
										ctx.onSelectSession(id, folder);
									}}
									onClose={() => ctx.overlays.close(SESSION_IMPORT_ID)}
									onImported={(imported, folder) => {
										ctx.overlays.close(SESSION_IMPORT_ID);
										ctx.onImported(imported, folder);
									}}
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
	{
		id: SESSION_CHECKPOINTS_ID,
		order: 40,
		slashCommands: [
			{
				command: "/handoff",
				syntax: "/handoff [次の目標]",
				description: "現在の会話を要約し、変更ファイル一覧付きの新しい会話へ引き継ぎ",
				icon: "gitBranch",
				requiresArg: false,
				execute: async (args, context) => runHandoffCommand(context.sessionId, args, clientEventBus),
			},
			{
				command: "/checkpoints",
				syntax: "/checkpoints",
				description: "チェックポイント一覧バーを開閉",
				icon: "clock",
				requiresArg: false,
				execute: (_args, context) => {
					clientEventBus.emit(CHECKPOINTS_TOGGLE_EVENT, { sessionId: context.sessionId });
					return undefined;
				},
			},
		],
		slots: {
			sessionOverviewBelow: (ctx) =>
				ctx.sessionId ? (
					<CheckpointBar
						sessionId={ctx.sessionId}
						sessionRunning={!!ctx.session?.currentRun}
						events={ctx.events}
						onSelectSession={ctx.onSelectSession}
					/>
				) : null,
			messageActions: (ctx) =>
				ctx.sessionId && ctx.messageEntryId ? (
					<ForkMessageButton
						sessionId={ctx.sessionId}
						entryId={ctx.messageEntryId}
						onSelectSession={ctx.onSelectSession}
					/>
				) : null,
		},
	},
	{
		id: MEMORY_ID,
		order: 38,
		settingsTab: { tabId: "memory" },
		settingsTabs: [
			{
				id: "memory",
				label: "メモリ",
				icon: "brain",
				order: 55,
				render: (ctx) => (
					<MemorySettings
						busy={ctx.busy}
						workspaceId={ctx.workspaceId}
						workspaces={ctx.workspaces}
						onNotice={ctx.onNotice}
						onError={ctx.onError}
					/>
				),
			},
		],
	},
	{
		id: SESSION_TODO_ID,
		order: 15,
		slots: {
			composerDock: (ctx) => {
				if (!ctx.sessionId) return null;
				const latestTodo = ctx.session?.toolCalls.findLast((tool) => tool.name === "todo_write");
				const refreshKey = latestTodo ? `${latestTodo.key}:${latestTodo.status}` : "";
				return <SessionTodoBar sessionId={ctx.sessionId} refreshKey={refreshKey} />;
			},
		},
	},
	{
		id: WORKSPACE_POLICY_ID,
		order: 48,
		settingsTab: { tabId: "policy" },
		settingsTabs: [
			{
				id: "policy",
				label: "ポリシー",
				icon: "warning",
				order: 92,
				render: (ctx) => (
					<ProjectPolicySettings
						busy={ctx.busy}
						workspaceId={ctx.workspaceId}
						workspaces={ctx.workspaces}
						onNotice={ctx.onNotice}
						onError={ctx.onError}
					/>
				),
			},
		],
	},
	{
		id: REMOTE_ACCESS_UI_ID,
		order: 49,
		settingsTab: { tabId: "remote" },
		settingsTabs: [
			{
				id: "remote",
				label: "リモート・端末",
				icon: "laptop",
				order: 94,
				render: (ctx) => (
					<DeviceTokensSettings busy={ctx.busy} onNotice={ctx.onNotice} onError={ctx.onError} />
				),
			},
		],
	},
	{
		id: FREEHAND_ID,
		order: 50,
		harnessModes: [
			{
				id: "freehand",
				label: "Freehand",
				title: "Freehand: bash 単一ツール・自己コンテキスト管理・CLI 経由の Goal/サブエージェント操作",
				order: 10,
			},
		],
	},
	{
		id: SUDO_ASKPASS_ID,
		order: 52,
		surfaceRenderers: [
			{
				kind: "plugin_custom",
				pluginId: SUDO_ASKPASS_ID,
				surfaceType: SUDO_AUTH_SURFACE_TYPE,
				render: ({ surface, onAction }) =>
					surface.kind === "plugin_custom" ? <SudoAskpassCard surface={surface} onAction={onAction} /> : null,
			},
		],
	},
];

// External / dynamic client plugin registration store
const dynamicPlugins = new Map<string, ClientPlugin>();
const dynamicKeybindingCleanups = new Map<string, (() => void)[]>();
const dynamicListeners = new Set<() => void>();
let dynamicSnapshot: readonly ClientPlugin[] = BUILTIN_CLIENT_PLUGINS;

function rebuildDynamicSnapshot() {
	dynamicSnapshot = [...BUILTIN_CLIENT_PLUGINS, ...dynamicPlugins.values()];
	for (const listener of dynamicListeners) listener();
}

export function registerClientPlugin(plugin: ClientPlugin): () => void {
	const previousCleanups = dynamicKeybindingCleanups.get(plugin.id);
	if (previousCleanups) {
		for (const cleanup of previousCleanups) cleanup();
		dynamicKeybindingCleanups.delete(plugin.id);
	}
	const keybindingCleanups: (() => void)[] = [];
	for (const binding of plugin.keybindings ?? []) {
		if (binding.defaultKeys?.length) {
			keybindingCleanups.push(registerAppKeybindingDefaults(binding.action, binding.defaultKeys));
		}
	}
	if (keybindingCleanups.length) {
		dynamicKeybindingCleanups.set(plugin.id, keybindingCleanups);
	}
	dynamicPlugins.set(plugin.id, plugin);
	rebuildDynamicSnapshot();
	return () => {
		if (dynamicPlugins.get(plugin.id) === plugin) {
			dynamicPlugins.delete(plugin.id);
			const cleanups = dynamicKeybindingCleanups.get(plugin.id);
			if (cleanups) {
				for (const cleanup of cleanups) cleanup();
				dynamicKeybindingCleanups.delete(plugin.id);
			}
			try {
				plugin.dispose?.();
			} catch (error) {
				console.error(`[plugin-ui:${plugin.id}] dispose error:`, error);
			}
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

export interface ClientHostReactApi {
	readonly createElement: typeof createElement;
	readonly Fragment: typeof Fragment;
	readonly useState: typeof useState;
	readonly useEffect: typeof useEffect;
	readonly useCallback: typeof useCallback;
	readonly useMemo: typeof useMemo;
	readonly useRef: typeof useRef;
}

export interface ClientHostApi {
	readonly registerClientPlugin: typeof registerClientPlugin;
	readonly events: ClientEventBus;
	readonly api: typeof api;
	readonly command: typeof command;
	readonly React: ClientHostReactApi;
}

declare global {
	interface Window {
		__HCODE_PLUGIN_HOST__?: ClientHostApi;
	}
}

export const clientHostApi: ClientHostApi = {
	registerClientPlugin,
	events: clientEventBus,
	api,
	command,
	React: {
		createElement,
		Fragment,
		useState,
		useEffect,
		useCallback,
		useMemo,
		useRef,
	},
};

if (typeof window !== "undefined") {
	window.__HCODE_PLUGIN_HOST__ = clientHostApi;
}

interface LoadedExternalClientModule {
	readonly dispose: () => void;
}

let clientModuleGeneration = 0;

/**
 * Automatically imports external plugin client modules declared in `profile.clientModules`
 * and disposes/unregisters them when removed or disabled.
 */
export function useExternalClientModules(profile: PluginProfile | undefined): void {
	const loadedRef = useRef<Map<string, LoadedExternalClientModule>>(new Map());
	const loadingRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		const loaded = loadedRef.current;
		const loading = loadingRef.current;
		const activeSet = new Set(profile?.activeIds ?? []);
		const desired = new Set((profile?.clientModules ?? []).filter((id) => activeSet.has(id)));

		// Unload modules no longer active or listed
		for (const [id, entry] of [...loaded.entries()]) {
			if (!desired.has(id)) {
				loaded.delete(id);
				try {
					entry.dispose();
				} catch (error) {
					console.error(`[plugin-client-loader] failed to dispose "${id}":`, error);
				}
			}
		}

		// Load newly added modules
		for (const id of desired) {
			if (loaded.has(id) || loading.has(id)) continue;
			loading.add(id);
			const version = ++clientModuleGeneration;
			const url = `/api/plugin-profile/${encodeURIComponent(id)}/client.js?v=${version}`;
			void import(/* @vite-ignore */ url)
				.then((mod: Record<string, unknown>) => {
					loading.delete(id);
					const cleanups: (() => void)[] = [];
					const exported = mod.default ?? mod.plugin ?? mod.activate;
					if (typeof exported === "function") {
						const result = (exported as (host: ClientHostApi) => unknown)(clientHostApi);
						if (typeof result === "function") {
							cleanups.push(result as () => void);
						} else if (result && typeof result === "object" && typeof (result as ClientPlugin).id === "string") {
							cleanups.push(registerClientPlugin(result as ClientPlugin));
						}
					} else if (exported && typeof exported === "object" && typeof (exported as ClientPlugin).id === "string") {
						cleanups.push(registerClientPlugin(exported as ClientPlugin));
					}
					const dispose = () => {
						for (const cleanup of cleanups) cleanup();
						// Also remove if registered imperatively via window.__HCODE_PLUGIN_HOST__ under the plugin's own id
						const remaining = dynamicPlugins.get(id);
						if (remaining) {
							dynamicPlugins.delete(id);
							try {
								remaining.dispose?.();
							} catch {
								// ignore
							}
							rebuildDynamicSnapshot();
						}
					};
					loaded.set(id, { dispose });
				})
				.catch((error: unknown) => {
					loading.delete(id);
					console.error(`[plugin-client-loader] failed to load "${id}" from ${url}:`, error);
				});
		}
	}, [profile?.activeIds, profile?.clientModules]);

	useEffect(() => {
		return () => {
			for (const entry of loadedRef.current.values()) {
				try {
					entry.dispose();
				} catch {
					// ignore
				}
			}
			loadedRef.current.clear();
		};
	}, []);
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

export function resolveActiveDetailTabContributions(
	profile: PluginProfile | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): readonly (PluginDetailTabContribution & { readonly pluginId: string })[] {
	if (!profile) return [];
	const items: (PluginDetailTabContribution & { readonly pluginId: string })[] = [];
	for (const plugin of resolveActiveClientPlugins(profile.activeIds, plugins)) {
		for (const tab of plugin.detailTabs ?? []) {
			items.push({ ...tab, pluginId: plugin.id });
		}
	}
	return items;
}

export function resolveActiveDetailViewContributions(
	profile: PluginProfile | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): readonly (PluginDetailViewContribution & { readonly pluginId: string })[] {
	if (!profile) return [];
	const items: (PluginDetailViewContribution & { readonly pluginId: string })[] = [];
	for (const plugin of resolveActiveClientPlugins(profile.activeIds, plugins)) {
		for (const view of plugin.detailViews ?? []) {
			items.push({ ...view, pluginId: plugin.id });
		}
	}
	return items.sort((left, right) => (left.order ?? 100) - (right.order ?? 100));
}

export function resolveActiveSettingsTabs<T extends { readonly id: string }>(
	profile: PluginProfile | undefined,
	allTabs: readonly T[],
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): readonly T[] {
	if (!profile) return allTabs;
	const tabToPlugins = new Map<string, ClientPlugin[]>();
	for (const plugin of plugins) {
		if (!plugin.settingsTab) continue;
		const list = tabToPlugins.get(plugin.settingsTab.tabId) ?? [];
		list.push(plugin);
		tabToPlugins.set(plugin.settingsTab.tabId, list);
	}
	const active = new Set(profile.activeIds);
	return allTabs.filter((tab) => {
		const owners = tabToPlugins.get(tab.id);
		if (!owners?.length) return true;
		return owners.some((owner) => {
			if (!owner.settingsTab || !active.has(owner.id)) return false;
			if (owner.settingsTab.requiresPersistentSessions && !profile.persistentSessions) return false;
			return true;
		});
	});
}

export function resolveActiveSettingsTabContributions(
	profile: PluginProfile | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): readonly (PluginSettingsTabContribution & { readonly pluginId: string })[] {
	const selectedPlugins = profile
		? resolveActiveClientPlugins(profile.activeIds, plugins)
		: [...plugins].sort((left, right) => (left.order ?? 100) - (right.order ?? 100));
	const seen = new Set<string>();
	const items: (PluginSettingsTabContribution & { readonly pluginId: string })[] = [];
	for (const plugin of selectedPlugins) {
		for (const tab of plugin.settingsTabs ?? []) {
			if (profile && tab.requiresPersistentSessions && !profile.persistentSessions) continue;
			if (seen.has(tab.id)) continue;
			seen.add(tab.id);
			items.push({ ...tab, pluginId: plugin.id });
		}
	}
	return items.sort((left, right) => (left.order ?? 100) - (right.order ?? 100));
}

export function resolveActiveCommandPlugins(
	activeIds: readonly string[] | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): ComposerCommandPlugins {
	if (!activeIds) return {};
	const active = new Set(activeIds);
	const result: ComposerCommandPlugins = {};
	for (const plugin of plugins) {
		if (plugin.commandPlugin) {
			result[plugin.commandPlugin] = active.has(plugin.id);
		}
	}
	return result;
}

export function resolveActiveSlashCommands(
	activeIds: readonly string[] | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): readonly (PluginSlashCommandContribution & PluginSlashCommandSpec)[] {
	if (!activeIds) return [];
	const items: (PluginSlashCommandContribution & PluginSlashCommandSpec)[] = [];
	for (const plugin of resolveActiveClientPlugins(activeIds, plugins)) {
		for (const cmd of plugin.slashCommands ?? []) {
			items.push({ ...cmd, pluginId: plugin.id });
		}
	}
	return items;
}

export function resolveActiveKeybindingDescriptors(
	activeIds: readonly string[] | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): readonly AppKeybindingDescriptor[] {
	if (!activeIds) return [];
	const seen = new Set<string>();
	const items: AppKeybindingDescriptor[] = [];
	for (const plugin of resolveActiveClientPlugins(activeIds, plugins)) {
		for (const binding of plugin.keybindings ?? []) {
			if (!binding.label || seen.has(binding.action)) continue;
			const defaultKeys = binding.defaultKeys ?? getDefaultKeysForAction(binding.action);
			if (!defaultKeys.length) continue;
			seen.add(binding.action);
			items.push({
				id: binding.action,
				label: binding.label,
				description: binding.description ?? "",
				defaultKeys,
			});
		}
	}
	return items;
}

export function resolveActiveToolRenderer(
	toolName: string,
	activeIds: readonly string[] | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): (PluginToolRendererContribution & { readonly pluginId: string }) | undefined {
	if (!activeIds) return undefined;
	for (const plugin of resolveActiveClientPlugins(activeIds, plugins)) {
		for (const renderer of plugin.toolRenderers ?? []) {
			if (renderer.toolNames.includes(toolName)) {
				return { ...renderer, pluginId: plugin.id };
			}
		}
	}
	return undefined;
}

export function resolveActiveSurfaceRenderer(
	surface: SessionSurface,
	activeIds: readonly string[] | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): (PluginSurfaceRendererContribution & { readonly pluginId: string }) | undefined {
	if (!activeIds) return undefined;
	for (const plugin of resolveActiveClientPlugins(activeIds, plugins)) {
		for (const renderer of plugin.surfaceRenderers ?? []) {
			if (renderer.kind !== surface.kind) continue;
			if (surface.kind === "plugin_custom") {
				if (renderer.pluginId && renderer.pluginId !== surface.pluginId) continue;
				if (renderer.surfaceType && renderer.surfaceType !== surface.surfaceType) continue;
			}
			return { ...renderer, pluginId: plugin.id };
		}
	}
	return undefined;
}

export function resolveActiveHomeWidgets(
	profile: PluginProfile | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
): readonly (PluginHomeWidgetContribution & { readonly pluginId: string })[] {
	if (!profile) return [];
	const items: (PluginHomeWidgetContribution & { readonly pluginId: string })[] = [];
	for (const plugin of resolveActiveClientPlugins(profile.activeIds, plugins)) {
		for (const widget of plugin.homeWidgets ?? []) {
			items.push({ ...widget, pluginId: plugin.id });
		}
	}
	return items.sort((left, right) => (left.order ?? 100) - (right.order ?? 100));
}

export function resolveActiveHarnessModes(
	activeIds: readonly string[] | undefined,
	plugins: readonly ClientPlugin[] = getRegisteredClientPlugins(),
	serverHarnessModes?: readonly HarnessModeDescriptor[],
): readonly PluginHarnessModeContribution[] {
	const byId = new Map<string, PluginHarnessModeContribution>();
	if (activeIds) {
		for (const plugin of resolveActiveClientPlugins(activeIds, plugins)) {
			for (const mode of plugin.harnessModes ?? []) {
				if (mode.id === "standard" || mode.id === "minimal") continue;
				byId.set(mode.id, mode);
			}
		}
	}
	for (const mode of serverHarnessModes ?? []) {
		if (mode.id === "standard" || mode.id === "minimal") continue;
		if (!byId.has(mode.id)) {
			byId.set(mode.id, {
				id: mode.id,
				label: mode.label,
				title: mode.description,
				order: mode.order,
			});
		}
	}
	return [...byId.values()].sort((left, right) => {
		const orderDiff = (left.order ?? 100) - (right.order ?? 100);
		if (orderDiff !== 0) return orderDiff;
		return left.label.localeCompare(right.label, "ja");
	});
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
			if (matchesAppKeybinding(event, binding.action, binding.defaultKeys)) {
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
		let content: ReactNode;
		try {
			content = render(context);
		} catch (error) {
			console.error(`[plugin-ui:${plugin.id}/${slot}]`, error);
			content = (
				<span className="plugin-error-fallback" role="alert" data-plugin-error={plugin.id}>
					プラグイン UI エラー ({plugin.id})
				</span>
			);
		}
		if (content !== null && content !== undefined && content !== false) {
			nodes.push(
				<PluginErrorBoundary key={plugin.id} pluginId={plugin.id} area={slot}>
					<Fragment>{content}</Fragment>
				</PluginErrorBoundary>,
			);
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
