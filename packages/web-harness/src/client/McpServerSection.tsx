import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type {
	McpClientStatus,
	McpOAuthClientSummary,
	McpOAuthCreateClientResponse,
	McpOAuthPendingSummary,
	McpRemoteTokenResponse,
	McpServerStatusResponse,
	McpServerTestResult,
	McpTailscaleAction,
} from "../shared/mcp-server.ts";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import styles from "./McpServerSection.module.css";
import { Select } from "./Select.tsx";

type RemoteTokenScope = "read-only" | "approve-only" | "full";
type TailscaleHttpsPort = 443 | 8443 | 10000;
type OAuthPreset = "chatgpt" | "gemini" | "custom";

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
	const [tailscaleBusy, setTailscaleBusy] = useState(false);
	const [busyClientId, setBusyClientId] = useState<string>();
	const [loadError, setLoadError] = useState<string>();
	const [testResult, setTestResult] = useState<McpServerTestResult>();
	const [testing, setTesting] = useState(false);
	const [copiedKey, setCopiedKey] = useState<string>();
	const copyTimerRef = useRef<number | undefined>(undefined);

	const [tsPortDraft, setTsPortDraft] = useState("3081");
	const [remoteName, setRemoteName] = useState("Tailscale AI");
	const [remoteScope, setRemoteScope] = useState<RemoteTokenScope>("full");
	const [issuedRemote, setIssuedRemote] = useState<McpRemoteTokenResponse>();
	const [oauthBusyId, setOauthBusyId] = useState<string>();
	const [oauthScopeDrafts, setOauthScopeDrafts] = useState<Record<string, RemoteTokenScope>>({});
	const [oauthPreset, setOauthPreset] = useState<OAuthPreset>("chatgpt");
	const [oauthClientName, setOauthClientName] = useState("ChatGPT");
	const [oauthCustomRedirect, setOauthCustomRedirect] = useState("");
	const [createdOAuthClient, setCreatedOAuthClient] = useState<McpOAuthCreateClientResponse>();

	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
		};
	}, []);

	const syncPortFromStatus = useCallback((next: McpServerStatusResponse) => {
		setTsPortDraft(String(next.tailscale.port));
	}, []);

	const loadStatus = useCallback(
		async (signal?: AbortSignal) => {
			setLoading(true);
			setLoadError(undefined);
			try {
				const res = await api<McpServerStatusResponse>("/api/mcp-server/status", { signal });
				if (signal?.aborted) return;
				setStatus(res);
				syncPortFromStatus(res);
			} catch (reason: unknown) {
				if (signal?.aborted) return;
				setLoadError(errorMessage(reason));
			} finally {
				if (!signal?.aborted) setLoading(false);
			}
		},
		[syncPortFromStatus],
	);

	useEffect(() => {
		const controller = new AbortController();
		void loadStatus(controller.signal);
		return () => controller.abort();
	}, [loadStatus]);

	const oauthEnabled = status?.oauth.enabled === true;
	useEffect(() => {
		if (!oauthEnabled) return;
		let cancelled = false;
		const timer = window.setInterval(() => {
			void api<McpServerStatusResponse>("/api/mcp-server/status")
				.then((next) => {
					if (!cancelled) setStatus(next);
				})
				.catch(() => undefined);
		}, 3_000);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [oauthEnabled]);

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
			syncPortFromStatus(res.status);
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

	async function handleUpdateTailscale(action: McpTailscaleAction, successNotice?: string) {
		setTailscaleBusy(true);
		try {
			const res = await command<{ status: McpServerStatusResponse }>("/api/mcp-server/tailscale", action, "POST");
			setStatus(res.status);
			syncPortFromStatus(res.status);
			if (res.status.tailscale.error) {
				onError(res.status.tailscale.error);
			} else if (successNotice) {
				onNotice(successNotice);
			}
		} catch (reason: unknown) {
			onError(`Tailscale 公開設定の更新に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setTailscaleBusy(false);
		}
	}

	async function handleApplyTailscalePort() {
		const trimmed = tsPortDraft.trim();
		const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
		if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
			onError("ポート番号は 1〜65535 の整数で指定してください。");
			return;
		}
		await handleUpdateTailscale({ port: parsed }, `Tailscale MCP 公開ポートを ${parsed} に更新しました。`);
	}

	async function handleRefreshTailscale() {
		if (status?.tailscale.enabled) {
			await handleUpdateTailscale({}, "Tailscale の接続状態を再検出しました。");
			return;
		}
		await loadStatus();
	}

	async function handleToggleHttp(nextEnabled: boolean) {
		setLocalBusy(true);
		try {
			await command("/api/plugin-config/mcp-server", { httpEnabled: nextEnabled }, "PATCH");
			setStatus((current) => (current ? { ...current, httpEnabled: nextEnabled } : current));
			onNotice(`ローカル MCP HTTP エンドポイント（/api/mcp）を${nextEnabled ? "有効" : "無効"}にしました。`);
		} catch (reason: unknown) {
			onError(`HTTP 公開設定の更新に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleToggleOAuth(nextEnabled: boolean) {
		setLocalBusy(true);
		try {
			await command("/api/plugin-config/mcp-server", { oauthEnabled: nextEnabled }, "PATCH");
			await loadStatus();
			onNotice(`MCP OAuth 2.1 認可を${nextEnabled ? "有効" : "無効"}にしました。`);
		} catch (reason: unknown) {
			onError(`OAuth 2.1 設定の更新に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleToggleDcr(nextAllowed: boolean) {
		setLocalBusy(true);
		try {
			await command("/api/plugin-config/mcp-server", { oauthAllowDynamicRegistration: nextAllowed }, "PATCH");
			await loadStatus();
			onNotice(`動的クライアント登録（DCR）を${nextAllowed ? "許可" : "無効化"}しました。`);
		} catch (reason: unknown) {
			onError(`DCR 設定の更新に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleCreateOAuthClient(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const trimmedName = oauthClientName.trim();
		if (!trimmedName) {
			onError("OAuth クライアント名を入力してください。");
			return;
		}
		const extraRedirects = oauthCustomRedirect
			.split(/[\r\n,]+/)
			.map((s) => s.trim())
			.filter(Boolean);
		if (oauthPreset === "custom" && extraRedirects.length === 0) {
			onError("カスタムプリセットではリダイレクト URI を 1 件以上入力してください。");
			return;
		}
		setLocalBusy(true);
		try {
			const res = await command<McpOAuthCreateClientResponse>(
				"/api/mcp-server/oauth/clients",
				{
					name: trimmedName,
					preset: oauthPreset,
					...(extraRedirects.length > 0 ? { redirectUris: extraRedirects } : {}),
				},
				"POST",
			);
			setCreatedOAuthClient(res);
			setStatus(res.status);
			onNotice(`OAuth クライアント "${res.clientName}" を発行しました。`);
		} catch (reason: unknown) {
			onError(`OAuth クライアントの発行に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleDeleteOAuthClient(client: McpOAuthClientSummary) {
		setOauthBusyId(client.clientId);
		try {
			const res = await command<{ status: McpServerStatusResponse }>(
				`/api/mcp-server/oauth/clients/${encodeURIComponent(client.clientId)}`,
				undefined,
				"DELETE",
			);
			setStatus(res.status);
			onNotice(`OAuth クライアント "${client.clientName}" と紐づくトークンを削除しました。`);
		} catch (reason: unknown) {
			onError(`OAuth クライアントの削除に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setOauthBusyId(undefined);
		}
	}

	async function handleOAuthDecision(req: McpOAuthPendingSummary, decision: "approve" | "deny") {
		setOauthBusyId(req.id);
		try {
			const scope = oauthScopeDrafts[req.id] ?? req.requestedScope;
			const res = await command<{ status: McpServerStatusResponse }>(
				`/api/mcp-server/oauth/pending/${encodeURIComponent(req.id)}/decision`,
				{ decision, ...(decision === "approve" ? { scope } : {}) },
				"POST",
			);
			setStatus(res.status);
			onNotice(
				decision === "approve"
					? `OAuth 接続リクエスト "${req.clientName}"（${req.userCode}）を承認しました。`
					: `OAuth 接続リクエスト "${req.clientName}"（${req.userCode}）を拒否しました。`,
			);
		} catch (reason: unknown) {
			onError(`OAuth 接続リクエストの処理に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setOauthBusyId(undefined);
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

	const disabled = busy || localBusy || tailscaleBusy;
	const clients = status?.clients ?? [];
	const detectedClients = clients.filter((c) => c.detected || c.installed);
	const undetectedClients = clients.filter((c) => !c.detected && !c.installed);
	const ts = status?.tailscale;
	const tailscaleActive = Boolean(ts && (ts.listening || ts.serveActive));
	const showRemoteGeneratorInline = Boolean(ts?.enabled && ts.urls.length > 0);
	const portDirty = Boolean(ts && tsPortDraft.trim() !== String(ts.port));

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

	const renderRemoteTokenSection = () => (
		<>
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
				<button type="submit" className="appearance-primary-btn" disabled={disabled}>
					トークン発行＆接続設定を生成
				</button>
			</form>

			{issuedRemote && (
				<div className={styles.snippetCard}>
					<div className={styles.snippetHeader}>
						<span>発行済み: {issuedRemote.record.name}</span>
						<button type="button" onClick={() => setIssuedRemote(undefined)}>
							閉じる
						</button>
					</div>
					<p className={styles.snippetWarning}>
						トークンはこの画面でのみ表示されます。接続したい AI クライアント用の設定をコピーして貼り付けてください。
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
								<button
									type="button"
									onClick={() =>
										copyText(
											snippet.stdioBridgeCommand,
											`${snippet.label} hsc mcp ブリッジコマンド`,
											`http-bridge:${snippet.url}`,
										)
									}
								>
									<Icon name={copiedKey === `http-bridge:${snippet.url}` ? "check" : "copy"} size="inline" /> hsc mcp ブリッジ
								</button>
							</div>
							<pre className={styles.codePreview}>{snippet.genericHttpJson}</pre>
						</div>
					))}
				</div>
			)}
		</>
	);

	const renderOAuthClientManager = () => (
		<div className={styles.remoteBlock}>
			<form className={styles.remoteForm} onSubmit={(event) => void handleCreateOAuthClient(event)}>
				<label className={styles.remoteField}>
					<span>プリセット</span>
					<Select
						aria-label="OAuth クライアントプリセット"
						value={oauthPreset}
						disabled={disabled}
						onChange={(value) => {
							const next = value as OAuthPreset;
							setOauthPreset(next);
							if (next === "chatgpt") setOauthClientName("ChatGPT");
							else if (next === "gemini") setOauthClientName("Gemini");
						}}
					>
						<option value="chatgpt">ChatGPT (Web)</option>
						<option value="gemini">Gemini (Web)</option>
						<option value="custom">カスタム</option>
					</Select>
				</label>
				<label className={styles.remoteField}>
					<span>クライアント名</span>
					<input
						type="text"
						value={oauthClientName}
						maxLength={80}
						disabled={disabled}
						onChange={(event) => setOauthClientName(event.currentTarget.value)}
					/>
				</label>
				<label className={styles.remoteField}>
					<span>追加リダイレクト URI（任意）</span>
					<input
						type="text"
						value={oauthCustomRedirect}
						placeholder="https://chatgpt.com/connector/oauth/..."
						disabled={disabled}
						onChange={(event) => setOauthCustomRedirect(event.currentTarget.value)}
					/>
				</label>
				<button type="submit" disabled={disabled}>
					OAuth クライアント発行
				</button>
			</form>

			{createdOAuthClient && (
				<div className={styles.snippetCard}>
					<div className={styles.snippetHeader}>
						<span>発行済み OAuth クライアント: {createdOAuthClient.clientName}</span>
						<button type="button" onClick={() => setCreatedOAuthClient(undefined)}>
							閉じる
						</button>
					</div>
					<p className={styles.snippetWarning}>
						Client Secret はこの画面でのみ表示されます。ChatGPT / Gemini の手動 OAuth 設定へ貼り付けてください。
					</p>
					<div className={styles.copyBar}>
						{createdOAuthClient.mcpUrl && (
							<button
								type="button"
								onClick={() => copyText(createdOAuthClient.mcpUrl!, "MCP URL", "oauth-created-mcp")}
							>
								<Icon name={copiedKey === "oauth-created-mcp" ? "check" : "copy"} size="inline" /> MCP URL
							</button>
						)}
						<button
							type="button"
							onClick={() => copyText(createdOAuthClient.clientId, "Client ID", "oauth-created-id")}
						>
							<Icon name={copiedKey === "oauth-created-id" ? "check" : "copy"} size="inline" /> Client ID
						</button>
						<button
							type="button"
							onClick={() => copyText(createdOAuthClient.clientSecret, "Client Secret", "oauth-created-secret")}
						>
							<Icon name={copiedKey === "oauth-created-secret" ? "check" : "copy"} size="inline" /> Client Secret
						</button>
						{createdOAuthClient.authorizationUrl && (
							<button
								type="button"
								onClick={() =>
									copyText(createdOAuthClient.authorizationUrl!, "Authorization URL", "oauth-created-auth")
								}
							>
								<Icon name={copiedKey === "oauth-created-auth" ? "check" : "copy"} size="inline" /> Authorization URL
							</button>
						)}
						{createdOAuthClient.tokenUrl && (
							<button
								type="button"
								onClick={() => copyText(createdOAuthClient.tokenUrl!, "Token URL", "oauth-created-token")}
							>
								<Icon name={copiedKey === "oauth-created-token" ? "check" : "copy"} size="inline" /> Token URL
							</button>
						)}
					</div>
					<pre className={styles.codePreview}>
						{`MCP URL:           ${createdOAuthClient.mcpUrl ?? "(未公開)"}\nClient ID:         ${createdOAuthClient.clientId}\nClient Secret:     ${createdOAuthClient.clientSecret}\nAuthorization URL: ${createdOAuthClient.authorizationUrl ?? "(未公開)"}\nToken URL:         ${createdOAuthClient.tokenUrl ?? "(未公開)"}\nRedirect URIs:     ${createdOAuthClient.redirectUris.join(", ")}`}
					</pre>
				</div>
			)}

			{status && status.oauth.clients.length > 0 && (
				<div className={styles.tailscaleUrlList} aria-label="登録済み OAuth クライアント">
					{status.oauth.clients.map((client) => (
						<div key={client.clientId} className={styles.oauthClientRow}>
							<div className={styles.clientInfo}>
								<span className={styles.clientLabel}>
									{client.clientName} (<code>{client.clientId}</code>)
								</span>
								<span className={styles.clientPath}>{client.redirectUris.join(", ")}</span>
							</div>
							<button
								type="button"
								disabled={disabled || oauthBusyId === client.clientId}
								onClick={() => void handleDeleteOAuthClient(client)}
							>
								{oauthBusyId === client.clientId ? "削除中…" : "削除"}
							</button>
						</div>
					))}
				</div>
			)}
		</div>
	);

	const tailscalePill = ts
		? ts.funnelActive
			? { text: "Funnel 公開中（インターネット）", className: `${styles.statusPill} ${styles.statusPillWarn}` }
			: ts.serveActive
				? { text: "HTTPS 公開中", className: styles.statusPill }
				: ts.listening
					? { text: "公開中", className: styles.statusPill }
					: ts.enabled
						? { text: "起動エラー", className: `${styles.statusPill} ${styles.statusPillError}` }
						: ts.detected
							? { text: "停止中", className: `${styles.statusPill} ${styles.statusPillMuted}` }
							: { text: "Tailscale 未検出", className: `${styles.statusPill} ${styles.statusPillMuted}` }
		: undefined;

	return (
		<section className={`settings-section ${styles.section}`} aria-label="hCode MCP サーバー公開">
			<div className={styles.headerRow}>
				<div className={styles.titleGroup}>
					<h4>他の AI から hCode を操作（MCP サーバー）</h4>
					{status && <span className={styles.statusPill}>稼働中 · {status.toolCount} ツール</span>}
				</div>
				<div className={styles.copyBar}>
					<button type="button" disabled={disabled || testing} onClick={() => void handleRunTest()}>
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
						{status.oauth.pendingRequests.length > 0 && (
							<div className={styles.oauthPendingList} aria-label="承認待ちの OAuth 接続リクエスト">
								{status.oauth.pendingRequests.map((req) => {
									const working = oauthBusyId === req.id;
									const selectedScope = oauthScopeDrafts[req.id] ?? req.requestedScope;
									return (
										<div key={req.id} className={styles.oauthPendingCard}>
											<div className={styles.oauthPendingHeader}>
												<div className={styles.titleGroup}>
													<span className={styles.clientLabel}>OAuth 接続リクエスト: {req.clientName}</span>
													<span className={styles.oauthCodeBadge}>{req.userCode}</span>
												</div>
											</div>
											<span className={styles.clientPath}>リダイレクト先: {req.redirectUri}</span>
											{!req.trustedRedirect && (
												<p className={styles.errorBox} role="alert">
													警告: 既知の AI クライアント（ChatGPT / Gemini / Claude / ローカル）以外のドメインです。心当たりがない場合は拒否してください。
												</p>
											)}
											<div className={styles.oauthActions}>
												<label className={styles.remoteField}>
													<span>付与する権限</span>
													<Select
														aria-label={`${req.clientName} に付与する OAuth 権限`}
														value={selectedScope}
														disabled={disabled || working}
														onChange={(value) =>
															setOauthScopeDrafts((current) => ({
																...current,
																[req.id]: value as RemoteTokenScope,
															}))
														}
													>
														<option value="full">フルアクセス</option>
														<option value="approve-only">承認のみ</option>
														<option value="read-only">読み取り専用</option>
													</Select>
												</label>
												<button
													type="button"
													className="appearance-primary-btn"
													disabled={disabled || working}
													onClick={() => void handleOAuthDecision(req, "approve")}
												>
													{working ? "処理中…" : "承認する"}
												</button>
												<button
													type="button"
													disabled={disabled || working}
													onClick={() => void handleOAuthDecision(req, "deny")}
												>
													拒否
												</button>
											</div>
										</div>
									);
								})}
							</div>
						)}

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

						{ts && (
							<div
								className={`${styles.tailscaleCard} ${tailscaleActive ? styles.tailscaleCardActive : ""}`}
								aria-label="Tailscale MCP 公開"
							>
								<div className={styles.tailscaleHeader}>
									<div className={styles.titleGroup}>
										<h5 className={styles.tailscaleTitle}>
											{ts.funnelActive ? "Tailscale Funnel 公開（インターネット公開）" : "Tailscale 公開（Tailnet 限定）"}
										</h5>
										{tailscalePill && <span className={tailscalePill.className}>{tailscalePill.text}</span>}
										{status.oauth.enabled && (ts.listening || ts.serveOAuthReady) && (
											<span className={styles.statusPill}>OAuth 2.1 対応</span>
										)}
									</div>
									<label className="settings-toggle">
										<span>{tailscaleBusy ? "切替中…" : ts.enabled ? "公開中" : "停止中"}</span>
										<input
											type="checkbox"
											aria-label="Tailscale で MCP サーバーを公開"
											checked={ts.enabled}
											disabled={disabled}
											onChange={(event) => {
												const nextEnabled = event.currentTarget.checked;
												void handleUpdateTailscale(
													{ enabled: nextEnabled },
													nextEnabled ? "Tailscale MCP 公開を有効にしました。" : "Tailscale MCP 公開を停止しました。",
												);
											}}
										/>
									</label>
								</div>

								<div className={styles.tailscaleMeta}>
									<span>
										{ts.detected
											? `再起動不要で /api/mcp のみを Tailnet に公開します（デバイストークン認証必須）。${ts.dnsName ? ` MagicDNS: ${ts.dnsName}` : ts.ips[0] ? ` IP: ${ts.ips[0]}` : ""}`
											: "Tailscale（100.64.0.0/10）が未検出です。Tailscale に接続してからオンにしてください。"}
									</span>
									<button type="button" disabled={disabled} onClick={() => void handleRefreshTailscale()}>
										<Icon name="refresh" size="inline" /> 再検出
									</button>
								</div>

								{ts.error && (
									<p className={styles.errorBox} role="alert">
										{ts.error}
									</p>
								)}

								{ts.urls.length > 0 && (
									<div className={styles.tailscaleUrlList} aria-label="Tailscale MCP 公開 URL">
										{ts.urls.map((entry) => (
											<div key={entry.url} className={styles.tailscaleUrlRow}>
												<div className={styles.tailscaleUrlInfo}>
													<span
														className={`${styles.tailscaleUrlBadge} ${entry.protocol === "https" ? styles.tailscaleUrlBadgeHttps : ""}`}
													>
														{entry.label}
													</span>
													<code className={styles.tailscaleUrlCode}>{entry.url}</code>
												</div>
												<button
													type="button"
													disabled={disabled}
													onClick={() => copyText(entry.url, entry.label, `ts-url:${entry.url}`)}
												>
													<Icon name={copiedKey === `ts-url:${entry.url}` ? "check" : "copy"} size="inline" />{" "}
													{copiedKey === `ts-url:${entry.url}` ? "コピー済み" : "URL コピー"}
												</button>
											</div>
										))}
									</div>
								)}

								{ts.funnelActive && (
									<p className={styles.funnelNotice}>
										インターネット公開中（Bearer 認証・OAuth 所有者承認・レート制限で保護）。
										{ts.httpsPort === 443
											? "ポート 443 の既存 / サービスを保ったまま /api/mcp と /oauth のみを共存公開しています。"
											: `現在ポート ${ts.httpsPort} で公開中です。ChatGPT が非標準ポートを拒否する場合は HTTPS ポートを 443 に変更してください（既存 / サービスとは自動共存します）。`}
									</p>
								)}

								<div className={styles.tailscaleControls}>
									<label className={styles.portField}>
										<span>HTTP ポート</span>
										<div className={styles.portInputRow}>
											<input
												type="number"
												min={1}
												max={65535}
												className={styles.portInput}
												aria-label="Tailscale MCP HTTP ポート"
												value={tsPortDraft}
												disabled={disabled}
												onChange={(event) => setTsPortDraft(event.currentTarget.value)}
											/>
											{portDirty && (
												<button
													type="button"
													disabled={disabled}
													onClick={() => void handleApplyTailscalePort()}
												>
													適用
												</button>
											)}
										</div>
									</label>

									<div className={styles.httpsToggleBox}>
										<span>HTTPS 公開（Tailnet / serve）</span>
										<label className="settings-toggle">
											<span>{ts.serveHttps ? "有効" : "無効"}</span>
											<input
												type="checkbox"
												aria-label="Tailscale Serve HTTPS を有効化"
												checked={ts.serveHttps}
												disabled={disabled || !ts.cliInstalled || !ts.dnsName}
												onChange={(event) => {
													const nextHttps = event.currentTarget.checked;
													void handleUpdateTailscale(
														{
															serveHttps: nextHttps,
															...(!nextHttps ? { funnel: false } : {}),
															...(nextHttps && !ts.enabled ? { enabled: true } : {}),
														},
														nextHttps
															? "Tailscale HTTPS 公開（tailscale serve）を有効にしました。"
															: "Tailscale HTTPS 公開を無効にしました。",
													);
												}}
											/>
										</label>
									</div>

									<div className={styles.httpsToggleBox}>
										<span>インターネット公開（Funnel）</span>
										<label className="settings-toggle">
											<span>{ts.funnel ? "有効" : "無効"}</span>
											<input
												type="checkbox"
												aria-label="Tailscale Funnel インターネット公開を有効化"
												checked={ts.funnel}
												disabled={disabled || !ts.cliInstalled || !ts.dnsName}
												onChange={(event) => {
													const nextFunnel = event.currentTarget.checked;
													void handleUpdateTailscale(
														{
															funnel: nextFunnel,
															...(nextFunnel ? { enabled: true, serveHttps: true } : {}),
														},
														nextFunnel
															? "Tailscale Funnel（インターネット公開）を有効にしました。ChatGPT / Gemini Web から接続できます。"
															: "Tailscale Funnel を無効化し、Tailnet 限定に戻しました。",
													);
												}}
											/>
										</label>
									</div>

									<label className={styles.portField}>
										<span>HTTPS ポート</span>
										<Select
											aria-label="Tailscale HTTPS ポート"
											value={String(ts.httpsPort)}
											disabled={disabled || !ts.cliInstalled || !ts.dnsName}
											onChange={(value) => {
												const nextPort = Number(value) as TailscaleHttpsPort;
												void handleUpdateTailscale(
													{ httpsPort: nextPort },
													`Tailscale HTTPS ポートを ${nextPort} に変更しました。`,
												);
											}}
										>
											<option value="8443">8443（Tailnet 推奨）</option>
											<option value="443">443（ChatGPT / Gemini 推奨）</option>
											<option value="10000">10000</option>
										</Select>
									</label>
								</div>

								{ts.funnelActive && (
									<details className="settings-reconnect" open>
										<summary>ChatGPT / Gemini Web 接続（OAuth クライアント発行・管理）</summary>
										{renderOAuthClientManager()}
									</details>
								)}

								{showRemoteGeneratorInline && renderRemoteTokenSection()}
							</div>
						)}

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
							<summary>詳細設定（ローカル HTTP・OAuth 2.1・デバイストークン管理）</summary>
							<div className={styles.remoteBlock}>
								<div className={styles.remoteToggleRow}>
									<span>
										ローカル HTTP エンドポイント（<code>/api/mcp</code>）を公開する
									</span>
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

								<div className={styles.remoteToggleRow}>
									<span>
										OAuth 2.1 + PKCE 認可を有効にする（登録済みクライアント {status.oauth.clientCount} 件・有効グラント{" "}
										{status.oauth.activeGrantCount} 件）
									</span>
									<label className="settings-toggle">
										<span>{status.oauth.enabled ? "有効" : "無効"}</span>
										<input
											type="checkbox"
											aria-label="MCP OAuth 2.1 認可を有効化"
											checked={status.oauth.enabled}
											disabled={disabled}
											onChange={(event) => void handleToggleOAuth(event.currentTarget.checked)}
										/>
									</label>
								</div>

								<div className={styles.remoteToggleRow}>
									<span>動的クライアント登録（DCR: /oauth/register）を許可する（接続後はオフでロック可能）</span>
									<label className="settings-toggle">
										<span>{status.oauth.allowDynamicRegistration ? "許可" : "無効"}</span>
										<input
											type="checkbox"
											aria-label="動的クライアント登録（DCR）を許可"
											checked={status.oauth.allowDynamicRegistration}
											disabled={disabled || !status.oauth.enabled}
											onChange={(event) => void handleToggleDcr(event.currentTarget.checked)}
										/>
									</label>
								</div>

								{!ts?.funnelActive && renderOAuthClientManager()}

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

								{!showRemoteGeneratorInline && renderRemoteTokenSection()}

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
