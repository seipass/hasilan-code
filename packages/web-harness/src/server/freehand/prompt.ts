import type { AgentMessage } from "@hasilan-code/pi-agent-core";
import { FREEHAND_METER_CUSTOM_TYPE, type TranscriptFeedback } from "./transcript.ts";

export interface FreehandMeterStats {
	contextTokens: number | null;
	contextWindow: number | null;
	cumulativeCostUsd: number;
	elapsedMs: number;
	entryCount: number;
	goalStatus: string;
	runningSubagents: number;
	feedback?: TranscriptFeedback;
}

export function buildFreehandSystemPrompt(cwd: string): string {
	return [
		`Working directory: ${cwd}`,
		"You have one tool: `bash` (optional `timeout` in seconds). Auto-compaction is disabled.",
		"",
		"Active context is mirrored at `$HCODE_FREEHAND_TRANSCRIPT` (JSON). Inspect, prune, summarize, or rewrite it directly or via `fh context`; valid edits apply next turn.",
		"",
		"`fh` CLI on PATH:",
		"- `fh goal get | start <objective> | complete <reason> | block <reason> | pause | drop`",
		"- `fh agent spawn --name <n> --role <r> --task <t> [--mode freehand|standard|minimal] [--model p/id] | list | wait <id...> [--any] [--timeout s] | result <id> | send <id> <msg> | cancel <id>`",
		"- `fh context info | prune --keep-last <N> | drop <from>..<to> [--summary <text>] | reset`",
		"",
		"Nothing else is prescribed. How you explore, verify, manage context, set goals, or delegate to subagents is up to you.",
	].join("\n");
}

function formatNumber(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

function formatSignedNumber(value: number): string {
	const rounded = Math.round(value);
	const formatted = Math.abs(rounded).toLocaleString("en-US");
	return rounded >= 0 ? `+${formatted}` : `-${formatted}`;
}

export function formatFreehandMeter(stats: FreehandMeterStats): string {
	let contextLabel: string;
	if (stats.contextTokens !== null && stats.contextWindow !== null && stats.contextWindow > 0) {
		const pct = ((stats.contextTokens / stats.contextWindow) * 100).toFixed(1);
		contextLabel = `${formatNumber(stats.contextTokens)} / ${formatNumber(stats.contextWindow)} tokens (${pct}%)`;
	} else if (stats.contextTokens !== null) {
		contextLabel = `${formatNumber(stats.contextTokens)} tokens`;
	} else if (stats.contextWindow !== null && stats.contextWindow > 0) {
		contextLabel = `unknown / ${formatNumber(stats.contextWindow)} tokens`;
	} else {
		contextLabel = "unknown";
	}
	const costLabel = `$${stats.cumulativeCostUsd.toFixed(4)}`;
	const elapsedLabel = `${(Math.max(0, stats.elapsedMs) / 1000).toFixed(1)}s`;
	const lines = [
		`[Freehand Meter] context: ${contextLabel} | cost: ${costLabel} | elapsed: ${elapsedLabel} | entries: ${stats.entryCount} | goal: ${stats.goalStatus} | subagents: ${stats.runningSubagents} running`,
	];
	const fb = stats.feedback;
	if (fb?.error) {
		lines.push(
			`[Freehand Context] invalid transcript.json (using previous valid context): ${fb.error} — fix file or run: fh context reset`,
		);
	} else if (fb?.applied) {
		lines.push(
			`[Freehand Context] applied transcript edit: ${fb.entriesBefore ?? "?"} -> ${fb.entriesAfter ?? "?"} entries (${formatSignedNumber(fb.charsDelta ?? 0)} chars)`,
		);
	}
	return lines.join("\n");
}

/** Inject the ephemeral runtime meter at the tail without mutating SessionManager JSONL. */
export function appendFreehandMeter(messages: readonly AgentMessage[], meterText: string): AgentMessage[] {
	const filtered = messages.some(
		(message) => message.role === "custom" && message.customType === FREEHAND_METER_CUSTOM_TYPE,
	)
		? messages.filter((message) => !(message.role === "custom" && message.customType === FREEHAND_METER_CUSTOM_TYPE))
		: [...messages];
	return [
		...filtered,
		{
			role: "custom",
			customType: FREEHAND_METER_CUSTOM_TYPE,
			content: meterText,
			display: false,
			timestamp: 0,
		},
	];
}
