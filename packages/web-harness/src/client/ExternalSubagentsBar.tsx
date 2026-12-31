import { useState } from "react";
import type { ExternalSubagentStatus, ExternalSubagentSummary } from "../shared/external-agents.ts";
import { Icon } from "./Icon.tsx";
import styles from "./ExternalSubagentsBar.module.css";

const STATUS_LABELS: Record<ExternalSubagentStatus, string> = {
	running: "実行中",
	completed: "完了",
	failed: "失敗",
	cancelled: "中断",
};

export function ExternalSubagentsBar({ subagents }: { subagents: readonly ExternalSubagentSummary[] }) {
	const [expanded, setExpanded] = useState(false);
	if (subagents.length === 0) return null;

	const running = subagents.filter((entry) => entry.status === "running").length;
	const completed = subagents.filter((entry) => entry.status === "completed").length;
	const failed = subagents.filter((entry) => entry.status === "failed").length;
	const topStatus: ExternalSubagentStatus =
		running > 0 ? "running" : failed > 0 ? "failed" : completed === subagents.length ? "completed" : "cancelled";

	const summaryText =
		running > 0
			? `${running}件実行中 · 全${subagents.length}件`
			: failed > 0
				? `${completed}/${subagents.length}完了 · ${failed}件失敗`
				: `${completed}/${subagents.length}完了`;

	return (
		<section className={styles.bar} aria-label="外部サブエージェント">
			<button
				type="button"
				className={styles.trigger}
				aria-expanded={expanded}
				onClick={() => setExpanded((prev) => !prev)}
			>
				<span className={styles.summaryLeft}>
					<span className={styles.dot} data-status={topStatus} aria-hidden="true" />
					<span className={styles.summaryTitle}>外部サブエージェント</span>
					<span className={styles.summaryCount}>{summaryText}</span>
				</span>
				<Icon name={expanded ? "chevronDown" : "chevronRight"} size="inline" />
			</button>
			{expanded && (
				<ul className={styles.list}>
					{subagents.map((agent) => (
						<li key={agent.id} className={styles.item}>
							<div className={styles.itemHead}>
								<span className={styles.dot} data-status={agent.status} aria-hidden="true" />
								<span className={styles.itemTitle} title={agent.title}>
									{agent.title}
								</span>
								{agent.model && <span className={styles.chip}>{agent.model}</span>}
								<span className={styles.statusLabel}>{STATUS_LABELS[agent.status]}</span>
							</div>
							{(agent.result || agent.prompt) && (
								<p className={styles.detail}>{agent.result ?? agent.prompt}</p>
							)}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
