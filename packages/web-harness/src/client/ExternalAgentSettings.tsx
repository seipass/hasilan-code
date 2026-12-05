import { useEffect, useState } from "react";
import {
	ACP_PRESETS,
	type AcpAgentConfig,
	type CodexSandboxMode,
	type ExternalAgentsConfig,
	type ExternalApprovalMode,
	type ExternalProbeResult,
} from "../shared/external-agents.ts";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import { Select } from "./Select.tsx";
import type { ModelCatalog } from "./types.ts";
import "./ExternalAgentSettings.css";

interface AcpDraft {
	id: string;
	name: string;
	command: string;
	argsText: string;
	defaultApprovalMode: ExternalApprovalMode;
	enabled: boolean;
}

function emptyAcpDraft(): AcpDraft {
	return {
		id: "",
		name: "",
		command: "",
		argsText: "",
		defaultApprovalMode: "ask",
		enabled: true,
	};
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
	const [config, setConfig] = useState<ExternalAgentsConfig>();
	const [loading, setLoading] = useState(true);
	const [localBusy, setLocalBusy] = useState(false);

	const [codexEnabled, setCodexEnabled] = useState(false);
	const [codexCommand, setCodexCommand] = useState("codex");
	const [codexArgsText, setCodexArgsText] = useState("");
	const [codexSandbox, setCodexSandbox] = useState<CodexSandboxMode>("workspace-write");
	const [codexApproval, setCodexApproval] = useState<ExternalApprovalMode>("ask");
	const [codexProbe, setCodexProbe] = useState<ExternalProbeResult>();

	const [acpDraft, setAcpDraft] = useState<AcpDraft>(emptyAcpDraft);
	const [acpProbes, setAcpProbes] = useState<Record<string, ExternalProbeResult>>({});
	const [showAcpForm, setShowAcpForm] = useState(false);

	useEffect(() => {
		const controller = new AbortController();
		setLoading(true);
		api<ExternalAgentsConfig>("/api/external-agents", { signal: controller.signal })
			.then((data) => {
				if (controller.signal.aborted) return;
				applyConfig(data);
			})
			.catch((reason: unknown) => {
				if (!controller.signal.aborted) {
					onError(`外部エージェント設定を読み込めませんでした: ${errorMessage(reason)}`);
				}
			})
			.finally(() => {
				if (!controller.signal.aborted) setLoading(false);
			});
		return () => controller.abort();
	}, []);

	function applyConfig(next: ExternalAgentsConfig) {
		setConfig(next);
		setCodexEnabled(next.codex.enabled);
		setCodexCommand(next.codex.command);
		setCodexArgsText(formatArgs(next.codex.args));
		setCodexSandbox(next.codex.sandbox);
		setCodexApproval(next.codex.defaultApprovalMode);
	}

	const disabled = busy || localBusy;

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
			onNotice("Codex App Server の設定を保存しました。");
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

	async function submitAcp(event: React.FormEvent) {
		event.preventDefault();
		if (disabled) return;
		setLocalBusy(true);
		try {
			const res = await command<{ config: ExternalAgentsConfig; catalog: ModelCatalog }>(
				"/api/external-agents/acp",
				{
					id: acpDraft.id.trim(),
					name: acpDraft.name.trim(),
					enabled: acpDraft.enabled,
					command: acpDraft.command.trim(),
					args: splitArgs(acpDraft.argsText),
					defaultApprovalMode: acpDraft.defaultApprovalMode,
				},
				"POST",
			);
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
			setAcpDraft(emptyAcpDraft());
			setShowAcpForm(false);
			onNotice("ACP エージェントを保存しました。");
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
					...(agent.env ? { env: agent.env } : {}),
					defaultApprovalMode: agent.defaultApprovalMode,
					models: agent.models,
				},
				"POST",
			);
			applyConfig(res.config);
			onCatalogUpdated(res.catalog);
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
				onNotice(`${agent.name} に接続できました。`);
			} else {
				onError(`${agent.name} の接続テストに失敗しました: ${res.result.error ?? "不明なエラー"}`);
			}
		} catch (reason) {
			onError(`接続テストに失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	if (loading && !config) {
		return <p role="status">外部エージェント設定を読み込み中…</p>;
	}

	return (
		<div className="ext-settings-stack">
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
								<option value="auto">自動承認（確認なし）</option>
							</Select>
						</label>
					</div>

					{config?.codex.models && config.codex.models.length > 0 && (
						<div className="ext-model-chips" aria-label="利用可能な Codex モデル">
							{config.codex.models.map((entry) => (
								<span key={entry.id} className="ext-chip">
									{entry.name ?? entry.id}
								</span>
							))}
						</div>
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

			<div className="ext-section-head">
				<div>
					<h3>ACP (Agent Client Protocol) エージェント</h3>
					<p className="settings-description">
						Claude Code や Gemini CLI などの ACP 対応 CLI エージェントを stdio 経由で接続します。
					</p>
				</div>
				<button
					type="button"
					disabled={disabled}
					onClick={() => {
						setAcpDraft(emptyAcpDraft());
						setShowAcpForm((value) => !value);
					}}
				>
					<Icon name="plus" size="inline" />
					<span>{showAcpForm ? "フォームを閉じる" : "ACP エージェントを追加"}</span>
				</button>
			</div>

			{showAcpForm && (
				<form className="settings-section" onSubmit={submitAcp}>
					<fieldset disabled={disabled} className="ext-fieldset">
						<div className="ext-preset-row">
							<span className="ext-preset-label">テンプレート:</span>
							{ACP_PRESETS.map((preset) => (
								<button
									key={preset.id}
									type="button"
									className="ext-preset-btn"
									onClick={() =>
										setAcpDraft({
											id: preset.id,
											name: preset.name,
											command: preset.command,
											argsText: formatArgs(preset.args),
											defaultApprovalMode: "ask",
											enabled: true,
										})
									}
								>
									{preset.name}
								</button>
							))}
						</div>

						<div className="settings-field-grid">
							<label>
								識別子 (ID)
								<input
									required
									pattern="[a-z0-9][a-z0-9-]*"
									value={acpDraft.id}
									placeholder="例: claude-code"
									onChange={(event) => setAcpDraft({ ...acpDraft, id: event.currentTarget.value })}
								/>
							</label>
							<label>
								表示名
								<input
									required
									value={acpDraft.name}
									placeholder="例: Claude Code (ACP)"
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
									placeholder="例: gemini / npx"
									onChange={(event) => setAcpDraft({ ...acpDraft, command: event.currentTarget.value })}
								/>
							</label>
							<label>
								引数（スペース区切り）
								<input
									value={acpDraft.argsText}
									placeholder="例: --experimental-acp"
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
								<option value="auto">自動承認（確認なし）</option>
							</Select>
						</label>

						<div className="settings-form-footer">
							<div className="settings-actions">
								<button type="button" onClick={() => setShowAcpForm(false)}>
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
					登録された ACP エージェントはまだありません。「ACP エージェントを追加」から登録できます。
				</div>
			) : (
				<div className="ext-acp-list">
					{config?.acp.map((agent) => {
						const probe = acpProbes[agent.id];
						return (
							<div key={agent.id} className="settings-section ext-acp-card">
								<div className="ext-acp-card-top">
									<div>
										<strong>{agent.name}</strong>
										<div className="ext-acp-cmd">
											<code>{[agent.command, ...agent.args].join(" ")}</code>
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
										<button
											type="button"
											disabled={disabled}
											onClick={() => void probeAcp(agent)}
										>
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
													defaultApprovalMode: agent.defaultApprovalMode,
													enabled: agent.enabled,
												});
												setShowAcpForm(true);
											}}
										>
											編集
										</button>
										<button
											type="button"
											disabled={disabled}
											onClick={() => void deleteAcp(agent.id)}
										>
											削除
										</button>
									</div>
								</div>
								<div className="ext-acp-meta">
									<span className="ext-chip">ID: {agent.id}</span>
									<span className="ext-chip">
										承認: {agent.defaultApprovalMode === "auto" ? "自動許可" : "毎回確認"}
									</span>
									{probe && (
										<span className={`ext-chip ${probe.ok ? "is-ok" : "is-error"}`}>
											{probe.ok
												? `接続OK${probe.version ? ` v${probe.version}` : ""}${probe.capabilities?.length ? ` (${probe.capabilities.join(", ")})` : ""}`
												: `接続失敗: ${probe.error}`}
										</span>
									)}
								</div>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}
