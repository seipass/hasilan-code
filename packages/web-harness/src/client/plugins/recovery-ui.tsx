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

type Tab = "utilities" | "plugins";
type Filter = "all" | "issues" | "external" | "disabled";

export interface RecoveryModeViewProps {
	autoReason?: string;
	onExit?: () => void;
}

function IconWindow() {
	return (
		<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
			<rect x="3" y="4" width="18" height="16" rx="2.5" />
			<line x1="3" y1="9" x2="21" y2="9" />
		</svg>
	);
}

function IconPlug() {
	return (
		<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
			<path d="M12 22v-5" />
			<path d="M9 8V2" />
			<path d="M15 8V2" />
			<path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
		</svg>
	);
}

function IconHistory() {
	return (
		<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
			<path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
			<path d="M3 3v5h5" />
			<path d="M12 7v5l3 2" />
		</svg>
	);
}

function IconReset() {
	return (
		<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
			<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
			<path d="M3 3v5h5" />
			<path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
			<path d="M16 16h5v5" />
		</svg>
	);
}

function IconDatabase() {
	return (
		<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
			<ellipse cx="12" cy="5" rx="8" ry="3" />
			<path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
			<path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" />
		</svg>
	);
}

export function RecoveryModeView({ autoReason, onExit }: RecoveryModeViewProps) {
	const [status, setStatus] = useState<RecoveryStatus>();
	const [error, setError] = useState<string>();
	const [notice, setNotice] = useState<{ message: string; restartRecommended: boolean }>();
	const [busy, setBusy] = useState(false);
	const [tab, setTab] = useState<Tab>("utilities");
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

	return (
		<main className={styles.root} aria-label="hCode リカバリーモード" aria-busy={busy}>
			<header className={styles.menuBar}>
				<div className={styles.menuLeft}>
					<span className={styles.menuBrand}>hCode リカバリー</span>
					<button type="button" className={styles.menuItem} disabled={busy} onClick={() => setTab("utilities")}>
						ユーティリティ
					</button>
					<button type="button" className={styles.menuItem} disabled={busy} onClick={() => setTab("plugins")}>
						プラグイン一覧
					</button>
					<button type="button" className={styles.menuItem} disabled={busy} onClick={() => void loadStatus()}>
						状態を更新
					</button>
				</div>
				<div className={styles.menuRight}>
					<span className={styles.menuStatus}>
						{status ? `稼働中 ${status.activeIds.length} / ${counts.total}` : "読み込み中…"}
					</span>
				</div>
			</header>

			<div className={styles.stage}>
				<section className={styles.window} aria-label="hCode ユーティリティ">
					<div className={styles.titleBar}>
						<div className={styles.trafficLights} aria-hidden="true">
							<span className={styles.dot} />
							<span className={styles.dot} />
							<span className={styles.dot} />
						</div>
						<h1 className={styles.windowTitle}>hCode ユーティリティ</h1>
						<div className={styles.titleBarRight} />
					</div>

					<div className={styles.toolbar}>
						<div className={styles.segmented} role="tablist" aria-label="リカバリー表示切替">
							<button
								type="button"
								role="tab"
								className={styles.segmentBtn}
								aria-selected={tab === "utilities"}
								onClick={() => setTab("utilities")}
							>
								復旧ユーティリティ
							</button>
							<button
								type="button"
								role="tab"
								className={styles.segmentBtn}
								aria-selected={tab === "plugins"}
								onClick={() => setTab("plugins")}
							>
								プラグイン一覧 ({counts.total})
							</button>
						</div>
						<span className={styles.toolbarHint}>
							{counts.issues > 0 ? `問題 ${counts.issues} 件` : "常時有効セーフモード"}
						</span>
					</div>

					<div className={styles.body}>
						{statusReason && (
							<div
								className={`${styles.notice} ${status?.pluginsJsonCorrupt || autoReason ? styles.noticeDanger : styles.noticeWarning}`}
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
								{status?.pluginsJsonPath && <code className={styles.pathCode}>{status.pluginsJsonPath}</code>}
							</div>
						)}

						{notice && (
							<div className={`${styles.notice} ${styles.noticeSuccess}`} role="status">
								<span className={styles.noticeTitle}>
									{notice.restartRecommended ? "保存しました（再起動を推奨）" : "反映しました"}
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
							<ul className={styles.utilityList} aria-label="クイック復旧操作">
								<li className={styles.utilityItem}>
									<div className={`${styles.utilityIcon} ${styles.utilityIconPrimary}`}>
										<IconWindow />
									</div>
									<div className={styles.utilityCopy}>
										<h2>標準 UI を復旧</h2>
										<p>ワークスペース UI とプラグイン管理を有効化し、競合する外部アプリ画面を無効化します。</p>
									</div>
									<div className={styles.utilityActions}>
										<button
											type="button"
											className={`${styles.btn} ${styles.btnPrimary}`}
											disabled={busy}
											onClick={() => void runAction({ op: "enable-core-ui" })}
										>
											有効化…
										</button>
									</div>
								</li>

								<li className={styles.utilityItem}>
									<div className={styles.utilityIcon}>
										<IconPlug />
									</div>
									<div className={styles.utilityCopy}>
										<h2>外部プラグインをすべて無効化</h2>
										<p>ローカル登録した外部プラグインだけを無効化し、組み込み設定はそのまま保持します。</p>
									</div>
									<div className={styles.utilityActions}>
										<button
											type="button"
											className={styles.btn}
											disabled={busy || status?.pluginsJsonCorrupt}
											onClick={() => void runAction({ op: "disable-external" })}
										>
											無効化…
										</button>
									</div>
								</li>

								{status?.stateJsonCorrupt && (
									<li className={styles.utilityItem}>
										<div className={`${styles.utilityIcon} ${styles.utilityIconDanger}`}>
											<IconDatabase />
										</div>
										<div className={styles.utilityCopy}>
											<h2>破損した state.json をリセット</h2>
											<p>会話インデックスをバックアップ退避してから初期状態に戻します。</p>
										</div>
										<div className={styles.utilityActions}>
											<button
												type="button"
												className={`${styles.btn} ${styles.btnDanger}`}
												disabled={busy}
												onClick={() => void runAction({ op: "reset-state" })}
											>
												リセット…
											</button>
										</div>
									</li>
								)}

								{status?.hasCreatorBackup && (
									<li className={styles.utilityItem}>
										<div className={styles.utilityIcon}>
											<IconHistory />
										</div>
										<div className={styles.utilityCopy}>
											<h2>Creator バックアップから復元</h2>
											<p>
												プラグイン導入直前の plugins.json に戻します
												{status.creatorBackupCreatedAt ? `（${status.creatorBackupCreatedAt}）` : ""}。
											</p>
										</div>
										<div className={styles.utilityActions}>
											<button
												type="button"
												className={styles.btn}
												disabled={busy}
												onClick={() => void runAction({ op: "rollback-creator" })}
											>
												復元…
											</button>
										</div>
									</li>
								)}

								<li className={styles.utilityItem}>
									<div className={`${styles.utilityIcon} ${styles.utilityIconDanger}`}>
										<IconReset />
									</div>
									<div className={styles.utilityCopy}>
										<h2>plugins.json を初期状態にリセット</h2>
										<p>現在の設定をバックアップ退避したうえで、すべてのプラグイン設定を既定値に戻します。</p>
									</div>
									<div className={styles.utilityActions}>
										{confirmReset ? (
											<>
												<button
													type="button"
													className={`${styles.btn} ${styles.btnDanger}`}
													disabled={busy}
													onClick={() => void runAction({ op: "reset-plugins" })}
												>
													実行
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
												リセット…
											</button>
										)}
									</div>
								</li>
							</ul>
						) : (
							<>
								<div className={styles.filterRow}>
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

								<div className={styles.pluginScroll}>
									{!status ? (
										<p className={styles.empty} role="status">
											リカバリー情報を読み込んでいます…
										</p>
									) : filteredEntries.length === 0 ? (
										<p className={styles.empty}>該当するプラグインはありません。</p>
									) : (
										<ul className={styles.pluginList} aria-label="プラグイン一覧">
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
															{entry.source === "built-in" ? "組み込み" : "外部"} · 実行状態: {STATUS_LABELS[entry.status]} ·
															設定: {entry.enabled ? "有効" : "無効"}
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
													<div className={styles.pluginActions}>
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
					</div>

					<footer className={styles.windowFooter}>
						<span className={styles.footerNote}>recovery-mode（固定有効）</span>
						<div className={styles.footerActions}>
							<button type="button" className={styles.btn} disabled={busy} onClick={() => void loadStatus()}>
								再読み込み
							</button>
							<button type="button" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy} onClick={handleExit}>
								通常画面に戻る
							</button>
						</div>
					</footer>
				</section>
			</div>
		</main>
	);
}
