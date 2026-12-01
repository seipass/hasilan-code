import type { Run, TeamAgent } from "./types.ts";

export type TimingTone = "running" | "completed" | "waiting" | "failed" | "neutral";

export interface TimingSegment {
	id: string;
	label: string;
	durationMs: number;
	percent: number;
	leftPercent: number;
	tone: TimingTone;
}

export interface TurnTimingsSummary {
	totalMs: number;
	segments: TimingSegment[];
}

export function formatDurationCompact(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const rem = seconds % 60;
	if (minutes < 60) return rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const remMin = minutes % 60;
	return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

function runTone(status: Run["status"]): TimingTone {
	if (status === "running" || status === "queued") return "running";
	if (status === "completed") return "completed";
	if (status === "waiting" || status === "cancelling" || status === "cancelled" || status === "interrupted")
		return "waiting";
	if (status === "failed") return "failed";
	return "neutral";
}

/**
 * Computes normalized percentage segments for team runs so a Cursor-style 8px
 * segmented timing bar can visualize agent execution time distribution.
 */
export function computeRunTimings(runs: readonly Run[], agents: readonly TeamAgent[], now: number): TurnTimingsSummary {
	const agentNames = new Map(
		agents.map((agent) => [agent.agentId, !agent.parentAgentId && agent.name === "Root" ? "親AI" : agent.name]),
	);
	const raw: { id: string; label: string; durationMs: number; tone: TimingTone }[] = [];
	for (const run of runs) {
		if (!run.startedAt) continue;
		const start = Date.parse(run.startedAt);
		const end = run.settledAt ? Date.parse(run.settledAt) : now;
		if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
		const durationMs = Math.max(1000, end - start);
		raw.push({
			id: run.runId,
			label: agentNames.get(run.agentId) ?? "エージェント",
			durationMs,
			tone: runTone(run.status),
		});
	}
	const totalMs = raw.reduce((sum, item) => sum + item.durationMs, 0);
	if (totalMs <= 0 || raw.length === 0) return { totalMs: 0, segments: [] };

	let cursor = 0;
	const segments: TimingSegment[] = raw.map((item) => {
		const percent = (item.durationMs / totalMs) * 100;
		const segment: TimingSegment = {
			...item,
			percent,
			leftPercent: cursor,
		};
		cursor += percent;
		return segment;
	});
	return { totalMs, segments };
}
