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
type ExposureMode = "off" | "tailnet" | "funnel";
type ConnectTab = "oauth" | "token";
type SnippetFormat = "json" | "claude" | "codex" | "bridge";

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
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	const [showOtherClients, setShowOtherClients] = useState(false);
	const [connectTab, setConnectTab] = useState<ConnectTab>("oauth");
	const [snippetFormat, setSnippetFormat] = useState<SnippetFormat>("json");
	const [tsPortDraft, setTsPortDraft] = useState("3081");
	const [remoteName, setRemoteName] = useState("リモート AI");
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
			if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
		};
	}, []);

	const syncFromStatus = useCallback((next: McpServerStatusResponse) => {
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
				syncFromStatus(res);
				if (res.tailscale.funnelActive) setConnectTab("oauth");
				else if (res.tailscale.enabled) setConnectTab("token");
			} catch (reason: unknown) {
				if (signal?.aborted) return;
				setLoadError(errorMessage(reason));
			} finally {
				if (!signal?.aborted) setLoading(false);
			}
		},
		[syncFromStatus],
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
		const timer = setInterval(() => {
			void api<McpServerStatusResponse>("/api/mcp-server/status")
				.then((next) => {
					if (!cancelled) setStatus(next);
				})
				.catch(() => undefined);
		}, 3_000);
		return () => {
			cancelled = true;
			clearInterval(timer);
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
					if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
					copyTimerRef.current = setTimeout(() => {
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
			syncFromStatus(res.status);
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
			syncFromStatus(res.status);
			if (res.status.tailscale.error) {
				onError(res.status.tailscale.error);
			} else if (successNotice) {
				onNotice(successNotice);
			}
		} catch (reason: unknown) {
			onError(`公開設定の更新に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setTailscaleBusy(false);
		}
	}

	async function handleSelectExposureMode(mode: ExposureMode) {
		if (!status) return;
		const ts = status.tailscale;
		if (mode === "off") {
			await handleUpdateTailscale({ enabled: false, funnel: false }, "リモート公開を停止しました。");
			return;
		}
		if (mode === "tailnet") {
			setConnectTab("token");
			const safeHttpsPort: TailscaleHttpsPort = ts.httpsPort === 443 ? 8443 : ts.httpsPort;
			await handleUpdateTailscale(
				{
					enabled: true,
					funnel: false,
					serveHttps: Boolean(ts.cliInstalled && ts.dnsName),
					httpsPort: safeHttpsPort,
				},
				"Tailnet 限定で公開しました。",
			);
			return;
		}
		// Public Funnel mode: auto-select standard HTTPS 443 (coexists with existing `/` automatically!)
		setConnectTab("oauth");
		await handleUpdateTailscale(
			{
				enabled: true,
				serveHttps: true,
				funnel: true,
				httpsPort: 443,
			},
			"Tailscale Funnel（インターネット公開）を有効にしました。",
		);
	}

	async function handleApplyTailscalePort() {
		const trimmed = tsPortDraft.trim();
		const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
		if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
			onError("ポート番号は 1〜65535 の整数で指定してください。");
			return;
		}
		await handleUpdateTailscale({ port: parsed }, `Tailscale HTTP ポートを ${parsed} に変更しました。`);
	}

	async function handleToggleConfigFlag(
		patch: Record<string, boolean>,
		noticeMessage: string,
		errorPrefix: string,
	) {
		setLocalBusy(true);
		try {
			await command("/api/plugin-config/mcp-server", patch, "PATCH");
			await loadStatus();
			onNotice(noticeMessage);
		} catch (reason: unknown) {
			onError(`${errorPrefix}: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleCreateOAuthClient(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const trimmedName = oauthClientName.trim();
		if (!trimmedName) {
			onError("クライアント名を入力してください。");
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
					? `OAuth 接続 "${req.clientName}"（${req.userCode}）を承認しました。`
					: `OAuth 接続 "${req.clientName}"（${req.userCode}）を拒否しました。`,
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
			onNotice(`トークン "${res.record.name}" を発行しました。`);
		} catch (reason: unknown) {
			onError(`トークンの発行に失敗しました: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	const disabled = busy || localBusy || tailscaleBusy;
	const clients = status?.clients ?? [];
	const connectedCount = clients.filter((c) => c.installed).length;
	const detectedClients = clients.filter((c) => c.detected || c.installed);
	const undetectedClients = clients.filter((c) => !c.detected && !c.installed);
	const ts = status?.tailscale;
	const currentMode: ExposureMode = !ts?.enabled ? "off" : ts.funnel ? "funnel" : "tailnet";
	const primaryUrl = ts?.urls[0];
	const secondaryUrls = ts ? ts.urls.slice(1) : [];
	const portDirty = Boolean(ts && tsPortDraft.trim() !== String(ts.port));
	const primarySnippet = issuedRemote?.snippets[0];

	const activeSnippetCode = primarySnippet
		? snippetFormat === "json"
			? primarySnippet.genericHttpJson
			: snippetFormat === "claude"
				? primarySnippet.claudeCodeCommand
				: snippetFormat === "codex"
					? primarySnippet.codexToml
					: primarySnippet.stdioBridgeCommand
		: "";

	const renderClientTile = (client: McpClientStatus) => {
		const working = busyClientId === client.id;
		return (
			<div
				key={client.id}
				className={`${styles.clientTile} ${client.installed ? styles.clientTileConnected : ""}`}
				title={client.configPath}
			>
				<div className={styles.clientTileInfo}>
					<span className={styles.clientTileName}>{client.label}</span>
					<span className={`${styles.clientTileState} ${client.installed ? styles.clientTileStateConnected : ""}`}>
						{client.installed ? (
							<>
								<Icon name="check" size="inline" /> 接続済み
							</>
						) : (
							"未接続"
						)}
					</span>
				</div>
				<button
					type="button"
					className={client.installed ? undefined : "appearance-primary-btn"}
					disabled={disabled || working}
					onClick={() => void handleClientToggle(client)}
				>
					{working ? "処理中…" : client.installed ? "解除" : "接続"}
				</button>
			</div>
		);
	};

	const renderCopyRow = (label: string, value: string, key: string) => (
		<div key={key} className={styles.kvRow}>
			<span className={styles.kvLabel}>{label}</span>
			<code className={styles.kvValue}>{value}</code>
			<button type="button" onClick={() => copyText(value, label, key)}>
				<Icon name={copiedKey === key ? "check" : "copy"} size="inline" />{" "}
				{copiedKey === key ? "コピー済み" : "コピー"}
			</button>
		</div>
	);

	return (
		<div className={styles.root} aria-label="hCode MCP サーバー公開">
			{/* 1. Pinned OAuth approval requests (zero noise when empty) */}
			{status && status.oauth.pendingRequests.length > 0 && (
				<div className={styles.oauthPendingList} aria-label="承認待ちの OAuth 接続リクエスト">
					{status.oauth.pendingRequests.map((req) => {
						const working = oauthBusyId === req.id;
						const selectedScope = oauthScopeDrafts[req.id] ?? req.requestedScope;
						return (
							<div key={req.id} className={styles.oauthPendingCard}>
								<div className={styles.oauthPendingHeader}>
									<div className={styles.statusSummary}>
										<span className={styles.statusLabel}>接続リクエスト: {req.clientName}</span>
										{req.trustedRedirect ? (
											<span className={styles.pill}>確認済みドメイン</span>
										) : (
											<span className={`${styles.pill} ${styles.pillError}`}>未確認ドメイン</span>
										)}
									</div>
									<span className={styles.oauthCodeBadge}>{req.userCode}</span>
								</div>
								<span className={styles.clientPath}>{req.redirectUri}</span>
								{!req.trustedRedirect && (
									<p className={styles.errorBox} role="alert">
										既知の AI クライアント以外のドメインです。心当たりがない場合は「拒否」してください。
									</p>
								)}
								<div className={styles.oauthActions}>
									<label className={styles.field}>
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

			{/* 2. Quiet status strip */}
			<div className={styles.statusStrip}>
				<div className={styles.statusSummary}>
					<span className={`${styles.statusDot} ${ts?.funnelActive ? styles.statusDotWarn : ""}`} />
					<span className={styles.statusLabel}>MCP サーバー稼働中</span>
					{status && (
						<>
							<span className={styles.statusDivider}>·</span>
							<span className={styles.statusMeta}>{status.toolCount} ツール</span>
							<span className={styles.statusDivider}>·</span>
							<span className={styles.statusMeta}>ローカル {connectedCount} 件接続</span>
						</>
					)}
					{ts?.funnelActive ? (
						<span className={`${styles.pill} ${styles.pillWarn}`}>Funnel 公開中 (:{ts.httpsPort})</span>
					) : ts?.serveActive ? (
						<span className={styles.pill}>Tailnet HTTPS</span>
					) : ts?.listening ? (
						<span className={styles.pill}>Tailnet HTTP</span>
					) : (
						<span className={`${styles.pill} ${styles.pillMuted}`}>この PC のみ</span>
					)}
				</div>
				<div className={styles.stripActions}>
					<button type="button" disabled={disabled || testing} onClick={() => void handleRunTest()}>
						<Icon name="check" size="inline" /> {testing ? "確認中…" : "接続テスト"}
					</button>
					<button
						type="button"
						disabled={disabled || loading}
						aria-label="MCP サーバー状態を再読み込み"
						title="再読み込み"
						onClick={() => void loadStatus()}
					>
						<Icon name="refresh" size="inline" />
					</button>
				</div>
			</div>

			{loadError && (
				<p className={styles.errorBox} role="alert">
					状態の取得に失敗しました: {loadError}
				</p>
			)}

			{testResult && (
				<p
					className={`${styles.statusBanner} ${testResult.ok ? styles.statusBannerOk : styles.errorBox}`}
					role="status"
				>
					{testResult.ok
						? `接続 OK（${testResult.toolCount} ツール / ${testResult.resourceCount} リソース · ${testResult.latencyMs}ms）`
						: `接続テスト失敗: ${testResult.error ?? "不明なエラー"}`}
				</p>
			)}

			{loading && !status ? (
				<p className={styles.cardSubtitle} role="status">
					読み込み中…
				</p>
			) : (
				status && (
					<>
						{/* 3. Local AI apps: compact 2-column grid */}
						<section className={styles.card} aria-label="この PC の AI アプリに接続">
							<div className={styles.cardHeader}>
								<div className={styles.cardHeadingGroup}>
									<h4 className={styles.cardTitle}>この PC の AI アプリに接続</h4>
									<p className={styles.cardSubtitle}>
										1 クリックで設定ファイルを更新します。接続時は常駐デーモンを自動検出・起動します。
									</p>
								</div>
							</div>

							{detectedClients.length > 0 && (
								<div className={styles.clientGrid}>{detectedClients.map(renderClientTile)}</div>
							)}

							{showOtherClients && undetectedClients.length > 0 && (
								<div className={styles.clientGrid}>{undetectedClients.map(renderClientTile)}</div>
							)}

							<div className={styles.cardFooterBar}>
								<div className={styles.inlineActionGroup}>
									{undetectedClients.length > 0 && (
										<button
											type="button"
											disabled={disabled}
											onClick={() => setShowOtherClients((prev) => !prev)}
										>
											{showOtherClients
												? "未検出アプリを閉じる"
												: `他の対応アプリを表示 (${undetectedClients.length})`}
										</button>
									)}
								</div>
								<div className={styles.inlineActionGroup}>
									<button
										type="button"
										disabled={disabled}
										onClick={() => copyText(status.genericStdioJson, "汎用 MCP 設定 JSON", "generic-json")}
									>
										<Icon name={copiedKey === "generic-json" ? "check" : "copy"} size="inline" />{" "}
										{copiedKey === "generic-json" ? "コピー済み" : "JSON コピー"}
									</button>
									<button
										type="button"
										disabled={disabled}
										onClick={() => copyText(status.genericCliCommand, "MCP 起動コマンド", "generic-cli")}
									>
										<Icon name={copiedKey === "generic-cli" ? "check" : "copy"} size="inline" />{" "}
										{copiedKey === "generic-cli" ? "コピー済み" : "コマンドコピー"}
									</button>
								</div>
							</div>
						</section>

						{/* 4. Remote & Web AI exposure: 3-state mode selector */}
						{ts && (
							<section className={styles.card} aria-label="外部・Web AI へ公開">
								<div className={styles.cardHeader}>
									<div className={styles.cardHeadingGroup}>
										<h4 className={styles.cardTitle}>
											外部・Web AI へ公開
											{ts.dnsName && <span className={`${styles.pill} ${styles.pillMuted}`}>{ts.dnsName}</span>}
										</h4>
										<p className={styles.cardSubtitle}>
											別 PC・スマホや ChatGPT / Gemini Web から接続するための公開範囲を選びます（再起動不要）。
										</p>
									</div>
								</div>

								<div className={styles.modeGrid} role="radiogroup" aria-label="公開範囲">
									<button
										type="button"
										role="radio"
										aria-checked={currentMode === "off"}
										disabled={disabled}
										className={`${styles.modeCard} ${currentMode === "off" ? styles.modeCardActive : ""}`}
										onClick={() => void handleSelectExposureMode("off")}
									>
										<div className={styles.modeTitleRow}>
											<span className={styles.modeTitle}>オフ（この PC のみ）</span>
											{currentMode === "off" && <Icon name="check" size="inline" />}
										</div>
										<span className={styles.modeDesc}>外部公開なし。ローカル接続のみ許可します。</span>
									</button>

									<button
										type="button"
										role="radio"
										aria-checked={currentMode === "tailnet"}
										disabled={disabled || !ts.detected}
										className={`${styles.modeCard} ${currentMode === "tailnet" ? styles.modeCardActive : ""}`}
										onClick={() => void handleSelectExposureMode("tailnet")}
									>
										<div className={styles.modeTitleRow}>
											<span className={styles.modeTitle}>Tailnet 限定</span>
											{currentMode === "tailnet" && <Icon name="check" size="inline" />}
										</div>
										<span className={styles.modeDesc}>自分の Tailscale 端末のみ。別 PC・Cursor・スマホ向け。</span>
									</button>

									<button
										type="button"
										role="radio"
										aria-checked={currentMode === "funnel"}
										disabled={disabled || !ts.cliInstalled || !ts.dnsName}
										className={`${styles.modeCard} ${currentMode === "funnel" ? styles.modeCardActiveFunnel : ""}`}
										onClick={() => void handleSelectExposureMode("funnel")}
									>
										<div className={styles.modeTitleRow}>
											<span className={styles.modeTitle}>インターネット公開</span>
											{currentMode === "funnel" && <Icon name="check" size="inline" />}
										</div>
										<span className={styles.modeDesc}>Tailscale Funnel（:443）。ChatGPT / Gemini Web 向け。</span>
									</button>
								</div>

								{!ts.detected && (
									<p className={styles.cardSubtitle}>
										Tailscale が検出されていません。Tailscale を起動したあと右上の再読み込みを押してください。
									</p>
								)}

								{ts.error && (
									<p className={styles.errorBox} role="alert">
										{ts.error}
									</p>
								)}

								{/* Primary URL Hero */}
								{primaryUrl && (
									<div
										className={`${styles.heroEndpoint} ${ts.funnelActive ? styles.heroEndpointFunnel : ""}`}
										aria-label="公開 MCP URL"
									>
										<div className={styles.heroEndpointTop}>
											<div className={styles.statusSummary}>
												<span className={`${styles.pill} ${ts.funnelActive ? styles.pillWarn : ""}`}>
													{ts.funnelActive ? "Funnel HTTPS" : primaryUrl.protocol === "https" ? "Tailnet HTTPS" : "Tailnet HTTP"}
												</span>
												{status.oauth.enabled && (ts.listening || ts.serveOAuthReady) && (
													<span className={styles.pill}>OAuth 2.1 対応</span>
												)}
											</div>
										</div>
										<div className={styles.heroEndpointRow}>
											<code className={styles.heroUrl}>{primaryUrl.url}</code>
											<button
												type="button"
												className="appearance-primary-btn"
												disabled={disabled}
												onClick={() => copyText(primaryUrl.url, "MCP URL", `hero:${primaryUrl.url}`)}
											>
												<Icon name={copiedKey === `hero:${primaryUrl.url}` ? "check" : "copy"} size="inline" />{" "}
												{copiedKey === `hero:${primaryUrl.url}` ? "コピー済み" : "URL コピー"}
											</button>
										</div>
										<p className={styles.securityNote}>
											{ts.funnelActive
												? `Bearer 認証必須 · 所有者 OAuth 承認 · レート制限有効${ts.httpsPort === 443 && !ts.serveMountPaths.includes("/") ? " · 既存 / サービスとポート 443 で共存中" : ""}`
												: "Tailnet 内の端末のみ到達可能 · 全リクエストで Bearer 認証を検証します。"}
										</p>
										{secondaryUrls.length > 0 && (
											<details className="settings-reconnect">
												<summary>その他の URL（{secondaryUrls.length} 件）</summary>
												<div className={styles.secondaryUrls}>
													{secondaryUrls.map((entry) => (
														<div key={entry.url} className={styles.secondaryUrlRow}>
															<code className={styles.secondaryUrlCode}>{entry.url}</code>
															<button
																type="button"
																onClick={() => copyText(entry.url, entry.label, `sec:${entry.url}`)}
															>
																<Icon name={copiedKey === `sec:${entry.url}` ? "check" : "copy"} size="inline" /> コピー
															</button>
														</div>
													))}
												</div>
											</details>
										)}
									</div>
								)}

								{/* Clean 2-tab Connect Helper (only when exposed) */}
								{ts.enabled && ts.urls.length > 0 && (
									<div className={styles.connectPanel}>
										<div className={styles.subTabBar} role="tablist" aria-label="リモート接続の認証方式">
											<button
												type="button"
												role="tab"
												aria-selected={connectTab === "oauth"}
												className={`${styles.subTab} ${connectTab === "oauth" ? styles.subTabActive : ""}`}
												onClick={() => setConnectTab("oauth")}
											>
												OAuth（ChatGPT / Gemini）
											</button>
											<button
												type="button"
												role="tab"
												aria-selected={connectTab === "token"}
												className={`${styles.subTab} ${connectTab === "token" ? styles.subTabActive : ""}`}
												onClick={() => setConnectTab("token")}
											>
												トークン（Claude Code / Codex）
											</button>
										</div>

										{connectTab === "oauth" ? (
											<div className={styles.connectPanel}>
												<p className={styles.cardSubtitle}>
													自動登録（DCR）対応の画面では上の URL を貼るだけで接続できます。Client ID / Secret が必要な画面のみ下で発行してください。
												</p>
												<form className={styles.formRow} onSubmit={(event) => void handleCreateOAuthClient(event)}>
													<label className={styles.field}>
														<span>接続先</span>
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
													<label className={styles.field}>
														<span>名前</span>
														<input
															type="text"
															value={oauthClientName}
															maxLength={80}
															disabled={disabled}
															onChange={(event) => setOauthClientName(event.currentTarget.value)}
														/>
													</label>
													<label className={styles.field}>
														<span>追加 Callback URL（任意）</span>
														<input
															type="text"
															value={oauthCustomRedirect}
															placeholder="https://chatgpt.com/connector/oauth/..."
															disabled={disabled}
															onChange={(event) => setOauthCustomRedirect(event.currentTarget.value)}
														/>
													</label>
													<button type="submit" disabled={disabled}>
														Client 発行
													</button>
												</form>

												{createdOAuthClient && (
													<div className={styles.issuedBox}>
														<div className={styles.issuedHeader}>
															<span>発行済み: {createdOAuthClient.clientName}（Secret は今回のみ表示）</span>
															<button type="button" onClick={() => setCreatedOAuthClient(undefined)}>
																閉じる
															</button>
														</div>
														<div className={styles.kvGrid}>
															{createdOAuthClient.mcpUrl &&
																renderCopyRow("MCP URL", createdOAuthClient.mcpUrl, "oauth-mcp")}
															{renderCopyRow("Client ID", createdOAuthClient.clientId, "oauth-id")}
															{renderCopyRow("Client Secret", createdOAuthClient.clientSecret, "oauth-secret")}
															{createdOAuthClient.authorizationUrl &&
																renderCopyRow("Authorization URL", createdOAuthClient.authorizationUrl, "oauth-auth")}
															{createdOAuthClient.tokenUrl &&
																renderCopyRow("Token URL", createdOAuthClient.tokenUrl, "oauth-token")}
														</div>
													</div>
												)}

												{status.oauth.clients.length > 0 && (
													<div className={styles.oauthClientList} aria-label="登録済み OAuth クライアント">
														{status.oauth.clients.map((client) => (
															<div key={client.clientId} className={styles.oauthClientRow}>
																<div className={styles.clientTileInfo}>
																	<span className={styles.clientTileName}>{client.clientName}</span>
																	<span className={styles.clientPath}>{client.redirectUris[0]}</span>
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
										) : (
											<div className={styles.connectPanel}>
												<form className={styles.formRow} onSubmit={(event) => void handleIssueRemoteToken(event)}>
													<label className={styles.field}>
														<span>トークン名</span>
														<input
															type="text"
															value={remoteName}
															maxLength={120}
															disabled={disabled}
															onChange={(event) => setRemoteName(event.currentTarget.value)}
														/>
													</label>
													<label className={styles.field}>
														<span>権限</span>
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
														トークン発行
													</button>
												</form>

												{issuedRemote && primarySnippet && (
													<div className={styles.issuedBox}>
														<div className={styles.issuedHeader}>
															<span>発行済み: {issuedRemote.record.name}（トークンは今回のみ表示）</span>
															<button type="button" onClick={() => setIssuedRemote(undefined)}>
																閉じる
															</button>
														</div>
														<div className={styles.cardFooterBar}>
															<div className={styles.subTabBar} role="tablist" aria-label="設定形式">
																{(
																	[
																		["json", "JSON"],
																		["claude", "Claude Code"],
																		["codex", "Codex TOML"],
																		["bridge", "hsc mcp"],
																	] as const
																).map(([fmt, label]) => (
																	<button
																		key={fmt}
																		type="button"
																		role="tab"
																		aria-selected={snippetFormat === fmt}
																		className={`${styles.subTab} ${snippetFormat === fmt ? styles.subTabActive : ""}`}
																		onClick={() => setSnippetFormat(fmt)}
																	>
																		{label}
																	</button>
																))}
															</div>
															<button
																type="button"
																className="appearance-primary-btn"
																onClick={() =>
																	copyText(activeSnippetCode, `接続設定 (${snippetFormat})`, `snip:${snippetFormat}`)
																}
															>
																<Icon name={copiedKey === `snip:${snippetFormat}` ? "check" : "copy"} size="inline" />{" "}
																{copiedKey === `snip:${snippetFormat}` ? "コピー済み" : "コピー"}
															</button>
														</div>
														<pre className={styles.codePreview}>{activeSnippetCode}</pre>
													</div>
												)}
											</div>
										)}
									</div>
								)}
							</section>
						)}

						{/* 5. Single quiet Advanced & Security drawer */}
						<details className="settings-reconnect">
							<summary>詳細・セキュリティ設定（ポート・OAuth ロック・トークン管理）</summary>
							<div className={styles.advancedList}>
								{ts && (
									<>
										<div className={styles.settingRow}>
											<div className={styles.settingRowText}>
												<span className={styles.settingRowTitle}>HTTPS ポート</span>
												<span className={styles.settingRowDesc}>
													ChatGPT / Gemini 向けは 443（既存 / と自動共存）、Tailnet 限定は 8443 を推奨。
												</span>
											</div>
											<div className={styles.httpsPortSelect}>
												<Select
													aria-label="Tailscale HTTPS ポート"
													value={String(ts.httpsPort)}
													disabled={disabled || !ts.cliInstalled || !ts.dnsName}
													onChange={(value) => {
														const nextPort = Number(value) as TailscaleHttpsPort;
														void handleUpdateTailscale(
															{ httpsPort: nextPort },
															`HTTPS ポートを ${nextPort} に変更しました。`,
														);
													}}
												>
													<option value="443">443（標準 HTTPS）</option>
													<option value="8443">8443（Tailnet 推奨）</option>
													<option value="10000">10000</option>
												</Select>
											</div>
										</div>

										<div className={styles.settingRow}>
											<div className={styles.settingRowText}>
												<span className={styles.settingRowTitle}>Tailscale HTTP ポート</span>
												<span className={styles.settingRowDesc}>Tailnet 内の直接 HTTP リスナー用ポート。</span>
											</div>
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
													<button type="button" disabled={disabled} onClick={() => void handleApplyTailscalePort()}>
														適用
													</button>
												)}
											</div>
										</div>
									</>
								)}

								<div className={styles.settingRow}>
									<div className={styles.settingRowText}>
										<span className={styles.settingRowTitle}>OAuth 2.1 + PKCE 認可</span>
										<span className={styles.settingRowDesc}>
											登録済みクライアント {status.oauth.clientCount} 件 · 有効グラント {status.oauth.activeGrantCount} 件
										</span>
									</div>
									<label className="settings-toggle">
										<span>{status.oauth.enabled ? "有効" : "無効"}</span>
										<input
											type="checkbox"
											aria-label="MCP OAuth 2.1 認可を有効化"
											checked={status.oauth.enabled}
											disabled={disabled}
											onChange={(event) => {
												const next = event.currentTarget.checked;
												void handleToggleConfigFlag(
													{ oauthEnabled: next },
													`OAuth 2.1 認可を${next ? "有効" : "無効"}にしました。`,
													"OAuth 設定の更新に失敗しました",
												);
											}}
										/>
									</label>
								</div>

								<div className={styles.settingRow}>
									<div className={styles.settingRowText}>
										<span className={styles.settingRowTitle}>動的クライアント登録（DCR）</span>
										<span className={styles.settingRowDesc}>
											ChatGPT / Gemini の接続完了後はオフにすると新規登録をロックできます。
										</span>
									</div>
									<label className="settings-toggle">
										<span>{status.oauth.allowDynamicRegistration ? "許可" : "ロック"}</span>
										<input
											type="checkbox"
											aria-label="動的クライアント登録（DCR）を許可"
											checked={status.oauth.allowDynamicRegistration}
											disabled={disabled || !status.oauth.enabled}
											onChange={(event) => {
												const next = event.currentTarget.checked;
												void handleToggleConfigFlag(
													{ oauthAllowDynamicRegistration: next },
													`動的クライアント登録（DCR）を${next ? "許可" : "ロック"}しました。`,
													"DCR 設定の更新に失敗しました",
												);
											}}
										/>
									</label>
								</div>

								<div className={styles.settingRow}>
									<div className={styles.settingRowText}>
										<span className={styles.settingRowTitle}>ローカル HTTP エンドポイント（/api/mcp）</span>
										<span className={styles.settingRowDesc}>
											{status.httpEndpoints.local ?? "127.0.0.1 上の Streamable HTTP 公開"}
										</span>
									</div>
									<label className="settings-toggle">
										<span>{status.httpEnabled ? "有効" : "無効"}</span>
										<input
											type="checkbox"
											aria-label="MCP HTTP エンドポイントを有効化"
											checked={status.httpEnabled}
											disabled={disabled}
											onChange={(event) => {
												const next = event.currentTarget.checked;
												void handleToggleConfigFlag(
													{ httpEnabled: next },
													`ローカル HTTP エンドポイントを${next ? "有効" : "無効"}にしました。`,
													"HTTP 設定の更新に失敗しました",
												);
											}}
										/>
									</label>
								</div>

								{onOpenRemoteSettings && (
									<div className={styles.settingRow}>
										<div className={styles.settingRowText}>
											<span className={styles.settingRowTitle}>発行済みトークン・端末の管理</span>
											<span className={styles.settingRowDesc}>
												OAuth や手動発行トークンの利用履歴確認と 1 クリック失効を行えます。
											</span>
										</div>
										<button type="button" onClick={onOpenRemoteSettings}>
											リモート・端末設定を開く
										</button>
									</div>
								)}
							</div>
						</details>
					</>
				)
			)}
		</div>
	);
}
