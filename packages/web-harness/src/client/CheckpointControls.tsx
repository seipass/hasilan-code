import { useCallback, useEffect, useRef, useState } from "react";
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

interface PendingRestore {
	readonly checkpointId: string;
	readonly mode: CheckpointRestoreMode;
}

interface RestoreFeedback {
	readonly message: string;
	readonly safetyBackupId?: string;
}

function formatCheckpointTime(iso: string): string {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return iso;
	return new Date(parsed).toLocaleString("ja-JP", {
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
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
	const [busy, setBusy] = useState(false);
	const [pending, setPending] = useState<PendingRestore | undefined>(undefined);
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
		setPending(undefined);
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
			setPending(undefined);
			try {
				const result = await command<CheckpointRestoreResult>(
					`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
					{ mode },
				);
				const label =
					mode === "both"
						? `会話とファイルを復元しました（${result.changedPaths.length} 件変更）。`
						: mode === "files"
							? `ファイルを復元しました（${result.changedPaths.length} 件変更）。`
							: "会話を指定位置まで復元しました。";
				setFeedback({
					message: label,
					...(result.safetyBackupId ? { safetyBackupId: result.safetyBackupId } : {}),
				});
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

	if (!sessionId) return null;
	if (checkpoints.length === 0 && !open && !feedback && !error) return null;

	return (
		<section className={styles.container} aria-label="チェックポイント">
			<div className={styles.headerRow}>
				<button
					type="button"
					className={styles.toggle}
					aria-expanded={open}
					onClick={() => {
						const next = !open;
						setOpen(next);
						if (next) void loadCheckpoints();
					}}
				>
					<Icon name={open ? "chevronDown" : "chevronRight"} size="inline" />
					<Icon name="clock" size="inline" />
					<span>チェックポイント</span>
					<span className={styles.count}>{checkpoints.length}</span>
				</button>
				<span className={styles.headerSpacer} />
				<button
					type="button"
					className={styles.actionButton}
					disabled={busy}
					onClick={() => {
						void loadCheckpoints();
					}}
				>
					<Icon name="refresh" size="inline" />
					<span>更新</span>
				</button>
			</div>

			{feedback && (
				<div className={styles.statusBanner} role="status">
					<span>{feedback.message}</span>
					{feedback.safetyBackupId && (
						<button
							type="button"
							className={styles.undoButton}
							disabled={busy || sessionRunning}
							onClick={() => {
								if (feedback.safetyBackupId) {
									void executeRestore(feedback.safetyBackupId, "both");
								}
							}}
						>
							<Icon name="undo" size="inline" />
							<span>復元を取り消す</span>
						</button>
					)}
				</div>
			)}

			{error && (
				<div className={styles.errorBanner} role="alert">
					<span>{error}</span>
				</div>
			)}

			{open &&
				(checkpoints.length === 0 ? (
					<div className={styles.empty}>保存されたチェックポイントはありません。</div>
				) : (
					<ul className={styles.list}>
						{checkpoints.map((cp) => {
							const isConfirming = pending?.checkpointId === cp.id;
							return (
								<li key={cp.id} className={styles.item}>
									<div className={styles.itemMeta}>
										<span className={styles.itemLabel}>{cp.label ?? cp.runId.slice(0, 8)}</span>
										{cp.safetyBackup && <span className={styles.backupBadge}>安全バックアップ</span>}
										<time className={styles.itemTime} dateTime={cp.createdAt}>
											{formatCheckpointTime(cp.createdAt)}
										</time>
									</div>
									<div className={styles.actions}>
										{isConfirming && pending ? (
											<>
												<button
													type="button"
													className={`${styles.actionButton} ${styles.dangerButton}`}
													disabled={busy || sessionRunning}
													onClick={() => {
														void executeRestore(pending.checkpointId, pending.mode);
													}}
												>
													復元を実行
												</button>
												<button
													type="button"
													className={styles.actionButton}
													disabled={busy}
													onClick={() => setPending(undefined)}
												>
													キャンセル
												</button>
											</>
										) : (
											<>
												{cp.gitTree && (
													<button
														type="button"
														className={styles.actionButton}
														disabled={busy || sessionRunning}
														onClick={() => setPending({ checkpointId: cp.id, mode: "both" })}
													>
														復元（会話＋ファイル）
													</button>
												)}
												<button
													type="button"
													className={styles.actionButton}
													disabled={busy || sessionRunning}
													onClick={() => setPending({ checkpointId: cp.id, mode: "conversation" })}
												>
													会話のみ復元
												</button>
												{cp.leafId && (
													<button
														type="button"
														className={styles.actionButton}
														disabled={busy}
														onClick={() => {
															if (cp.leafId) void executeFork(cp.leafId);
														}}
													>
														ここから分岐
													</button>
												)}
											</>
										)}
									</div>
								</li>
							);
						})}
					</ul>
				))}
		</section>
	);
}
