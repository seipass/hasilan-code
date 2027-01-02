import { type FormEvent, useEffect, useRef, useState } from "react";
import { parseSudoAuthPayload } from "../shared/sudo-askpass.ts";
import type { PluginCustomSurface, SurfaceAction } from "../shared/surfaces.ts";
import { errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import { preferences } from "./preferences.ts";
import styles from "./SudoAskpassCard.module.css";

function formatCacheDuration(seconds: number): string {
	if (seconds % 60 === 0) return `${seconds / 60} 分間`;
	return `${seconds} 秒間`;
}

export function SudoAskpassCard({
	surface,
	onAction,
}: {
	surface: PluginCustomSurface;
	onAction?: (surfaceId: string, action: SurfaceAction) => Promise<void>;
}) {
	const data = parseSudoAuthPayload(surface.payload);
	const isPending = surface.status === "pending";
	const [password, setPassword] = useState("");
	const [remember, setRemember] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState<string>();
	const notifiedRef = useRef<string | undefined>(undefined);

	useEffect(() => {
		setPassword("");
		setRemember(false);
		setError(undefined);
	}, [surface.surfaceId]);

	// Notify the user when a background tab/window is waiting for sudo authentication.
	useEffect(() => {
		if (!isPending || notifiedRef.current === surface.surfaceId) return;
		notifiedRef.current = surface.surfaceId;
		const notificationsEnabled = preferences.getItem("pi-web-notifications") === "true";
		if (
			!notificationsEnabled ||
			typeof document === "undefined" ||
			!document.hidden ||
			typeof Notification === "undefined" ||
			Notification.permission !== "granted"
		) {
			return;
		}
		const notification = new Notification("sudo パスワードの入力が必要です", {
			body: data.command,
			tag: `hasilan-sudo-${surface.surfaceId}`,
		});
		notification.onclick = () => {
			window.focus();
			notification.close();
		};
	}, [isPending, surface.surfaceId, data.command]);

	async function handleSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!isPending || submitting || !onAction) return;
		if (!password) {
			setError("パスワードを入力してください。");
			return;
		}
		const secret = password;
		setSubmitting(true);
		setError(undefined);
		setPassword("");
		try {
			await onAction(surface.surfaceId, {
				type: "plugin_action",
				action: "submit",
				payload: { password: secret, remember },
			});
		} catch (reason) {
			setError(errorMessage(reason));
		} finally {
			setSubmitting(false);
		}
	}

	async function handleCancel() {
		if (!isPending || submitting || !onAction) return;
		setSubmitting(true);
		setError(undefined);
		setPassword("");
		try {
			await onAction(surface.surfaceId, {
				type: "plugin_action",
				action: "cancel",
				payload: { reason: "ユーザーによりキャンセルされました。" },
			});
		} catch (reason) {
			setError(errorMessage(reason));
		} finally {
			setSubmitting(false);
		}
	}

	const statusLabel =
		surface.status === "pending"
			? "入力待ち"
			: surface.status === "approved"
				? "認証送信済み"
				: "中断";

	return (
		<section
			className={`${styles.card} ${isPending ? styles.cardPending : styles.cardSettled}`}
			aria-label={surface.title ?? "sudo パスワード入力"}
			aria-live={isPending ? "polite" : undefined}
			onKeyDown={(event) => {
				if (!isPending || submitting || event.nativeEvent.isComposing) return;
				if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					void handleCancel();
				}
			}}
		>
			<header className={styles.header}>
				<div className={styles.titleGroup}>
					<span className={`${styles.badge} ${styles.badgeAccent}`}>hCode</span>
					<span className={styles.badge}>sudo 認証</span>
					<strong className={styles.title}>{surface.title ?? "sudo パスワード入力"}</strong>
				</div>
				<span
					className={`${styles.status} ${
						isPending
							? styles.statusPending
							: surface.status === "cancelled"
								? styles.statusCancelled
								: ""
					}`}
				>
					{statusLabel}
				</span>
			</header>

			{data.retryMessage && (
				<p className={styles.retryBanner} role="alert">
					{data.retryMessage}
				</p>
			)}

			<div className={styles.commandWrap}>
				<div className={styles.cwdRow}>
					<span className={styles.cwdText}>{data.cwd || "sudo"}</span>
					<button
						type="button"
						className={styles.copyBtn}
						onClick={() => {
							void navigator.clipboard?.writeText(data.command).then(() => {
								setCopied(true);
								window.setTimeout(() => setCopied(false), 1600);
							});
						}}
					>
						<Icon name={copied ? "check" : "copy"} size="inline" />
						<span>{copied ? "コピー済み" : "コピー"}</span>
					</button>
				</div>
				<pre className={styles.commandPre}>
					<code>{data.command}</code>
				</pre>
			</div>

			{isPending ? (
				<form className={styles.form} onSubmit={(event) => void handleSubmit(event)}>
					<label className={styles.inputLabel}>
						<span>{data.prompt || "sudo パスワード"}</span>
						<input
							className={styles.passwordInput}
							type="password"
							autoComplete="off"
							autoFocus
							placeholder="パスワードを入力…"
							value={password}
							disabled={submitting || !onAction}
							onChange={(event) => setPassword(event.currentTarget.value)}
						/>
					</label>

					<label className={styles.rememberRow}>
						<input
							type="checkbox"
							checked={remember}
							disabled={submitting || !onAction}
							onChange={(event) => setRemember(event.currentTarget.checked)}
						/>
						<span>この会話で {formatCacheDuration(data.cacheTtlSeconds)}保持（メモリのみ）</span>
					</label>

					<p className={styles.securityNote}>
						入力内容は AI モデル・会話履歴・ディスクには一切保存されず、sudo プロセスのみに渡されます。
					</p>

					<div className={styles.footer}>
						<button type="submit" className={styles.btnPrimary} disabled={submitting || !onAction}>
							<Icon name="check" size="inline" />
							<span>認証して続行</span>
						</button>
						<button
							type="button"
							className={styles.btnQuiet}
							disabled={submitting || !onAction}
							onClick={() => void handleCancel()}
						>
							キャンセル
						</button>
					</div>
				</form>
			) : (
				<p className={styles.settledSummary}>
					{surface.status === "approved"
						? data.remembered
							? `パスワードを送信しました（この会話で ${formatCacheDuration(data.cacheTtlSeconds)}メモリ保持）。`
							: "パスワードを送信しました（••••••••）。"
						: (data.cancelReason ?? "キャンセルされました。")}
				</p>
			)}

			{error && (
				<p className={styles.error} role="alert">
					{error}
				</p>
			)}
		</section>
	);
}
