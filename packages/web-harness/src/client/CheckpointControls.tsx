import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	CheckpointRestoreMode,
	CheckpointRestoreResult,
	ForkSessionResult,
	HandoffResult,
	SessionCheckpoint,
} from "../shared/session-checkpoints.ts";
import { api, command, errorMessage } from "./api.ts";
import styles from "./CheckpointControls.module.css";
import { Icon } from "./Icon.tsx";
import type { ClientEventBus } from "./plugins/host.ts";
import type { SessionDetail } from "./types.ts";

export const CHECKPOINTS_TOGGLE_EVENT = "session-checkpoints:toggle";
export const CHECKPOINTS_SELECT_SESSION_EVENT = "session-checkpoints:select-session";

const INITIAL_CHECKPOINTS = 6;

interface RestoreFeedback {
	readonly message: string;
	readonly safetyBackupId?: string;
}

function formatCheckpointExactTime(iso: string): string {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return iso;
	return new Date(parsed).toLocaleString("ja-JP", {
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
}

function formatCheckpointRelativeTime(iso: string, now = Date.now()): string {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return iso;
	const diffMs = now - parsed;
	if (diffMs >= 0 && diffMs < 60_000) return "たった今";
	if (diffMs >= 60_000 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}分前`;
	const date = new Date(parsed);
	const current = new Date(now);
	const sameDay =
		date.getFullYear() === current.getFullYear() &&
		date.getMonth() === current.getMonth() &&
		date.getDate() === current.getDate();
	if (sameDay) {
		return date.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
	}
	return date.toLocaleString("ja-JP", {
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function defaultScopeFor(cp: SessionCheckpoint): CheckpointRestoreMode {
	return cp.gitTree ? "both" : "conversation";
}

function sortNewestFirst(list: readonly SessionCheckpoint[]): SessionCheckpoint[] {
	return [...list].sort((left, right) => {
		const leftMs = Date.parse(left.createdAt);
		const rightMs = Date.parse(right.createdAt);
		if (!Number.isFinite(leftMs) && !Number.isFinite(rightMs)) return 0;
		if (!Number.isFinite(leftMs)) return 1;
		if (!Number.isFinite(rightMs)) return -1;
		return rightMs - leftMs;
	});
}

export async function runHandoffCommand(
	sessionId: string | undefined,
	goal: string,
	events: ClientEventBus,
): Promise<{ notice: string }> {
	if (!sessionId) throw new Error("引き継ぎ元の会話を開いてください。");
	const trimmed = goal.trim();
	const result = await command<HandoffResult<SessionDetail>>(
		`/api/sessions/${encodeURIComponent(sessionId)}/handoff`,
		trimmed ? { goal: trimmed } : {},
	);
	events.emit(CHECKPOINTS_SELECT_SESSION_EVENT, {
		sessionId: result.session.sessionId,
		workspaceId: result.workspace.id,
	});
	return { notice: "新しい引き継ぎ会話を作成しました。" };
}

export function ForkMessageButton({
	sessionId,
	entryId,
	onSelectSession,
}: {
	readonly sessionId?: string;
	readonly entryId?: string;
	readonly onSelectSession: (sessionId: string, workspaceId?: string) => boolean | undefined;
}) {
	const [busy, setBusy] = useState(false);
	if (!sessionId || !entryId) return null;

	async function handleFork(): Promise<void> {
		if (!sessionId || !entryId) return;
		setBusy(true);
		try {
			const result = await command<ForkSessionResult<SessionDetail>>(
				`/api/sessions/${encodeURIComponent(sessionId)}/fork`,
				{ entryId },
			);
			onSelectSession(result.session.sessionId, result.workspace.id);
		} catch (reason) {
			console.error("[session-checkpoints] fork failed:", reason);
		} finally {
			setBusy(false);
		}
	}

	return (
		<button
			type="button"
			className={styles.forkButton}
			aria-label="ここから分岐"
			title="この時点の履歴から新しい会話を分岐します"
			disabled={busy}
			onClick={() => {
				void handleFork();
			}}
		>
			<Icon name="gitBranch" size="control" />
			<span>ここから分岐</span>
		</button>
	);
}

export function CheckpointBar({
	sessionId,
	sessionRunning,
	events,
	onSelectSession,
}: {
	readonly sessionId?: string;
	readonly sessionRunning: boolean;
	readonly events: ClientEventBus;
	readonly onSelectSession: (sessionId: string, workspaceId?: string) => boolean | undefined;
}) {
	const [checkpoints, setCheckpoints] = useState<SessionCheckpoint[]>([]);
	const [open, setOpen] = useState(false);
	const [showAll, setShowAll] = useState(false);
	const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
	const [selectedScope, setSelectedScope] = useState<CheckpointRestoreMode>("both");
	const [busy, setBusy] = useState(false);
	const [feedback, setFeedback] = useState<RestoreFeedback | undefined>(undefined);
	const [error, setError] = useState<string | undefined>(undefined);
	const wasRunning = useRef(sessionRunning);

	const loadCheckpoints = useCallback(async () => {
		if (!sessionId) {
			setCheckpoints([]);
			return;
		}
		try {
			const response = await api<{ checkpoints: SessionCheckpoint[] }>(
				`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`,
			);
			setCheckpoints(response.checkpoints);
		} catch {
			// Leave previous state untouched on transient failures.
		}
	}, [sessionId]);

	useEffect(() => {
		setSelectedId(undefined);
		setShowAll(false);
		setFeedback(undefined);
		setError(undefined);
		setOpen(false);
		void loadCheckpoints();
	}, [loadCheckpoints]);

	useEffect(() => {
		if (wasRunning.current && !sessionRunning) {
			void loadCheckpoints();
		}
		wasRunning.current = sessionRunning;
	}, [sessionRunning, loadCheckpoints]);

	useEffect(() => {
		const offToggle = events.on<{ sessionId?: string }>(CHECKPOINTS_TOGGLE_EVENT, (payload) => {
			if (!payload?.sessionId || payload.sessionId === sessionId) {
				setOpen((current) => !current);
				void loadCheckpoints();
			}
		});
		const offSelect = events.on<{ sessionId: string; workspaceId?: string }>(
			CHECKPOINTS_SELECT_SESSION_EVENT,
			(payload) => {
				if (payload?.sessionId) onSelectSession(payload.sessionId, payload.workspaceId);
			},
		);
		return () => {
			offToggle();
			offSelect();
		};
	}, [events, sessionId, loadCheckpoints, onSelectSession]);

	const executeRestore = useCallback(
		async (checkpointId: string, mode: CheckpointRestoreMode) => {
			if (!sessionId) return;
			setBusy(true);
			setError(undefined);
			try {
				const result = await command<CheckpointRestoreResult>(
					`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
					{ mode },
				);
				const label =
					mode === "both"
						? `会話とファイルを復元（${result.changedPaths.length}件変更）`
						: mode === "files"
							? `ファイルを復元（${result.changedPaths.length}件変更）`
							: "会話を復元しました";
				setFeedback({
					message: label,
					...(result.safetyBackupId ? { safetyBackupId: result.safetyBackupId } : {}),
				});
				setSelectedId(undefined);
				await loadCheckpoints();
			} catch (reason) {
				setError(errorMessage(reason));
			} finally {
				setBusy(false);
			}
		},
		[sessionId, loadCheckpoints],
	);

	const executeFork = useCallback(
		async (entryId: string) => {
			if (!sessionId) return;
			setBusy(true);
			setError(undefined);
			try {
				const result = await command<ForkSessionResult<SessionDetail>>(
					`/api/sessions/${encodeURIComponent(sessionId)}/fork`,
					{ entryId },
				);
				onSelectSession(result.session.sessionId, result.workspace.id);
			} catch (reason) {
				setError(errorMessage(reason));
			} finally {
				setBusy(false);
			}
		},
		[sessionId, onSelectSession],
	);

	const ordered = useMemo(() => sortNewestFirst(checkpoints), [checkpoints]);
	const shown = showAll ? ordered : ordered.slice(0, INITIAL_CHECKPOINTS);

	if (!sessionId) return null;
	if (checkpoints.length === 0 && !open && !feedback && !error) return null;

	const isCardOpen = open || !!feedback || !!error;
	const restoreDisabled = busy || sessionRunning;

	return (
		<section
			className={styles.card}
			aria-label="チェックポイント"
			data-checkpoints-card=""
			data-open={isCardOpen ? "true" : "false"}
		>
			<button
				type="button"
				className={styles.header}
				aria-expanded={open}
				onClick={() => {
					const next = !open;
					setOpen(next);
					if (next) void loadCheckpoints();
				}}
			>
				<span className={styles.headerTitle}>
					<Icon name="clock" size="inline" />
					<span>チェックポイント</span>
					<span className={styles.badge}>{checkpoints.length}</span>
				</span>
				<Icon name={open ? "chevronDown" : "chevronRight"} size="inline" className={styles.headerChevron} />
			</button>

			{feedback && (
				<div className={styles.statusBanner} role="status">
					<div className={styles.bannerTop}>
						<span className={styles.bannerText}>{feedback.message}</span>
						<button
							type="button"
							className={styles.dismissButton}
							aria-label="通知を閉じる"
							title="閉じる"
							onClick={() => setFeedback(undefined)}
						>
							<Icon name="close" size="inline" />
						</button>
					</div>
					{feedback.safetyBackupId && (
						<button
							type="button"
							className={styles.undoButton}
							disabled={restoreDisabled}
							title={sessionRunning ? "実行中は復元できません" : "復元前の状態に戻します"}
							onClick={() => {
								if (feedback.safetyBackupId) {
									void executeRestore(feedback.safetyBackupId, "both");
								}
							}}
						>
							<Icon name="undo" size="inline" />
							<span>元に戻す</span>
						</button>
					)}
				</div>
			)}

			{error && (
				<div className={styles.errorBanner} role="alert">
					<span className={styles.bannerText}>{error}</span>
					<button
						type="button"
						className={styles.dismissButton}
						aria-label="エラーを閉じる"
						title="閉じる"
						onClick={() => setError(undefined)}
					>
						<Icon name="close" size="inline" />
					</button>
				</div>
			)}

			{open && (
				<div className={styles.body}>
					{ordered.length === 0 ? (
						<div className={styles.empty}>保存されたチェックポイントはありません。</div>
					) : (
						<>
							<ul className={styles.list}>
								{shown.map((cp) => {
									const isSelected = selectedId === cp.id;
									const label = cp.label ?? cp.runId.slice(0, 8);
									const exactTime = formatCheckpointExactTime(cp.createdAt);
									const relativeTime = formatCheckpointRelativeTime(cp.createdAt);
									const scopeOptions: { value: CheckpointRestoreMode; label: string }[] = cp.gitTree
										? [
												{ value: "both", label: "会話＋ファイル" },
												{ value: "conversation", label: "会話のみ" },
												{ value: "files", label: "ファイルのみ" },
											]
										: [{ value: "conversation", label: "会話のみ" }];
									const activeScope = scopeOptions.some((opt) => opt.value === selectedScope)
										? selectedScope
										: defaultScopeFor(cp);

									return (
										<li key={cp.id} className={styles.item}>
											<button
												type="button"
												className={`${styles.row}${isSelected ? ` ${styles.rowSelected}` : ""}`}
												aria-expanded={isSelected}
												title={`${label}（${exactTime}）`}
												onClick={() => {
													if (isSelected) {
														setSelectedId(undefined);
													} else {
														setSelectedId(cp.id);
														setSelectedScope(defaultScopeFor(cp));
													}
												}}
											>
												<time className={styles.time} dateTime={cp.createdAt} title={exactTime}>
													{relativeTime}
												</time>
												<span className={styles.label}>{label}</span>
												{cp.safetyBackup && (
													<span className={styles.backupTag} title="安全バックアップ">
														<span className={styles.backupDot} aria-hidden="true" />
														<span>安全</span>
													</span>
												)}
												<Icon
													name={isSelected ? "chevronDown" : "chevronRight"}
													size="inline"
													className={styles.rowChevron}
												/>
											</button>

											{isSelected && (
												<div className={styles.detail}>
													<div className={styles.scopeGroup} role="radiogroup" aria-label="復元の範囲">
														{scopeOptions.map((opt) => {
															const active = activeScope === opt.value;
															return (
																<button
																	key={opt.value}
																	type="button"
																	role="radio"
																	aria-checked={active}
																	className={`${styles.scopePill}${active ? ` ${styles.scopePillActive}` : ""}`}
																	disabled={busy}
																	onClick={() => setSelectedScope(opt.value)}
																>
																	{opt.label}
																</button>
															);
														})}
													</div>
													<p className={styles.reassurance}>復元前に現在の状態を安全バックアップします</p>
													<div className={styles.actions}>
														<button
															type="button"
															className={styles.restoreButton}
															disabled={restoreDisabled}
															title={sessionRunning ? "実行中は復元できません" : undefined}
															onClick={() => {
																void executeRestore(cp.id, activeScope);
															}}
														>
															この時点へ復元
														</button>
														{cp.leafId && (
															<button
																type="button"
																className={styles.secondaryButton}
																disabled={busy}
																onClick={() => {
																	if (cp.leafId) void executeFork(cp.leafId);
																}}
															>
																ここから分岐
															</button>
														)}
													</div>
												</div>
											)}
										</li>
									);
								})}
							</ul>
							{ordered.length > INITIAL_CHECKPOINTS && (
								<button
									type="button"
									className={styles.moreButton}
									aria-expanded={showAll}
									onClick={() => setShowAll((current) => !current)}
								>
									<Icon name={showAll ? "chevronDown" : "chevronRight"} size="inline" />
									<span>{showAll ? "折りたたむ" : `すべて表示（${ordered.length}件）`}</span>
								</button>
							)}
						</>
					)}
				</div>
			)}
		</section>
	);
}
