import { useCallback, useEffect, useMemo, useState } from "react";
import type { RecoveryAction, RecoveryActionResult, RecoveryStatus } from "../../shared/recovery.ts";
import { api, command, errorMessage } from "../api.ts";
import styles from "./RecoveryMode.module.css";

const STATUS_URL = "/api/recovery/status";
const ACTION_URL = "/api/recovery/action";

const STATUS_LABELS = {
	enabled: "有効",
	disabled: "無効",
	failed: "読み込み失敗",
	blocked: "依存不足",
} as const;

type Filter = "all" | "issues" | "external" | "disabled";

export interface RecoveryModeViewProps {
	autoReason?: string;
	onExit?: () => void;
}

export function RecoveryModeView({ autoReason, onExit }: RecoveryModeViewProps) {
	const [status, setStatus] = useState<RecoveryStatus>();
	const [error, setError] = useState<string>();
	const [notice, setNotice] = useState<{ message: string; restartRecommended: boolean }>();
	const [busy, setBusy] = useState(false);
	const [filter, setFilter] = useState<Filter>("all");
	const [confirmReset, setConfirmReset] = useState(false);

	const loadStatus = useCallback(async (signal?: AbortSignal) => {
		setError(undefined);
		try {
			const next = await api<RecoveryStatus>(STATUS_URL, { signal });
			if (!signal?.aborted) setStatus(next);
		} catch (reason: unknown) {
			if (!signal?.aborted) setError(errorMessage(reason));
		}
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		void loadStatus(controller.signal);
		return () => controller.abort();
	}, [loadStatus]);

	async function runAction(action: RecoveryAction) {
		setBusy(true);
		setError(undefined);
		setNotice(undefined);
		setConfirmReset(false);
		try {
			const result = await command<RecoveryActionResult>(ACTION_URL, action, "POST");
			setStatus(result.status);
			setNotice({ message: result.message, restartRecommended: result.restartRecommended });
		} catch (reason: unknown) {
			setError(errorMessage(reason));
		} finally {
			setBusy(false);
		}
	}

	const counts = useMemo(() => {
		if (!status) return { total: 0, issues: 0, external: 0, disabled: 0 };
		let issues = 0;
		let external = 0;
		let disabled = 0;
		for (const entry of status.entries) {
			if (entry.status === "failed" || entry.status === "blocked" || entry.lastError) issues++;
			if (entry.source === "external" || entry.module) external++;
			if (!entry.enabled) disabled++;
		}
		return { total: status.entries.length, issues, external, disabled };
	}, [status]);

	const filteredEntries = useMemo(() => {
		if (!status) return [];
		return status.entries.filter((entry) => {
			if (filter === "issues") return entry.status === "failed" || entry.status === "blocked" || Boolean(entry.lastError);
			if (filter === "external") return entry.source === "external" || Boolean(entry.module);
			if (filter === "disabled") return !entry.enabled;
			return true;
		});
	}, [status, filter]);

	return (
		<main className={styles.root} aria-label="hCode リカバリーモード" aria-busy={busy}>
			<div className={styles.topBar}>
				<div className={styles.topBarTitle}>
					<span>hCode RECOVERY UTILITY</span>
					<span className={styles.topBarTag}>ALWAYS-ON SAFE MODE</span>
				</div>
				<span>PLUGIN / STATE DIAGNOSTICS</span>
			</div>
			<div className={styles.container}>
				<section className={styles.frame}>
					<header className={styles.header}>
						<div className={styles.titleGroup}>
							<h1>=== プラグイン設定の復旧 ===</h1>
							<p className={styles.subtitle}>
								プラグイン設定ミスや破損で通常画面が使えない場合でも、このユーティリティから修復できます。
							</p>
						</div>
						<div className={styles.headerActions}>
							<button type="button" className={styles.btn} disabled={busy} onClick={() => void loadStatus()}>
								[ 状態を更新 ]
							</button>
							<button
								type="button"
								className={`${styles.btn} ${styles.btnPrimary}`}
								disabled={busy}
								onClick={() => {
									if (onExit) onExit();
									else window.location.assign("/");
								}}
							>
								[ 通常画面に戻る ]
							</button>
						</div>
					</header>

					{(status?.reason ?? autoReason) && (
						<div
							className={`${styles.banner} ${status?.pluginsJsonCorrupt || autoReason ? styles.bannerDanger : styles.bannerWarning}`}
							role="status"
						>
							<strong>
								{status?.pluginsJsonCorrupt
									? "[!] 設定ファイルが破損しています"
									: status?.reason?.startsWith("--recovery")
										? "[*] セーフモードで起動中です"
										: "[!] リカバリーモードが自動起動しました"}
							</strong>
							<span>{status?.reason ?? autoReason}</span>
							{status?.pluginsJsonPath && <code className={styles.pathCode}>FILE: {status.pluginsJsonPath}</code>}
						</div>
					)}

					{notice && (
						<div className={`${styles.banner} ${styles.bannerSuccess}`} role="status">
							<strong>{notice.restartRecommended ? "[OK] 保存しました（再起動を推奨）" : "[OK] 反映しました"}</strong>
							<span>{notice.message}</span>
						</div>
					)}

					{error && (
						<div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
							<strong>[ERROR]</strong>
							<span>{error}</span>
						</div>
					)}
				</section>

				<section className={styles.card} aria-label="クイック復旧操作">
					<div className={styles.cardHeader}>
						<h2>クイック復旧</h2>
						<span>よく起きる設定トラブルを 1 操作で修復します</span>
					</div>
					<div className={styles.actionsGrid}>
						<div className={styles.actionBox}>
							<div>
								<h3>標準 UI を復旧</h3>
								<p>ワークスペース UI とプラグイン管理を再度有効にし、競合する外部アプリ画面を無効化します。</p>
							</div>
							<div className={styles.buttonRow}>
								<button
									type="button"
									className={`${styles.btn} ${styles.btnPrimary}`}
									disabled={busy}
									onClick={() => void runAction({ op: "enable-core-ui" })}
								>
									標準 UI を有効化
								</button>
							</div>
						</div>

						<div className={styles.actionBox}>
							<div>
								<h3>外部プラグインをすべて無効化</h3>
								<p>ローカル登録した外部プラグインだけを無効化し、組み込み設定はそのまま残します。</p>
							</div>
							<div className={styles.buttonRow}>
								<button
									type="button"
									className={styles.btn}
									disabled={busy || status?.pluginsJsonCorrupt}
									onClick={() => void runAction({ op: "disable-external" })}
								>
									外部プラグインを無効化
								</button>
							</div>
						</div>

						{status?.stateJsonCorrupt && (
							<div className={styles.actionBox}>
								<div>
									<h3>破損した state.json をリセット</h3>
									<p>
										会話インデックス（state.json）の読み込みに失敗しています。バックアップを退避してから初期状態に戻します。
									</p>
								</div>
								<div className={styles.buttonRow}>
									<button
										type="button"
										className={`${styles.btn} ${styles.btnDanger}`}
										disabled={busy}
										onClick={() => void runAction({ op: "reset-state" })}
									>
										state.json をリセット
									</button>
								</div>
							</div>
						)}

						{status?.hasCreatorBackup && (
							<div className={styles.actionBox}>
								<div>
									<h3>Creator バックアップから復元</h3>
									<p>
										Creator Mode でプラグインを導入する直前の plugins.json に戻します
										{status.creatorBackupCreatedAt ? `（${status.creatorBackupCreatedAt}）` : ""}。
									</p>
								</div>
								<div className={styles.buttonRow}>
									<button
										type="button"
										className={styles.btn}
										disabled={busy}
										onClick={() => void runAction({ op: "rollback-creator" })}
									>
										バックアップから復元
									</button>
								</div>
							</div>
						)}

						<div className={styles.actionBox}>
							<div>
								<h3>plugins.json を初期状態にリセット</h3>
								<p>現在の plugins.json をバックアップ退避したうえで、すべての設定を既定状態に戻します。</p>
							</div>
							<div className={styles.buttonRow}>
								{confirmReset ? (
									<>
										<button
											type="button"
											className={`${styles.btn} ${styles.btnDanger}`}
											disabled={busy}
											onClick={() => void runAction({ op: "reset-plugins" })}
										>
											リセットを実行
										</button>
										<button
											type="button"
											className={styles.btn}
											disabled={busy}
											onClick={() => setConfirmReset(false)}
										>
											キャンセル
										</button>
									</>
								) : (
									<button
										type="button"
										className={`${styles.btn} ${styles.btnDanger}`}
										disabled={busy}
										onClick={() => setConfirmReset(true)}
									>
										初期状態にリセット
									</button>
								)}
							</div>
						</div>
					</div>
				</section>

				<section className={styles.card} aria-label="プラグイン一覧">
					<div className={styles.cardHeader}>
						<h2>プラグイン一覧</h2>
						{status && <span>全 {counts.total} 件 / 稼働中 {status.activeIds.length} 件</span>}
					</div>
					<div className={styles.filters} role="group" aria-label="プラグイン絞り込み">
						<button type="button" className={styles.filterBtn} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
							すべて ({counts.total})
						</button>
						<button type="button" className={styles.filterBtn} aria-pressed={filter === "issues"} onClick={() => setFilter("issues")}>
							問題あり ({counts.issues})
						</button>
						<button type="button" className={styles.filterBtn} aria-pressed={filter === "external"} onClick={() => setFilter("external")}>
							外部 ({counts.external})
						</button>
						<button type="button" className={styles.filterBtn} aria-pressed={filter === "disabled"} onClick={() => setFilter("disabled")}>
							無効 ({counts.disabled})
						</button>
					</div>

					{!status ? (
						<p className={styles.empty} role="status">
							リカバリー情報を読み込んでいます…
						</p>
					) : filteredEntries.length === 0 ? (
						<p className={styles.empty}>該当するプラグインはありません。</p>
					) : (
						<ul className={styles.list}>
							{filteredEntries.map((entry) => (
								<li key={entry.id} className={styles.listItem}>
									<div className={styles.itemBody}>
										<div className={styles.itemTitleRow}>
											<strong>{entry.label ?? entry.title}</strong>
											<code className={styles.itemId}>{entry.id}</code>
											{entry.locked && <span className={`${styles.badge} ${styles.badgeLocked}`}>常時有効</span>}
											{entry.status === "failed" && <span className={`${styles.badge} ${styles.badgeFailed}`}>読み込み失敗</span>}
											{entry.status === "blocked" && <span className={`${styles.badge} ${styles.badgeBlocked}`}>依存不足</span>}
										</div>
										<div className={styles.itemMeta}>
											{entry.source === "built-in" ? "組み込み" : "外部"} · 実行状態: {STATUS_LABELS[entry.status]} · 設定:{" "}
											{entry.enabled ? "有効" : "無効"}
											{entry.module ? ` · ${entry.module}` : ""}
										</div>
										{entry.reason && <p className={styles.itemReason}>{entry.reason}</p>}
										{entry.lastError && entry.lastError !== entry.reason && (
											<p className={styles.itemReason}>直近エラー: {entry.lastError}</p>
										)}
									</div>
									<div className={styles.itemActions}>
										{entry.module && !entry.locked && (
											<button
												type="button"
												className={`${styles.btn} ${styles.btnDanger}`}
												disabled={busy || status.pluginsJsonCorrupt}
												onClick={() => void runAction({ op: "remove", id: entry.id })}
											>
												登録解除
											</button>
										)}
										<button
											type="button"
											className={styles.btn}
											disabled={busy || entry.locked || !entry.canEnable || status.pluginsJsonCorrupt}
											onClick={() => void runAction({ op: "toggle", id: entry.id, enabled: !entry.enabled })}
										>
											{entry.locked ? "固定" : entry.enabled ? "無効化" : "有効化"}
										</button>
									</div>
								</li>
							))}
						</ul>
					)}
				</section>
			</div>
			<footer className={styles.footerBar}>
				<span>hCode Recovery Mode (recovery-mode: LOCKED)</span>
				<span>
					ACTIVE: {status?.activeIds.length ?? 0} / TOTAL: {counts.total}
				</span>
			</footer>
		</main>
	);
}
