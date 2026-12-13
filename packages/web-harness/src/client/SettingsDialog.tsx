import { Select } from "./Select.tsx";
import { AgentModelSettings } from "./AgentModelSettings.tsx";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AGENT_CATEGORIES, type AgentModels } from "../shared/agent-categories.ts";
import { isExternalRuntime } from "../shared/external-agents.ts";
import {
	DEFAULT_MINIMAL_TOOLS,
	MINIMAL_TOOL_CATALOG,
	normalizeMinimalTools,
	sameMinimalTools,
} from "../shared/harness-mode.ts";
import { encodeModelKey, parseModelKey } from "../shared/object-utils.ts";
import {
	BROWSER_TOOLS_ID,
	COMPUTER_TOOLS_ID,
	JEV_COMPUTER_ID,
	NATIVE_PI_RUNTIME_ID,
	STORAGE_USAGE_ID,
	TEAM_TOOLS_ID,
	TEXT_TRANSFORM_ID,
	WEB_SEARCH_ID,
	WORKSPACE_ROUTER_ID,
} from "../shared/plugin-profile.ts";
import {
	PluginErrorBoundary,
	resolveActiveSettingsTabContributions,
	resolveActiveSettingsTabs,
	useRegisteredClientPlugins,
} from "./plugins/registry.tsx";
import { SessionArchivePanel } from "./SessionArchivePanel.tsx";
import { AccountUsagePanel } from "./AccountUsagePanel.tsx";
import { CustomProviderForm } from "./CustomProviderForm.tsx";
import { ExternalAgentSettings } from "./ExternalAgentSettings.tsx";
import { api, command, errorMessage } from "./api.ts";
import { HomeAppearance } from "./HomeAppearance.tsx";
import { KeybindingSettings } from "./KeybindingSettings.tsx";
import { usePreferenceState } from "./preferences.ts";
import { NotificationPreference } from "./NotificationPreference.tsx";
import { StoragePanel } from "./StoragePanel.tsx";
import type { HomeBackground } from "./home-background.ts";
import { Presence } from "./Motion.tsx";
import { MotionSwap } from "./MotionSwap.tsx";
import { usePluginProfile } from "./plugins/profile.tsx";
import "./SettingsMotion.css";
import "./SettingsDialog.css";
import { OAuthLogin } from "./OAuthLogin.tsx";
import { Icon } from "./Icon.tsx";
import { UpdateSettings } from "./UpdateSettings.tsx";
import type { UpdateController } from "./updates.ts";
import type { ModelCatalog, Settings } from "./types.ts";

function sameAgentModels(a: AgentModels | undefined, b: AgentModels | undefined): boolean {
	if (a === b) return true;
	for (const category of Object.keys(AGENT_CATEGORIES) as (keyof typeof AGENT_CATEGORIES)[]) {
		const left = a?.[category];
		const right = b?.[category];
		if (
			left?.provider !== right?.provider ||
			left?.id !== right?.id ||
			left?.thinkingLevel !== right?.thinkingLevel
		) {
			return false;
		}
	}
	return true;
}

const TABS = [
	{ id: "providers", label: "プロバイダー", icon: "graph" },
	{ id: "external", label: "外部エージェント", icon: "external" },
	{ id: "usage", label: "使用量", icon: "gauge" },
	{ id: "archive", label: "アーカイブ", icon: "folder" },
	{ id: "search", label: "検索", icon: "search" },
	{ id: "agents", label: "エージェント", icon: "list" },
	{ id: "translation", label: "翻訳・要約", icon: "copy" },
	{ id: "appearance", label: "外観", icon: "pencil" },
	{ id: "environment", label: "環境", icon: "settings" },
	{ id: "updates", label: "アップデート", icon: "refresh" },
	{ id: "beta", label: "ベータ", icon: "plus" },
] as const;
export type SettingsTab = (typeof TABS)[number]["id"] | (string & {});
const SEARCH_KEY_PROVIDERS = [
	{ id: "brave", label: "Brave" },
	{ id: "tavily", label: "Tavily" },
	{ id: "exa", label: "Exa" },
	{ id: "firecrawl", label: "Firecrawl" },
] as const;
const SEARCH_PROVIDERS = [...SEARCH_KEY_PROVIDERS, { id: "rustxng", label: "RustXNG" }] as const;
type SearchProviderId = Settings["search"]["defaultProvider"];
type SearchKeyProviderId = (typeof SEARCH_KEY_PROVIDERS)[number]["id"];

const APPEARANCE_SECTIONS = [
	["appearance-theme", "テーマ"],
	["appearance-font", "フォント"],
	["appearance-home", "ホーム画面"],
	["appearance-notify", "通知"],
	["appearance-keys", "キー割り当て"],
] as const;

function BetaSettings() {
	const [enabled, setEnabled] = usePreferenceState("pi-web-beta-turn-activity", true);
	return <>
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
	</>;
}

export function SettingsDialog({ onClose, onSaved, homeBackground, onHomeBackgroundChange, onSessionRestored, initialTab, updater }: {
	onClose: () => void;
	onSessionRestored?: () => Promise<void>;
	onSaved: () => void;
	homeBackground?: HomeBackground;
	onHomeBackgroundChange: (next: HomeBackground | undefined) => void;
	initialTab?: SettingsTab;
	updater?: UpdateController;
}) {
	const profile = usePluginProfile();
	const registeredPlugins = useRegisteredClientPlugins();
	const activeIds = profile?.activeIds;
	const hasPlugin = (pluginId: string) => (activeIds ? activeIds.includes(pluginId) : true);
	const storageUsageEnabled = activeIds?.includes(STORAGE_USAGE_ID) ?? false;
	const webSearchEnabled = hasPlugin(WEB_SEARCH_ID);
	const textTransformEnabled = hasPlugin(TEXT_TRANSFORM_ID);
	const workspaceRouterEnabled = hasPlugin(WORKSPACE_ROUTER_ID);
	const jevComputerEnabled = hasPlugin(JEV_COMPUTER_ID);
	const teamToolsEnabled = hasPlugin(TEAM_TOOLS_ID);
	const nativePiEnabled = hasPlugin(NATIVE_PI_RUNTIME_ID);
	const browserToolsEnabled = hasPlugin(BROWSER_TOOLS_ID);
	const computerToolsEnabled = hasPlugin(COMPUTER_TOOLS_ID);
	const environmentEnabled = browserToolsEnabled || computerToolsEnabled;
	const agentsSectionEnabled = nativePiEnabled || teamToolsEnabled || workspaceRouterEnabled || jevComputerEnabled;
	const pluginSettingsTabs = useMemo(
		() => resolveActiveSettingsTabContributions(profile, registeredPlugins),
		[profile, registeredPlugins],
	);
	const tabs = useMemo(() => {
		const builtin = resolveActiveSettingsTabs(profile, TABS, registeredPlugins).filter((entry) => {
			if (entry.id === "environment" && !environmentEnabled) return false;
			if (entry.id === "agents" && !agentsSectionEnabled) return false;
			return true;
		});
		const seen = new Set<string>(builtin.map((entry) => entry.id));
		const extras = pluginSettingsTabs
			.filter((entry) => !seen.has(entry.id))
			.map((entry) => ({ id: entry.id, label: entry.label, icon: entry.icon ?? ("settings" as const) }));
		return [...builtin, ...extras];
	}, [profile, registeredPlugins, environmentEnabled, agentsSectionEnabled, pluginSettingsTabs]);
	const archiveEnabled = tabs.some((entry) => entry.id === "archive");
	const [settings, setSettings] = useState<Settings>();
	const [savedSettings, setSavedSettings] = useState<Settings>();
	const [catalog, setCatalog] = useState<ModelCatalog>();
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
	const [loginActive, setLoginActive] = useState(false);
	const [loadAttempt, setLoadAttempt] = useState(0);
	const [closing, setClosing] = useState(false);
	const [searchKeys, setSearchKeys] = useState<Record<SearchKeyProviderId, string>>({ brave: "", tavily: "", exa: "", firecrawl: "" });
	const [llmProvider, setLlmProvider] = useState("");
	const [addingProvider, setAddingProvider] = useState(false);
	const [providerQuery, setProviderQuery] = useState("");
	const [llmKeys, setLlmKeys] = useState<Record<string, string>>({});
	const [activeAppearanceSection, setActiveAppearanceSection] = useState<string>(APPEARANCE_SECTIONS[0][0]);
	const dialog = useRef<HTMLElement>(null);
	const panelsRef = useRef<HTMLDivElement>(null);
	const tabsListRef = useRef<HTMLDivElement>(null);
	const appearancePanel = useRef<HTMLElement>(null);
	const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const [tabsOverflow, setTabsOverflow] = useState({ left: false, right: false });
	const titleId = useId();
	const tabsId = useId();
	const keyId = useId();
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
		return () => { if (previous instanceof HTMLElement) previous.focus(); };
	}, []);
	useEffect(() => {
		const controller = new AbortController();
		setError(undefined);
		const optionalGet = <T,>(enabled: boolean, url: string) =>
			enabled ? api<T>(url, { signal: controller.signal }).catch(() => undefined) : Promise.resolve(undefined);
		Promise.all([
			api<ModelCatalog>("/api/models", { signal: controller.signal }),
			optionalGet<Partial<Settings["search"]>>(webSearchEnabled, `/api/plugin-config/${WEB_SEARCH_ID}`),
			optionalGet<Partial<Settings["translation"]>>(textTransformEnabled, `/api/plugin-config/${TEXT_TRANSFORM_ID}`),
			optionalGet<Settings["jev"]>(workspaceRouterEnabled, `/api/plugin-config/${WORKSPACE_ROUTER_ID}`),
			optionalGet<{ textModel?: Settings["translation"]["model"] }>(jevComputerEnabled, `/api/plugin-config/${JEV_COMPUTER_ID}`),
			optionalGet<{ maxConcurrentAgents?: number; maxDepth?: number; agentModels?: AgentModels }>(teamToolsEnabled, `/api/plugin-config/${TEAM_TOOLS_ID}`),
			optionalGet<{ tools?: string[] }>(nativePiEnabled, `/api/plugin-config/${NATIVE_PI_RUNTIME_ID}`),
			optionalGet<{ browser?: Settings["browser"]; computer?: Settings["computer"] }>(environmentEnabled, "/api/environment-status"),
		])
			.then(([models, searchCfg, translationCfg, jevCfg, jevComputerCfg, teamCfg, minimalCfg, envStatus]) => {
				if (controller.signal.aborted) return;
				const value: Settings = {
					...(teamCfg?.agentModels ? { agentModels: teamCfg.agentModels } : {}),
					translation: {
						language: translationCfg?.language || "日本語",
						...(translationCfg?.model ? { model: translationCfg.model } : {}),
					},
					jev: jevCfg ?? { configured: false },
					...(jevComputerCfg?.textModel ? { jevComputer: { textModel: jevComputerCfg.textModel } } : {}),
					search: {
						defaultProvider: searchCfg?.defaultProvider ?? "brave",
						rustxngUrl: searchCfg?.rustxngUrl ?? "http://127.0.0.1:8888",
						configured: searchCfg?.configured ?? { brave: false, tavily: false, exa: false, firecrawl: false, rustxng: true },
					},
					teams: {
						maxConcurrentAgents: teamCfg?.maxConcurrentAgents ?? 4,
						maxDepth: teamCfg?.maxDepth ?? 3,
					},
					minimalMode: { tools: normalizeMinimalTools(minimalCfg?.tools) },
					...(envStatus?.browser ? { browser: envStatus.browser } : {}),
					...(envStatus?.computer ? { computer: envStatus.computer } : {}),
				};
				setSettings(value);
				setSavedSettings(value);
				setCatalog(models);
				const nativeProviders = models.providers.filter((provider) => !isExternalRuntime(provider.runtime));
				setLlmProvider(nativeProviders.find((provider) => provider.configured)?.id ?? nativeProviders[0]?.id ?? "");
			})
			.catch((reason: unknown) => {
				if (!controller.signal.aborted) setError(`設定を読み込めませんでした。詳細: ${errorMessage(reason)}`);
			});
		return () => controller.abort();
	}, [loadAttempt, webSearchEnabled, textTransformEnabled, workspaceRouterEnabled, jevComputerEnabled, teamToolsEnabled, nativePiEnabled, environmentEnabled]);
	const nativeProviders = catalog?.providers.filter((provider) => !isExternalRuntime(provider.runtime)) ?? [];
	const selectedProvider = nativeProviders.find((provider) => provider.id === llmProvider);
	const llmKey = llmKeys[llmProvider] ?? "";
	const hasLlmKey = !!selectedProvider?.apiKey && !!llmKey.trim();
	const matchingProviders = nativeProviders.filter((provider) => `${provider.name} ${provider.id}`.toLocaleLowerCase().includes(providerQuery.trim().toLocaleLowerCase()));
	const searchChanged = settings?.search.defaultProvider !== savedSettings?.search.defaultProvider || (settings?.search.defaultProvider === "rustxng" && settings.search.rustxngUrl !== savedSettings?.search.rustxngUrl);
	const teamsChanged = settings?.teams.maxConcurrentAgents !== savedSettings?.teams.maxConcurrentAgents || settings?.teams.maxDepth !== savedSettings?.teams.maxDepth;
	const minimalToolsChanged = !sameMinimalTools(settings?.minimalMode?.tools, savedSettings?.minimalMode?.tools);
	const selectedJev = settings?.jev?.model;
	const jevProvider = catalog?.providers.find((provider) => provider.id === selectedJev?.provider);
	const jevProviders = catalog?.providers.filter((provider) => catalog.classifiers?.some((model) => model.provider === provider.id)) ?? [];
	const jevModels = catalog?.classifiers?.filter((model) => model.provider === selectedJev?.provider) ?? [];
	const jevChanged = selectedJev?.provider !== savedSettings?.jev?.model?.provider || selectedJev?.id !== savedSettings?.jev?.model?.id;
	const textModel = settings?.jevComputer?.textModel;
	const textModelChanged = textModel?.provider !== savedSettings?.jevComputer?.textModel.provider || textModel?.id !== savedSettings?.jevComputer?.textModel.id;
	const translationChanged =
		settings?.translation.language !== savedSettings?.translation.language ||
		settings?.translation.model?.provider !== savedSettings?.translation.model?.provider ||
		settings?.translation.model?.id !== savedSettings?.translation.model?.id;
	const translationModel = settings?.translation.model;
	const translationModelAvailable = !!translationModel && !!catalog?.providers.some((provider) => provider.id === translationModel.provider && provider.configured === true) && !!catalog.models.some((model) => model.provider === translationModel.provider && model.id === translationModel.id);

	async function perform(operation: () => Promise<void>, success: string, failure: string) {
		setBusy(true); setError(undefined); setNotice(undefined);
		try { await operation(); setNotice(success); onSaved(); }
		catch (reason: unknown) { setError(`${failure} 詳細: ${errorMessage(reason)}`); }
		finally { setBusy(false); }
	}

	async function accountConnected() {
		setBusy(true); setError(undefined); setNotice(undefined);
		try {
			setCatalog(await api<ModelCatalog>("/api/models"));
			setNotice("認証を設定しました。");
			onSaved();
		} finally { setBusy(false); }
	}
	const keyForm = selectedProvider?.apiKey && <form className="settings-key-entry" onSubmit={(event) => {
		event.preventDefault();
		if (!hasLlmKey || busy || loginActive) return;
		const providerId = selectedProvider.id;
		void perform(async () => {
			await command(`/api/credentials/llm/${encodeURIComponent(providerId)}`, { key: llmKey.trim() }, "PUT");
			setCatalog((current) => current && ({ ...current, providers: current.providers.map((provider) => provider.id === providerId ? { ...provider, configured: true } : provider) }));
			setLlmKeys((keys) => ({ ...keys, [providerId]: "" }));
		}, "API キーを保存しました。", `${selectedProvider.name} のAPI キーを保存できませんでした。`);
	}}>
		<label htmlFor={keyId}>{selectedProvider.name} のAPI キー<input id={keyId} type="password" autoComplete="new-password" spellCheck={false} disabled={busy || loginActive} value={llmKey} placeholder="API キーを入力" onChange={(event) => {
			setLlmKeys((keys) => ({ ...keys, [selectedProvider.id]: event.target.value }));
			setNotice(undefined);
		}} /></label>
		<p className="fine-print">サーバーに保存され、再起動後も利用できます。</p>
		<div className="settings-form-footer"><p className="settings-inline-status" role="status">{hasLlmKey ? "入力中 · 未保存" : selectedProvider.configured ? "認証設定あり" : "キー未設定"}</p><div className="settings-actions"><button type="submit" disabled={busy || loginActive || !hasLlmKey}>{busy ? "保存中…" : "API キーを保存"}</button></div></div>
	</form>;

	// On a phone the tab list scrolls; keep the selected category centered and track scroll edges.
	useEffect(() => {
		const index = tabs.findIndex((entry) => entry.id === tab);
		tabRefs.current[index]?.scrollIntoView({ block: "nearest", inline: "center" });
	}, [tab, tabs]);

	useEffect(() => {
		const element = tabsListRef.current;
		if (!element) return;
		const update = () => setTabsOverflow({ left: element.scrollLeft > 1, right: element.scrollLeft + element.clientWidth < element.scrollWidth - 1 });
		const observer = new ResizeObserver(update);
		observer.observe(element);
		element.addEventListener("scroll", update, { passive: true });
		update();
		return () => { observer.disconnect(); element.removeEventListener("scroll", update); };
	}, [tabs, isNarrow]);

	// Track which Appearance card is closest to the top of the scrollable panels container.
	useEffect(() => {
		if (tab !== "appearance") return;
		const root = panelsRef.current ?? appearancePanel.current;
		if (!root) return;
		const onScroll = () => {
			if (root.scrollTop + root.clientHeight >= root.scrollHeight - 8) {
				setActiveAppearanceSection(APPEARANCE_SECTIONS[APPEARANCE_SECTIONS.length - 1][0]);
				return;
			}
			const top = root.getBoundingClientRect().top + 96;
			let current: string = APPEARANCE_SECTIONS[0][0];
			for (const [id] of APPEARANCE_SECTIONS) {
				const element = document.getElementById(id);
				if (element && element.getBoundingClientRect().top <= top) current = id;
			}
			setActiveAppearanceSection(current);
		};
		root.addEventListener("scroll", onScroll, { passive: true });
		onScroll();
		return () => root.removeEventListener("scroll", onScroll);
	}, [tab]);

	const activeTabLabel = tabs.find((entry) => entry.id === tab)?.label ?? "";

	return <div className="dialog-backdrop" data-closing={closing} onClick={(event) => { if (event.target === event.currentTarget) requestClose(); }}>
		<section ref={dialog} className="settings-dialog" inert={closing} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy} onTransitionEnd={(event) => { if (closing && event.target === event.currentTarget && event.propertyName === "opacity") finishClose(); }} onTransitionCancel={(event) => { if (closing && event.target === event.currentTarget && event.propertyName === "opacity" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) finishClose(); }} onKeyDown={(event) => {
			if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); requestClose(); }
			if (event.key !== "Tab") return;
			const controls = [...(dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled):not([tabindex='-1']), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, a[href]") ?? [])].filter((element) => !element.matches(":disabled") && !element.closest("[inert]") && element.getClientRects().length > 0);
			const first = controls[0];
			const last = controls[controls.length - 1];
			if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
			if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
		}}>
			<header className="panel-heading">
				<div className="settings-header-title">
					<h2 id={titleId}>設定</h2>
					{activeTabLabel && <span className="settings-header-crumb" aria-hidden="true">/ {activeTabLabel}</span>}
				</div>
				<div className="settings-header-actions">
					<kbd className="settings-esc-hint" aria-hidden="true">Esc</kbd>
					<button type="button" className="settings-close-btn" disabled={busy || closing} onClick={requestClose} aria-label="設定を閉じる"><Icon name="close" size="inline" /><span>閉じる</span></button>
				</div>
			</header>
			<div className="settings-layout">
			<div ref={tabsListRef} className="settings-tabs" data-overflow-left={tabsOverflow.left || undefined} data-overflow-right={tabsOverflow.right || undefined} role="tablist" aria-label="設定のカテゴリ" aria-orientation={isNarrow ? "horizontal" : "vertical"} onKeyDown={(event) => {
				const index = tabs.findIndex((entry) => entry.id === tab);
				let next: number;
				if (event.key === (isNarrow ? "ArrowRight" : "ArrowDown")) next = (index + 1) % tabs.length;
				else if (event.key === (isNarrow ? "ArrowLeft" : "ArrowUp")) next = (index + tabs.length - 1) % tabs.length;
				else if (event.key === "Home") next = 0;
				else if (event.key === "End") next = tabs.length - 1;
				else return;
				event.preventDefault(); setTab(tabs[next].id); tabRefs.current[next]?.focus();
			}}>
				{tabs.map((entry, index) => <button key={entry.id} type="button" ref={(element) => { tabRefs.current[index] = element; }} role="tab" id={`${tabsId}-${entry.id}-tab`} aria-controls={`${tabsId}-${entry.id}-panel`} aria-selected={tab === entry.id} tabIndex={tab === entry.id ? 0 : -1} onClick={() => { if (tab !== entry.id) setTab(entry.id); }}><Icon name={entry.icon} size="control" /><span>{entry.label}</span>{entry.id === "updates" && (updater?.state?.status === "available" || updater?.state?.status === "downloaded") && <span className="update-tab-dot" aria-hidden="true" />}</button>)}
			</div>
			<div className="settings-main">
			<Presence show={!!error} collapse><div className="error" role="alert"><p>{error}</p>{!settings && <button type="button" onClick={() => setLoadAttempt((value) => value + 1)}>再読み込み</button>}</div></Presence>
			<Presence show={!!notice} collapse><p className="settings-notice" role="status">{notice}</p></Presence>
			<Presence show={!settings && !error && tab !== "updates" && tab !== "beta" && tab !== "appearance" && tab !== "archive" && tab !== "external" && !pluginSettingsTabs.some((entry) => entry.id === tab)} collapse><p role="status">設定を読み込み中…</p></Presence>
			<div ref={panelsRef} className="settings-panels">
			<Presence show={tab === "external"}><section className="settings-content" role="tabpanel" id={`${tabsId}-external-panel`} aria-labelledby={`${tabsId}-external-tab`}>
				<ExternalAgentSettings
					busy={busy}
					onCatalogUpdated={(nextCatalog) => {
						setCatalog(nextCatalog);
						onSaved();
					}}
					onNotice={(message) => {
						setError(undefined);
						setNotice(message);
					}}
					onError={(message) => {
						setNotice(undefined);
						setError(message);
					}}
				/>
			</section></Presence>
			<Presence show={tab === "updates"}><section className="settings-content" role="tabpanel" id={`${tabsId}-updates-panel`} aria-labelledby={`${tabsId}-updates-tab`}>
				{updater && <UpdateSettings updater={updater} />}
			</section></Presence>
			<Presence show={tab === "beta"}><section className="settings-content" role="tabpanel" id={`${tabsId}-beta-panel`} aria-labelledby={`${tabsId}-beta-tab`}>
				<BetaSettings />
			</section></Presence>
			{archiveEnabled && <Presence show={tab === "archive"}><section className="settings-content" role="tabpanel" id={`${tabsId}-archive-panel`} aria-labelledby={`${tabsId}-archive-tab`}>
				<SessionArchivePanel onRestored={onSessionRestored} />
			</section></Presence>}
			<Presence show={tab === "appearance"} keepMounted><section ref={appearancePanel} className="settings-content appearance-stack" role="tabpanel" id={`${tabsId}-appearance-panel`} aria-labelledby={`${tabsId}-appearance-tab`}>
				<nav className="appearance-jump-nav" aria-label="外観セクションへ移動">
					{APPEARANCE_SECTIONS.map(([targetId, label]) => (
						<button
							key={targetId}
							type="button"
							aria-current={activeAppearanceSection === targetId ? "true" : undefined}
							onClick={() => {
								setActiveAppearanceSection(targetId);
								document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "start" });
							}}
						>
							{label}
						</button>
					))}
				</nav>
				<HomeAppearance background={homeBackground} onChange={onHomeBackgroundChange} />
				<NotificationPreference />
				<KeybindingSettings />
			</section></Presence>
			{settings && <>
				<Presence show={tab === "translation"} keepMounted><section className="settings-content" role="tabpanel" id={`${tabsId}-translation-panel`} aria-labelledby={`${tabsId}-translation-tab`}>
					<h3>翻訳・要約</h3>
					<p className="settings-description">テキスト選択時の翻訳・要約で使う言語とモデルを設定します。</p>
					<form onSubmit={(event) => { event.preventDefault(); if (!translationChanged) return; void perform(async () => {
						const saved = await command<Settings["translation"]>(`/api/plugin-config/${TEXT_TRANSFORM_ID}`, { language: settings.translation.language, model: settings.translation.model ?? null }, "PATCH");
						setSettings((current) => current && ({ ...current, translation: saved }));
						setSavedSettings((current) => current && ({ ...current, translation: saved }));
					}, "翻訳・要約の設定を保存しました。", "設定を保存できませんでした。"); }}>
						<fieldset disabled={busy} className="settings-section"><legend>出力の設定</legend>
							<div className="settings-field-grid">
								<label>母国語<input required maxLength={80} value={settings.translation.language} onChange={(event) => { setSettings({ ...settings, translation: { ...settings.translation, language: event.target.value } }); setNotice(undefined); }} /></label>
								<label>翻訳・要約モデル<Select value={translationModelAvailable && translationModel ? encodeModelKey(translationModel.provider, translationModel.id) : ""} onChange={(value) => {
									const parsed = parseModelKey(value);
									const model = parsed
										? catalog?.models.find((entry) => entry.provider === parsed.provider && entry.id === parsed.id && nativeProviders.some((provider) => provider.id === entry.provider && provider.configured === true))
										: undefined;
									setSettings({ ...settings, translation: { ...settings.translation, model: model ? { provider: model.provider, id: model.id } : undefined } }); setNotice(undefined);
								}}><option value="">選択してください</option>{nativeProviders.filter((provider) => provider.configured === true).map((provider) => {
									const models = catalog?.models.filter((model) => model.provider === provider.id) ?? [];
									return models.length ? <optgroup key={provider.id} label={provider.name}>{models.map((model) => <option key={`${model.provider}/${model.id}`} value={encodeModelKey(model.provider, model.id)}>{model.name ?? model.id}</option>)}</optgroup> : null;
								})}</Select></label>
							</div>
							{translationModel && !translationModelAvailable && <p className="settings-next-action">保存済みのモデルは利用できません。プロバイダーの認証を確認するか、別のモデルを選択してください。</p>}
							<p className="fine-print">翻訳・要約を押したときに対象の内容を選択したモデルへ送信します。ファイルや会話の原文は変更しません。</p>
							<div className="settings-form-footer">
								<p className="settings-inline-status" role="status">{translationChanged ? "変更は未保存です。" : "変更なし"}</p>
								<div className="settings-actions"><button type="submit" disabled={!translationChanged || !settings.translation.language.trim()}>設定を保存</button></div>
							</div>
						</fieldset>
					</form>
				</section></Presence>
				<Presence show={tab === "providers"} keepMounted><section className="settings-content" role="tabpanel" id={`${tabsId}-providers-panel`} aria-labelledby={`${tabsId}-providers-tab`}>
					<h3>プロバイダーの認証</h3>
					<p className="settings-description">利用するAIサービスを選び、アカウントまたはAPIキーを接続します。</p>
					{addingProvider ? <CustomProviderForm busy={busy} onCancel={() => setAddingProvider(false)} onAdd={(provider) => { void perform(async () => {
						const models = await command<ModelCatalog>("/api/providers", provider);
						setCatalog(models); setLlmProvider(provider.id); setProviderQuery(""); setAddingProvider(false);
					}, "プロバイダーを追加しました。", "プロバイダーを追加できませんでした。"); }} /> : <p><button type="button" disabled={busy || loginActive} onClick={() => setAddingProvider(true)}>＋ プロバイダーを追加</button></p>}
					<div className="settings-provider-layout"><div className="settings-section settings-provider-selector">
						{(() => {
							const configuredCount = catalog?.providers.filter((provider) => provider.configured).length ?? 0;
							return <p className="settings-provider-count" data-empty={configuredCount === 0 || undefined}>{configuredCount}件接続済み</p>;
						})()}
						<label>プロバイダーを検索<input type="search" value={providerQuery} disabled={busy || loginActive} placeholder="名前または ID で検索" onChange={(event) => setProviderQuery(event.target.value)} /></label>
						<div className="settings-provider-options" role="group" aria-label="プロバイダー">{matchingProviders.map((provider) => <button type="button" key={provider.id} disabled={busy || loginActive} aria-pressed={provider.id === llmProvider} onClick={() => { setLlmProvider(provider.id); setNotice(undefined); }}><span className="settings-provider-dot" data-configured={provider.configured} role="img" aria-label={provider.configured === true ? "接続済み" : provider.configured === false ? "未設定" : "状態不明"} /><span>{provider.name}</span>{provider.id === llmProvider && <Icon name="check" size="inline" />}</button>)}</div>
						{providerQuery.trim() && <p className="settings-inline-status" role="status">{matchingProviders.length ? `${matchingProviders.length} 件が一致しました。` : "一致するプロバイダーはありません。"}</p>}
						{catalog?.providers.length === 0 && <p className="settings-next-action">利用できるプロバイダーがありません。サーバーのモデル設定を確認してください。</p>}
					</div>
					<MotionSwap identity={llmProvider} animateHeight>{selectedProvider && <div className="settings-section settings-provider-section">
						<div className="settings-provider-header">
							<h4>{selectedProvider.name}</h4>
							<p className="credential-status" data-configured={selectedProvider.configured}>{selectedProvider.configured === true ? "認証設定あり" : selectedProvider.configured === false ? "認証未設定" : "認証状態は不明"}</p>
						</div>
						{!selectedProvider.oauth && !selectedProvider.apiKey && <p className="settings-next-action">auth.json / models.json または環境変数で認証を設定し、設定画面を開き直してください。</p>}
						{selectedProvider.oauth && tab === "providers" && (selectedProvider.configured === true ? <details className="settings-reconnect"><summary>アカウントを再接続</summary><OAuthLogin key={llmProvider} provider={llmProvider} label={selectedProvider.oauth.label} disabled={busy} onActiveChange={setLoginActive} onComplete={accountConnected} /></details> : <OAuthLogin key={llmProvider} provider={llmProvider} label={selectedProvider.oauth.label} disabled={busy} onActiveChange={setLoginActive} onComplete={accountConnected} />)}
						{selectedProvider.apiKey && (selectedProvider.configured === true ? <details className="settings-reconnect"><summary>API キーを変更{hasLlmKey ? " · 入力中（未反映）" : ""}</summary>{keyForm}</details> : <>
							{selectedProvider.oauth && <p className="auth-method-divider">または、API キーで接続</p>}
							{keyForm}
						</>)}
					</div>}</MotionSwap></div>
				</section></Presence>
				<Presence show={tab === "usage"}><section className="settings-content" role="tabpanel" id={`${tabsId}-usage-panel`} aria-labelledby={`${tabsId}-usage-tab`}>
					<AccountUsagePanel />
					{storageUsageEnabled && <StoragePanel />}
				</section></Presence>
				<Presence show={tab === "search"} keepMounted><section className="settings-content" role="tabpanel" id={`${tabsId}-search-panel`} aria-labelledby={`${tabsId}-search-tab`}>
					<h3>Web 検索</h3>
					<p className="settings-state">現在の既定: {SEARCH_PROVIDERS.find((provider) => provider.id === savedSettings?.search.defaultProvider)?.label} · {savedSettings?.search.defaultProvider === "rustxng" ? "APIキー不要" : settings.search.configured[savedSettings?.search.defaultProvider ?? "brave"] ? "キー設定済み" : "キー未設定"}</p>
					<form onSubmit={(event) => { event.preventDefault(); if (!searchChanged) return; const provider = settings.search.defaultProvider; void perform(async () => {
						const saved = await command<Settings["search"]>(`/api/plugin-config/${WEB_SEARCH_ID}`, { defaultProvider: provider, ...(provider === "rustxng" ? { rustxngUrl: settings.search.rustxngUrl } : {}) }, "PATCH");
						setSettings((current) => current && ({ ...current, search: saved }));
						setSavedSettings((current) => current && ({ ...current, search: saved }));
					}, "既定の検索サービスを保存しました。", "既定の検索サービスを保存できませんでした。"); }}>
						<fieldset disabled={busy} className="settings-section"><legend>既定の検索サービス</legend>
							<label>プロバイダー<Select value={settings.search.defaultProvider} onChange={(value) => { setSettings({ ...settings, search: { ...settings.search, defaultProvider: value as SearchProviderId } }); setNotice(undefined); }}>{SEARCH_PROVIDERS.map((provider) => <option key={provider.id} value={provider.id}>{provider.label}</option>)}</Select></label>
							{settings.search.defaultProvider === "rustxng" && <><label>RustXNGの接続先URL<input type="url" required maxLength={2048} value={settings.search.rustxngUrl} onChange={(event) => { setSettings({ ...settings, search: { ...settings.search, rustxngUrl: event.target.value } }); setNotice(undefined); }} /></label><p className="fine-print">RustXNGは別途インストールして起動してください。APIキーは不要です。</p><p className="settings-next-action">RustXNGは複数の検索サイトに並列アクセスします。利用状況によっては、RustXNGを動かすサーバーのIPアドレスが検索サイトから一時的または長期にブロックされる可能性があります。</p></>}
							<div className="settings-form-footer">
								<p className="settings-inline-status" role="status">{searchChanged ? "変更は未保存です。" : "変更なし"} {settings.search.defaultProvider === "rustxng" ? "APIキー不要" : settings.search.configured[settings.search.defaultProvider] ? "キー設定済み" : "検索するには下でキーを保存してください。"}</p>
								<div className="settings-actions"><button type="submit" disabled={!searchChanged}>既定の検索サービスを保存</button></div>
							</div>
						</fieldset>
					</form>
					<fieldset disabled={busy} className="settings-section"><legend>検索 API キー（サーバーに保存）</legend>
						{SEARCH_KEY_PROVIDERS.map(({ id: provider, label }) => <div className="credential-row" key={provider}>
							<label>{label} · {searchKeys[provider].trim() ? "新しいキーは未保存" : settings.search.configured[provider] ? "保存済み" : "キー未設定"}<input type="password" autoComplete="new-password" spellCheck={false} value={searchKeys[provider]} placeholder="新しい API キー" onChange={(event) => { setSearchKeys({ ...searchKeys, [provider]: event.target.value }); setNotice(undefined); }} /></label>
							<button type="button" disabled={!searchKeys[provider].trim()} onClick={() => { const key = searchKeys[provider]; void perform(async () => {
								await command(`/api/plugins/${WEB_SEARCH_ID}/credentials/${provider}`, { key }, "PUT");
								setSearchKeys((keys) => ({ ...keys, [provider]: "" }));
								setSettings((current) => current && ({ ...current, search: { ...current.search, configured: { ...current.search.configured, [provider]: true } } }));
							}, `${label} のキーをサーバーに保存しました。`, `${label} のキーを保存できませんでした。`); }}>キーを保存</button>
							<button type="button" disabled={!settings.search.configured[provider]} onClick={() => { void perform(async () => {
								await api(`/api/plugins/${WEB_SEARCH_ID}/credentials/${provider}`, { method: "DELETE" });
								setSettings((current) => current && ({ ...current, search: { ...current.search, configured: { ...current.search.configured, [provider]: false } } }));
							}, `${label} の保存済みキーを削除しました。`, `${label} の保存済みキーを削除できませんでした。`); }}>キーを削除</button>
						</div>)}
					</fieldset>
				</section></Presence>
				<Presence show={tab === "agents"} keepMounted><section className="settings-content" role="tabpanel" id={`${tabsId}-agents-panel`} aria-labelledby={`${tabsId}-agents-tab`}>
					{nativePiEnabled && <>
					<h3>Minimal モード（ネイティブプロバイダー）</h3>
					<form onSubmit={(event) => {
						event.preventDefault();
						if (busy || !minimalToolsChanged) return;
						const nextTools = normalizeMinimalTools(settings.minimalMode?.tools);
						void perform(async () => {
							const saved = await command<Settings["minimalMode"]>(`/api/plugin-config/${NATIVE_PI_RUNTIME_ID}`, { tools: nextTools }, "PATCH");
							setSettings((current) => current && ({ ...current, minimalMode: saved }));
							setSavedSettings((current) => current && ({ ...current, minimalMode: saved }));
						}, "Minimal モードの許可ツールを保存しました。", "Minimal モードの許可ツールを保存できませんでした。");
					}}>
						<fieldset disabled={busy} className="settings-section"><legend>Minimal モードで許可するツール</legend>
							<p>ホーム画面でネイティブプロバイダーを Minimal モードに切り替えたときに AI が呼び出せるツールを選びます。既定は <code>bash</code> のみです。</p>
							<div className="harness-mode-tool-list">
								{MINIMAL_TOOL_CATALOG.map((tool) => {
									const currentTools = normalizeMinimalTools(settings.minimalMode?.tools);
									const checked = currentTools.includes(tool.id);
									return (
										<label key={tool.id} className="harness-mode-tool-row">
											<input
												type="checkbox"
												checked={checked}
												onChange={() => {
													const next = checked
														? currentTools.filter((id) => id !== tool.id)
														: normalizeMinimalTools([...currentTools, tool.id]);
													setSettings((current) => current && ({ ...current, minimalMode: { tools: next } }));
													setNotice(undefined);
												}}
											/>
											<span className="harness-mode-tool-copy">
												<code>{tool.label}</code>
												<span>{tool.description}</span>
											</span>
										</label>
									);
								})}
							</div>
							<div className="settings-form-footer">
								<p className="settings-inline-status" role="status">{minimalToolsChanged ? "未保存 · " : ""}{normalizeMinimalTools(settings.minimalMode?.tools).length} 件選択中</p>
								<div className="settings-actions">
									<button type="button" disabled={sameMinimalTools(settings.minimalMode?.tools, DEFAULT_MINIMAL_TOOLS)} onClick={() => {
										setSettings((current) => current && ({ ...current, minimalMode: { tools: [...DEFAULT_MINIMAL_TOOLS] } }));
										setNotice(undefined);
									}}>既定に戻す (bash)</button>
									<button type="submit" disabled={!minimalToolsChanged}>許可ツールを保存</button>
								</div>
							</div>
						</fieldset>
					</form>
					</>}
					{teamToolsEnabled && <>
					<h3>サブエージェント</h3>
					<AgentModelSettings models={settings.agentModels ?? {}} catalog={catalog} busy={busy}
						changed={!sameAgentModels(settings.agentModels, savedSettings?.agentModels)}
						onChange={(agentModels) => setSettings((current) => current && ({ ...current, agentModels }))}
						onSave={() => { void perform(async () => {
							const saved = await command<{ agentModels?: AgentModels }>(`/api/plugin-config/${TEAM_TOOLS_ID}`, { agentModels: settings.agentModels ?? {} }, "PATCH");
							setSettings((current) => current && ({ ...current, agentModels: saved.agentModels }));
							setSavedSettings((current) => current && ({ ...current, agentModels: saved.agentModels }));
						}, "担当タスク別のモデルを保存しました。", "担当タスク別のモデルを保存できませんでした。"); }} />
					</>}
					{workspaceRouterEnabled && <>
					<h3>判断モデル · ワークスペース・会話の自動選択</h3>
					<form onSubmit={(event) => {
						event.preventDefault();
						if (busy || !jevChanged) return;
						void perform(async () => {
							const saved = await command<Settings["jev"]>(`/api/plugin-config/${WORKSPACE_ROUTER_ID}`, { model: selectedJev ?? null }, "PATCH");
							setSettings((current) => current && ({ ...current, jev: saved }));
							setSavedSettings((current) => current && ({ ...current, jev: saved }));
						}, "判断モデルの接続先を保存しました。", "判断モデルの接続先を保存できませんでした。");
					}}>
						<fieldset disabled={busy} className="settings-section"><legend>判断モデルの接続先</legend>
							<p>ホームで Ctrl / Cmd + Shift + Enter を押すと、作業内容からワークスペースと新規・既存の会話を選びます。曖昧な場合は入力欄の下に候補を表示します。既存の会話は履歴とモデル設定を引き継いで続行します。</p>
							<div className="settings-field-grid">
								<label>判断モデルのプロバイダー<Select value={selectedJev?.provider ?? ""} onChange={(value) => {
									const provider = value;
									const first = catalog?.classifiers?.find((model) => model.provider === provider);
									setSettings((current) => current && ({ ...current, jev: { configured: !!catalog?.providers.find((entry) => entry.id === provider)?.configured, ...(first ? { model: { provider, id: first.id } } : {}) } }));
									setNotice(undefined);
								}}><option value="">選択してください</option>{selectedJev && !jevProviders.some((provider) => provider.id === selectedJev.provider) && <option value={selectedJev.provider}>{selectedJev.provider}（利用不可）</option>}{jevProviders.map((provider) => <option key={provider.id} value={provider.id}>{provider.name} · {provider.configured ? "認証設定あり" : "未認証"}</option>)}</Select></label>
								<label>判断モデル<Select value={selectedJev?.id ?? ""} disabled={!jevModels.length} onChange={(value) => {
									if (!selectedJev) return;
									setSettings({ ...settings, jev: { ...settings.jev, configured: !!jevProvider?.configured, model: { provider: selectedJev.provider, id: value } } });
									setNotice(undefined);
								}}>{!selectedJev && <option value="">プロバイダーを選択してください</option>}{selectedJev && !jevModels.some((model) => model.id === selectedJev.id) && <option value={selectedJev.id}>{selectedJev.id}（利用不可）</option>}{jevModels.map((model) => <option key={model.id} value={model.id}>{model.name ?? model.id} · {model.id}</option>)}</Select></label>
							</div>
							<p className="fine-print">「プロバイダー」で設定した認証を共用します。</p>
							<p className="fine-print">本文・添付の名前と種類・登録フォルダーの概要・会話タイトルと直近の依頼・結果の抜粋を選択した判断モデルに送信します。添付ファイル本体は送信しません。</p>
							<div className="settings-form-footer">
								<p className="settings-inline-status" role="status">{jevChanged ? "未保存 · " : ""}{selectedJev ? jevProvider?.configured ? "認証設定あり" : "プロバイダーの認証が必要です。" : "モデル未選択"}</p>
								<div className="settings-actions">{selectedJev && <button type="button" onClick={() => { setLlmProvider(selectedJev.provider); setProviderQuery(""); setTab("providers"); }}>プロバイダーの認証設定</button>}<button type="submit" disabled={!jevChanged || !!selectedJev && !jevModels.some((model) => model.id === selectedJev.id)}>接続先を保存</button></div>
							</div>
						</fieldset>
					</form>
					</>}
					{jevComputerEnabled && <>
					<h3>判断モデルによる Computer Use</h3>
					<form onSubmit={(event) => {
						event.preventDefault();
						if (busy || !textModelChanged) return;
						void perform(async () => {
							const saved = await command<{ textModel?: Settings["translation"]["model"] }>(`/api/plugin-config/${JEV_COMPUTER_ID}`, { textModel: textModel ?? null }, "PATCH");
							const nextJevComputer = saved.textModel ? { textModel: saved.textModel } : undefined;
							setSettings((current) => current && ({ ...current, jevComputer: nextJevComputer }));
							setSavedSettings((current) => current && ({ ...current, jevComputer: nextJevComputer }));
						}, "文章生成モデルを保存しました。", "文章生成モデルを保存できませんでした。");
					}}>
						<fieldset disabled={busy} className="settings-section"><legend>入力する文章の生成</legend>
							<p>判断モデルが操作を選び、文章を作る必要があるときだけこのモデルを使います。指定された文字はそのまま入力します。</p>
							<p className="fine-print">Computer Useでは画面や操作候補を選択した判断モデルの接続先に送信します。</p>
							<label>文章生成モデル<Select value={textModel ? encodeModelKey(textModel.provider, textModel.id) : ""} onChange={(value) => {
								const parsed = parseModelKey(value);
								const selected = parsed
									? catalog?.models.find((model) => model.provider === parsed.provider && model.id === parsed.id)
									: undefined;
								setSettings((current) => current && ({ ...current, jevComputer: selected ? { textModel: { provider: selected.provider, id: selected.id } } : undefined }));
								setNotice(undefined);
							}}><option value="">選択してください</option>{textModel && !catalog?.models.some((model) => model.provider === textModel.provider && model.id === textModel.id) && <option value={encodeModelKey(textModel.provider, textModel.id)}>{textModel.provider} / {textModel.id}（利用不可）</option>}{nativeProviders.map((provider) => {
								const models = catalog?.models.filter((model) => model.provider === provider.id) ?? [];
								return models.length ? <optgroup key={provider.id} label={provider.name}>{models.map((model) => <option key={`${model.provider}/${model.id}`} value={encodeModelKey(model.provider, model.id)}>{model.name ?? model.id}</option>)}</optgroup> : null;
							})}</Select></label>
							<div className="settings-form-footer">
								<p className="settings-inline-status">{textModelChanged ? "未保存 · " : ""}{textModel ? catalog?.providers.find((provider) => provider.id === textModel.provider)?.configured ? "認証設定あり" : "プロバイダーの認証が必要です。" : "文章生成モデル未選択"}</p>
								<div className="settings-actions"><button type="submit" disabled={!textModelChanged}>文章生成モデルを保存</button></div>
							</div>
						</fieldset>
					</form>
					</>}
					{teamToolsEnabled && <>
					<h3>エージェントチーム</h3>
					<p className="settings-state">現在の設定: 同時実行 {savedSettings?.teams.maxConcurrentAgents} · 最大深さ {savedSettings?.teams.maxDepth}</p>
					<form onSubmit={(event) => { event.preventDefault(); if (!teamsChanged) return; const teams = { ...settings.teams }; void perform(async () => {
						await command(`/api/plugin-config/${TEAM_TOOLS_ID}`, teams, "PATCH");
						setSavedSettings((current) => current && ({ ...current, teams }));
					}, "エージェントチームの上限を保存しました。実行中のチームにも適用されます。", "エージェントチームの上限を保存できませんでした。"); }}>
						<fieldset disabled={busy} className="settings-section"><legend>実行の上限</legend>
							<div className="settings-field-grid">
								<label>チームごとの同時実行数<input type="number" min={1} max={32} step={1} required value={Number.isNaN(settings.teams.maxConcurrentAgents) ? "" : settings.teams.maxConcurrentAgents} onChange={(event) => { setSettings({ ...settings, teams: { ...settings.teams, maxConcurrentAgents: event.target.valueAsNumber } }); setNotice(undefined); }} /></label>
								<label>子エージェントの最大深さ<input type="number" min={1} max={8} step={1} required value={Number.isNaN(settings.teams.maxDepth) ? "" : settings.teams.maxDepth} onChange={(event) => { setSettings({ ...settings, teams: { ...settings.teams, maxDepth: event.target.valueAsNumber } }); setNotice(undefined); }} /></label>
							</div>
							<p className="fine-print">1–8。深さ 1 は直下の子まで、深さ 2 は孫まで。</p>
							<div className="settings-form-footer">
								<p className="settings-inline-status" role="status">{teamsChanged ? "変更は未保存です。" : "変更なし"}</p>
								<div className="settings-actions"><button type="submit" disabled={!teamsChanged || !Number.isInteger(settings.teams.maxConcurrentAgents) || settings.teams.maxConcurrentAgents < 1 || settings.teams.maxConcurrentAgents > 32 || !Number.isInteger(settings.teams.maxDepth) || settings.teams.maxDepth < 1 || settings.teams.maxDepth > 8}>エージェント設定を保存</button></div>
							</div>
						</fieldset>
					</form>
					</>}
				</section></Presence>
				<Presence show={tab === "environment"} keepMounted><section className="settings-content" role="tabpanel" id={`${tabsId}-environment-panel`} aria-labelledby={`${tabsId}-environment-tab`}>
					<h3>実行環境</h3>
					<p className="settings-description">ブラウザー操作およびデスクトップ操作ツールの準備状況を確認できます。</p>
					{browserToolsEnabled && <section className="settings-section">
						<div className="settings-env-header">
							<h4>Browser use · Playwright</h4>
							<p className="credential-status" data-configured={settings.browser?.ready}>{settings.browser?.ready ? "Chromium を利用できます。" : "Chromium の準備が必要です。"}</p>
						</div>
						{settings.browser?.error && <p className="error">{settings.browser.error}</p>}
						{!settings.browser?.ready && <><p>サーバーを起動する環境で、次のコマンドを実行してください。</p><p><code className="settings-cmd-block">npx playwright install --no-shell chromium</code></p><p className="fine-print">インストール後、この設定を開き直して状態を確認してください。</p></>}
					</section>}
					{computerToolsEnabled && <section className="settings-section">
						<div className="settings-env-header">
							<h4>Computer use · デスクトップ操作</h4>
							<p className="credential-status" data-configured={settings.computer?.ready}>{settings.computer?.ready ? "デスクトップを操作できます。" : "デスクトップ操作の準備が必要です。"}</p>
						</div>
						<p>画面取得・クリック・ドラッグ・スクロール・文字入力・キー操作に対応します。操作対象はサーバーを実行しているPCです。</p>
						{settings.computer?.error && <p className="error">{settings.computer.error}</p>}
						{!settings.computer?.ready && settings.computer?.setup.map((instruction) => <p key={instruction}><code className="settings-cmd-block">{instruction}</code></p>)}
						<p className="fine-print">macOSは画面収録・アクセシビリティの許可が必要です。LinuxはX11に対応し、Waylandには対応していません。準備後、設定を開き直してください。</p>
					</section>}
				</section></Presence>
			</>}
			{pluginSettingsTabs.map((entry) => (
				<Presence key={`${entry.pluginId}:${entry.id}`} show={tab === entry.id}>
					<section
						className="settings-content"
						role="tabpanel"
						id={`${tabsId}-${entry.id}-panel`}
						aria-labelledby={`${tabsId}-${entry.id}-tab`}
					>
						<PluginErrorBoundary pluginId={entry.pluginId} area={`settingsTab:${entry.id}`}>
							{entry.render({
								busy,
								onNotice: (message) => {
									setError(undefined);
									setNotice(message);
								},
								onError: (message) => {
									setNotice(undefined);
									setError(message);
								},
								onSaved,
							})}
						</PluginErrorBoundary>
					</section>
				</Presence>
			))}
			</div>
			</div>
			</div>
		</section>
	</div>;
}
