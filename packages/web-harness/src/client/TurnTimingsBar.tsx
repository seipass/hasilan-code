import { Tooltip } from "./Tooltip.tsx";
import { formatDurationCompact, type TurnTimingsSummary } from "./turn-timings.ts";
import "./TurnTimingsBar.css";

export function TurnTimingsBar({
	summary,
	title = "エージェント稼働内訳",
}: {
	summary: TurnTimingsSummary;
	title?: string;
}) {
	if (!summary.segments.length || summary.totalMs <= 0) return null;
	return (
		<div className="turn-timings" aria-label={title}>
			<div className="turn-timings-head">
				<span className="turn-timings-title">{title}</span>
				<span className="turn-timings-total">{formatDurationCompact(summary.totalMs)}</span>
			</div>
			<div className="turn-timings-bar" role="img" aria-label={`${title}: 合計 ${formatDurationCompact(summary.totalMs)}`}>
				{summary.segments.map((segment, index) => (
					<Tooltip
						key={segment.id}
						label={`${segment.label} · ${formatDurationCompact(segment.durationMs)} (${Math.round(segment.percent)}%)`}
						placement="top"
					>
						<span
							className={`turn-timings-segment is-${segment.tone}${index > 0 ? " has-sep" : ""}`}
							style={{
								left: `${segment.leftPercent}%`,
								width: `${Math.max(segment.percent, 2)}%`,
							}}
						/>
					</Tooltip>
				))}
			</div>
		</div>
	);
}
