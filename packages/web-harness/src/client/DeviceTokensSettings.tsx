import { toDataURL } from "qrcode";
import { type FormEvent, useCallback, useEffect, useState } from "react";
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

const SCOPE_OPTIONS: readonly { value: DeviceTokenScope; label: string; description: string }[] = [
	{
		value: "read-only",
		label: "読み取り専用",
		description: "閲覧のみ許可し、操作・承認・編集を禁止します。",
	},
	{
		value: "approve-only",
		label: "承認のみ",
		description: "閲覧に加え、承認確認への応答と実行中セッションの緊急停止を許可します。",
	},
	{
		value: "full",
		label: "フルアクセス",
		description: "すべての操作とトークン管理を許可します。",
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

function PairingQrCard({
	url,
	onCopy,
}: {
	url: string;
	onCopy: (text: string, label: string) => void;
}) {
	const [qrDataUrl, setQrDataUrl] = useState<string>();
	const [qrError, setQrError] = useState<string>();
	const loopback = isLoopbackUrl(url);
	const kindLabel = loopback ? "ローカル（loopback）" : "LAN";

	useEffect(() => {
		let cancelled = false;
		setQrDataUrl(undefined);
		setQrError(undefined);
		void toDataURL(url, { width: 156, margin: 1 })
			.then((dataUrl) => {
				if (!cancelled) setQrDataUrl(dataUrl);
			})
			.catch((reason: unknown) => {
				if (!cancelled) setQrError(errorMessage(reason));
			});
		return () => {
			cancelled = true;
		};
	}, [url]);

	return (
		<div className={styles.pairingCard}>
			<div className={styles.pairingMeta}>
				<div className={styles.pairingLabelRow}>
					<span className={styles.badge}>{kindLabel}</span>
					<button type="button" onClick={() => onCopy(url, `${kindLabel} ペアリング URL`)}>
						<Icon name="copy" size="inline" /> コピー
					</button>
				</div>
				<code className={styles.pairingUrl}>{url}</code>
				{qrError && <span className={styles.emptyState}>QR 生成エラー: {qrError}</span>}
			</div>
			{qrDataUrl && (
				<img className={styles.qrImage} src={qrDataUrl} alt={`${kindLabel} ペアリング用 QR コード`} />
			)}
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
	const [tokens, setTokens] = useState<DeviceTokenRecord[]>([]);
	const [loading, setLoading] = useState(true);
	const [localBusy, setLocalBusy] = useState(false);
	const [forbidden, setForbidden] = useState(false);
	const [loadError, setLoadError] = useState<string>();

	const [name, setName] = useState("");
	const [scope, setScope] = useState<DeviceTokenScope>("approve-only");
	const [formError, setFormError] = useState<string>();
	const [issued, setIssued] = useState<DeviceTokenIssueResponse>();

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
		(text: string, label: string) => {
			if (!navigator.clipboard?.writeText) {
				onError(`${label} のコピーに失敗しました。手動で選択してコピーしてください。`);
				return;
			}
			void navigator.clipboard.writeText(text).then(
				() => onNotice(`${label} をクリップボードにコピーしました。`),
				(reason: unknown) => onError(`${label} のコピーに失敗しました。詳細: ${errorMessage(reason)}`),
			);
		},
		[onError, onNotice],
	);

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
			setName("");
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

	return (
		<div className={styles.root}>
			<h3>リモート・端末設定</h3>
			<p className="settings-description">
				スマートフォンや別端末から LAN 経由で接続するためのデバイストークンとペアリング用 QR コードを管理します。
			</p>

			{forbidden && (
				<p className={styles.noticeBox} role="alert">
					現在のセッションにはフルアクセス権限（<code>full</code>）がないため、デバイストークンを管理できません。
					ホスト端末（ローカル）またはフルアクセス権限のトークンで開き直してください。
				</p>
			)}

			{loadError && !forbidden && (
				<p className={styles.noticeBox} role="alert">
					トークン一覧の読み込みに失敗しました。詳細: {loadError}
				</p>
			)}

			{issued && (
				<section className={styles.issuedPanel} aria-label="発行されたデバイストークン">
					<div className={styles.issuedHeader}>
						<div>
							<h4 className={styles.issuedTitle}>
								新規発行: {issued.record.name}（{SCOPE_LABELS[issued.record.scope]}）
							</h4>
							<p className={styles.issuedWarning}>
								このトークンは再表示されません。今すぐコピーするか QR コードを端末で読み取ってください。
							</p>
						</div>
						<button type="button" onClick={() => setIssued(undefined)}>
							閉じる
						</button>
					</div>

					<div className={styles.secretRow}>
						<code className={styles.secretValue}>{issued.token}</code>
						<button type="button" onClick={() => handleCopy(issued.token, "デバイストークン")}>
							<Icon name="copy" size="inline" /> トークンをコピー
						</button>
					</div>

					<div className={styles.pairingList}>
						{issued.pairingUrls.map((url) => (
							<PairingQrCard key={url} url={url} onCopy={handleCopy} />
						))}
					</div>
				</section>
			)}

			{!forbidden && (
				<>
					<section className="settings-section" aria-label="発行済みデバイストークン">
						<div className={styles.headerRow}>
							<h4>発行済みトークン ({tokens.length})</h4>
							<button type="button" disabled={disabled || loading} onClick={() => void loadTokens()}>
								<Icon name="refresh" size="inline" /> 再読み込み
							</button>
						</div>

						{loading && tokens.length === 0 ? (
							<p className={styles.emptyState} role="status">
								読み込み中…
							</p>
						) : tokens.length === 0 ? (
							<p className={styles.emptyState}>発行済みのデバイストークンはありません。</p>
						) : (
							<div className={styles.tokenList}>
								{tokens.map((token) => (
									<article key={token.id} className={styles.tokenCard}>
										<div className={styles.tokenIdentity}>
											<div className={styles.tokenTitleRow}>
												<span className={styles.tokenName}>{token.name}</span>
												<span className={scopeBadgeClass(token.scope)}>
													{SCOPE_LABELS[token.scope]}
												</span>
											</div>
											<div className={styles.tokenMeta}>
												<span>発行: {formatDate(token.createdAt)}</span>
												<span>最終利用: {token.lastUsedAt ? formatDate(token.lastUsedAt) : "未使用"}</span>
											</div>
										</div>
										<button
											type="button"
											className="danger"
											disabled={disabled}
											aria-label={`${token.name} を無効化`}
											onClick={() => void handleRevoke(token)}
										>
											<Icon name="trash" size="inline" /> 無効化
										</button>
									</article>
								))}
							</div>
						)}
					</section>

					<form className="settings-section" onSubmit={(event) => void handleIssue(event)} noValidate>
						<h4>新しいデバイストークンを発行</h4>
						{formError && (
							<p className={styles.formError} role="alert">
								{formError}
							</p>
						)}
						<div className={styles.formGrid}>
							<label>
								<span>デバイス名</span>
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
							<label>
								<span>権限スコープ</span>
								<select
									value={scope}
									onChange={(event) => setScope(event.currentTarget.value as DeviceTokenScope)}
									disabled={disabled}
								>
									{SCOPE_OPTIONS.map((option) => (
										<option key={option.value} value={option.value}>
											{option.label}
										</option>
									))}
								</select>
							</label>
						</div>
						{selectedScopeMeta && <p className={styles.emptyState}>{selectedScopeMeta.description}</p>}
						<div className={styles.formActions}>
							<button type="submit" disabled={disabled}>
								トークンを発行
							</button>
						</div>
					</form>
				</>
			)}
		</div>
	);
}
