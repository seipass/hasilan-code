import { useCallback, useEffect, useState } from "react";
import type { SessionTodoItem, SessionTodoSnapshot, SessionTodoStatus } from "../shared/session-todo.ts";
import { api } from "./api.ts";
import { Icon } from "./Icon.tsx";
import { Presence } from "./Motion.tsx";
import styles from "./SessionTodoBar.module.css";

const STATUS_LABELS: Record<SessionTodoStatus, string> = {
	pending: "未着手",
	in_progress: "進行中",
	completed: "完了",
	blocked: "停止中",
};

function statusGlyphClass(status: SessionTodoStatus): string {
	switch (status) {
		case "completed":
			return styles.glyphCompleted;
		case "in_progress":
			return styles.glyphInProgress;
		case "blocked":
			return styles.glyphBlocked;
		case "pending":
			return styles.glyphPending;
	}
}

export function SessionTodoBar({
	sessionId,
	refreshKey,
}: {
	readonly sessionId?: string;
	readonly refreshKey?: string;
}) {
	const [items, setItems] = useState<SessionTodoItem[]>([]);
	const [expanded, setExpanded] = useState(false);

	const loadTodos = useCallback(
		async (signal?: AbortSignal) => {
			if (!sessionId) {
				setItems([]);
				return;
			}
			try {
				const snapshot = await api<SessionTodoSnapshot>(
					`/api/sessions/${encodeURIComponent(sessionId)}/todos`,
					{ signal },
				);
				if (signal?.aborted) return;
				setItems(snapshot.items);
			} catch {
				// Leave UI hidden/unchanged on transient errors or when plugin is toggled off.
				if (!signal?.aborted) setItems([]);
			}
		},
		[sessionId],
	);

	useEffect(() => {
		const controller = new AbortController();
		void loadTodos(controller.signal);
		return () => controller.abort();
	}, [loadTodos, refreshKey]);

	useEffect(() => {
		setItems([]);
		setExpanded(false);
	}, [sessionId]);

	if (!sessionId || items.length === 0) return null;

	const completed = items.filter((item) => item.status === "completed").length;
	const blocked = items.filter((item) => item.status === "blocked").length;
	const inProgress = items.find((item) => item.status === "in_progress");
	const percent = Math.round((completed / items.length) * 100);

	return (
		<section className={styles.tray} aria-label="セッション Todo バー">
			<button
				type="button"
				className={styles.header}
				aria-expanded={expanded}
				onClick={() => setExpanded((current) => !current)}
			>
				<span className={styles.label}>Todo</span>
				<span className={styles.count}>
					{completed} / {items.length}
				</span>
				<span className={styles.track} aria-hidden="true">
					<span className={styles.fill} style={{ width: `${percent}%` }} />
				</span>
				{!expanded && inProgress && <span className={styles.activePreview}>{inProgress.title}</span>}
				{blocked > 0 && <span className={styles.blockedBadge}>{blocked} 件停止中</span>}
				<span className={styles.chevron}>
					<Icon name={expanded ? "chevronDown" : "chevronUp"} size="inline" />
				</span>
			</button>
			<Presence show={expanded} collapse>
				<ul className={styles.list}>
					{items.map((item) => (
						<li key={item.id} className={styles.item}>
							<span
								className={`${styles.glyph} ${statusGlyphClass(item.status)}`}
								aria-label={STATUS_LABELS[item.status]}
							>
								{item.status === "completed" && <Icon name="check" size="inline" />}
								{item.status === "blocked" && <Icon name="close" size="inline" />}
							</span>
							<span
								className={`${styles.itemTitle} ${
									item.status === "completed"
										? styles.itemCompleted
										: item.status === "blocked"
											? styles.itemBlocked
											: ""
								}`}
								title={item.title}
							>
								{item.title}
							</span>
							<span className={styles.statusText}>{STATUS_LABELS[item.status]}</span>
						</li>
					))}
				</ul>
			</Presence>
		</section>
	);
}
