import { useCallback, useEffect, useState } from "react";
import type {
	Swarm,
	SwarmCheckStatus,
	SwarmNoteKind,
	SwarmTaskStatus,
} from "../shared/swarm.ts";
import { api, errorMessage } from "./api.ts";
import { FileIcon } from "./files/FileIcon.tsx";
import { Icon } from "./Icon.tsx";
import type { TurnTimingsSummary } from "./turn-timings.ts";
import { TurnTimingsBar } from "./TurnTimingsBar.tsx";
import type { TeamAgent } from "./types.ts";
import "./SwarmBoard.css";

const SWARM_STATUS_LABELS: Record<Swarm["status"], string> = {
	active: "稼働中",
	paused: "一時停止",
	blocked: "判断待ち",
	complete: "完了",
};

const TASK_STATUS_LABELS: Record<SwarmTaskStatus, string> = {
	todo: "未着手",
	in_progress: "作業中",
	in_review: "レビュー待ち",
	done: "完了",
	blocked: "ブロック",
	cancelled: "中止",
};

const CHECK_STATUS_LABELS: Record<SwarmCheckStatus, string> = {
	pending: "未実行",
	passed: "合格",
	failed: "失敗",
};

const NOTE_KIND_LABELS: Record<SwarmNoteKind, string> = {
	decision: "決定",
	contract: "契約",
	finding: "発見",
	blocker: "ブロッカー",
	handoff: "引き継ぎ",
};

const WORKTREE_LABELS: Record<"active" | "adopted" | "discarded", string> = {
	active: "分離中",
	adopted: "採用済み",
	discarded: "破棄済み",
};

type BoardFilter = "all" | "tasks" | "checks" | "notes" | "events";

function formatClock(iso: string): string {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return "";
	return new Date(parsed).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function taskTone(status: SwarmTaskStatus): string {
	if (status === "done") return "is-ok";
	if (status === "in_progress") return "is-active";
	if (status === "in_review" || status === "blocked") return "is-warn";
	return "is-muted";
}

function checkTone(status: SwarmCheckStatus): string {
	if (status === "passed") return "is-ok";
	if (status === "failed") return "is-fail";
	return "is-muted";
}

function pathBasename(path: string): string {
	const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
	return normalized.split("/").at(-1) ?? path;
}

export function SwarmBoard({
	swarm,
	agents,
	timings,
	busy,
	onFocusAgent,
	onFile,
	onPauseSwarm,
	onContinueSwarm,
}: {
	swarm: Swarm;
	agents: TeamAgent[];
	timings?: TurnTimingsSummary;
	busy: boolean;
	onFocusAgent: (agentId: string) => void;
	onFile: (path: string, line?: number) => void;
	onPauseSwarm?: () => Promise<void>;
	onContinueSwarm?: () => Promise<void>;
}) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const [filter, setFilter] = useState<BoardFilter>("all");
	const tasks = swarm.tasks ?? [];
	const checks = swarm.checks ?? [];
	const notes = swarm.notes ?? [];
	const events = swarm.events ?? [];
	const activeTasks = tasks.filter((task) => task.status !== "cancelled");
	const doneTasks = activeTasks.filter((task) => task.status === "done").length;
	const inProgressTasks = activeTasks.filter((task) => task.status === "in_progress").length;
	const passedChecks = checks.filter((check) => check.status === "passed").length;
	const failedChecks = checks.filter((check) => check.status === "failed").length;
	const taskPercent = activeTasks.length > 0 ? Math.round((doneTasks / activeTasks.length) * 100) : 0;
	const agentIds = new Set(agents.map((agent) => agent.agentId));
	const swarmTone = swarm.status === "active" ? "is-active" : swarm.status === "complete" ? "is-ok" : "is-warn";

	async function trigger(action?: () => Promise<void>) {
		if (!action || pending) return;
		setPending(true);
		setError(undefined);
		try {
			await action();
		} catch (reason) {
			setError(errorMessage(reason));
		} finally {
			setPending(false);
		}
	}

	const showTasks = filter === "all" || filter === "tasks";
	const showChecks = filter === "all" || filter === "checks";
	const showNotes = filter === "all" || filter === "notes";
	const showEvents = (filter === "all" || filter === "events") && events.length > 0;

	return (
		<div className="team-board-layout" aria-label="Hyakki-Yako 共有ボード">
			<header className={`swarm-hero ${swarmTone}`}>
				<div className="swarm-hero-top">
					<div className="swarm-hero-identity">
						<span className={`swarm-status-dot ${swarmTone}`} aria-hidden="true" />
						<h2 className="swarm-hero-title">Hyakki-Yako</h2>
						<span className={`swarm-badge ${swarmTone}`}>{SWARM_STATUS_LABELS[swarm.status]}</span>
					</div>
					{(onPauseSwarm || onContinueSwarm) &&
						(swarm.status === "active" || swarm.status === "paused" || swarm.status === "blocked") && (
							<div className="swarm-hero-actions">
								{swarm.status === "active" && onPauseSwarm && (
									<button
										type="button"
										className="swarm-action-btn"
										disabled={pending}
										onClick={() => {
											void trigger(onPauseSwarm);
										}}
									>
										一時停止
									</button>
								)}
								{(swarm.status === "paused" || swarm.status === "blocked") && onContinueSwarm && (
									<button
										type="button"
										className="swarm-action-btn is-primary"
										disabled={pending || busy}
										onClick={() => {
											void trigger(onContinueSwarm);
										}}
									>
										再開
									</button>
								)}
							</div>
						)}
				</div>

				<p className="swarm-hero-objective">{swarm.objective}</p>
				{swarm.reason && <p className="swarm-hero-reason">{swarm.reason}</p>}

				<div className="swarm-kpi-grid">
					<div className="swarm-kpi">
						<span className="swarm-kpi-label">タスク進捗</span>
						<span className="swarm-kpi-value">
							<strong>{doneTasks}</strong>
							<span>/ {activeTasks.length}</span>
							{inProgressTasks > 0 && <em className="swarm-kpi-sub">実行中 {inProgressTasks}</em>}
						</span>
					</div>
					<div className="swarm-kpi">
						<span className="swarm-kpi-label">検証ゲート</span>
						<span className={`swarm-kpi-value${failedChecks > 0 ? " is-fail" : checks.length > 0 && passedChecks === checks.length ? " is-ok" : ""}`}>
							<strong>{passedChecks}</strong>
							<span>/ {checks.length}</span>
						</span>
					</div>
					<div className="swarm-kpi">
						<span className="swarm-kpi-label">共有ノート</span>
						<span className="swarm-kpi-value">
							<strong>{notes.length}</strong>
							<span>件</span>
						</span>
					</div>
				</div>

				{activeTasks.length > 0 && (
					<div className="swarm-progress" aria-label={`タスク進捗 ${taskPercent}%`}>
						<div className="swarm-progress-track">
							<span className={`swarm-progress-fill ${swarmTone}`} style={{ width: `${taskPercent}%` }} />
						</div>
						<span className="swarm-progress-pct">{taskPercent}%</span>
					</div>
				)}

				{timings && <TurnTimingsBar summary={timings} />}
				{error && (
					<p className="error" role="alert">
						{error}
					</p>
				)}
			</header>

			<nav className="swarm-filter-bar" aria-label="ボード表示切替">
				{(
					[
						["all", "すべて", undefined],
						["tasks", "タスク", tasks.length],
						["checks", "検証", checks.length],
						["notes", "ノート", notes.length],
						...(events.length > 0 ? ([["events", "履歴", events.length]] as const) : []),
					] as const
				).map(([id, label, count]) => (
					<button
						key={id}
						type="button"
						className="swarm-filter-tab"
						aria-pressed={filter === id}
						onClick={() => setFilter(id)}
					>
						<span>{label}</span>
						{count !== undefined && <span className="swarm-filter-count">{count}</span>}
					</button>
				))}
			</nav>

			{showTasks && (
				<section className="swarm-section" aria-label="タスクボード">
					<div className="swarm-section-head">
						<h3>タスクボード</h3>
						<span className="swarm-section-count">{doneTasks}/{activeTasks.length}</span>
					</div>
					{tasks.length === 0 ? (
						<p className="swarm-empty">
							構造化タスクは未登録です。マネージャーが計画を作成するとここに表示されます。
						</p>
					) : (
						<ul className="swarm-card-list">
							{tasks.map((task) => {
								const tone = taskTone(task.status);
								return (
									<li key={task.id} className={`swarm-task-card ${tone}`}>
										<div className="swarm-card-head">
											<span className={`swarm-status-dot ${tone}`} aria-hidden="true" />
											<span className="swarm-card-id">{task.id}</span>
											<span className="swarm-card-title">{task.title}</span>
											<span className={`swarm-badge ${tone}`}>{TASK_STATUS_LABELS[task.status]}</span>
										</div>

										{task.description && <p className="swarm-card-desc">{task.description}</p>}

										{(task.ownerName || !!task.dependsOn?.length || task.needsReview) && (
											<div className="swarm-meta-strip">
												{task.ownerName && (
													<span className="swarm-meta-item">
														<span className="swarm-meta-key">担当</span>
														{task.ownerAgentId && agentIds.has(task.ownerAgentId) ? (
															<button
																type="button"
																className="swarm-owner-btn"
																onClick={() => onFocusAgent(task.ownerAgentId!)}
															>
																{task.ownerName}
															</button>
														) : (
															<span className="swarm-meta-val">{task.ownerName}</span>
														)}
													</span>
												)}
												{!!task.dependsOn?.length && (
													<span className="swarm-meta-item">
														<span className="swarm-meta-key">依存</span>
														<code className="swarm-meta-code">{task.dependsOn.join(", ")}</code>
													</span>
												)}
												{task.needsReview && <span className="swarm-tag">独立レビュー</span>}
											</div>
										)}

										{!!task.ownedPaths?.length && (
											<div className="swarm-path-list">
												{task.ownedPaths.map((path) => (
													<button
														key={path}
														type="button"
														className="swarm-path-chip"
														title={path}
														onClick={() => onFile(path)}
													>
														<FileIcon name={pathBasename(path)} />
														<span>{path}</span>
													</button>
												))}
											</div>
										)}

										{!!task.acceptanceCriteria?.length && (
											<ul className="swarm-criteria-list">
												{task.acceptanceCriteria.map((criterion, index) => (
													<li key={index} className={task.status === "done" ? "is-done" : undefined}>
														<span className="swarm-criteria-mark" aria-hidden="true">
															{task.status === "done" ? <Icon name="check" size="inline" /> : "○"}
														</span>
														<span>{criterion}</span>
													</li>
												))}
											</ul>
										)}

										{task.resultSummary && <p className="swarm-result-note">{task.resultSummary}</p>}

										{!!task.reviews?.length && (
											<div className="swarm-reviews">
												{task.reviews.map((review) => (
													<div
														key={review.id}
														className={`swarm-review-row ${review.verdict === "approved" ? "is-ok" : "is-fail"}`}
													>
														<span className={`swarm-badge ${review.verdict === "approved" ? "is-ok" : "is-fail"}`}>
															{review.verdict === "approved" ? "承認" : "修正依頼"}
														</span>
														<strong className="swarm-review-author">{review.reviewerName}</strong>
														<span className="swarm-review-summary">{review.summary}</span>
													</div>
												))}
											</div>
										)}
									</li>
								);
							})}
						</ul>
					)}
				</section>
			)}

			{showChecks && (
				<section className="swarm-section" aria-label="検証ゲート">
					<div className="swarm-section-head">
						<h3>検証ゲート</h3>
						<span className="swarm-section-count">{passedChecks}/{checks.length}</span>
					</div>
					{checks.length === 0 ? (
						<p className="swarm-empty">検証コマンドは未登録です。</p>
					) : (
						<ul className="swarm-card-list">
							{checks.map((check) => {
								const tone = checkTone(check.status);
								return (
									<li key={check.id} className={`swarm-check-card ${tone}`}>
										<div className="swarm-card-head">
											<span className={`swarm-status-dot ${tone}`} aria-hidden="true" />
											<span className="swarm-card-id">{check.id}</span>
											<span className="swarm-card-title">{check.name}</span>
											<span className={`swarm-badge ${tone}`}>
												{CHECK_STATUS_LABELS[check.status]}
												{check.exitCode !== undefined ? ` (${check.exitCode})` : ""}
											</span>
										</div>
										<code className="swarm-cmd-block">{check.command}</code>
										{check.runByName && (
											<div className="swarm-meta-strip">
												<span className="swarm-meta-item">
													<span className="swarm-meta-key">実行</span>
													<span className="swarm-meta-val">{check.runByName}</span>
												</span>
												<span className="swarm-meta-time">{formatClock(check.updatedAt)}</span>
											</div>
										)}
										{check.summary && (
											<details className="swarm-check-details">
												<summary>実行出力を表示</summary>
												<pre className="swarm-check-output">{check.summary}</pre>
											</details>
										)}
									</li>
								);
							})}
						</ul>
					)}
				</section>
			)}

			{showNotes && (
				<section className="swarm-section" aria-label="共有ノート">
					<div className="swarm-section-head">
						<h3>共有ノート</h3>
						<span className="swarm-section-count">{notes.length}</span>
					</div>
					{notes.length === 0 ? (
						<p className="swarm-empty">チーム間で共有された決定・契約・発見はまだありません。</p>
					) : (
						<ul className="swarm-card-list">
							{[...notes].reverse().map((note) => {
								const noteTone =
									note.kind === "blocker"
										? "is-fail"
										: note.kind === "decision" || note.kind === "contract"
											? "is-active"
											: "is-muted";
								return (
									<li key={note.id} className={`swarm-note-card ${noteTone}`}>
										<div className="swarm-card-head">
											<span className={`swarm-badge ${noteTone}`}>{NOTE_KIND_LABELS[note.kind]}</span>
											<span className="swarm-card-title">{note.title}</span>
											<span className="swarm-card-id">{note.authorName}</span>
										</div>
										<p className="swarm-card-desc">{note.body}</p>
										{!!note.paths?.length && (
											<div className="swarm-path-list">
												{note.paths.map((path) => (
													<button
														key={path}
														type="button"
														className="swarm-path-chip"
														title={path}
														onClick={() => onFile(path)}
													>
														<FileIcon name={pathBasename(path)} />
														<span>{path}</span>
													</button>
												))}
											</div>
										)}
									</li>
								);
							})}
						</ul>
					)}
				</section>
			)}

			{showEvents && (
				<section className="swarm-section" aria-label="アクティビティ">
					<div className="swarm-section-head">
						<h3>アクティビティ</h3>
						<span className="swarm-section-count">{events.length}</span>
					</div>
					<ul className="swarm-timeline">
						{[...events]
							.reverse()
							.slice(0, 40)
							.map((event) => (
								<li key={event.id} className="swarm-event-row">
									<span className="swarm-event-dot" aria-hidden="true" />
									<span className="swarm-event-time">{formatClock(event.createdAt)}</span>
									<span className="swarm-event-summary">
										{event.actorName ? <strong>{event.actorName}</strong> : null}
										{event.actorName ? " " : ""}
										{event.summary}
									</span>
								</li>
							))}
					</ul>
				</section>
			)}
		</div>
	);
}

export function AgentWorktreeInspector({
	sessionId,
	worktree,
	busy,
}: {
	sessionId: string;
	worktree: "active" | "adopted" | "discarded";
	busy: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [loading, setLoading] = useState(false);
	const [diffResult, setDiffResult] = useState<{ diff: string; changed: boolean; truncated: boolean }>();
	const [error, setError] = useState<string>();

	const loadDiff = useCallback(async () => {
		if (busy) return;
		setLoading(true);
		setError(undefined);
		try {
			const data = await api<{ status: string; diff: string; truncated: boolean; changed: boolean }>(
				`/api/work/${encodeURIComponent(sessionId)}/diff`,
			);
			setDiffResult({ diff: data.diff, changed: data.changed, truncated: data.truncated });
		} catch (reason) {
			setError(errorMessage(reason));
		} finally {
			setLoading(false);
		}
	}, [sessionId, busy]);

	useEffect(() => {
		setDiffResult(undefined);
		setError(undefined);
		setOpen(false);
	}, [sessionId, worktree]);

	useEffect(() => {
		if (open && !busy && !diffResult && !loading) {
			void loadDiff();
		}
	}, [open, busy, diffResult, loading, loadDiff]);

	const tone = worktree === "adopted" ? "is-ok" : worktree === "discarded" ? "is-warn" : "is-active";

	return (
		<section className="team-worktree-section" aria-label="分離ワークツリー">
			<div className="team-worktree-head">
				<span className={`swarm-badge ${tone}`}>
					<Icon name="gitBranch" size="inline" />
					<span>作業ツリー: {WORKTREE_LABELS[worktree]}</span>
				</span>
				{open && !busy && (
					<button
						type="button"
						className="swarm-action-btn"
						disabled={loading}
						onClick={() => {
							void loadDiff();
						}}
					>
						{loading ? "読み込み中…" : "更新"}
					</button>
				)}
			</div>
			<details
				className="team-worktree-diff"
				open={open}
				onToggle={(event) => setOpen(event.currentTarget.open)}
			>
				<summary>分離ワークツリーの差分を表示</summary>
				{busy ? (
					<p className="team-inline-note">エージェントの作業完了後に差分を確認できます。</p>
				) : error ? (
					<p className="error" role="alert">
						{error}
					</p>
				) : loading ? (
					<div className="shimmer-stack" aria-label="差分を読み込んでいます">
						<span className="shimmer-line" style={{ width: "68%" }} />
						<span className="shimmer-line" style={{ width: "92%" }} />
					</div>
				) : diffResult ? (
					diffResult.changed ? (
						<>
							<div className="team-worktree-diff-pre" role="region" aria-label="ワークツリー差分">
								{diffResult.diff.split("\n").map((line, index) => {
									const kind =
										line.startsWith("+") && !line.startsWith("+++")
											? "add"
											: line.startsWith("-") && !line.startsWith("---")
												? "remove"
												: line.startsWith("@@")
													? "hunk"
													: undefined;
									return (
										<div key={index} className="team-worktree-diff-line" data-kind={kind}>
											{line || " "}
										</div>
									);
								})}
							</div>
							{diffResult.truncated && <p className="team-inline-note">差分が大きいため先頭のみ表示しています。</p>}
						</>
					) : (
						<p className="team-inline-note">未採用の変更はありません。</p>
					)
				) : null}
			</details>
		</section>
	);
}
