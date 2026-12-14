import { useCallback, useEffect, useMemo, useState } from "react";
import type {
	RecoveryAction,
	RecoveryActionResult,
	RecoveryFileTarget,
	RecoveryStatus,
} from "../../shared/recovery.ts";
import { api, command, errorMessage } from "../api.ts";
import styles from "./RecoveryMode.module.css";

const STATUS_URL = "/api/recovery/status";
const ACTION_URL = "/api/recovery/action";
const EXPORT_URL = "/api/recovery/export";

const STATUS_LABELS = {
	enabled: "有効",
	disabled: "無効",
	failed: "読み込み失敗",
	blocked: "依存不足",
} as const;

const DIAGNOSTIC_LABELS = {
	ok: "正常",
	missing: "未作成",
	corrupt: "破損",
} as const;

const HEALTH_LABELS = {
	ok: "正常",
	warn: "注意",
	error: "異常",
} as const;

type Tab = "utilities" | "diagnostics" | "plugins";
type Filter = "all" | "issues" | "external" | "disabled";
type ConfirmKey = RecoveryFileTarget | "reset-all-config" | null;

export interface RecoveryModeViewProps {
	autoReason?: string;
	onExit?: () => void;
}

export function RecoveryModeView({ autoReason, onExit }: RecoveryModeViewProps) {
	const [status, setStatus] = useState<RecoveryStatus>();
	const [error, setError] = useState<string>();
	const [notice, setNotice] = useState<{ message: string; restartRecommended: boolean }>();
	const [busy, setBusy] = useState(false);
	const [tab, setTab] = useState<Tab>("utilities");
	const [filter, setFilter] = useState<Filter>("all");
	const [confirmKey, setConfirmKey] = useState<ConfirmKey>(null);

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
		setConfirmKey(null);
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

	async function exportDiagnostics() {
		setBusy(true);
		setError(undefined);
		try {
			const response = await fetch(EXPORT_URL);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const blob = await response.blob();
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = `hcode-diagnostics-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
			document.body.appendChild(link);
			link.click();
			link.remove();
			URL.revokeObjectURL(url);
			setNotice({
				message: "機密情報をマスキングした診断レポート（JSON）を出力しました。",
				restartRecommended: false,
			});
		} catch (reason: unknown) {
			setError(errorMessage(reason));
		} finally {
			setBusy(false);
		}
	}

	const counts = useMemo(() => {
		if (!status) return { total: 0, issues: 0, external: 0, disabled: 0, corruptFiles: 0, healthIssues: 0 };
		let issues = 0;
		let external = 0;
		let disabled = 0;
		for (const entry of status.entries) {
			if (entry.status === "failed" || entry.status === "blocked" || entry.lastError) issues++;
			if (entry.source === "external" || entry.module) external++;
			if (!entry.enabled) disabled++;
		}
		const corruptFiles = status.diagnostics.filter((item) => item.status === "corrupt").length;
		const healthIssues = status.healthChecks.filter((item) => item.status !== "ok").length;
		return { total: status.entries.length, issues, external, disabled, corruptFiles, healthIssues };
	}, [status]);

	const corruptDiagnostics = useMemo(
		() => status?.diagnostics.filter((item) => item.status === "corrupt") ?? [],
		[status],
	);

	const filteredEntries = useMemo(() => {
		if (!status) return [];
		return status.entries.filter((entry) => {
			if (filter === "issues")
				return entry.status === "failed" || entry.status === "blocked" || Boolean(entry.lastError);
			if (filter === "external") return entry.source === "external" || Boolean(entry.module);
			if (filter === "disabled") return !entry.enabled;
			return true;
		});
	}, [status, filter]);

	const handleExit = () => {
		if (onExit) onExit();
		else window.location.assign("/");
	};

	const statusReason = status?.reason ?? autoReason;
	const totalDiagnosticAlerts = counts.corruptFiles + counts.healthIssues;

	return (
		<main className={styles.root} aria-label="hCode リカバリーモード" aria-busy={busy}>
			<div className={styles.container}>
				<header className={styles.header}>
					<div className={styles.headerCopy}>
						<span className={styles.eyebrow}>hCode リカバリーモード</span>
						<h1>システムの復旧</h1>
					</div>
					<div className={styles.headerActions}>
						<button type="button" className={styles.btn} disabled={busy} onClick={() => void exportDiagnostics()}>
							診断レポート出力
						</button>
						<button type="button" className={styles.btn} disabled={busy} onClick={() => void loadStatus()}>
							更新
						</button>
						<button type="button" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy} onClick={handleExit}>
							通常画面に戻る
						</button>
					</div>
				</header>

				<div className={styles.navRow}>
					<div className={styles.segmented} role="tablist" aria-label="表示切替">
						<button
							type="button"
							role="tab"
							className={styles.segmentBtn}
							aria-selected={tab === "utilities"}
							onClick={() => setTab("utilities")}
						>
							復旧操作
						</button>
						<button
							type="button"
							role="tab"
							className={styles.segmentBtn}
							aria-selected={tab === "diagnostics"}
							onClick={() => setTab("diagnostics")}
						>
							環境・ファイル診断{totalDiagnosticAlerts > 0 ? ` (${totalDiagnosticAlerts})` : ""}
						</button>
						<button
							type="button"
							role="tab"
							className={styles.segmentBtn}
							aria-selected={tab === "plugins"}
							onClick={() => setTab("plugins")}
						>
							プラグイン ({counts.total})
						</button>
					</div>
					<span className={styles.metaCount}>
						{status ? `稼働中 ${status.activeIds.length} / ${counts.total}` : "読み込み中…"}
					</span>
				</div>

				{statusReason && (
					<div
						className={`${styles.notice} ${status?.pluginsJsonCorrupt || autoReason || (status?.consecutiveCrashes ?? 0) >= 3 ? styles.noticeDanger : styles.noticeWarning}`}
						role="status"
					>
						<span className={styles.noticeTitle}>
							{status?.pluginsJsonCorrupt
								? "設定ファイルが破損しています"
								: status?.reason?.startsWith("--recovery")
									? "セーフモードで起動中です"
									: "リカバリーモードが自動起動しました"}
						</span>
						<span className={styles.noticeText}>{statusReason}</span>
						{status?.agentDir && <code className={styles.pathCode}>{status.agentDir}</code>}
					</div>
				)}

				{notice && (
					<div className={`${styles.notice} ${styles.noticeSuccess}`} role="status">
						<span className={styles.noticeTitle}>
							{notice.restartRecommended ? "保存しました（再起動を推奨）" : "完了しました"}
						</span>
						<span className={styles.noticeText}>{notice.message}</span>
					</div>
				)}

				{error && (
					<div className={`${styles.notice} ${styles.noticeDanger}`} role="alert">
						<span className={styles.noticeTitle}>操作を実行できませんでした</span>
						<span className={styles.noticeText}>{error}</span>
					</div>
				)}

				{tab === "utilities" ? (
					<>
						{corruptDiagnostics.length > 0 && (
							<ul className={styles.list} aria-label="検出された破損ファイル">
								{corruptDiagnostics.map((item) => (
									<li key={item.target} className={styles.row}>
										<div className={styles.rowCopy}>
											<h2>{item.label} の破損を検出</h2>
											<p>{item.error ?? "読み込みに失敗しました。バックアップ退避してリセットできます。"}</p>
										</div>
										<div className={styles.rowActions}>
											<button
												type="button"
												className={`${styles.btn} ${styles.btnDanger}`}
												disabled={busy}
												onClick={() => void runAction({ op: "reset-file", target: item.target })}
											>
												バックアップして修復
											</button>
										</div>
									</li>
								))}
							</ul>
						)}

						<ul className={styles.list} aria-label="復旧操作">
							<li className={styles.row}>
								<div className={styles.rowCopy}>
									<h2>キャッシュ・一時ファイルを削除</h2>
									<p>最も安全な復旧手順です。一時ファイル・モデルキャッシュ・残留承認を整理します。</p>
								</div>
								<div className={styles.rowActions}>
									<button
										type="button"
										className={styles.btn}
										disabled={busy}
										onClick={() => void runAction({ op: "clear-caches" })}
									>
										整理する
									</button>
								</div>
							</li>

							<li className={styles.row}>
								<div className={styles.rowCopy}>
									<h2>標準 UI を復旧</h2>
									<p>ワークスペース UI とプラグイン管理を有効化し、競合する外部アプリ画面を無効化します。</p>
								</div>
								<div className={styles.rowActions}>
									<button
										type="button"
										className={`${styles.btn} ${styles.btnPrimary}`}
										disabled={busy}
										onClick={() => void runAction({ op: "enable-core-ui" })}
									>
										有効化
									</button>
								</div>
							</li>

							<li className={styles.row}>
								<div className={styles.rowCopy}>
									<h2>外部プラグインをすべて無効化</h2>
									<p>ローカル登録した外部プラグインだけを無効化し、組み込み設定は保持します。</p>
								</div>
								<div className={styles.rowActions}>
									<button
										type="button"
										className={styles.btn}
										disabled={busy || status?.pluginsJsonCorrupt}
										onClick={() => void runAction({ op: "disable-external" })}
									>
										無効化
									</button>
								</div>
							</li>

							{status?.hasLastKnownGood && (
								<li className={styles.row}>
									<div className={styles.rowCopy}>
										<h2>前回の正常起動状態へ戻す</h2>
										<p>
											安定稼働時に自動保存された設定スナップショットへロールバックします
											{status.lastKnownGoodAt ? `（${status.lastKnownGoodAt}）` : ""}。
										</p>
									</div>
									<div className={styles.rowActions}>
										<button
											type="button"
											className={styles.btn}
											disabled={busy}
											onClick={() => void runAction({ op: "rollback-lkg" })}
										>
											復元
										</button>
									</div>
								</li>
							)}

							{status?.hasCreatorBackup && (
								<li className={styles.row}>
									<div className={styles.rowCopy}>
										<h2>Creator バックアップから復元</h2>
										<p>
											プラグイン導入直前の plugins.json に戻します
											{status.creatorBackupCreatedAt ? `（${status.creatorBackupCreatedAt}）` : ""}。
										</p>
									</div>
									<div className={styles.rowActions}>
										<button
											type="button"
											className={styles.btn}
											disabled={busy}
											onClick={() => void runAction({ op: "rollback-creator" })}
										>
											復元
										</button>
									</div>
								</li>
							)}

							<li className={styles.row}>
								<div className={styles.rowCopy}>
									<h2>UI 表示設定をリセット</h2>
									<p>テーマ・フォント・背景画像・画面配置をバックアップ退避して既定状態に戻します。</p>
								</div>
								<div className={styles.rowActions}>
									<button
										type="button"
										className={styles.btn}
										disabled={busy}
										onClick={() => void runAction({ op: "reset-file", target: "ui-preferences" })}
									>
										リセット
									</button>
								</div>
							</li>

							<li className={styles.row}>
								<div className={styles.rowCopy}>
									<h2>全設定を初期状態にリセット</h2>
									<p>プラグイン・全体設定・UI 設定を退避して初期化します（認証情報と会話履歴は保護）。</p>
								</div>
								<div className={styles.rowActions}>
									{confirmKey === "reset-all-config" ? (
										<>
											<button
												type="button"
												className={`${styles.btn} ${styles.btnDanger}`}
												disabled={busy}
												onClick={() => void runAction({ op: "reset-all-config" })}
											>
												実行
											</button>
											<button
												type="button"
												className={styles.btn}
												disabled={busy}
												onClick={() => setConfirmKey(null)}
											>
												キャンセル
											</button>
										</>
									) : (
										<button
											type="button"
											className={`${styles.btn} ${styles.btnDanger}`}
											disabled={busy}
											onClick={() => setConfirmKey("reset-all-config")}
										>
											一括リセット
										</button>
									)}
								</div>
							</li>
						</ul>
					</>
				) : tab === "diagnostics" ? (
					<>
						<ul className={styles.list} aria-label="セルフヘルスチェック">
							{!status ? (
								<li className={styles.empty} role="status">
									診断中…
								</li>
							) : (
								status.healthChecks.map((check) => (
									<li key={check.id} className={styles.pluginRow}>
										<div className={styles.pluginBody}>
											<div className={styles.pluginTitleRow}>
												<span
													className={`${styles.statusDot} ${
														check.status === "ok"
															? styles.statusDotEnabled
															: check.status === "error"
																? styles.statusDotFailed
																: styles.statusDotBlocked
													}`}
													aria-hidden="true"
												/>
												<span className={styles.pluginTitle}>{check.label}</span>
												<span
													className={`${styles.tag} ${
														check.status === "error"
															? styles.tagFailed
															: check.status === "warn"
																? styles.tagBlocked
																: ""
													}`}
												>
													{HEALTH_LABELS[check.status]}
												</span>
											</div>
											<div className={styles.pluginMeta}>{check.detail}</div>
										</div>
									</li>
								))
							)}
						</ul>

						<div className={styles.list}>
							{!status ? (
								<p className={styles.empty} role="status">
									診断中…
								</p>
							) : (
								<ul className={styles.list} style={{ border: 0, borderRadius: 0 }} aria-label="設定・状態ファイル診断">
									{status.diagnostics.map((item) => (
										<li key={item.target} className={styles.pluginRow}>
											<div className={styles.pluginBody}>
												<div className={styles.pluginTitleRow}>
													<span
														className={`${styles.statusDot} ${
															item.status === "ok"
																? styles.statusDotEnabled
																: item.status === "corrupt"
																	? styles.statusDotFailed
																	: ""
														}`}
														aria-hidden="true"
													/>
													<span className={styles.pluginTitle}>{item.label}</span>
													<span className={`${styles.tag} ${item.status === "corrupt" ? styles.tagFailed : ""}`}>
														{DIAGNOSTIC_LABELS[item.status]}
													</span>
													{item.detail && <span className={styles.pluginId}>{item.detail}</span>}
												</div>
												<div className={styles.pluginMeta}>{item.description}</div>
												{item.error && (
													<p className={`${styles.pluginReason} ${styles.pluginReasonError}`}>{item.error}</p>
												)}
											</div>
											<div className={styles.rowActions}>
												{confirmKey === item.target ? (
													<>
														<button
															type="button"
															className={`${styles.btn} ${styles.btnDanger}`}
															disabled={busy}
															onClick={() => void runAction({ op: "reset-file", target: item.target })}
														>
															実行
														</button>
														<button
															type="button"
															className={styles.btn}
															disabled={busy}
															onClick={() => setConfirmKey(null)}
														>
															キャンセル
														</button>
													</>
												) : (
													<button
														type="button"
														className={`${styles.btn} ${item.status === "corrupt" ? styles.btnDanger : ""}`}
														disabled={busy || item.status === "missing"}
														onClick={() => setConfirmKey(item.target)}
													>
														リセット
													</button>
												)}
											</div>
										</li>
									))}
								</ul>
							)}
						</div>
					</>
				) : (
					<>
						<div className={styles.filterBar}>
							<div className={styles.segmented} role="group" aria-label="プラグイン絞り込み">
								<button
									type="button"
									className={styles.segmentBtn}
									aria-pressed={filter === "all"}
									onClick={() => setFilter("all")}
								>
									すべて ({counts.total})
								</button>
								<button
									type="button"
									className={styles.segmentBtn}
									aria-pressed={filter === "issues"}
									onClick={() => setFilter("issues")}
								>
									問題あり ({counts.issues})
								</button>
								<button
									type="button"
									className={styles.segmentBtn}
									aria-pressed={filter === "external"}
									onClick={() => setFilter("external")}
								>
									外部 ({counts.external})
								</button>
								<button
									type="button"
									className={styles.segmentBtn}
									aria-pressed={filter === "disabled"}
									onClick={() => setFilter("disabled")}
								>
									無効 ({counts.disabled})
								</button>
							</div>
						</div>

						<div className={styles.list}>
							{!status ? (
								<p className={styles.empty} role="status">
									読み込み中…
								</p>
							) : filteredEntries.length === 0 ? (
								<p className={styles.empty}>該当するプラグインはありません。</p>
							) : (
								<ul className={styles.list} style={{ border: 0, borderRadius: 0 }} aria-label="プラグイン一覧">
									{filteredEntries.map((entry) => (
										<li key={entry.id} className={styles.pluginRow}>
											<div className={styles.pluginBody}>
												<div className={styles.pluginTitleRow}>
													<span
														className={`${styles.statusDot} ${
															entry.status === "enabled"
																? styles.statusDotEnabled
																: entry.status === "failed"
																	? styles.statusDotFailed
																	: entry.status === "blocked"
																		? styles.statusDotBlocked
																		: ""
														}`}
														aria-hidden="true"
													/>
													<span className={styles.pluginTitle}>{entry.label ?? entry.title}</span>
													<code className={styles.pluginId}>{entry.id}</code>
													{entry.locked && <span className={`${styles.tag} ${styles.tagLocked}`}>常時有効</span>}
													{entry.status === "failed" && (
														<span className={`${styles.tag} ${styles.tagFailed}`}>読み込み失敗</span>
													)}
													{entry.status === "blocked" && (
														<span className={`${styles.tag} ${styles.tagBlocked}`}>依存不足</span>
													)}
												</div>
												<div className={styles.pluginMeta}>
													{entry.source === "built-in" ? "組み込み" : "外部"} · {STATUS_LABELS[entry.status]} · 設定:{" "}
													{entry.enabled ? "有効" : "無効"}
													{entry.module ? ` · ${entry.module}` : ""}
												</div>
												{entry.reason && (
													<p
														className={`${styles.pluginReason} ${entry.status === "failed" ? styles.pluginReasonError : ""}`}
													>
														{entry.reason}
													</p>
												)}
												{entry.lastError && entry.lastError !== entry.reason && (
													<p className={`${styles.pluginReason} ${styles.pluginReasonError}`}>
														直近エラー: {entry.lastError}
													</p>
												)}
											</div>
											<div className={styles.rowActions}>
												{entry.module && !entry.locked && (
													<button
														type="button"
														className={`${styles.btn} ${styles.btnDanger}`}
														disabled={busy || status.pluginsJsonCorrupt}
														onClick={() => void runAction({ op: "remove", id: entry.id })}
													>
														解除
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
						</div>
					</>
				)}

				<footer className={styles.footer}>
					<span>recovery-mode（固定有効） · 会話履歴本体（sessions/）はリセット対象外です</span>
					{status?.lastHealthyAt && <span>前回正常起動: {status.lastHealthyAt.slice(0, 19).replace("T", " ")}</span>}
				</footer>
			</div>
		</main>
	);
}
