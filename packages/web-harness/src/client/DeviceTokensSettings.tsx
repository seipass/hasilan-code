import { toDataURL } from "qrcode";
import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError, api, command, errorMessage } from "./api.ts";
import styles from "./DeviceTokensSettings.module.css";
import { Icon } from "./Icon.tsx";

type DeviceTokenScope = "read-only" | "approve-only" | "full";

interface DeviceTokenRecord {
	id: string;
	name: string;
	scope: DeviceTokenScope;
	createdAt: string;
	lastUsedAt?: string;
}

interface DeviceTokensListResponse {
	tokens: DeviceTokenRecord[];
}

interface DeviceTokenIssueResponse {
	token: string;
	record: DeviceTokenRecord;
	pairingUrls: string[];
}

interface ScopeOptionSpec {
	readonly value: DeviceTokenScope;
	readonly label: string;
	readonly recommended?: boolean;
	readonly description: string;
	readonly dotClass: string;
}

const SCOPE_OPTIONS: readonly ScopeOptionSpec[] = [
	{
		value: "read-only",
		label: "読み取り専用",
		description: "閲覧のみ許可。操作・承認・編集は禁止。",
		dotClass: styles.dotReadOnly,
	},
	{
		value: "approve-only",
		label: "承認のみ",
		recommended: true,
		description: "閲覧に加え、承認確認への応答と緊急停止を許可。",
		dotClass: styles.dotApprove,
	},
	{
		value: "full",
		label: "フルアクセス",
		description: "すべての操作と端末トークンの管理を許可。",
		dotClass: styles.dotFull,
	},
];

const SCOPE_LABELS: Record<DeviceTokenScope, string> = {
	"read-only": "読み取り専用",
	"approve-only": "承認のみ",
	full: "フルアクセス",
};

function scopeBadgeClass(scope: DeviceTokenScope): string {
	switch (scope) {
		case "read-only":
			return `${styles.badge} ${styles.badgeReadOnly}`;
		case "approve-only":
			return `${styles.badge} ${styles.badgeApprove}`;
		case "full":
			return `${styles.badge} ${styles.badgeFull}`;
	}
}

function formatDate(iso: string): string {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return iso;
	return new Date(ms).toLocaleString("ja-JP", {
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function isLoopbackUrl(rawUrl: string): boolean {
	try {
		const host = new URL(rawUrl).hostname.toLowerCase();
		return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
	} catch {
		return false;
	}
}

interface PairingEntry {
	readonly url: string;
	readonly loopback: boolean;
	readonly label: string;
	readonly shortLabel: string;
}

function classifyPairingUrls(urls: readonly string[]): PairingEntry[] {
	const lanUrls = urls.filter((url) => !isLoopbackUrl(url));
	const loopbackUrls = urls.filter((url) => isLoopbackUrl(url));
	const ordered: PairingEntry[] = [];
	lanUrls.forEach((url, index) => {
		const suffix = lanUrls.length > 1 ? ` ${index + 1}` : "";
		ordered.push({
			url,
			loopback: false,
			label: `LAN（スマホ・別端末）${suffix}`,
			shortLabel: `LAN${suffix}`,
		});
	});
	loopbackUrls.forEach((url, index) => {
		const suffix = loopbackUrls.length > 1 ? ` ${index + 1}` : "";
		ordered.push({
			url,
			loopback: true,
			label: `ローカル${suffix}`,
			shortLabel: `ローカル${suffix}`,
		});
	});
	return ordered;
}

function PairingQrPanel({
	urls,
	copiedKey,
	onCopy,
}: {
	urls: readonly string[];
	copiedKey?: string;
	onCopy: (text: string, label: string, key: string) => void;
}) {
	const entries = classifyPairingUrls(urls);
	const [selectedUrl, setSelectedUrl] = useState<string>(() => entries[0]?.url ?? "");
	const [qrDataUrl, setQrDataUrl] = useState<string>();
	const [qrError, setQrError] = useState<string>();

	const active = entries.find((entry) => entry.url === selectedUrl) ?? entries[0];

	useEffect(() => {
		if (!active) return;
		if (active.url !== selectedUrl) setSelectedUrl(active.url);
	}, [active, selectedUrl]);

	useEffect(() => {
		if (!active) return;
		let cancelled = false;
		setQrDataUrl(undefined);
		setQrError(undefined);
		void toDataURL(active.url, { width: 176, margin: 1 })
			.then((dataUrl) => {
				if (!cancelled) setQrDataUrl(dataUrl);
			})
			.catch((reason: unknown) => {
				if (!cancelled) setQrError(errorMessage(reason));
			});
		return () => {
			cancelled = true;
		};
	}, [active?.url]);

	if (!active) return null;
	const urlCopyKey = `url:${active.url}`;
	const urlCopied = copiedKey === urlCopyKey;

	return (
		<div className={styles.pairingPanel}>
			{entries.length > 1 && (
				<div className={styles.segmentedTabs} role="tablist" aria-label="ペアリング URL の種類">
					{entries.map((entry) => (
						<button
							key={entry.url}
							type="button"
							role="tab"
							aria-selected={entry.url === active.url}
							className={styles.segmentedTab}
							onClick={() => setSelectedUrl(entry.url)}
						>
							{entry.label}
						</button>
					))}
				</div>
			)}

			<div className={styles.qrStage}>
				<div className={styles.qrFrame}>
					{qrDataUrl ? (
						<img className={styles.qrImage} src={qrDataUrl} alt={`${active.shortLabel} ペアリング用 QR コード`} />
					) : (
						<span className={styles.emptyState}>{qrError ? `QR 生成エラー: ${qrError}` : "QR 生成中…"}</span>
					)}
				</div>
				<div className={styles.pairingDetails}>
					<span className={styles.badge}>{active.label}</span>
					<code className={styles.pairingUrl}>{active.url}</code>
					<button
						type="button"
						className={styles.copyButton}
						onClick={() => onCopy(active.url, `${active.shortLabel} ペアリング URL`, urlCopyKey)}
					>
						<Icon name={urlCopied ? "check" : "copy"} size="inline" />
						<span>{urlCopied ? "コピー済み" : "URL をコピー"}</span>
					</button>
				</div>
			</div>
		</div>
	);
}

export function DeviceTokensSettings({
	busy,
	onNotice,
	onError,
}: {
	busy: boolean;
	onNotice: (message: string) => void;
	onError: (message: string) => void;
}) {
	const scopeHeadingId = useId();
	const [tokens, setTokens] = useState<DeviceTokenRecord[]>([]);
	const [loading, setLoading] = useState(true);
	const [localBusy, setLocalBusy] = useState(false);
	const [forbidden, setForbidden] = useState(false);
	const [loadError, setLoadError] = useState<string>();

	const [formOpen, setFormOpen] = useState(false);
	const [confirmRevokeId, setConfirmRevokeId] = useState<string>();
	const [name, setName] = useState("");
	const [scope, setScope] = useState<DeviceTokenScope>("approve-only");
	const [formError, setFormError] = useState<string>();
	const [issued, setIssued] = useState<DeviceTokenIssueResponse>();
	const [copiedKey, setCopiedKey] = useState<string>();
	const copyTimerRef = useRef<number | undefined>(undefined);

	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
		};
	}, []);

	const loadTokens = useCallback(async (signal?: AbortSignal) => {
		setLoading(true);
		setLoadError(undefined);
		setForbidden(false);
		try {
			const response = await api<DeviceTokensListResponse>("/api/device-tokens", { signal });
			if (signal?.aborted) return;
			setTokens(response.tokens);
		} catch (reason: unknown) {
			if (signal?.aborted) return;
			if (reason instanceof ApiError && reason.status === 403) {
				setForbidden(true);
			} else {
				setLoadError(errorMessage(reason));
			}
		} finally {
			if (!signal?.aborted) setLoading(false);
		}
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		void loadTokens(controller.signal);
		return () => controller.abort();
	}, [loadTokens]);

	const disabled = busy || localBusy;

	const handleCopy = useCallback(
		(text: string, label: string, key: string) => {
			if (!navigator.clipboard?.writeText) {
				onError(`${label} のコピーに失敗しました。手動で選択してコピーしてください。`);
				return;
			}
			void navigator.clipboard.writeText(text).then(
				() => {
					setCopiedKey(key);
					if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
					copyTimerRef.current = window.setTimeout(() => {
						setCopiedKey((current) => (current === key ? undefined : current));
					}, 1800);
					onNotice(`${label} をクリップボードにコピーしました。`);
				},
				(reason: unknown) => onError(`${label} のコピーに失敗しました。詳細: ${errorMessage(reason)}`),
			);
		},
		[onError, onNotice],
	);

	function closeForm() {
		setFormOpen(false);
		setName("");
		setScope("approve-only");
		setFormError(undefined);
	}

	function handleScopeKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
		let nextIndex = -1;
		if (event.key === "ArrowRight" || event.key === "ArrowDown") {
			nextIndex = (index + 1) % SCOPE_OPTIONS.length;
		} else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
			nextIndex = (index - 1 + SCOPE_OPTIONS.length) % SCOPE_OPTIONS.length;
		}
		if (nextIndex < 0) return;
		event.preventDefault();
		const target = SCOPE_OPTIONS[nextIndex];
		if (!target) return;
		setScope(target.value);
		const group = event.currentTarget.closest('[role="radiogroup"]');
		const radios = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
		radios?.[nextIndex]?.focus();
	}

	async function handleIssue(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setFormError(undefined);
		const trimmed = name.trim();
		if (!trimmed) {
			setFormError("デバイス名を入力してください。");
			return;
		}
		if (trimmed.length > 120) {
			setFormError("デバイス名は 120 文字以内で入力してください。");
			return;
		}
		setLocalBusy(true);
		try {
			const response = await command<DeviceTokenIssueResponse>("/api/device-tokens", {
				name: trimmed,
				scope,
			});
			setIssued(response);
			setTokens((current) => [...current, response.record]);
			closeForm();
			onNotice(`デバイストークン "${response.record.name}" を発行しました。`);
		} catch (reason: unknown) {
			if (reason instanceof ApiError && reason.status === 403) {
				setForbidden(true);
			} else {
				const msg = errorMessage(reason);
				setFormError(msg);
				onError(`デバイストークンの発行に失敗しました。詳細: ${msg}`);
			}
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleRevoke(record: DeviceTokenRecord) {
		setLocalBusy(true);
		try {
			await api<{ revoked: boolean }>(`/api/device-tokens/${encodeURIComponent(record.id)}`, {
				method: "DELETE",
			});
			setTokens((current) => current.filter((entry) => entry.id !== record.id));
			setConfirmRevokeId(undefined);
			setIssued((current) => (current?.record.id === record.id ? undefined : current));
			onNotice(`デバイストークン "${record.name}" を無効化しました。`);
		} catch (reason: unknown) {
			if (reason instanceof ApiError && reason.status === 403) {
				setForbidden(true);
			} else {
				onError(`デバイストークンの無効化に失敗しました。詳細: ${errorMessage(reason)}`);
			}
		} finally {
			setLocalBusy(false);
		}
	}

	const selectedScopeMeta = SCOPE_OPTIONS.find((option) => option.value === scope);
	const tokenCopied = copiedKey === "token";

	return (
		<>
			<h3>リモート・端末設定</h3>
			<p className="settings-description">
				スマートフォンや別端末から LAN 経由で接続するためのデバイストークンとペアリング用 QR コードを管理します。
			</p>

			{forbidden ? (
				<p className="settings-next-action" role="alert">
					現在のセッションにはフルアクセス権限（<code>full</code>）がないため、デバイストークンを管理できません。
					ホスト端末（ローカル）またはフルアクセス権限のトークンで開き直してください。
				</p>
			) : (
				<>
					<p className="settings-state">発行済み {tokens.length} 台</p>

					{loadError && (
						<p className={styles.errorBox} role="alert">
							トークン一覧の読み込みに失敗しました。詳細: {loadError}
						</p>
					)}

					{issued && (
						<section className={styles.issuedPanel} aria-label="発行されたデバイストークン">
							<div className={styles.issuedHeader}>
								<div className={styles.issuedTitleBlock}>
									<h4 className={styles.issuedTitle}>
										新規発行: {issued.record.name}（{SCOPE_LABELS[issued.record.scope]}）
									</h4>
									<p className={styles.issuedWarning}>
										このトークンは再表示されません。今すぐコピーするか、QR コードを端末で読み取ってください。
									</p>
								</div>
								<button
									type="button"
									className={styles.iconButton}
									aria-label="発行結果を閉じる"
									onClick={() => setIssued(undefined)}
								>
									<Icon name="close" size="inline" />
								</button>
							</div>

							<div className={styles.secretRow}>
								<code className={styles.secretValue}>{issued.token}</code>
								<button
									type="button"
									className={styles.copyButton}
									onClick={() => handleCopy(issued.token, "デバイストークン", "token")}
								>
									<Icon name={tokenCopied ? "check" : "copy"} size="inline" />
									<span>{tokenCopied ? "コピー済み" : "トークンをコピー"}</span>
								</button>
							</div>

							{issued.pairingUrls.length > 0 && (
								<PairingQrPanel
									key={issued.record.id}
									urls={issued.pairingUrls}
									copiedKey={copiedKey}
									onCopy={handleCopy}
								/>
							)}
						</section>
					)}

					<section className="settings-section" aria-label="発行済みデバイストークン">
						<div className={styles.headerRow}>
							<h4>発行済み端末</h4>
							<div className={styles.headerActions}>
								<button
									type="button"
									className={styles.iconButton}
									disabled={disabled || loading}
									aria-label="端末一覧を再読み込み"
									title="再読み込み"
									onClick={() => void loadTokens()}
								>
									<Icon name="refresh" size="inline" />
								</button>
								<button
									type="button"
									disabled={disabled}
									aria-expanded={formOpen}
									onClick={() => (formOpen ? closeForm() : setFormOpen(true))}
								>
									<Icon name="plus" size="inline" /> 新しい端末を追加
								</button>
							</div>
						</div>

						{loading && tokens.length === 0 ? (
							<p className={styles.emptyState} role="status">
								読み込み中…
							</p>
						) : tokens.length === 0 ? (
							<div className={styles.emptyCard}>
								<p className={styles.emptyTitle}>発行済みの端末はありません。</p>
								<p className={styles.emptyState}>
									スマートフォンや別 PC を追加すると、QR コードで簡単にペアリングできます。
								</p>
								<button
									type="button"
									className="appearance-primary-btn"
									disabled={disabled}
									onClick={() => setFormOpen(true)}
								>
									<Icon name="plus" size="inline" /> 新しい端末を追加
								</button>
							</div>
						) : (
							<div className={styles.tokenList}>
								{tokens.map((token) => {
									const confirmingRevoke = confirmRevokeId === token.id;
									return (
										<article key={token.id} className={styles.tokenCard}>
											<div className={styles.tokenIdentity}>
												<div className={styles.tokenTitleRow}>
													<span className={styles.tokenName}>{token.name}</span>
													<span className={scopeBadgeClass(token.scope)}>{SCOPE_LABELS[token.scope]}</span>
												</div>
												<div className={styles.tokenMeta}>
													<span>発行: {formatDate(token.createdAt)}</span>
													<span>最終利用: {token.lastUsedAt ? formatDate(token.lastUsedAt) : "未使用"}</span>
												</div>
											</div>
											{confirmingRevoke ? (
												<span className={styles.confirmGroup}>
													<button
														type="button"
														className={styles.confirmDangerButton}
														disabled={disabled}
														aria-label={`${token.name} を本当に無効化`}
														onClick={() => void handleRevoke(token)}
													>
														本当に無効化
													</button>
													<button
														type="button"
														disabled={disabled}
														onClick={() => setConfirmRevokeId(undefined)}
													>
														キャンセル
													</button>
												</span>
											) : (
												<button
													type="button"
													className="danger"
													disabled={disabled}
													aria-label={`${token.name} を無効化`}
													onClick={() => setConfirmRevokeId(token.id)}
												>
													<Icon name="trash" size="inline" /> 無効化
												</button>
											)}
										</article>
									);
								})}
							</div>
						)}
					</section>

					{formOpen && (
						<form className="settings-section" onSubmit={(event) => void handleIssue(event)} noValidate>
							<div className={styles.headerRow}>
								<h4>新しい端末を追加</h4>
								<button type="button" className={styles.iconButton} aria-label="フォームを閉じる" onClick={closeForm}>
									<Icon name="close" size="inline" />
								</button>
							</div>

							<label>
								デバイス名
								<input
									type="text"
									value={name}
									maxLength={120}
									onChange={(event) => setName(event.currentTarget.value)}
									placeholder="例: iPhone, iPad, 自宅 PC"
									disabled={disabled}
									required
								/>
							</label>

							<div className={styles.scopeSection}>
								<span className={styles.scopeHeading} id={scopeHeadingId}>
									権限スコープ
								</span>
								<div className={styles.scopeGrid} role="radiogroup" aria-labelledby={scopeHeadingId}>
									{SCOPE_OPTIONS.map((option, index) => {
										const selected = scope === option.value;
										return (
											<button
												key={option.value}
												type="button"
												role="radio"
												aria-checked={selected}
												tabIndex={selected ? 0 : -1}
												disabled={disabled}
												className={`${styles.scopeCard} ${selected ? styles.scopeCardSelected : ""}`}
												onClick={() => setScope(option.value)}
												onKeyDown={(event) => handleScopeKeyDown(event, index)}
											>
												<span className={styles.scopeCardTop}>
													<span className={`${styles.scopeDot} ${option.dotClass}`} aria-hidden="true" />
													<span className={styles.scopeCardTitle}>{option.label}</span>
													{option.recommended && <span className={styles.recommendedPill}>推奨</span>}
												</span>
												<span className={styles.scopeCardDesc}>{option.description}</span>
											</button>
										);
									})}
								</div>
							</div>

							{formError && (
								<p className={styles.errorBox} role="alert">
									{formError}
								</p>
							)}

							<div className="settings-form-footer">
								<p className="settings-inline-status">
									選択中: {selectedScopeMeta?.label ?? scope}
								</p>
								<div className="settings-actions">
									<button type="button" disabled={disabled} onClick={closeForm}>
										キャンセル
									</button>
									<button type="submit" disabled={disabled}>
										トークンを発行
									</button>
								</div>
							</div>
						</form>
					)}
				</>
			)}
		</>
	);
}
