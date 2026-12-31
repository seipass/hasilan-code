import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { errorMessage } from "./api.ts";
import type { HomeBackground } from "./home-background.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { Presence } from "./Motion.tsx";
import { usePluginProfile } from "./plugins/profile.tsx";
import {
	PluginErrorBoundary,
	type PluginSettingsTabContext,
	type PluginSettingsTabContribution,
	resolveActiveSettingsTabContributions,
	useRegisteredClientPlugins,
} from "./plugins/registry.tsx";
import { AppearanceSettingsTab } from "./plugins/settings-tabs/AppearanceSettingsTab.tsx";
import { useSettingsData } from "./plugins/settings-tabs/use-settings-data.ts";
import { usePreferenceState } from "./preferences.ts";
import "./SettingsMotion.css";
import "./SettingsDialog.css";
import type { UpdateController } from "./updates.ts";
import type { Workspace } from "./types.ts";

export type SettingsTab =
	| "providers"
	| "external"
	| "usage"
	| "archive"
	| "search"
	| "agents"
	| "translation"
	| "appearance"
	| "environment"
	| "policy"
	| "remote"
	| "updates"
	| "beta"
	| (string & {});

function BetaSettings() {
	const [enabled, setEnabled] = usePreferenceState("pi-web-beta-turn-activity", true);
	return (
		<>
			<h3>ベータ機能</h3>
			<p className="settings-description">開発中の実験的な表示機能を先行して試せます。</p>
			<div className="settings-section">
				<label className="settings-toggle appearance-toggle-row">
					<span className="appearance-toggle-copy">
						<strong>チャットに AI の作業状況を表示する</strong>
						<span>AI が今している操作を表示し、作業の区切りで思考とツールの履歴をまとめて確認できます。</span>
					</span>
					<input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.currentTarget.checked)} />
				</label>
			</div>
		</>
	);
}

interface ResolvedTabItem {
	readonly id: string;
	readonly label: string;
	readonly icon: IconName;
	readonly order: number;
	readonly keepMounted?: boolean;
	readonly requiresSettings?: boolean;
	readonly pluginId?: string;
	readonly contribution?: PluginSettingsTabContribution & { readonly pluginId: string };
}

export function SettingsDialog({
	onClose,
	onSaved,
	homeBackground,
	onHomeBackgroundChange,
	onSessionRestored,
	onOpenSession,
	initialTab,
	updater,
	workspaceId,
	workspaces,
}: {
	onClose: () => void;
	onSessionRestored?: () => Promise<void>;
	onOpenSession?: (sessionId: string, workspaceId?: string) => void;
	onSaved: () => void;
	homeBackground?: HomeBackground;
	onHomeBackgroundChange: (next: HomeBackground | undefined) => void;
	initialTab?: SettingsTab;
	updater?: UpdateController;
	workspaceId?: string;
	workspaces?: readonly Workspace[];
}) {
	const profile = usePluginProfile();
	const registeredPlugins = useRegisteredClientPlugins();
	const activeIds = profile?.activeIds;
	const hasPlugin = useCallback((pluginId: string) => (activeIds ? activeIds.includes(pluginId) : true), [activeIds]);
	const hasExplicitPlugin = useCallback((pluginId: string) => activeIds?.includes(pluginId) ?? false, [activeIds]);

	const pluginSettingsTabs = useMemo(
		() => resolveActiveSettingsTabContributions(profile, registeredPlugins),
		[profile, registeredPlugins],
	);

	const tabs = useMemo<readonly ResolvedTabItem[]>(() => {
		const coreTabs: ResolvedTabItem[] = [
			{ id: "appearance", label: "外観", icon: "pencil", order: 80, keepMounted: true },
			{ id: "beta", label: "ベータ", icon: "plus", order: 110 },
		];
		const pluginItems: ResolvedTabItem[] = pluginSettingsTabs.map((entry) => ({
			id: entry.id,
			label: entry.label,
			icon: entry.icon ?? "settings",
			order: entry.order ?? 120,
			keepMounted: entry.keepMounted,
			requiresSettings: entry.requiresSettings,
			pluginId: entry.pluginId,
			contribution: entry,
		}));
		return [...pluginItems, ...coreTabs].sort((left, right) => left.order - right.order);
	}, [pluginSettingsTabs]);

	const [isNarrow, setIsNarrow] = useState(() => typeof window !== "undefined" && window.innerWidth <= 640);
	useEffect(() => {
		const onResize = () => setIsNarrow(window.innerWidth <= 640);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);
	const [tab, setTab] = useState<SettingsTab>(initialTab ?? tabs[0]?.id ?? "providers");
	useEffect(() => {
		if (tabs.length > 0 && !tabs.some((entry) => entry.id === tab)) {
			setTab(tabs[0].id);
		}
	}, [tabs, tab]);

	const [error, setError] = useState<string>();
	const [notice, setNotice] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [loadAttempt, setLoadAttempt] = useState(0);
	const [closing, setClosing] = useState(false);
	const {
		settings,
		savedSettings,
		setSettings,
		setSavedSettings,
		catalog,
		setCatalog,
		selectedProviderId,
		setSelectedProviderId,
	} = useSettingsData({ hasPlugin, loadAttempt, onError: setError });
	const dialog = useRef<HTMLElement>(null);
	const panelsRef = useRef<HTMLDivElement>(null);
	const tabsListRef = useRef<HTMLDivElement>(null);
	const appearancePanel = useRef<HTMLElement>(null);
	const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const [tabsOverflow, setTabsOverflow] = useState({ left: false, right: false });
	const titleId = useId();
	const tabsId = useId();
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const closed = useRef(false);
	const finishClose = useCallback(() => {
		if (closed.current) return;
		closed.current = true;
		onCloseRef.current();
	}, []);
	const requestClose = () => {
		if (closing || busy) return;
		if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) finishClose();
		else setClosing(true);
	};
	useEffect(() => {
		if (!closing) return;
		// A hidden window or a missing transition event must not leave an inert dialog open.
		const timeout = window.setTimeout(finishClose, 500);
		return () => window.clearTimeout(timeout);
	}, [closing, finishClose]);
	useEffect(() => {
		const previous = document.activeElement;
		dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
		return () => {
			if (previous instanceof HTMLElement) previous.focus();
		};
	}, []);

	const perform = useCallback(
		async (operation: () => Promise<void>, success: string, failure: string) => {
			setBusy(true);
			setError(undefined);
			setNotice(undefined);
			try {
				await operation();
				setNotice(success);
				onSaved();
			} catch (reason: unknown) {
				setError(`${failure} 詳細: ${errorMessage(reason)}`);
			} finally {
				setBusy(false);
			}
		},
		[onSaved],
	);

	// On a phone the tab list scrolls; keep the selected category centered and track scroll edges.
	useEffect(() => {
		const index = tabs.findIndex((entry) => entry.id === tab);
		tabRefs.current[index]?.scrollIntoView({ block: "nearest", inline: "center" });
	}, [tab, tabs]);

	useEffect(() => {
		const element = tabsListRef.current;
		if (!element) return;
		const update = () =>
			setTabsOverflow({
				left: element.scrollLeft > 1,
				right: element.scrollLeft + element.clientWidth < element.scrollWidth - 1,
			});
		const observer = new ResizeObserver(update);
		observer.observe(element);
		element.addEventListener("scroll", update, { passive: true });
		update();
		return () => {
			observer.disconnect();
			element.removeEventListener("scroll", update);
		};
	}, [tabs, isNarrow]);

	const activeTabEntry = tabs.find((entry) => entry.id === tab);
	const activeTabLabel = activeTabEntry?.label ?? "";

	const baseTabContext: PluginSettingsTabContext = {
		busy,
		onNotice: (message) => {
			setError(undefined);
			setNotice(message);
		},
		clearNotice: () => setNotice(undefined),
		onError: (message) => {
			setNotice(undefined);
			setError(message);
		},
		onSaved,
		perform,
		setActiveTab: (next) => setTab(next),
		catalog,
		setCatalog,
		settings,
		savedSettings,
		setSettings,
		setSavedSettings,
		hasPlugin,
		hasExplicitPlugin,
		selectedProviderId,
		selectProvider: setSelectedProviderId,
		onSessionRestored,
		onOpenSession: onOpenSession
			? (sessionId, targetWorkspaceId) => {
					onOpenSession(sessionId, targetWorkspaceId);
					requestClose();
				}
			: undefined,
		updater,
		workspaceId,
		workspaces,
	};

	const showLoading = !settings && !error && Boolean(activeTabEntry?.requiresSettings);

	return (
		<div
			className="dialog-backdrop"
			data-closing={closing}
			onClick={(event) => {
				if (event.target === event.currentTarget) requestClose();
			}}
		>
			<section
				ref={dialog}
				className="settings-dialog"
				inert={closing}
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				aria-busy={busy}
				onTransitionEnd={(event) => {
					if (closing && event.target === event.currentTarget && event.propertyName === "opacity") finishClose();
				}}
				onTransitionCancel={(event) => {
					if (
						closing &&
						event.target === event.currentTarget &&
						event.propertyName === "opacity" &&
						window.matchMedia("(prefers-reduced-motion: reduce)").matches
					)
						finishClose();
				}}
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						event.stopPropagation();
						requestClose();
					}
					if (event.key !== "Tab") return;
					const controls = [
						...(dialog.current?.querySelectorAll<HTMLElement>(
							"button:not(:disabled):not([tabindex='-1']), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, a[href]",
						) ?? []),
					].filter(
						(element) =>
							!element.matches(":disabled") && !element.closest("[inert]") && element.getClientRects().length > 0,
					);
					const first = controls[0];
					const last = controls[controls.length - 1];
					if (event.shiftKey && document.activeElement === first) {
						event.preventDefault();
						last?.focus();
					}
					if (!event.shiftKey && document.activeElement === last) {
						event.preventDefault();
						first?.focus();
					}
				}}
			>
				<header className="panel-heading">
					<div className="settings-header-title">
						<h2 id={titleId}>設定</h2>
						{activeTabLabel && (
							<span className="settings-header-crumb" aria-hidden="true">
								/ {activeTabLabel}
							</span>
						)}
					</div>
					<div className="settings-header-actions">
						<kbd className="settings-esc-hint" aria-hidden="true">
							Esc
						</kbd>
						<button
							type="button"
							className="settings-close-btn"
							disabled={busy || closing}
							onClick={requestClose}
							aria-label="設定を閉じる"
						>
							<Icon name="close" size="inline" />
							<span>閉じる</span>
						</button>
					</div>
				</header>
				<div className="settings-layout">
					<div
						ref={tabsListRef}
						className="settings-tabs"
						data-overflow-left={tabsOverflow.left || undefined}
						data-overflow-right={tabsOverflow.right || undefined}
						role="tablist"
						aria-label="設定のカテゴリ"
						aria-orientation={isNarrow ? "horizontal" : "vertical"}
						onKeyDown={(event) => {
							const index = tabs.findIndex((entry) => entry.id === tab);
							let next: number;
							if (event.key === (isNarrow ? "ArrowRight" : "ArrowDown")) next = (index + 1) % tabs.length;
							else if (event.key === (isNarrow ? "ArrowLeft" : "ArrowUp"))
								next = (index + tabs.length - 1) % tabs.length;
							else if (event.key === "Home") next = 0;
							else if (event.key === "End") next = tabs.length - 1;
							else return;
							event.preventDefault();
							setTab(tabs[next].id);
							tabRefs.current[next]?.focus();
						}}
					>
						{tabs.map((entry, index) => {
							const showDot = entry.contribution?.badgeDot?.(baseTabContext) ?? false;
							return (
								<button
									key={entry.id}
									type="button"
									ref={(element) => {
										tabRefs.current[index] = element;
									}}
									role="tab"
									id={`${tabsId}-${entry.id}-tab`}
									aria-controls={`${tabsId}-${entry.id}-panel`}
									aria-selected={tab === entry.id}
									tabIndex={tab === entry.id ? 0 : -1}
									onClick={() => {
										if (tab !== entry.id) setTab(entry.id);
									}}
								>
									<Icon name={entry.icon} size="control" />
									<span>{entry.label}</span>
									{showDot && <span className="update-tab-dot" aria-hidden="true" />}
								</button>
							);
						})}
					</div>
					<div className="settings-main">
						<Presence show={!!error} collapse>
							<div className="error" role="alert">
								<p>{error}</p>
								{!settings && (
									<button type="button" onClick={() => setLoadAttempt((value) => value + 1)}>
										再読み込み
									</button>
								)}
							</div>
						</Presence>
						<Presence show={!!notice} collapse>
							<p className="settings-notice" role="status">
								{notice}
							</p>
						</Presence>
						<Presence show={showLoading} collapse>
							<p role="status">設定を読み込み中…</p>
						</Presence>
						<div ref={panelsRef} className="settings-panels">
							<Presence show={tab === "beta"}>
								<section
									className="settings-content"
									role="tabpanel"
									id={`${tabsId}-beta-panel`}
									aria-labelledby={`${tabsId}-beta-tab`}
								>
									<BetaSettings />
								</section>
							</Presence>
							<Presence show={tab === "appearance"} keepMounted>
								<section
									ref={appearancePanel}
									className="settings-content appearance-stack"
									role="tabpanel"
									id={`${tabsId}-appearance-panel`}
									aria-labelledby={`${tabsId}-appearance-tab`}
								>
									<AppearanceSettingsTab
										active={tab === "appearance"}
										scrollRoot={panelsRef.current ?? appearancePanel.current}
										homeBackground={homeBackground}
										onHomeBackgroundChange={onHomeBackgroundChange}
									/>
								</section>
							</Presence>
							{pluginSettingsTabs.map((entry) => {
								if (entry.requiresSettings && !settings) return null;
								return (
									<Presence
										key={`${entry.pluginId}:${entry.id}`}
										show={tab === entry.id}
										keepMounted={entry.keepMounted}
									>
										<section
											className="settings-content"
											role="tabpanel"
											id={`${tabsId}-${entry.id}-panel`}
											aria-labelledby={`${tabsId}-${entry.id}-tab`}
										>
											<PluginErrorBoundary pluginId={entry.pluginId} area={`settingsTab:${entry.id}`}>
												{entry.render({ ...baseTabContext, isActive: tab === entry.id })}
											</PluginErrorBoundary>
										</section>
									</Presence>
								);
							})}
						</div>
					</div>
				</div>
			</section>
		</div>
	);
}
