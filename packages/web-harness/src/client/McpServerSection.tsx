import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type {
	McpClientStatus,
	McpRemoteTokenResponse,
	McpServerStatusResponse,
	McpServerTestResult,
} from "../shared/mcp-server.ts";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import styles from "./McpServerSection.module.css";
import { Select } from "./Select.tsx";

type RemoteTokenScope = "read-only" | "approve-only" | "full";

export function McpServerSection({
	busy,
	onNotice,
	onError,
	onOpenRemoteSettings,
}: {
	busy: boolean;
	onNotice: (message: string) => void;
	onError: (message: string) => void;
	onOpenRemoteSettings?: () => void;
}) {
	const [status, setStatus] = useState<McpServerStatusResponse>();
	const [loading, setLoading] = useState(true);
	const [localBusy, setLocalBusy] = useState(false);
	const [busyClientId, setBusyClientId] = useState<string>();
	const [loadError, setLoadError] = useState<string>();
	const [testResult, setTestResult] = useState<McpServerTestResult>();
	const [testing, setTesting] = useState(false);
	const [copiedKey, setCopiedKey] = useState<string>();
	const copyTimerRef = useRef<number | undefined>(undefined);

	const [remoteName, setRemoteName] = useState("MCP リモート");
	const [remoteScope, setRemoteScope] = useState<RemoteTokenScope>("full");
	const [issuedRemote, setIssuedRemote] = useState<McpRemoteTokenResponse>();

	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
		};
	}, []);

	const loadStatus = useCallback(async (signal?: AbortSignal) => {
		setLoading(true);
		setLoadError(undefined);
		try {
			const res = await api<McpServerStatusResponse>("/api/mcp-server/status", { signal });
			if (signal?.aborted) return;
			setStatus(res);
		} catch (reason: unknown) {
			if (signal?.aborted) return;
			setLoadError(errorMessage(reason));
		} finally {
			if (!signal?.aborted) setLoading(false);
		}
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		void loadStatus(controller.signal);
		return () => controller.abort();
	}, [loadStatus]);

	const copyText = useCallback(
		(text: string, label: string, key: string) => {
			if (!navigator.clipboard?.writeText) {
				onError(`${label} のコピーに失敗しました。手動でコピーしてください。`);
				return;
			}
			void navigator.clipboard.writeText(text).then(
				() => {
					setCopiedKey(key);
					if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
					copyTimerRef.current = window.setTimeout(() => {
						setCopiedKey((current) => (current === key ? undefined : current));
					}, 1800);
					onNotice(`${label} をコピーしました。`);
				},
				(reason: unknown) => onError(`${label} のコピーに失敗しました: ${errorMessage(reason)}`),
			);
		},
		[onError, onNotice],
	);

	async function handleClientToggle(client: McpClientStatus) {
		setBusyClientId(client.id);
		try {
			const action = client.installed ? "uninstall" : "install";
			const res = await command<{ client: McpClientStatus; status: McpServerStatusResponse }>(
				`/api/mcp-server/clients/${encodeURIComponent(client.id)}/${action}`,
				{},
				"POST",
			);
			setStatus(res.status);
			onNotice(
				client.installed
					? `${client.label} から hCode MCP の登録を解除しました。`
					: `${client.label} に hCode MCP を接続しました。起動中の場合は再起動すると反映されます。`,
			);
		} catch (reason: unknown) {
			onError(`${client.label} の設定更新に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setBusyClientId(undefined);
		}
	}

	async function handleRunTest() {
		setTesting(true);
		try {
			const res = await command<McpServerTestResult>("/api/mcp-server/test", {}, "POST");
			setTestResult(res);
			if (res.ok) {
				onNotice(`MCP 接続テスト成功（${res.toolCount ?? 0} ツール・${res.latencyMs}ms）。`);
			} else {
				onError(`MCP 接続テストに失敗しました: ${res.error ?? "不明なエラー"}`);
			}
		} catch (reason: unknown) {
			const msg = errorMessage(reason);
			setTestResult({ ok: false, latencyMs: 0, error: msg });
			onError(`MCP 接続テストに失敗しました: ${msg}`);
		} finally {
			setTesting(false);
		}
	}

	async function handleToggleHttp(nextEnabled: boolean) {
		setLocalBusy(true);
		try {
			await command("/api/plugin-config/mcp-server", { httpEnabled: nextEnabled }, "PATCH");
			setStatus((current) => (current ? { ...current, httpEnabled: nextEnabled } : current));
			onNotice(`MCP HTTP エンドポイント（/api/mcp）を${nextEnabled ? "有効" : "無効"}にしました。`);
		} catch (reason: unknown) {
			onError(`HTTP 公開設定の更新に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleIssueRemoteToken(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const trimmed = remoteName.trim();
		if (!trimmed) {
			onError("トークン名を入力してください。");
			return;
		}
		setLocalBusy(true);
		try {
			const res = await command<McpRemoteTokenResponse>(
				"/api/mcp-server/remote-token",
				{ name: trimmed, scope: remoteScope },
				"POST",
			);
			setIssuedRemote(res);
			onNotice(`リモート MCP 用トークン "${res.record.name}" を発行しました。`);
		} catch (reason: unknown) {
			onError(`リモートトークンの発行に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	const disabled = busy || localBusy;
	const clients = status?.clients ?? [];
	const detectedClients = clients.filter((c) => c.detected || c.installed);
	const undetectedClients = clients.filter((c) => !c.detected && !c.installed);

	const renderClientRow = (client: McpClientStatus) => {
		const working = busyClientId === client.id;
		return (
			<div
				key={client.id}
				className={`${styles.clientRow} ${client.installed ? styles.clientRowConnected : ""}`}
			>
				<div className={styles.clientInfo}>
					<div className={styles.clientTitleRow}>
						<span className={styles.clientLabel}>{client.label}</span>
						{client.installed && (
							<span className={styles.connectedBadge}>
								<Icon name="check" size="inline" /> 接続済み
							</span>
						)}
					</div>
					<span className={styles.clientPath}>{client.configPath}</span>
				</div>
				<button
					type="button"
					className={client.installed ? undefined : "appearance-primary-btn"}
					disabled={disabled || working}
					onClick={() => void handleClientToggle(client)}
				>
					{working ? "処理中…" : client.installed ? "解除" : "接続する"}
				</button>
			</div>
		);
	};

	return (
		<section className={`settings-section ${styles.section}`} aria-label="hCode MCP サーバー公開">
			<div className={styles.headerRow}>
				<div className={styles.titleGroup}>
					<h4>他の AI から hCode を操作（MCP サーバー）</h4>
					{status && <span className={styles.statusPill}>稼働中 · {status.toolCount} ツール</span>}
				</div>
				<div className={styles.copyBar}>
					<button
						type="button"
						disabled={disabled || testing}
						onClick={() => void handleRunTest()}
					>
						<Icon name="check" size="inline" /> {testing ? "テスト中…" : "接続テスト"}
					</button>
				</div>
			</div>

			<p className={styles.lead}>
				外部の AI クライアントから 1 クリックで hCode へ接続できます。ローカル接続時は常駐デーモンを自動検出・自動起動します。
			</p>

			{loadError && (
				<p className={styles.errorBox} role="alert">
					MCP サーバー状態の取得に失敗しました: {loadError}
				</p>
			)}

			{testResult && (
				<p
					className={`${styles.testResult} ${testResult.ok ? styles.testResultOk : styles.testResultFail}`}
					role="status"
				>
					{testResult.ok
						? `接続 OK（プロトコル ${testResult.protocolVersion} · ${testResult.toolCount} ツール / ${testResult.resourceCount} リソース · ${testResult.latencyMs}ms）`
						: `接続テスト失敗: ${testResult.error ?? "不明なエラー"}`}
				</p>
			)}

			{loading && !status ? (
				<p className={styles.lead} role="status">
					AI クライアントを検出中…
				</p>
			) : (
				status && (
					<>
						{detectedClients.length > 0 && (
							<div className={styles.clientList} aria-label="検出された AI クライアント">
								{detectedClients.map(renderClientRow)}
							</div>
						)}

						<div className={styles.copyBar} aria-label="汎用コピー">
							<button
								type="button"
								disabled={disabled}
								onClick={() => copyText(status.genericStdioJson, "汎用 MCP 設定 JSON", "generic-json")}
							>
								<Icon name={copiedKey === "generic-json" ? "check" : "copy"} size="inline" />{" "}
								{copiedKey === "generic-json" ? "コピー済み" : "汎用設定 JSON をコピー"}
							</button>
							<button
								type="button"
								disabled={disabled}
								onClick={() => copyText(status.genericCliCommand, "MCP 起動コマンド", "generic-cli")}
							>
								<Icon name={copiedKey === "generic-cli" ? "check" : "copy"} size="inline" />{" "}
								{copiedKey === "generic-cli" ? "コピー済み" : "起動コマンドをコピー"}
							</button>
						</div>

						{undetectedClients.length > 0 && (
							<details className="settings-reconnect">
								<summary>その他の対応クライアント（未検出 {undetectedClients.length} 件）</summary>
								<div className={styles.clientList}>{undetectedClients.map(renderClientRow)}</div>
							</details>
						)}

						<details className="settings-reconnect">
							<summary>汎用設定 JSON を表示</summary>
							<pre className={styles.codePreview}>{status.genericStdioJson}</pre>
						</details>

						<details className="settings-reconnect">
							<summary>リモート接続（HTTP / Tailscale）・詳細設定</summary>
							<div className={styles.remoteBlock}>
								<div className={styles.remoteToggleRow}>
									<span>HTTP エンドポイント（<code>/api/mcp</code>）を公開する</span>
									<label className="settings-toggle">
										<span>{status.httpEnabled ? "有効" : "無効"}</span>
										<input
											type="checkbox"
											aria-label="MCP HTTP エンドポイントを有効化"
											checked={status.httpEnabled}
											disabled={disabled}
											onChange={(event) => void handleToggleHttp(event.currentTarget.checked)}
										/>
									</label>
								</div>

								<div className={styles.endpointList}>
									{status.httpEndpoints.local && (
										<span>
											ローカル: <code>{status.httpEndpoints.local}</code>
										</span>
									)}
									{status.httpEndpoints.tailscale.map((endpoint) => (
										<span key={endpoint}>
											Tailscale / LAN: <code>{endpoint}</code>
										</span>
									))}
								</div>

								<form className={styles.remoteForm} onSubmit={(event) => void handleIssueRemoteToken(event)}>
									<label className={styles.remoteField}>
										<span>トークン名</span>
										<input
											type="text"
											value={remoteName}
											maxLength={120}
											disabled={disabled}
											onChange={(event) => setRemoteName(event.currentTarget.value)}
										/>
									</label>
									<label className={styles.remoteField}>
										<span>権限スコープ</span>
										<Select
											aria-label="リモート MCP トークン権限"
											value={remoteScope}
											disabled={disabled}
											onChange={(value) => setRemoteScope(value as RemoteTokenScope)}
										>
											<option value="full">フルアクセス</option>
											<option value="read-only">読み取り専用</option>
											<option value="approve-only">承認のみ</option>
										</Select>
									</label>
									<button type="submit" disabled={disabled}>
										トークン発行＆設定生成
									</button>
								</form>

								{issuedRemote && (
									<div className={styles.snippetCard}>
										<div className={styles.snippetHeader}>
											<span>発行済み: {issuedRemote.record.name}</span>
											<button
												type="button"
												onClick={() => setIssuedRemote(undefined)}
											>
												閉じる
											</button>
										</div>
										<p className={styles.snippetWarning}>
											トークンはこの画面でのみ表示されます。必要な設定をコピーして貼り付けてください。
										</p>
										{issuedRemote.snippets.map((snippet) => (
											<div key={snippet.url} className={styles.remoteBlock}>
												<div className={styles.copyBar}>
													<span>{snippet.label}</span>
													<button
														type="button"
														onClick={() =>
															copyText(snippet.genericHttpJson, `${snippet.label} HTTP JSON`, `http-json:${snippet.url}`)
														}
													>
														<Icon name={copiedKey === `http-json:${snippet.url}` ? "check" : "copy"} size="inline" /> JSON コピー
													</button>
													<button
														type="button"
														onClick={() =>
															copyText(
																snippet.claudeCodeCommand,
																`${snippet.label} Claude Code コマンド`,
																`http-claude:${snippet.url}`,
															)
														}
													>
														<Icon name={copiedKey === `http-claude:${snippet.url}` ? "check" : "copy"} size="inline" /> Claude Code
													</button>
													<button
														type="button"
														onClick={() =>
															copyText(snippet.codexToml, `${snippet.label} Codex TOML`, `http-codex:${snippet.url}`)
														}
													>
														<Icon name={copiedKey === `http-codex:${snippet.url}` ? "check" : "copy"} size="inline" /> Codex TOML
													</button>
												</div>
												<pre className={styles.codePreview}>{snippet.genericHttpJson}</pre>
											</div>
										))}
									</div>
								)}

								{onOpenRemoteSettings && (
									<div>
										<button type="button" onClick={onOpenRemoteSettings}>
											リモート・端末設定で発行済みトークンを管理
										</button>
									</div>
								)}
							</div>
						</details>
					</>
				)
			)}
		</section>
	);
}
