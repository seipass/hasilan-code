import { useCallback, useEffect, useRef, useState } from "react";
import type {
	Swarm,
	SwarmBoardNote,
	SwarmCheck,
	SwarmCheckStatus,
	SwarmEventKind,
	SwarmNoteKind,
	SwarmTask,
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

const TASK_PRIORITY: Record<SwarmTaskStatus, number> = {
	blocked: 0,
	in_review: 1,
	in_progress: 2,
	todo: 3,
	done: 4,
	cancelled: 5,
};

const CHECK_PRIORITY: Record<SwarmCheckStatus, number> = {
	failed: 0,
	pending: 1,
	passed: 2,
};

type BoardFilter = "all" | "tasks" | "checks" | "notes" | "events";

interface TaskGroup {
	id: string;
	label: string;
	tone: string;
	tasks: SwarmTask[];
}

function formatClock(iso: string): string {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return "";
	return new Date(parsed).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function taskTone(status: SwarmTaskStatus): string {
	if (status === "done") return "is-ok";
	if (status === "in_progress") return "is-active";
	if (status === "blocked") return "is-fail";
	if (status === "in_review") return "is-warn";
	return "is-muted";
}

function checkTone(status: SwarmCheckStatus): string {
	if (status === "passed") return "is-ok";
	if (status === "failed") return "is-fail";
	return "is-muted";
}

function eventTone(kind: SwarmEventKind, summary: string): string {
	if (kind === "blocked" || (kind === "verify" && /失敗|failed|exit [1-9]/i.test(summary)) || /ブロッカー|blocker/i.test(summary)) return "is-fail";
	if (kind === "completed" || (kind === "review" && /承認|approved/i.test(summary))) return "is-ok";
	if (kind === "review" || kind === "paused") return "is-warn";
	if (kind === "started" || kind === "resumed" || kind === "plan") return "is-active";
	return "is-muted";
}

function pathBasename(path: string): string {
	const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
	return normalized.split("/").at(-1) ?? path;
}

function compactPath(path: string): string {
	const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
	const segments = normalized.split("/").filter(Boolean);
	return segments.length <= 2 ? normalized : segments.slice(-2).join("/");
}

function groupTasks(tasks: readonly SwarmTask[]): TaskGroup[] {
	const attention: SwarmTask[] = [];
	const todo: SwarmTask[] = [];
	const completed: SwarmTask[] = [];
	for (const task of tasks) {
		if (task.status === "blocked" || task.status === "in_review" || task.status === "in_progress") {
			attention.push(task);
		} else if (task.status === "todo") {
			todo.push(task);
		} else {
			completed.push(task);
		}
	}
	attention.sort((a, b) => TASK_PRIORITY[a.status] - TASK_PRIORITY[b.status]);
	completed.sort((a, b) => TASK_PRIORITY[a.status] - TASK_PRIORITY[b.status]);
	const groups: TaskGroup[] = [];
	if (attention.length > 0) groups.push({ id: "attention", label: "進行中・要確認", tone: "is-active", tasks: attention });
	if (todo.length > 0) groups.push({ id: "todo", label: "未着手", tone: "is-muted", tasks: todo });
	if (completed.length > 0) groups.push({ id: "completed", label: "完了", tone: "is-ok", tasks: completed });
	return groups;
}

function sortChecks(checks: readonly SwarmCheck[]): SwarmCheck[] {
	return [...checks].sort((a, b) => CHECK_PRIORITY[a.status] - CHECK_PRIORITY[b.status]);
}

function sortNotes(notes: readonly SwarmBoardNote[]): SwarmBoardNote[] {
	return [...notes].reverse().sort((a, b) => Number(b.kind === "blocker") - Number(a.kind === "blocker"));
}

function TaskCard({
	task,
	agentIds,
	onFocusAgent,
	onFile,
}: {
	task: SwarmTask;
	agentIds: ReadonlySet<string>;
	onFocusAgent: (agentId: string) => void;
	onFile: (path: string, line?: number) => void;
}) {
	const tone = taskTone(task.status);
	const isSettled = task.status === "done" || task.status === "cancelled";
	const cardState = task.status === "blocked"
		? "is-attention"
		: task.status === "in_progress"
			? "is-running"
			: task.status === "in_review"
				? "is-review"
				: isSettled
					? "is-settled"
					: "";
	const hasContext = Boolean(task.dependsOn?.length || task.ownedPaths?.length);

	return (
		<li className={`swarm-task-card ${tone}${cardState ? ` ${cardState}` : ""}`}>
			<div className="swarm-card-meta-row">
				<div className="swarm-card-meta-left">
					<span className={`swarm-badge ${tone}`}>
						{task.status === "done" ? (
							<Icon name="check" size="inline" className="swarm-badge-icon" />
						) : (
							<span className={`swarm-badge-dot ${tone}`} aria-hidden="true" />
						)}
						<span>{TASK_STATUS_LABELS[task.status]}</span>
					</span>
					<span className="swarm-card-id">{task.id}</span>
					{task.needsReview && !isSettled && <span className="swarm-tag">独立レビュー</span>}
				</div>
				{task.ownerName && (
					task.ownerAgentId && agentIds.has(task.ownerAgentId) ? (
						<button
							type="button"
							className="swarm-owner-btn"
							title={`${task.ownerName} の詳細を開く`}
							onClick={() => onFocusAgent(task.ownerAgentId!)}
						>
							{task.ownerName}
						</button>
					) : (
						<span className="swarm-owner-static">{task.ownerName}</span>
					)
				)}
			</div>

			<div className="swarm-card-title">{task.title}</div>

			{task.description && <p className="swarm-card-desc">{task.description}</p>}

			{hasContext && (
				<div className="swarm-context-row">
					{!!task.dependsOn?.length && (
						<span className="swarm-dep-chip" title={`依存タスク: ${task.dependsOn.join(", ")}`}>
							<span className="swarm-dep-key">依存</span>
							<code>{task.dependsOn.join(", ")}</code>
						</span>
					)}
					{task.ownedPaths?.map((path) => (
						<button
							key={path}
							type="button"
							className="swarm-path-chip"
							title={path}
							onClick={() => onFile(path)}
						>
							<FileIcon name={pathBasename(path)} />
							<span>{compactPath(path)}</span>
						</button>
					))}
				</div>
			)}

			{!!task.acceptanceCriteria?.length && (
				isSettled ? (
					<details className="swarm-criteria-fold">
						<summary>
							<Icon name="chevronRight" size="inline" className="swarm-criteria-chevron" />
							<Icon name="check" size="inline" className="swarm-criteria-fold-icon" />
							<span>受入条件 {task.acceptanceCriteria.length}件</span>
						</summary>
						<ul className="swarm-criteria-list">
							{task.acceptanceCriteria.map((criterion, index) => (
								<li key={index} className="is-done">
									<span className="swarm-criteria-mark" aria-hidden="true">
										<Icon name="check" size="inline" />
									</span>
									<span>{criterion}</span>
								</li>
							))}
						</ul>
					</details>
				) : (
					<ul className="swarm-criteria-list">
						{task.acceptanceCriteria.map((criterion, index) => (
							<li key={index}>
								<span className="swarm-criteria-mark" aria-hidden="true">○</span>
								<span>{criterion}</span>
							</li>
						))}
					</ul>
				)
			)}

			{task.resultSummary && <p className="swarm-result-note">{task.resultSummary}</p>}

			{!!task.reviews?.length && (
				<div className="swarm-reviews">
					{task.reviews.map((review) => {
						const approved = review.verdict === "approved";
						return (
							<div
								key={review.id}
								className={`swarm-review-callout ${approved ? "is-ok" : "is-fail"}`}
							>
								<div className="swarm-review-head">
									<span className={`swarm-badge ${approved ? "is-ok" : "is-fail"}`}>
										{approved ? "承認" : "修正依頼"}
									</span>
									<strong className="swarm-review-author">{review.reviewerName}</strong>
								</div>
								<p className="swarm-review-summary">{review.summary}</p>
							</div>
						);
					})}
				</div>
			)}
		</li>
	);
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
	const reviewTasks = activeTasks.filter((task) => task.status === "in_review").length;
	const blockedTasks = activeTasks.filter((task) => task.status === "blocked").length;
	const attentionTasks = reviewTasks + blockedTasks;
	const passedChecks = checks.filter((check) => check.status === "passed").length;
	const failedChecks = checks.filter((check) => check.status === "failed").length;
	const blockerNotes = notes.filter((note) => note.kind === "blocker").length;
	const totalActive = activeTasks.length;
	const taskPercent = totalActive > 0 ? Math.round((doneTasks / totalActive) * 100) : 0;
	const donePercent = totalActive > 0 ? (doneTasks / totalActive) * 100 : 0;
	const progressPercent = totalActive > 0 ? (inProgressTasks / totalActive) * 100 : 0;
	const reviewPercent = totalActive > 0 ? (reviewTasks / totalActive) * 100 : 0;
	const blockedPercent = totalActive > 0 ? (blockedTasks / totalActive) * 100 : 0;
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

	const taskGroups = groupTasks(tasks);
	const orderedChecks = sortChecks(checks);
	const orderedNotes = sortNotes(notes);
	const showTasks = filter === "all" || filter === "tasks";
	const showChecks = filter === "all" || filter === "checks";
	const showNotes = filter === "all" || filter === "notes";
	const showEvents = (filter === "all" || filter === "events") && events.length > 0;

	return (
		<div className="team-board-layout" aria-label="Hyakki-Yako 共有ボード">
			<div className="swarm-board-header">
				<header className={`swarm-hero ${swarmTone}`}>
					<div className="swarm-hero-top">
						<div className="swarm-hero-identity">
							<span className={`swarm-badge ${swarmTone}`}>
								<span className={`swarm-badge-dot ${swarmTone}`} aria-hidden="true" />
								<span>{SWARM_STATUS_LABELS[swarm.status]}</span>
							</span>
							<h2 className="swarm-hero-title">Hyakki-Yako</h2>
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

					{swarm.reason && (
						<p className="swarm-hero-reason">
							<Icon name="warning" size="inline" className="swarm-hero-reason-icon" />
							<span>{swarm.reason}</span>
						</p>
					)}

					<div className="swarm-summary-block">
						{totalActive > 0 && (
							<div className="swarm-progress-block" aria-label={`タスク進捗 ${taskPercent}%`}>
								<div className="swarm-progress-head">
									<span className="swarm-progress-label">
										完了 <strong>{doneTasks}</strong>
										<span>/ {totalActive}</span>
									</span>
									<span className="swarm-progress-pct">{taskPercent}%</span>
								</div>
								<div className="swarm-progress-track">
									{donePercent > 0 && <span className="swarm-progress-seg is-ok" style={{ width: `${donePercent}%` }} />}
									{progressPercent > 0 && <span className="swarm-progress-seg is-active" style={{ width: `${progressPercent}%` }} />}
									{reviewPercent > 0 && <span className="swarm-progress-seg is-warn" style={{ width: `${reviewPercent}%` }} />}
									{blockedPercent > 0 && <span className="swarm-progress-seg is-fail" style={{ width: `${blockedPercent}%` }} />}
								</div>
							</div>
						)}

						<div className="swarm-stat-strip">
							{inProgressTasks > 0 && (
								<button
									type="button"
									className="swarm-stat-pill"
									onClick={() => setFilter("tasks")}
								>
									<span className="swarm-badge-dot is-active" aria-hidden="true" />
									<span>作業中 {inProgressTasks}</span>
								</button>
							)}
							{attentionTasks > 0 && (
								<button
									type="button"
									className="swarm-stat-pill"
									onClick={() => setFilter("tasks")}
								>
									<span className={`swarm-badge-dot ${blockedTasks > 0 ? "is-fail" : "is-warn"}`} aria-hidden="true" />
									<span>要確認 {attentionTasks}</span>
								</button>
							)}
							<button
								type="button"
								className="swarm-stat-pill"
								onClick={() => setFilter("checks")}
							>
								<span
									className={`swarm-badge-dot ${failedChecks > 0 ? "is-fail" : checks.length > 0 && passedChecks === checks.length ? "is-ok" : "is-muted"}`}
									aria-hidden="true"
								/>
								<span>検証 {passedChecks}/{checks.length}</span>
								{failedChecks > 0 && <strong className="swarm-stat-alert is-fail">失敗 {failedChecks}</strong>}
							</button>
							<button
								type="button"
								className="swarm-stat-pill"
								onClick={() => setFilter("notes")}
							>
								<span>ノート {notes.length}</span>
								{blockerNotes > 0 && <strong className="swarm-stat-alert is-warn">ブロッカー {blockerNotes}</strong>}
							</button>
						</div>
					</div>

					{timings && (
						<div className="swarm-hero-timings">
							<TurnTimingsBar summary={timings} />
						</div>
					)}
					{error && (
						<p className="error" role="alert">
							{error}
						</p>
					)}
				</header>
			</div>

			<nav className="swarm-filter-bar" aria-label="ボード表示切替">
				{(
					[
						["all", "すべて", undefined, undefined],
						["tasks", "タスク", tasks.length, undefined],
						["checks", "検証", checks.length, failedChecks > 0 ? "is-fail" : undefined],
						["notes", "ノート", notes.length, undefined],
						...(events.length > 0 ? ([["events", "履歴", events.length, undefined]] as const) : []),
					] as const
				).map(([id, label, count, alertTone]) => (
					<button
						key={id}
						type="button"
						className="swarm-filter-tab"
						aria-pressed={filter === id}
						onClick={() => setFilter(id)}
					>
						<span>{label}</span>
						{count !== undefined && (
							<span className={`swarm-filter-count${alertTone ? ` ${alertTone}` : ""}`}>{count}</span>
						)}
					</button>
				))}
			</nav>

			<div className="swarm-board-body">
				{showTasks && (
					<section className="swarm-section" aria-label="タスクボード">
						<div className="swarm-section-head">
							<h3>タスクボード</h3>
							<span className="swarm-section-count">{doneTasks}/{totalActive}</span>
						</div>
						{tasks.length === 0 ? (
							<p className="swarm-empty">
								構造化タスクは未登録です。マネージャーが計画を作成するとここに表示されます。
							</p>
						) : taskGroups.length === 1 ? (
							<ul className="swarm-card-list">
								{taskGroups[0]!.tasks.map((task) => (
									<TaskCard
										key={task.id}
										task={task}
										agentIds={agentIds}
										onFocusAgent={onFocusAgent}
										onFile={onFile}
									/>
								))}
							</ul>
						) : (
							<div className="swarm-task-groups">
								{taskGroups.map((group) => (
									<div key={group.id} className="swarm-task-group">
										<div className="swarm-group-head">
											<span className={`swarm-badge-dot ${group.tone}`} aria-hidden="true" />
											<span className={`swarm-group-label ${group.tone}`}>{group.label}</span>
											<span className="swarm-group-count">{group.tasks.length}</span>
										</div>
										<ul className="swarm-card-list">
											{group.tasks.map((task) => (
												<TaskCard
													key={task.id}
													task={task}
													agentIds={agentIds}
													onFocusAgent={onFocusAgent}
													onFile={onFile}
												/>
											))}
										</ul>
									</div>
								))}
							</div>
						)}
					</section>
				)}

				{showChecks && (
					<section className="swarm-section" aria-label="検証ゲート">
						<div className="swarm-section-head">
							<h3>検証ゲート</h3>
							<span className={`swarm-section-count${failedChecks > 0 ? " is-fail" : ""}`}>
								{passedChecks}/{checks.length}
							</span>
						</div>
						{orderedChecks.length === 0 ? (
							<p className="swarm-empty">検証コマンドは未登録です。</p>
						) : (
							<ul className="swarm-card-list">
								{orderedChecks.map((check) => {
									const tone = checkTone(check.status);
									return (
										<li
											key={check.id}
											className={`swarm-check-card ${tone}${check.status === "failed" ? " is-attention" : ""}`}
										>
											<div className="swarm-card-meta-row">
												<div className="swarm-card-meta-left">
													<span className={`swarm-check-icon ${tone}`} aria-hidden="true">
														{check.status === "passed" ? (
															<Icon name="check" size="inline" />
														) : check.status === "failed" ? (
															<Icon name="close" size="inline" />
														) : (
															<span className="swarm-badge-dot is-muted" />
														)}
													</span>
													<span className="swarm-check-name">{check.name}</span>
													<span className="swarm-card-id">{check.id}</span>
												</div>
												<span className={`swarm-badge ${tone}`}>
													{CHECK_STATUS_LABELS[check.status]}
													{check.exitCode !== undefined && check.exitCode !== 0 ? ` · ${check.exitCode}` : ""}
												</span>
											</div>

											<div className="swarm-cmd-block">
												<span className="swarm-cmd-prompt" aria-hidden="true">$</span>
												<code>{check.command}</code>
											</div>

											{(check.runByName || check.summary) && (
												<div className="swarm-check-footer">
													{check.runByName && (
														<span className="swarm-check-meta">
															<span>実行 {check.runByName}</span>
															{formatClock(check.updatedAt) && (
																<>
																	<span aria-hidden="true">·</span>
																	<span className="swarm-meta-time">{formatClock(check.updatedAt)}</span>
																</>
															)}
														</span>
													)}
												</div>
											)}

											{check.summary && (
												<details className="swarm-check-details" open={check.status === "failed"}>
													<summary>実行出力</summary>
													<pre className={`swarm-check-output${check.status === "failed" ? " is-fail" : ""}`}>
														{check.summary}
													</pre>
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
						{orderedNotes.length === 0 ? (
							<p className="swarm-empty">チーム間で共有された決定・契約・発見はまだありません。</p>
						) : (
							<ul className="swarm-card-list">
								{orderedNotes.map((note) => {
									const noteTone =
										note.kind === "blocker"
											? "is-fail"
											: note.kind === "decision" || note.kind === "contract"
												? "is-active"
												: "is-muted";
									const noteTime = formatClock(note.createdAt);
									return (
										<li
											key={note.id}
											className={`swarm-note-card ${noteTone}${note.kind === "blocker" ? " is-attention" : ""}`}
										>
											<div className="swarm-card-meta-row">
												<span className={`swarm-badge ${noteTone}`}>{NOTE_KIND_LABELS[note.kind]}</span>
												<span className="swarm-note-author">
													<strong>{note.authorName}</strong>
													{noteTime && (
														<>
															<span aria-hidden="true">·</span>
															<span className="swarm-meta-time">{noteTime}</span>
														</>
													)}
												</span>
											</div>
											<div className="swarm-card-title">{note.title}</div>
											<p className="swarm-card-desc">{note.body}</p>
											{!!note.paths?.length && (
												<div className="swarm-context-row">
													{note.paths.map((path) => (
														<button
															key={path}
															type="button"
															className="swarm-path-chip"
															title={path}
															onClick={() => onFile(path)}
														>
															<FileIcon name={pathBasename(path)} />
															<span>{compactPath(path)}</span>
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
								.map((event) => {
									const tone = eventTone(event.kind, event.summary);
									return (
										<li key={event.id} className="swarm-event-row">
											<span className="swarm-event-rail" aria-hidden="true">
												<span className={`swarm-event-dot ${tone}`} />
											</span>
											<span className="swarm-event-time">{formatClock(event.createdAt)}</span>
											<span className="swarm-event-summary">
												{event.actorName ? <strong>{event.actorName}</strong> : null}
												{event.actorName ? " " : ""}
												{event.summary}
											</span>
										</li>
									);
								})}
						</ul>
					</section>
				)}
			</div>
		</div>
	);
}

interface AgentWorktreeInspectorProps {
	sessionId: string;
	worktree: "active" | "adopted" | "discarded";
	busy: boolean;
}

export function AgentWorktreeInspector(props: AgentWorktreeInspectorProps) {
	return <WorktreeDiff key={`${props.sessionId}:${props.worktree}`} {...props} />;
}

function WorktreeDiff({ sessionId, worktree, busy }: AgentWorktreeInspectorProps) {
	const [open, setOpen] = useState(false);
	const [loading, setLoading] = useState(false);
	const [diffResult, setDiffResult] = useState<{ diff: string; changed: boolean; truncated: boolean }>();
	const [error, setError] = useState<string>();
	const request = useRef<AbortController | undefined>(undefined);

	const loadDiff = useCallback(async () => {
		if (busy) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setLoading(true);
		setError(undefined);
		try {
			const data = await api<{ status: string; diff: string; truncated: boolean; changed: boolean }>(
				`/api/work/${encodeURIComponent(sessionId)}/diff`,
				{ signal: controller.signal },
			);
			if (controller.signal.aborted) return;
			setDiffResult({ diff: data.diff, changed: data.changed, truncated: data.truncated });
		} catch (reason) {
			if (!controller.signal.aborted) setError(errorMessage(reason));
		} finally {
			if (request.current === controller) {
				request.current = undefined;
				setLoading(false);
			}
		}
	}, [sessionId, busy]);

	useEffect(() => () => request.current?.abort(), []);

	useEffect(() => {
		if (open && !busy && !diffResult && !loading && !error) {
			void loadDiff();
		}
	}, [open, busy, diffResult, loading, error, loadDiff]);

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
						{loading ? "読み込み中…" : error ? "再試行" : "更新"}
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
