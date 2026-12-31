import { useEffect, useMemo, useState } from "react";
import { formatRateLimitReset } from "../shared/account-usage.ts";
import {
	ACP_PRESETS,
	type AcpAgentConfig,
	type AcpInstallMethod,
	type AcpPreset,
	type AcpRemoteSessionSummary,
	type AcpStoreCatalog,
	type AcpStoreItem,
	acpProviderId,
	CODEX_APP_SERVER_PROVIDER,
	type CodexAuthLoginState,
	type CodexRemoteThreadSummary,
	type CodexSandboxMode,
	type ExternalAgentHealthSummary,
	type ExternalAgentsConfig,
	type ExternalApprovalMode,
	type ExternalCompatibilityInfo,
	type ExternalProbeResult,
	isPlaceholderExternalModelId,
} from "../shared/external-agents.ts";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import { Select } from "./Select.tsx";
import type { ModelCatalog, SessionSummary } from "./types.ts";
import "./ExternalAgentSettings.css";

type ExternalSubTab = "store" | "installed" | "codex";
type StoreFilter = "all" | "installed" | "available" | "updates";

interface AntigravityReleaseStatus {
	currentVersion?: string;
	latestVersion?: string;
	updateAvailable: boolean;
	error?: string;
}

interface AntigravityUsageWindow {
	id: string;
	kind: "session" | "weekly" | "other";
	label: string;
	usedPercent: number;
	resetsAt?: string;
}

type AntigravityUsageResponse =
	| { available: true; checkedAt: string; windows: AntigravityUsageWindow[]; accountEmail?: string }
	| { available: false; checkedAt: string; reason: string; message: string; accountEmail?: string };

interface AcpDraft {
	id: string;
	name: string;
	command: string;
	argsText: string;
	envText: string;
	defaultApprovalMode: ExternalApprovalMode;
	enabled: boolean;
}

function emptyAcpDraft(): AcpDraft {
	return {
		id: "",
		name: "",
		command: "",
		argsText: "",
		envText: "",
		defaultApprovalMode: "ask",
		enabled: true,
	};
}

function formatEnvText(env?: Record<string, string>): string {
	if (!env) return "";
	return Object.entries(env)
		.map(([k, v]) => `${k}=${v}`)
		.join("\n");
}

function parseEnvText(envText: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const rawLine of envText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		const value = line.slice(eq + 1);
		if (key) out[key] = value;
	}
	return out;
}

function splitArgs(argsText: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	for (;;) {
		const match = re.exec(argsText);
		if (!match) break;
		out.push(match[1] ?? match[2] ?? match[3] ?? "");
	}
	return out;
}

function formatArgs(args: readonly string[]): string {
	return args.map((item) => (/\s/.test(item) ? `"${item}"` : item)).join(" ");
}

const METHOD_LABELS: Record<AcpInstallMethod, string> = {
	binary: "Binary",
	npx: "npx",
	uvx: "uvx",
};

function formatApprovalLabel(mode: ExternalApprovalMode): string {
	if (mode === "read-only") return "読み取り専用";
	if (mode === "auto") return "自動許可";
	if (mode === "auto-edits") return "編集のみ自動";
	return "毎回確認";
}

function isAntigravityLike(id: string, name?: string): boolean {
	const haystack = `${id} ${name ?? ""}`.toLowerCase();
	return /\b(?:antigravity|agy)\b/.test(haystack) || haystack.includes("antigravity");
}

function CompatibilityBadge({ compatibility }: { compatibility?: ExternalCompatibilityInfo }) {
	if (!compatibility || compatibility.status === "supported") return null;
	const label =
		compatibility.status === "broken"
			? "既知の不具合あり"
			: compatibility.status === "unsupported"
				? "バージョン非対応"
				: "一部機能制限";
	const toneClass = compatibility.status === "graceful" ? "is-warn" : "is-error";
	return (
		<span className={`ext-chip ${toneClass}`} title={compatibility.advisory}>
			{label}
		</span>
	);
}

function AgentStoreIcon({ id, name, hasIcon }: { id: string; name: string; hasIcon: boolean }) {
	const [broken, setBroken] = useState(false);
	const initial = (name.trim()[0] ?? id[0] ?? "A").toUpperCase();
	if (!hasIcon || broken) {
		return (
			<span className="ext-store-icon is-fallback" aria-hidden="true">
				{initial}
			</span>
		);
	}
	return (
		<span className="ext-store-icon" aria-hidden="true">
			<img
				src={`/api/external-agents/acp/icon/${encodeURIComponent(id)}`}
				alt=""
				loading="lazy"
				onError={() => setBroken(true)}
			/>
		</span>
	);
}

export function ExternalAgentSettings({
	busy,
	workspaceId,
	onCatalogUpdated,
	onOpenSession,
	onNotice,
	onError,
}: {
	busy: boolean;
	workspaceId?: string;
	onCatalogUpdated: (catalog: ModelCatalog) => void;
	onOpenSession?: (sessionId: string, workspaceId?: string) => void;
	onNotice: (message: string) => void;
	onError: (message: string) => void;
}) {
	const [subTab, setSubTab] = useState<ExternalSubTab>("store");
	const [config, setConfig] = useState<ExternalAgentsConfig>();
	const [store, setStore] = useState<AcpStoreCatalog>();
	const [healthByProvider, setHealthByProvider] = useState<Record<string, ExternalAgentHealthSummary>>({});
	const [loading, setLoading] = useState(true);
	const [storeLoading, setStoreLoading] = useState(true);
	const [installingId, setInstallingId] = useState<string>();
	const [localBusy, setLocalBusy] = useState(false);

	const [storeQuery, setStoreQuery] = useState("");
	const [storeFilter, setStoreFilter] = useState<StoreFilter>("all");
	const [selectedMethods, setSelectedMethods] = useState<Record<string, AcpInstallMethod>>({});

	const [codexEnabled, setCodexEnabled] = useState(false);
	const [codexCommand, setCodexCommand] = useState("codex");
	const [codexArgsText, setCodexArgsText] = useState("");
	const [codexHome, setCodexHome] = useState("");
	const [codexEnvText, setCodexEnvText] = useState("");
	const [codexSandbox, setCodexSandbox] = useState<CodexSandboxMode>("workspace-write");
	const [codexApproval, setCodexApproval] = useState<ExternalApprovalMode>("ask");
	const [codexProbe, setCodexProbe] = useState<ExternalProbeResult>();
	const [codexAuthState, setCodexAuthState] = useState<CodexAuthLoginState>();
	const [showCodexApiKeyForm, setShowCodexApiKeyForm] = useState(false);
	const [codexApiKeyDraft, setCodexApiKeyDraft] = useState("");
	const [copiedUserCode, setCopiedUserCode] = useState(false);
	const [codexThreads, setCodexThreads] = useState<{ supported: boolean; threads: CodexRemoteThreadSummary[] }>();
	const [loadingCodexThreads, setLoadingCodexThreads] = useState(false);

	const [acpDraft, setAcpDraft] = useState<AcpDraft>(emptyAcpDraft);
	const [editingAcpId, setEditingAcpId] = useState<string>();
	const [acpProbes, setAcpProbes] = useState<Record<string, ExternalProbeResult>>({});
	const [acpRemoteSessions, setAcpRemoteSessions] = useState<
		Record<string, { supported: boolean; sessions: AcpRemoteSessionSummary[] }>
	>({});
	const [loadingAcpSessionsId, setLoadingAcpSessionsId] = useState<string>();
	const [agyRelease, setAgyRelease] = useState<AntigravityReleaseStatus>();
	const [agyUsage, setAgyUsage] = useState<AntigravityUsageResponse>();
	const [loadingAgyUsage, setLoadingAgyUsage] = useState(false);
	const [showCustomForm, setShowCustomForm] = useState(false);

	function applyConfig(next: ExternalAgentsConfig) {
		setConfig(next);
		setCodexEnabled(next.codex.enabled);
		setCodexCommand(next.codex.command);
		setCodexArgsText(formatArgs(next.codex.args));
		setCodexHome(next.codex.codexHome ?? "");
		setCodexEnvText(formatEnvText(next.codex.env));
		setCodexSandbox(next.codex.sandbox);
		setCodexApproval(next.codex.defaultApprovalMode);
	}

	function refreshHealth(signal?: AbortSignal) {
		void api<{ agents: ExternalAgentHealthSummary[] }>("/api/external-agents/health", { signal })
			.then((data) => {
				if (signal?.aborted) return;
				const next: Record<string, ExternalAgentHealthSummary> = {};
				for (const entry of data.agents) next[entry.providerId] = entry;
				setHealthByProvider(next);
			})
			.catch(() => undefined);
	}

	useEffect(() => {
		const controller = new AbortController();
		setLoading(true);
		setStoreLoading(true);

		api<ExternalAgentsConfig>("/api/external-agents", { signal: controller.signal })
			.then((data) => {
				if (!controller.signal.aborted) {
					applyConfig(data);
					const hasAgy = data.acp.some((agent) => isAntigravityLike(agent.id, agent.name));
					if (hasAgy) {
						void api<AntigravityReleaseStatus>("/api/external-agents/antigravity/release", {
							signal: controller.signal,
						})
							.then((rel) => {
								if (!controller.signal.aborted) setAgyRelease(rel);
							})
							.catch(() => undefined);
					}
				}
			})
			.catch((reason: unknown) => {
				if (!controller.signal.aborted) {
					onError(`外部エージェント設定を読み込めませんでした: ${errorMessage(reason)}`);
				}
			})
			.finally(() => {
				if (!controller.signal.aborted) setLoading(false);
			});

		api<AcpStoreCatalog>("/api/external-agents/acp/store", { signal: controller.signal })
			.then((catalog) => {
				if (!controller.signal.aborted) setStore(catalog);
			})
			.catch(() => {
				// Store fetch failures are non-fatal; users can refresh or use registered/custom tabs.
			})
			.finally(() => {
				if (!controller.signal.aborted) setStoreLoading(false);
			});

		refreshHealth(controller.signal);

		void api<(CodexAuthLoginState | { status: "idle" }) & { config?: ExternalAgentsConfig; catalog?: ModelCatalog }>(
			"/api/external-agents/codex/auth/status",
			{ signal: controller.signal },
		)
			.then((data) => {
				if (controller.signal.aborted || data.status === "idle") return;
				if (data.status === "pending_browser") {
					setCodexAuthState(data);
				}
			})
			.catch(() => undefined);

		return () => controller.abort();
	}, []);

	// Poll Codex OAuth login completion while browser authentication is pending.
	useEffect(() => {
		if (codexAuthState?.status !== "pending_browser" || !codexAuthState.loginId) return;
		const loginId = codexAuthState.loginId;
		let cancelled = false;
		const timer = window.setInterval(() => {
			void api<CodexAuthLoginState & { config?: ExternalAgentsConfig; catalog?: ModelCatalog }>(
				`/api/external-agents/codex/auth/status?loginId=${encodeURIComponent(loginId)}`,
			)
				.then((next) => {
					if (cancelled) return;
					setCodexAuthState(next);
					if (next.status === "authenticated") {
						if (next.config) applyConfig(next.config);
						if (next.catalog) onCatalogUpdated(next.catalog);
						refreshHealth();
						onNotice(
							next.accountEmail
								? `Codex にサインインしました (${next.accountEmail})。`
								: "Codex にサインインしました。",
						);
					} else if (next.status === "failed") {
						onError(next.error ?? "Codex のサインインに失敗しました。");
					}
				})
				.catch(() => undefined);
		}, 2_000);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [codexAuthState?.status, codexAuthState?.loginId]);

	const disabled = busy || localBusy || installingId !== undefined;

	const storeStats = useMemo(() => {
		const items = store?.agents ?? [];
		let installed = 0;
		let updates = 0;
		for (const item of items) {
			if (item.installed) installed++;
			if (item.updateAvailable) updates++;
		}
		return { total: items.length, installed, available: items.length - installed, updates };
	}, [store]);

	const filteredStoreAgents = useMemo(() => {
		const items = store?.agents ?? [];
		const q = storeQuery.trim().toLocaleLowerCase();
		return items
			.filter((item) => {
				if (storeFilter === "installed" && !item.installed) return false;
				if (storeFilter === "available" && item.installed) return false;
				if (storeFilter === "updates" && !item.updateAvailable) return false;
				if (!q) return true;
				const haystack = [item.id, item.name, item.description, ...(item.authors ?? [])]
					.join(" ")
					.toLocaleLowerCase();
				return haystack.includes(q);
			})
			.sort((a, b) => Number(b.installed) - Number(a.installed) || a.name.localeCompare(b.name));
	}, [store, storeQuery, storeFilter]);

	async function refreshStore() {
		if (disabled) return;
		setStoreLoading(true);
		try {
			const catalog = await api<AcpStoreCatalog>("/api/external-agents/acp/store?refresh=1");
			setStore(catalog);
			onNotice(`ACP レジストリを更新しました (${catalog.agents.length} 件)。`);
		} catch (reason) {
			onError(`ACP レジストリを更新できませんでした: ${errorMessage(reason)}`);
		} finally {
			setStoreLoading(false);
		}
	}

	async function installFromStore(item: AcpStoreItem) {
		if (disabled) return;
		const method = selectedMethods[item.id] ?? item.preferredMethod;
		setInstallingId(item.id);
		try {
			const res = await command<{
				config: ExternalAgentsConfig;
				catalog: ModelCatalog;
				store: AcpStoreCatalog;
				probe?: ExternalProbeResult;
			}>("/api/external-agents/acp/store/install", {
				agentId: item.id,
				...(method ? { method } : {}),
			});
			if (res.probe) setAcpProbes((prev) => ({ ...prev, [item.id]: res.probe! }));
			applyConfig(res.config);
			setStore(res.store);
			onCatalogUpdated(res.catalog);
			refreshHealth();
			const installedVersion = res.config.acp.find((a) => a.id === item.id)?.version ?? item.version;
			if (res.probe && !res.probe.ok) {
				onError(
					`${item.name} (${installedVersion}) をインストールしましたが、起動テストに失敗しました: ${res.probe.error ?? "不明なエラー"}`,
				);
			} else if (res.probe?.sessionWarning) {
				onError(
					`${item.name} (${installedVersion}) をインストールしましたが、セッション作成に問題があります: ${res.probe.sessionWarning}`,
				);
			} else {
				onNotice(`${item.name} (${installedVersion}) をインストールしました。`);
			}
		} catch (reason) {
			onError(`${item.name} をインストールできませんでした: ${errorMessage(reason)}`);
		} finally {
			setInstallingId(undefined);
		}
	}

	async function saveCodex(event: React.FormEvent) {
		event.preventDefault();
		if (disabled) return;
		setLocalBusy(true);
		try {
			const res = await command<{ config: ExternalAgentsConfig; catalog: ModelCatalog }>(
				"/api/external-agents/codex",
				{
					enabled: codexEnabled,
					command: codexCommand.trim(),
					args: splitArgs(codexArgsText),
					codexHome: codexHome.trim(),
					env: parseEnvText(codexEnvText),
					sandbox: codexSandbox,
					defaultApprovalMode: codexApproval,
				},
				"PATCH",
			);
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
			refreshHealth();
			onNotice(
				res.config.codex.enabled && res.config.codex.models.length > 0
					? `Codex App Server の設定を保存しました (${res.config.codex.models.length} モデル利用可能)。`
					: "Codex App Server の設定を保存しました。",
			);
		} catch (reason) {
			onError(`Codex App Server の設定を保存できませんでした: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function probeCodex() {
		if (disabled) return;
		setLocalBusy(true);
		try {
			const res = await command<{
				result: ExternalProbeResult;
				config: ExternalAgentsConfig;
				catalog: ModelCatalog;
			}>("/api/external-agents/probe", {
				runtime: "codex-app-server",
				command: codexCommand.trim() || "codex",
				args: splitArgs(codexArgsText),
				codexHome: codexHome.trim(),
				env: parseEnvText(codexEnvText),
				save: true,
			});
			setCodexProbe(res.result);
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
			refreshHealth();
			if (res.result.ok) {
				onNotice(`Codex App Server に接続できました (${res.result.models?.length ?? 0} モデル検出)。`);
			} else {
				onError(`Codex App Server への接続テストに失敗しました: ${res.result.error ?? "不明なエラー"}`);
			}
		} catch (reason) {
			onError(`接続テストに失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function startCodexLogin(method: "chatgpt" | "apiKey") {
		if (disabled) return;
		if (method === "apiKey" && !codexApiKeyDraft.trim()) {
			onError("API キーを入力してください。");
			return;
		}
		setLocalBusy(true);
		try {
			const res = await command<
				CodexAuthLoginState & { config?: ExternalAgentsConfig; catalog?: ModelCatalog }
			>("/api/external-agents/codex/auth/login", {
				method,
				...(method === "apiKey" ? { apiKey: codexApiKeyDraft.trim() } : {}),
			});
			setCodexAuthState(res);
			if (res.config) applyConfig(res.config);
			if (res.catalog) onCatalogUpdated(res.catalog);
			if (res.status === "authenticated") {
				setCodexApiKeyDraft("");
				setShowCodexApiKeyForm(false);
				refreshHealth();
				onNotice(res.accountEmail ? `Codex にサインインしました (${res.accountEmail})。` : "Codex にサインインしました。");
			} else if (res.status === "pending_browser") {
				onNotice("ブラウザで Codex の認証を完了してください。");
			} else {
				onError(res.error ?? "Codex のサインインに失敗しました。");
			}
		} catch (reason) {
			onError(`Codex サインインを開始できませんでした: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function cancelCodexLogin() {
		try {
			await command("/api/external-agents/codex/auth/cancel", {
				...(codexAuthState?.loginId ? { loginId: codexAuthState.loginId } : {}),
			});
		} catch {
			// Best-effort cancel.
		}
		setCodexAuthState(undefined);
	}

	async function logoutCodex() {
		if (disabled) return;
		setLocalBusy(true);
		try {
			const res = await command<{
				ok: boolean;
				error?: string;
				config?: ExternalAgentsConfig;
				catalog?: ModelCatalog;
			}>("/api/external-agents/codex/auth/logout", {});
			setCodexAuthState(undefined);
			if (res.config) applyConfig(res.config);
			if (res.catalog) onCatalogUpdated(res.catalog);
			refreshHealth();
			if (res.ok) {
				onNotice("Codex からサインアウトしました。");
			} else {
				onError(res.error ?? "Codex からのサインアウトに失敗しました。");
			}
		} catch (reason) {
			onError(`サインアウトに失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function loadCodexThreads() {
		if (loadingCodexThreads) return;
		setLoadingCodexThreads(true);
		try {
			const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
			const data = await api<{ supported: boolean; threads: CodexRemoteThreadSummary[] }>(
				`/api/external-agents/codex/threads${query}`,
			);
			setCodexThreads(data);
			if (!data.supported) {
				onNotice("現在の Codex App Server は thread/list に対応していません。");
			}
		} catch (reason) {
			onError(`Codex スレッド一覧を取得できませんでした: ${errorMessage(reason)}`);
		} finally {
			setLoadingCodexThreads(false);
		}
	}

	async function attachExternalSession(provider: string, externalThreadId: string, title?: string, modelId?: string) {
		if (!workspaceId) {
			onError("ワークスペースを開いてからセッションを再開してください。");
			return;
		}
		setLocalBusy(true);
		try {
			const res = await command<{ session: SessionSummary }>("/api/external-agents/attach-session", {
				workspaceId,
				provider,
				externalThreadId,
				...(title ? { title } : {}),
				...(modelId ? { modelId } : {}),
			});
			onNotice("外部セッションを hCode に接続しました。");
			onOpenSession?.(res.session.sessionId, res.session.workspaceId);
		} catch (reason) {
			onError(`外部セッションを接続できませんでした: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function loadAcpSessions(agentId: string) {
		if (loadingAcpSessionsId) return;
		setLoadingAcpSessionsId(agentId);
		try {
			const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
			const data = await api<{ supported: boolean; sessions: AcpRemoteSessionSummary[] }>(
				`/api/external-agents/acp/${encodeURIComponent(agentId)}/sessions${query}`,
			);
			setAcpRemoteSessions((prev) => ({ ...prev, [agentId]: data }));
			if (!data.supported) {
				onNotice("この ACP エージェントは session/list に対応していません。");
			}
		} catch (reason) {
			onError(`リモートセッション一覧を取得できませんでした: ${errorMessage(reason)}`);
		} finally {
			setLoadingAcpSessionsId(undefined);
		}
	}

	async function loadAntigravityUsage() {
		if (loadingAgyUsage) return;
		setLoadingAgyUsage(true);
		try {
			const data = await api<AntigravityUsageResponse>("/api/external-agents/antigravity/usage");
			setAgyUsage(data);
		} catch (reason) {
			onError(`Antigravity の利用上限を取得できませんでした: ${errorMessage(reason)}`);
		} finally {
			setLoadingAgyUsage(false);
		}
	}

	function applyAcpPreset(preset: AcpPreset) {
		setAcpDraft({
			id: preset.id,
			name: preset.name,
			command: preset.command,
			argsText: formatArgs(preset.args),
			envText: "",
			defaultApprovalMode: "ask",
			enabled: true,
		});
		setEditingAcpId(undefined);
		setShowCustomForm(true);
	}

	async function submitCustomAcp(event: React.FormEvent) {
		event.preventDefault();
		if (disabled) return;
		setLocalBusy(true);
		try {
			const savedId = acpDraft.id.trim();
			const res = await command<{
				config: ExternalAgentsConfig;
				catalog: ModelCatalog;
				probe?: ExternalProbeResult;
			}>(
				"/api/external-agents/acp",
				{
					id: savedId,
					name: acpDraft.name.trim(),
					enabled: acpDraft.enabled,
					command: acpDraft.command.trim(),
					args: splitArgs(acpDraft.argsText),
					env: parseEnvText(acpDraft.envText),
					defaultApprovalMode: acpDraft.defaultApprovalMode,
				},
				"POST",
			);
			if (res.probe) setAcpProbes((prev) => ({ ...prev, [savedId]: res.probe! }));
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
			refreshHealth();
			setAcpDraft(emptyAcpDraft());
			setEditingAcpId(undefined);
			setShowCustomForm(false);
			if (res.probe && !res.probe.ok) {
				onError(`ACP エージェントを保存しましたが、接続テストに失敗しました: ${res.probe.error ?? "不明なエラー"}`);
			} else if (res.probe?.sessionWarning) {
				onError(`ACP エージェントを保存しましたが、セッション作成に問題があります: ${res.probe.sessionWarning}`);
			} else {
				onNotice("ACP エージェントを保存しました。");
			}
			const updatedStore = await api<AcpStoreCatalog>("/api/external-agents/acp/store").catch(() => undefined);
			if (updatedStore) setStore(updatedStore);
		} catch (reason) {
			onError(`ACP エージェントを保存できませんでした: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function toggleAcpEnabled(agent: AcpAgentConfig, enabled: boolean) {
		if (disabled) return;
		setLocalBusy(true);
		try {
			const res = await command<{ config: ExternalAgentsConfig; catalog: ModelCatalog }>(
				"/api/external-agents/acp",
				{
					id: agent.id,
					name: agent.name,
					enabled,
					command: agent.command,
					args: agent.args,
					defaultApprovalMode: agent.defaultApprovalMode,
				},
				"POST",
			);
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
			refreshHealth();
			const updatedStore = await api<AcpStoreCatalog>("/api/external-agents/acp/store").catch(() => undefined);
			if (updatedStore) setStore(updatedStore);
		} catch (reason) {
			onError(`ACP エージェントの状態を更新できませんでした: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function deleteAcp(id: string) {
		if (disabled) return;
		setLocalBusy(true);
		try {
			const res = await api<{ config: ExternalAgentsConfig; catalog: ModelCatalog }>(
				`/api/external-agents/acp/${encodeURIComponent(id)}`,
				{ method: "DELETE" },
			);
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
			refreshHealth();
			onNotice("ACP エージェントを削除しました。");
			const updatedStore = await api<AcpStoreCatalog>("/api/external-agents/acp/store").catch(() => undefined);
			if (updatedStore) setStore(updatedStore);
		} catch (reason) {
			onError(`削除できませんでした: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function probeAcp(agent: AcpAgentConfig) {
		if (disabled) return;
		setLocalBusy(true);
		try {
			const res = await command<{
				result: ExternalProbeResult;
				config: ExternalAgentsConfig;
				catalog: ModelCatalog;
			}>("/api/external-agents/probe", {
				runtime: "acp",
				id: agent.id,
				command: agent.command,
				args: agent.args,
				...(agent.env ? { env: agent.env } : {}),
				save: true,
			});
			setAcpProbes((prev) => ({ ...prev, [agent.id]: res.result }));
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
			refreshHealth();
			if (res.result.ok) {
				const modelCount = (res.result.models ?? []).filter((entry) => !isPlaceholderExternalModelId(entry.id)).length;
				const cmdCount = res.result.commands?.length ?? 0;
				const modeCount = res.result.modes?.length ?? 0;
				const details = [
					...(modelCount > 0 ? [`モデル ${modelCount} 件`] : []),
					...(modeCount > 0 ? [`モード ${modeCount} 件`] : []),
					...(cmdCount > 0 ? [`コマンド ${cmdCount} 件`] : []),
					...(res.result.authRequired ? ["認証が必要"] : []),
				];
				onNotice(`${agent.name} に接続できました${details.length > 0 ? `（${details.join(" / ")}）` : ""}。`);
			} else {
				onError(`${agent.name} の接続テストに失敗しました: ${res.result.error ?? "不明なエラー"}`);
			}
		} catch (reason) {
			onError(`接続テストに失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function authenticateAcp(agent: AcpAgentConfig, methodId: string) {
		if (disabled) return;
		setLocalBusy(true);
		try {
			const res = await command<{
				result: ExternalProbeResult;
				config: ExternalAgentsConfig;
				catalog: ModelCatalog;
			}>(`/api/external-agents/acp/${encodeURIComponent(agent.id)}/authenticate`, { methodId });
			setAcpProbes((prev) => ({ ...prev, [agent.id]: res.result }));
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
			refreshHealth();
			if (res.result.authUrl) {
				onNotice(`${agent.name} の認証リンクを開いてサインインを完了してください。`);
			} else if (res.result.ok && !res.result.authRequired) {
				onNotice(`${agent.name} の認証を完了しました。`);
			} else {
				onError(
					`${agent.name} の認証を完了できませんでした: ${res.result.sessionWarning ?? res.result.error ?? "認証が必要です"}`,
				);
			}
		} catch (reason) {
			onError(`認証に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	if (loading && !config) {
		return <p role="status">外部エージェント設定を読み込み中…</p>;
	}

	const codexHealth = healthByProvider[CODEX_APP_SERVER_PROVIDER];
	const codexCompatibility = codexProbe?.compatibility ?? config?.codex.compatibility;
	const codexAccountEmail = codexAuthState?.accountEmail ?? codexProbe?.accountEmail ?? config?.codex.accountEmail;

	return (
		<div className="ext-settings-stack">
			<div className="ext-subtabs" role="tablist" aria-label="外部エージェントのカテゴリ">
				<button
					type="button"
					role="tab"
					aria-selected={subTab === "store"}
					className="ext-subtab"
					onClick={() => setSubTab("store")}
				>
					<span>ACP ストア</span>
					{store && <span className="ext-subtab-count">{store.agents.length}</span>}
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={subTab === "installed"}
					className="ext-subtab"
					onClick={() => setSubTab("installed")}
				>
					<span>インストール済み</span>
					<span className="ext-subtab-count">{config?.acp.length ?? 0}</span>
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={subTab === "codex"}
					className="ext-subtab"
					onClick={() => setSubTab("codex")}
				>
					<span>Codex App Server</span>
					{codexEnabled && <span className="ext-subtab-dot" aria-hidden="true" />}
				</button>
			</div>

			{subTab === "store" && (
				<div className="ext-store-panel" role="tabpanel" aria-label="ACP エージェント ストア">
					<div className="ext-store-header">
						<div>
							<h3>ACP エージェント ストア</h3>
							<p className="settings-description">
								公式 Agent Client Protocol Registry から対応エージェントをワンクリックで追加・管理できます。
							</p>
						</div>
						<button
							type="button"
							className="ext-refresh-btn"
							disabled={disabled || storeLoading}
							onClick={() => void refreshStore()}
						>
							<Icon name="refresh" size="inline" />
							<span>{storeLoading ? "取得中…" : "レジストリを更新"}</span>
						</button>
					</div>

					<div className="ext-store-toolbar">
						<label className="ext-store-search">
							<Icon name="search" size="inline" />
							<span className="sr-only">ACP エージェントを検索</span>
							<input
								type="search"
								value={storeQuery}
								placeholder="エージェント名・説明・開発元で検索…"
								onChange={(event) => setStoreQuery(event.currentTarget.value)}
							/>
							{storeQuery && (
								<button
									type="button"
									className="ext-store-search-clear"
									aria-label="検索をクリア"
									onClick={() => setStoreQuery("")}
								>
									×
								</button>
							)}
						</label>
						<div className="ext-store-filters" role="group" aria-label="表示フィルタ">
							<button type="button" aria-pressed={storeFilter === "all"} onClick={() => setStoreFilter("all")}>
								すべて ({storeStats.total})
							</button>
							<button
								type="button"
								aria-pressed={storeFilter === "installed"}
								onClick={() => setStoreFilter("installed")}
							>
								導入済み ({storeStats.installed})
							</button>
							<button
								type="button"
								aria-pressed={storeFilter === "available"}
								onClick={() => setStoreFilter("available")}
							>
								未導入 ({storeStats.available})
							</button>
							{storeStats.updates > 0 && (
								<button
									type="button"
									aria-pressed={storeFilter === "updates"}
									onClick={() => setStoreFilter("updates")}
								>
									更新あり ({storeStats.updates})
								</button>
							)}
						</div>
					</div>

					{store?.error && (
						<p className="ext-probe-banner is-error" role="status">
							{store.error}
						</p>
					)}

					{storeLoading && !store ? (
						<p role="status">ACP レジストリを読み込み中…</p>
					) : filteredStoreAgents.length === 0 ? (
						<div className="settings-section ext-empty">
							条件に一致する ACP エージェントが見つかりませんでした。
						</div>
					) : (
						<div className="ext-store-grid">
							{filteredStoreAgents.map((item) => {
								const registered = config?.acp.find((entry) => entry.id === item.id);
								const activeProbe = acpProbes[item.id];
								const isInstallingThis = installingId === item.id;
								const chosenMethod = selectedMethods[item.id] ?? item.preferredMethod;
								return (
									<article
										key={item.id}
										className={`settings-section ext-store-card${item.installed ? " is-installed" : ""}`}
									>
										<div className="ext-store-card-head">
											<AgentStoreIcon id={item.id} name={item.name} hasIcon={item.hasIcon} />
											<div className="ext-store-card-titles">
												<div className="ext-store-title-line">
													<strong>{item.name}</strong>
													<span className="ext-chip">v{item.version}</span>
													{item.license && <span className="ext-chip">{item.license}</span>}
												</div>
												{item.authors && item.authors.length > 0 && (
													<div className="ext-store-author">{item.authors[0]}</div>
												)}
											</div>
										</div>

										{item.description && <p className="ext-store-desc">{item.description}</p>}

										<div className="ext-store-links">
											{item.supportedMethods.map((method) => (
												<span key={method} className="ext-chip">
													{METHOD_LABELS[method]}
												</span>
											))}
											{item.installed && (
												<span className="ext-chip is-ok">
													導入済み{item.installedVersion ? ` v${item.installedVersion}` : ""}
												</span>
											)}
											{(item.website || item.repository) && (
												<a
													className="ext-store-ext-link"
													href={item.website ?? item.repository}
													target="_blank"
													rel="noreferrer"
												>
													詳細 <Icon name="arrowUpRight" size="inline" />
												</a>
											)}
										</div>

										{activeProbe && (
											<p className={`ext-probe-banner ${activeProbe.ok ? "is-ok" : "is-error"}`} role="status">
												{activeProbe.ok
													? `接続OK${activeProbe.version ? ` v${activeProbe.version}` : ""}`
													: `接続失敗: ${activeProbe.error}`}
											</p>
										)}

										<div className="ext-store-card-footer">
											{item.installed && registered ? (
												<div className="ext-store-installed-actions">
													<label className="ext-acp-toggle">
														<input
															type="checkbox"
															checked={registered.enabled}
															disabled={disabled}
															onChange={(event) => void toggleAcpEnabled(registered, event.currentTarget.checked)}
														/>
														<span>有効</span>
													</label>
													<div className="ext-store-btn-group">
														{item.updateAvailable && (
															<button
																type="button"
																className="ext-install-btn"
																disabled={disabled}
																onClick={() => void installFromStore(item)}
															>
																{isInstallingThis ? "更新中…" : `v${item.version} へ更新`}
															</button>
														)}
														<button type="button" disabled={disabled} onClick={() => void probeAcp(registered)}>
															テスト
														</button>
														<button type="button" disabled={disabled} onClick={() => void deleteAcp(registered.id)}>
															削除
														</button>
													</div>
												</div>
											) : (
												<div className="ext-store-install-row">
													{item.supportedMethods.length > 1 && (
														<Select
															aria-label={`${item.name} の導入方式`}
															value={chosenMethod ?? ""}
															onChange={(val) =>
																setSelectedMethods((prev) => ({
																	...prev,
																	[item.id]: val as AcpInstallMethod,
																}))
															}
														>
															{item.supportedMethods.map((method) => (
																<option key={method} value={method}>
																	{METHOD_LABELS[method]}
																</option>
															))}
														</Select>
													)}
													<button
														type="button"
														className="ext-install-btn"
														disabled={disabled || item.supportedMethods.length === 0}
														onClick={() => void installFromStore(item)}
													>
														{isInstallingThis
															? "インストール中…"
															: item.supportedMethods.length === 0
																? "この OS 非対応"
																: "インストール"}
													</button>
												</div>
											)}
										</div>
									</article>
								);
							})}
						</div>
					)}
				</div>
			)}

			{subTab === "installed" && (
				<div className="ext-installed-panel" role="tabpanel" aria-label="インストール済み・カスタム ACP エージェント">
					<div className="ext-section-head">
						<div>
							<h3>インストール済み ACP エージェント</h3>
							<p className="settings-description">
								ストアから追加したエージェントのカスタマイズや、未掲載のカスタム CLI エージェントを手動登録できます。
							</p>
						</div>
						<button
							type="button"
							disabled={disabled}
							onClick={() => {
								setAcpDraft(emptyAcpDraft());
								setEditingAcpId(undefined);
								setShowCustomForm((value) => !value);
							}}
						>
							<Icon name="plus" size="inline" />
							<span>{showCustomForm ? "フォームを閉じる" : "カスタム ACP を追加"}</span>
						</button>
					</div>

					{showCustomForm && (
						<form className="settings-section" onSubmit={submitCustomAcp}>
							<fieldset disabled={disabled} className="ext-fieldset">
								{!editingAcpId && (
									<div className="ext-presets-bar">
										<span className="ext-presets-label">プリセットから入力:</span>
										<div className="ext-presets-list">
											{ACP_PRESETS.map((preset) => (
												<button
													key={preset.id}
													type="button"
													className="ext-preset-btn"
													title={preset.description}
													onClick={() => applyAcpPreset(preset)}
												>
													{preset.name}
												</button>
											))}
										</div>
									</div>
								)}

								<div className="settings-field-grid">
									<label>
										識別子 (ID){editingAcpId ? "（変更不可）" : ""}
										<input
											required
											pattern="[a-z0-9][a-z0-9-]*"
											value={acpDraft.id}
											readOnly={editingAcpId !== undefined}
											disabled={editingAcpId !== undefined}
											placeholder="例: custom-acp"
											onChange={(event) => setAcpDraft({ ...acpDraft, id: event.currentTarget.value })}
										/>
									</label>
									<label>
										表示名
										<input
											required
											value={acpDraft.name}
											placeholder="例: My Local Agent"
											onChange={(event) => setAcpDraft({ ...acpDraft, name: event.currentTarget.value })}
										/>
									</label>
								</div>

								<div className="settings-field-grid">
									<label>
										起動コマンド
										<input
											required
											value={acpDraft.command}
											placeholder="例: my-agent"
											onChange={(event) => setAcpDraft({ ...acpDraft, command: event.currentTarget.value })}
										/>
									</label>
									<label>
										引数（スペース区切り）
										<input
											value={acpDraft.argsText}
											placeholder="例: --acp"
											onChange={(event) => setAcpDraft({ ...acpDraft, argsText: event.currentTarget.value })}
										/>
									</label>
								</div>

								<label>
									既定の承認モード
									<Select
										value={acpDraft.defaultApprovalMode}
										onChange={(value) =>
											setAcpDraft({ ...acpDraft, defaultApprovalMode: value as ExternalApprovalMode })
										}
									>
										<option value="read-only">読み取り専用（変更・コマンドを拒否）</option>
										<option value="ask">実行前にチャットで確認</option>
										<option value="auto-edits">編集のみ自動許可（コマンドは確認）</option>
										<option value="auto">自動承認（確認なし）</option>
									</Select>
								</label>

								<label>
									環境変数（1行につき KEY=VALUE）
									<textarea
										rows={3}
										value={acpDraft.envText}
										placeholder="例: API_KEY=..."
										onChange={(event) => setAcpDraft({ ...acpDraft, envText: event.currentTarget.value })}
									/>
								</label>

								<div className="settings-form-footer">
									<div className="settings-actions">
										<button
											type="button"
											onClick={() => {
												setEditingAcpId(undefined);
												setShowCustomForm(false);
											}}
										>
											キャンセル
										</button>
										<button type="submit">保存</button>
									</div>
								</div>
							</fieldset>
						</form>
					)}

					{config && config.acp.length === 0 ? (
						<div className="settings-section ext-empty">
							登録された ACP エージェントはまだありません。「ACP ストア」からインストールするか、「カスタム ACP を追加」から登録してください。
						</div>
					) : (
						<div className="ext-acp-list">
							{config?.acp.map((agent) => {
								const probe = acpProbes[agent.id];
								const discoveredModels = (probe?.models ?? agent.models ?? []).filter(
									(entry) => !isPlaceholderExternalModelId(entry.id),
								);
								const discoveredModes = probe?.modes ?? agent.modes ?? [];
								const discoveredCommands = probe?.commands ?? agent.commands ?? [];
								const authMethods = probe?.authMethods ?? agent.authMethods ?? [];
								const authRequired = probe?.authRequired ?? agent.authRequired ?? false;
								const compatibility = probe?.compatibility ?? agent.compatibility;
								const isAgy = isAntigravityLike(agent.id, agent.name);
								const remote = acpRemoteSessions[agent.id];
								return (
									<div key={agent.id} className="settings-section ext-acp-card">
										<div className="ext-acp-card-top">
											<div className="ext-acp-card-identity">
												<AgentStoreIcon id={agent.id} name={agent.name} hasIcon={Boolean(agent.icon)} />
												<div>
													<div className="ext-store-title-line">
														<strong>{agent.name}</strong>
														{agent.version && <span className="ext-chip">v{agent.version}</span>}
														{agent.installMethod && (
															<span className="ext-chip">{agent.installMethod}</span>
														)}
														<CompatibilityBadge compatibility={compatibility} />
														{isAgy && agyRelease?.updateAvailable && agyRelease.latestVersion && (
															<span className="ext-chip is-warn">
																v{agyRelease.latestVersion} 更新あり
															</span>
														)}
													</div>
													<div className="ext-acp-cmd">
														<code>{[agent.command, ...agent.args].join(" ")}</code>
													</div>
												</div>
											</div>
											<div className="ext-acp-controls">
												<label className="ext-acp-toggle">
													<input
														type="checkbox"
														checked={agent.enabled}
														disabled={disabled}
														onChange={(event) => void toggleAcpEnabled(agent, event.currentTarget.checked)}
													/>
													<span>有効</span>
												</label>
												<button type="button" disabled={disabled} onClick={() => void probeAcp(agent)}>
													接続テスト
												</button>
												<button
													type="button"
													disabled={disabled || loadingAcpSessionsId === agent.id}
													onClick={() => void loadAcpSessions(agent.id)}
												>
													{loadingAcpSessionsId === agent.id ? "取得中…" : "リモートセッション"}
												</button>
												{isAgy && (
													<button
														type="button"
														disabled={disabled || loadingAgyUsage}
														onClick={() => void loadAntigravityUsage()}
													>
														{loadingAgyUsage ? "取得中…" : "利用上限"}
													</button>
												)}
												<button
													type="button"
													disabled={disabled}
													onClick={() => {
														setAcpDraft({
															id: agent.id,
															name: agent.name,
															command: agent.command,
															argsText: formatArgs(agent.args),
															envText: formatEnvText(agent.env),
															defaultApprovalMode: agent.defaultApprovalMode,
															enabled: agent.enabled,
														});
														setEditingAcpId(agent.id);
														setShowCustomForm(true);
													}}
												>
													編集
												</button>
												<button type="button" disabled={disabled} onClick={() => void deleteAcp(agent.id)}>
													削除
												</button>
											</div>
										</div>
										<div className="ext-acp-meta">
											<span className="ext-chip">ID: {agent.id}</span>
											<span className="ext-chip">承認: {formatApprovalLabel(agent.defaultApprovalMode)}</span>
											{discoveredModels.length > 0 && (
												<span className="ext-chip">モデル: {discoveredModels.length}件</span>
											)}
											{discoveredModes.length > 0 && (
												<span className="ext-chip">モード: {discoveredModes.length}件</span>
											)}
											{discoveredCommands.length > 0 && (
												<span className="ext-chip">コマンド: {discoveredCommands.length}件</span>
											)}
											{authRequired && <span className="ext-chip is-error">認証が必要</span>}
											{probe && (
												<span className={`ext-chip ${probe.ok ? "is-ok" : "is-error"}`}>
													{probe.ok
														? `接続OK${probe.version ? ` v${probe.version}` : ""}${probe.capabilities?.length ? ` (${probe.capabilities.join(", ")})` : ""}`
														: `接続失敗: ${probe.error}`}
												</span>
											)}
										</div>
										{compatibility && compatibility.status !== "supported" && compatibility.advisory && (
											<div
												className={`ext-probe-banner ${compatibility.status === "graceful" ? "is-warn" : "is-error"}`}
												role="status"
											>
												{compatibility.advisory}
											</div>
										)}
										{(authRequired || probe?.sessionWarning) && (
											<div className="ext-probe-banner is-error" role="status">
												{probe?.sessionWarning ?? "この ACP エージェントを使用するには認証が必要です。"}
											</div>
										)}
										{probe?.authUrl && (
											<div className="ext-probe-banner is-ok" role="status">
												<span>認証ページを開いて完了してください: </span>
												<a href={probe.authUrl} target="_blank" rel="noopener noreferrer">
													{probe.authUrl}
												</a>
											</div>
										)}
										{authMethods.length > 0 && (
											<div className="ext-acp-controls">
												{authMethods.map((method) => (
													<button
														key={method.id}
														type="button"
														disabled={disabled}
														title={method.description}
														onClick={() => void authenticateAcp(agent, method.id)}
													>
														認証: {method.name}
													</button>
												))}
											</div>
										)}
										{isAgy && agyUsage && (
											<div className="ext-usage-box">
												{agyUsage.available ? (
													<>
														<div className="ext-usage-head">
															<strong>Antigravity 利用上限</strong>
															{agyUsage.accountEmail && <span>{agyUsage.accountEmail}</span>}
														</div>
														<div className="ext-usage-grid">
															{agyUsage.windows.map((win) => (
																<div key={win.id} className="ext-usage-row">
																	<div className="ext-usage-row-meta">
																		<span>{win.label}</span>
																		<strong>{win.usedPercent}%</strong>
																	</div>
																	<progress max={100} value={Math.max(0, Math.min(100, win.usedPercent))} />
																	{win.resetsAt && (
																		<small>
																			{formatRateLimitReset(Date.parse(win.resetsAt)) ?? win.resetsAt}
																		</small>
																	)}
																</div>
															))}
														</div>
													</>
												) : (
													<p className="ext-probe-banner is-error">{agyUsage.message}</p>
												)}
											</div>
										)}
										{remote && (
											<div className="ext-remote-sessions">
												<div className="ext-remote-sessions-head">
													<strong>リモートセッション ({remote.sessions.length}件)</strong>
												</div>
												{!remote.supported ? (
													<p className="settings-inline-status">このエージェントはセッション一覧取得に対応していません。</p>
												) : remote.sessions.length === 0 ? (
													<p className="settings-inline-status">再開可能なリモートセッションが見つかりませんでした。</p>
												) : (
													<ul className="ext-remote-list">
														{remote.sessions.slice(0, 10).map((entry) => (
															<li key={entry.sessionId} className="ext-remote-item">
																<div className="ext-remote-copy">
																	<strong>{entry.title || entry.sessionId}</strong>
																	<small>
																		{entry.cwd ? `${entry.cwd} · ` : ""}
																		{entry.updatedAt ?? entry.sessionId}
																	</small>
																</div>
																<button
																	type="button"
																	disabled={disabled || !workspaceId}
																	onClick={() =>
																		void attachExternalSession(
																			acpProviderId(agent.id),
																			entry.sessionId,
																			entry.title,
																		)
																	}
																>
																	再開
																</button>
															</li>
														))}
													</ul>
												)}
											</div>
										)}
									</div>
								);
							})}
						</div>
					)}
				</div>
			)}

			{subTab === "codex" && (
				<div className="ext-installed-panel" role="tabpanel" aria-label="Codex App Server">
					<div>
						<h3>Codex App Server</h3>
						<p className="settings-description">
							ローカルの Codex CLI (`codex app-server`) を接続し、モデル選択欄から直接呼び出します。
						</p>
					</div>

					<section className="settings-section ext-auth-card" aria-label="Codex アカウント認証">
						<div className="ext-acp-card-top">
							<div>
								<div className="ext-store-title-line">
									<strong>アカウント認証</strong>
									{codexAccountEmail ? (
										<span className="ext-chip is-ok">{codexAccountEmail}</span>
									) : (
										<span className="ext-chip">未サインイン / 未確認</span>
									)}
									<CompatibilityBadge compatibility={codexCompatibility} />
								</div>
								<p className="settings-description">
									ChatGPT アカウントまたは OpenAI API キーでローカル Codex CLI にサインインできます。
								</p>
							</div>
							<div className="ext-acp-controls">
								<button type="button" disabled={disabled} onClick={() => void startCodexLogin("chatgpt")}>
									ChatGPT でサインイン
								</button>
								<button
									type="button"
									disabled={disabled}
									onClick={() => setShowCodexApiKeyForm((prev) => !prev)}
								>
									API キーを使用
								</button>
								{codexAccountEmail && (
									<button type="button" disabled={disabled} onClick={() => void logoutCodex()}>
										サインアウト
									</button>
								)}
							</div>
						</div>

						{showCodexApiKeyForm && (
							<div className="ext-apikey-row">
								<input
									type="password"
									value={codexApiKeyDraft}
									placeholder="sk-..."
									disabled={disabled}
									onChange={(event) => setCodexApiKeyDraft(event.currentTarget.value)}
								/>
								<button
									type="button"
									className="ext-install-btn"
									disabled={disabled || !codexApiKeyDraft.trim()}
									onClick={() => void startCodexLogin("apiKey")}
								>
									ログイン
								</button>
							</div>
						)}

						{codexAuthState?.status === "pending_browser" && (
							<div className="ext-probe-banner is-ok" role="status">
								<div className="ext-oauth-pending">
									<div>
										<strong>ブラウザで認証を完了してください（完了を自動検出中…）</strong>
										{codexAuthState.authUrl && (
											<div className="ext-oauth-link-row">
												<a href={codexAuthState.authUrl} target="_blank" rel="noopener noreferrer">
													認証ページを開く <Icon name="arrowUpRight" size="inline" />
												</a>
											</div>
										)}
										{codexAuthState.userCode && (
											<div className="ext-oauth-code-row">
												<span>確認コード: </span>
												<code>{codexAuthState.userCode}</code>
												<button
													type="button"
													onClick={() => {
														if (!codexAuthState.userCode) return;
														void navigator.clipboard?.writeText(codexAuthState.userCode).then(() => {
															setCopiedUserCode(true);
															window.setTimeout(() => setCopiedUserCode(false), 1600);
														});
													}}
												>
													{copiedUserCode ? "コピー済み" : "コピー"}
												</button>
											</div>
										)}
									</div>
									<button type="button" onClick={() => void cancelCodexLogin()}>
										キャンセル
									</button>
								</div>
							</div>
						)}

						{codexCompatibility && codexCompatibility.status !== "supported" && codexCompatibility.advisory && (
							<p
								className={`ext-probe-banner ${codexCompatibility.status === "graceful" ? "is-warn" : "is-error"}`}
								role="status"
							>
								{codexCompatibility.advisory}
							</p>
						)}

						{codexHealth?.usageWindows && codexHealth.usageWindows.length > 0 && (
							<div className="ext-usage-box">
								<div className="ext-usage-head">
									<strong>Codex 利用上限</strong>
									{codexHealth.rateLimitReached && <span className="ext-chip is-error">上限到達</span>}
								</div>
								<div className="ext-usage-grid">
									{codexHealth.usageWindows.map((win) => (
										<div key={win.id} className="ext-usage-row">
											<div className="ext-usage-row-meta">
												<span>{win.label}</span>
												<strong>{win.usedPercent}%</strong>
											</div>
											<progress max={100} value={Math.max(0, Math.min(100, win.usedPercent))} />
											{win.resetsAt && (
												<small>{formatRateLimitReset(Date.parse(win.resetsAt)) ?? win.resetsAt}</small>
											)}
										</div>
									))}
								</div>
							</div>
						)}
					</section>

					<form className="settings-section" onSubmit={saveCodex}>
						<fieldset disabled={disabled} className="ext-fieldset">
							<label className="settings-toggle appearance-toggle-row">
								<span className="appearance-toggle-copy">
									<strong>Codex App Server を有効化</strong>
									<span>モデル選択メニューに Codex App Server のモデルを表示します。</span>
								</span>
								<input
									type="checkbox"
									checked={codexEnabled}
									onChange={(event) => setCodexEnabled(event.currentTarget.checked)}
								/>
							</label>

							<div className="settings-field-grid">
								<label>
									実行コマンド
									<input
										required
										value={codexCommand}
										placeholder="codex"
										onChange={(event) => setCodexCommand(event.currentTarget.value)}
									/>
								</label>
								<label>
									追加引数
									<input
										value={codexArgsText}
										placeholder="例: -c model_reasoning_effort=high"
										onChange={(event) => setCodexArgsText(event.currentTarget.value)}
									/>
								</label>
							</div>

							<div className="settings-field-grid">
								<label>
									サンドボックス権限
									<Select value={codexSandbox} onChange={(value) => setCodexSandbox(value as CodexSandboxMode)}>
										<option value="workspace-write">workspace-write（ワークスペース書込可）</option>
										<option value="read-only">read-only（読み取り専用）</option>
										<option value="danger-full-access">danger-full-access（制限なし）</option>
									</Select>
								</label>
								<label>
									既定の承認モード
									<Select
										value={codexApproval}
										onChange={(value) => setCodexApproval(value as ExternalApprovalMode)}
									>
										<option value="read-only">読み取り専用（変更・コマンドを拒否）</option>
										<option value="ask">実行前にチャットで確認</option>
										<option value="auto-edits">編集のみ自動許可（コマンドは確認）</option>
										<option value="auto">自動承認（確認なし）</option>
									</Select>
								</label>
							</div>

							<label>
								CODEX_HOME 上書き（任意・複数アカウント切り替え用）
								<input
									value={codexHome}
									placeholder="空欄時は既定の ~/.codex を使用"
									onChange={(event) => setCodexHome(event.currentTarget.value)}
								/>
							</label>

							<label>
								環境変数（1行につき KEY=VALUE）
								<textarea
									rows={2}
									value={codexEnvText}
									placeholder="例: OPENAI_BASE_URL=..."
									onChange={(event) => setCodexEnvText(event.currentTarget.value)}
								/>
							</label>

							{(codexAccountEmail || (config?.codex.skills?.length ?? 0) > 0 || config?.codex.version) && (
								<div className="ext-acp-meta">
									{config?.codex.version && <span className="ext-chip">{config.codex.version}</span>}
									{codexAccountEmail && <span className="ext-chip is-ok">アカウント: {codexAccountEmail}</span>}
									{(config?.codex.skills?.length ?? 0) > 0 && (
										<span className="ext-chip">スキル: {config?.codex.skills?.length}件</span>
									)}
								</div>
							)}

							{config?.codex.models && config.codex.models.length > 0 ? (
								<div className="ext-model-chips" aria-label="利用可能な Codex モデル">
									{config.codex.models.map((entry) => (
										<span key={entry.id} className="ext-chip">
											{entry.name ?? entry.id}
											{entry.isDefault ? " (デフォルト)" : ""}
										</span>
									))}
								</div>
							) : (
								codexEnabled && (
									<p className="settings-inline-status">
										モデル一覧はまだ取得されていません。「保存」または「接続テスト・モデル取得」でローカル Codex CLI から取得します。
									</p>
								)
							)}

							{codexProbe && (
								<p className={`ext-probe-banner ${codexProbe.ok ? "is-ok" : "is-error"}`} role="status">
									{codexProbe.ok
										? `接続成功${codexProbe.version ? ` (${codexProbe.version})` : ""} · ${codexProbe.models?.length ?? 0} モデル利用可能`
										: `接続失敗: ${codexProbe.error}`}
								</p>
							)}

							<div className="settings-form-footer">
								<div className="settings-actions">
									<button
										type="button"
										disabled={disabled || loadingCodexThreads}
										onClick={() => void loadCodexThreads()}
									>
										{loadingCodexThreads ? "取得中…" : "既存スレッドを取得"}
									</button>
									<button type="button" onClick={() => void probeCodex()}>
										接続テスト・モデル取得
									</button>
									<button type="submit">保存</button>
								</div>
							</div>
						</fieldset>
					</form>

					{codexThreads && (
						<section className="settings-section ext-remote-sessions" aria-label="既存の Codex スレッド">
							<div className="ext-remote-sessions-head">
								<strong>既存の Codex スレッド ({codexThreads.threads.length}件)</strong>
							</div>
							{!codexThreads.supported ? (
								<p className="settings-inline-status">
									現在の Codex App Server は thread/list に対応していません。
								</p>
							) : codexThreads.threads.length === 0 ? (
								<p className="settings-inline-status">再開可能な Codex スレッドが見つかりませんでした。</p>
							) : (
								<ul className="ext-remote-list">
									{codexThreads.threads.slice(0, 12).map((thread) => (
										<li key={thread.threadId} className="ext-remote-item">
											<div className="ext-remote-copy">
												<strong>{thread.title || thread.threadId}</strong>
												<small>
													{thread.model ? `${thread.model} · ` : ""}
													{thread.cwd ? `${thread.cwd} · ` : ""}
													{thread.updatedAt ?? thread.threadId}
												</small>
											</div>
											<button
												type="button"
												disabled={disabled || !workspaceId}
												onClick={() =>
													void attachExternalSession(
														CODEX_APP_SERVER_PROVIDER,
														thread.threadId,
														thread.title,
														thread.model,
													)
												}
											>
												hCode で再開
											</button>
										</li>
									))}
								</ul>
							)}
						</section>
					)}
				</div>
			)}
		</div>
	);
}
