import { useEffect, useMemo, useState } from "react";
import {
	type AcpAgentConfig,
	type AcpInstallMethod,
	type AcpStoreCatalog,
	type AcpStoreItem,
	type CodexSandboxMode,
	type ExternalAgentsConfig,
	type ExternalApprovalMode,
	type ExternalProbeResult,
	isPlaceholderExternalModelId,
} from "../shared/external-agents.ts";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import { Select } from "./Select.tsx";
import type { ModelCatalog } from "./types.ts";
import "./ExternalAgentSettings.css";

type ExternalSubTab = "store" | "installed" | "codex";
type StoreFilter = "all" | "installed" | "available" | "updates";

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
	if (mode === "auto") return "自動許可";
	if (mode === "auto-edits") return "編集のみ自動";
	return "毎回確認";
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
	onCatalogUpdated,
	onNotice,
	onError,
}: {
	busy: boolean;
	onCatalogUpdated: (catalog: ModelCatalog) => void;
	onNotice: (message: string) => void;
	onError: (message: string) => void;
}) {
	const [subTab, setSubTab] = useState<ExternalSubTab>("store");
	const [config, setConfig] = useState<ExternalAgentsConfig>();
	const [store, setStore] = useState<AcpStoreCatalog>();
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
	const [codexSandbox, setCodexSandbox] = useState<CodexSandboxMode>("workspace-write");
	const [codexApproval, setCodexApproval] = useState<ExternalApprovalMode>("ask");
	const [codexProbe, setCodexProbe] = useState<ExternalProbeResult>();

	const [acpDraft, setAcpDraft] = useState<AcpDraft>(emptyAcpDraft);
	const [editingAcpId, setEditingAcpId] = useState<string>();
	const [acpProbes, setAcpProbes] = useState<Record<string, ExternalProbeResult>>({});
	const [showCustomForm, setShowCustomForm] = useState(false);

	function applyConfig(next: ExternalAgentsConfig) {
		setConfig(next);
		setCodexEnabled(next.codex.enabled);
		setCodexCommand(next.codex.command);
		setCodexArgsText(formatArgs(next.codex.args));
		setCodexSandbox(next.codex.sandbox);
		setCodexApproval(next.codex.defaultApprovalMode);
	}

	useEffect(() => {
		const controller = new AbortController();
		setLoading(true);
		setStoreLoading(true);

		api<ExternalAgentsConfig>("/api/external-agents", { signal: controller.signal })
			.then((data) => {
				if (!controller.signal.aborted) applyConfig(data);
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

		return () => controller.abort();
	}, []);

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
					sandbox: codexSandbox,
					defaultApprovalMode: codexApproval,
				},
				"PATCH",
			);
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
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
				save: true,
			});
			setCodexProbe(res.result);
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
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
			if (res.result.ok && !res.result.authRequired) {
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
						<button type="button" className="ext-refresh-btn" disabled={disabled || storeLoading} onClick={() => void refreshStore()}>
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
							<button type="button" aria-pressed={storeFilter === "installed"} onClick={() => setStoreFilter("installed")}>
								導入済み ({storeStats.installed})
							</button>
							<button type="button" aria-pressed={storeFilter === "available"} onClick={() => setStoreFilter("available")}>
								未導入 ({storeStats.available})
							</button>
							{storeStats.updates > 0 && (
								<button type="button" aria-pressed={storeFilter === "updates"} onClick={() => setStoreFilter("updates")}>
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
									<article key={item.id} className={`settings-section ext-store-card${item.installed ? " is-installed" : ""}`}>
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
										{(authRequired || probe?.sessionWarning) && (
											<div className="ext-probe-banner is-error" role="status">
												{probe?.sessionWarning ?? "この ACP エージェントを使用するには認証が必要です。"}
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
									</div>
								);
							})}
						</div>
					)}
				</div>
			)}

			{subTab === "codex" && (
				<div role="tabpanel" aria-label="Codex App Server">
					<h3>Codex App Server</h3>
					<p className="settings-description">
						ローカルの Codex CLI (`codex app-server`) を接続し、モデル選択欄から直接呼び出します。
					</p>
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
										<option value="ask">実行前にチャットで確認</option>
										<option value="auto-edits">編集のみ自動許可（コマンドは確認）</option>
										<option value="auto">自動承認（確認なし）</option>
									</Select>
								</label>
							</div>

							{(config?.codex.accountEmail || codexProbe?.accountEmail || (config?.codex.skills?.length ?? 0) > 0) && (
								<div className="ext-acp-meta">
									{(codexProbe?.accountEmail ?? config?.codex.accountEmail) && (
										<span className="ext-chip is-ok">
											アカウント: {codexProbe?.accountEmail ?? config?.codex.accountEmail}
										</span>
									)}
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
									<button type="button" onClick={() => void probeCodex()}>
										接続テスト・モデル取得
									</button>
									<button type="submit">保存</button>
								</div>
							</div>
						</fieldset>
					</form>
				</div>
			)}
		</div>
	);
}
