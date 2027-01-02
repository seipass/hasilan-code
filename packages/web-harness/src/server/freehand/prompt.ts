import type { AgentMessage } from "@hasilan-code/pi-agent-core";
import type { FreehandCacheStats } from "./cost.ts";
import { FREEHAND_METER_CUSTOM_TYPE, FREEHAND_VIEW_CUSTOM_TYPE, type TranscriptFeedback } from "./transcript.ts";

export interface FreehandMeterStats {
	contextTokens: number | null;
	contextWindow: number | null;
	cumulativeCostUsd: number;
	/** Portion of `cumulativeCostUsd` spent by subagent sessions. */
	subagentCostUsd?: number;
	/** Active working time (idle gaps over 5 minutes are excluded). */
	elapsedMs: number;
	/** Assistant turns in this session so far. */
	turns?: number;
	entryCount: number;
	/** Working directory used by the next bash call, when it can differ from the system prompt. */
	cwd?: string;
	goalStatus: string;
	runningSubagents: number;
	/** Prompt-cache accounting for the previous turn, when the provider reports it. */
	cache?: FreehandCacheStats;
	/** Milliseconds since the previous request (idle time); a long idle means the prompt cache is cold. */
	cacheIdleMs?: number;
	/** Idle time that counts as a cold cache for this provider's retention (default 5m). */
	cacheColdMs?: number;
	feedback?: TranscriptFeedback;
}

/** Context-window ratios (0..1) at which the meter starts demanding compaction. */
export const FREEHAND_CONTEXT_WARN_RATIO = 0.7;
export const FREEHAND_CONTEXT_CRITICAL_RATIO = 0.85;
/** Idle time after which a prompt cache is assumed cold (Anthropic default TTL is 5 minutes). */
export const FREEHAND_CACHE_COLD_MS = 5 * 60 * 1000;
export const FREEHAND_CACHE_COLD_MS_LONG = 60 * 60 * 1000;

/** Cold threshold from the provider's cache retention (PI_CACHE_RETENTION=long uses the 1h TTL). */
export function freehandCacheColdMs(env: NodeJS.ProcessEnv = process.env): number {
	return env.PI_CACHE_RETENTION === "long" ? FREEHAND_CACHE_COLD_MS_LONG : FREEHAND_CACHE_COLD_MS;
}

export function buildFreehandSystemPrompt(cwd: string, options?: { child?: boolean }): string {
	const child = options?.child === true;
	return [
		`Working directory: ${cwd}`,
		"You have one tool: `bash` (optional `timeout` in seconds). Auto-compaction is disabled.",
		"",
		"Active context is mirrored at `$HCODE_FREEHAND_TRANSCRIPT` (JSON). Inspect, prune, summarize, or rewrite it directly or via `fh context`; valid edits apply next turn.",
		"",
		child
			? "You are a freehand subagent: your `fh` CLI has no goal commands (goals belong to the root session)."
			: undefined,
		"`fh` CLI on PATH:",
		child ? undefined : "- `fh goal get | start <objective> | complete <reason> | block <reason> | pause | drop`",
		"- `fh agent spawn --name <n> --role <r> --task <t> [--model p/id] | list | wait <id...> [--any] [--timeout s] | result <id> | send <id> <msg> | cancel <id>`",
		"- `fh context info | prune --keep-last <N> | drop <from>..<to> [--summary <text>] | reset`",
		"- `fh workspace list | use <path>`",
		"- `fh view <path>` (attach an image from disk to your next request)",
		"",
		"Each turn ends with a `[Freehand Meter]` line: context usage, cumulative cost, entry count and index range, current working directory, goal status and running subagents. Auto-compaction is disabled, so when the meter warns about context usage, compact before the next request.",
		"If a request still overflows the context window the turn fails and an active goal is paused; nothing compacts for you, so repair the transcript (or run `fh context drop`/`reset`) before continuing.",
		"Subagent completion notices arrive as plain user entries; once handled, summarize or drop them like any other entry.",
		"Provider prompt caches key on the exact token prefix, so every edit re-prefills from the first entry it changes: prefer one big compaction over many small ones, drop from the tail when possible (tail edits keep the cache), and read the meter's `cache:` hit rate to see the effect.",
		"Every bash call is one full LLM round trip over the whole context: batch independent commands into a single call instead of one command per turn, and keep the context small — the meter shows `turns:` and active `elapsed:` so you can see both grow.",
		"Nothing else is prescribed. How you explore, verify, manage context, set goals, or delegate to subagents is up to you.",
	]
		.filter((line): line is string => line !== undefined)
		.join("\n");
}

export interface FreehandView {
	readonly path: string;
	readonly mimeType: string;
	readonly data: string;
}

/** Inject `fh view` images as an ephemeral message for the next request (not mirrored into transcript.json). */
export function appendFreehandViews(
	messages: readonly AgentMessage[],
	views: readonly FreehandView[],
	modelAcceptsImages: boolean,
): AgentMessage[] {
	if (views.length === 0) return [...messages];
	const content: ({ type: "text"; text: string } | { type: "image"; mimeType: string; data: string })[] = views.map(
		(view) => ({ type: "text" as const, text: `[fh view] ${view.path}` }),
	);
	if (modelAcceptsImages) {
		for (const view of views) content.push({ type: "image", mimeType: view.mimeType, data: view.data });
	} else {
		content.push({
			type: "text",
			text: "(image attached, but the selected model does not accept image input)",
		});
	}
	return [
		...messages,
		{
			role: "custom",
			customType: FREEHAND_VIEW_CUSTOM_TYPE,
			content,
			display: false,
			timestamp: 0,
		},
	];
}

function formatNumber(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

function formatCompact(value: number): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
	if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
	return `${Math.round(value)}`;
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
	const subagentCost = stats.subagentCostUsd ?? 0;
	const costLabel =
		subagentCost > 0
			? `$${stats.cumulativeCostUsd.toFixed(4)} (subagents $${subagentCost.toFixed(4)})`
			: `$${stats.cumulativeCostUsd.toFixed(4)}`;
	const elapsedLabel = `${(Math.max(0, stats.elapsedMs) / 1000).toFixed(1)}s`;
	const turnsLabel = stats.turns !== undefined ? `turns: ${stats.turns} | ` : "";
	const entriesLabel =
		stats.entryCount > 0 ? `${stats.entryCount} (0..${stats.entryCount - 1})` : `${stats.entryCount}`;
	const cwdLabel = stats.cwd ? ` | cwd: ${stats.cwd}` : "";
	const cache = stats.cache;
	let cacheLabel = "";
	if (cache) {
		cacheLabel = cache.reported
			? ` | cache: ${(cache.hitRate * 100).toFixed(1)}% hit${
					cache.previousHitRate !== undefined ? ` (prev ${(cache.previousHitRate * 100).toFixed(1)}%)` : ""
				} (read ${formatCompact(cache.cacheReadTokens)}, write ${formatCompact(cache.cacheWriteTokens)}, fresh ${formatCompact(cache.freshTokens)}, saved $${cache.netSavedUsd.toFixed(4)} net)`
			: ` | cache: n/a (provider reported no cache tokens; fresh ${formatCompact(cache.freshTokens)})`;
	}
	if (
		stats.cacheIdleMs !== undefined &&
		stats.cacheIdleMs >= (stats.cacheColdMs ?? FREEHAND_CACHE_COLD_MS) &&
		cache?.reported
	) {
		cacheLabel += ` — likely cold after ${Math.round(stats.cacheIdleMs / 60_000)}m idle; editing now is cheap`;
	}
	const lines = [
		`[Freehand Meter] context: ${contextLabel} | cost: ${costLabel} | ${turnsLabel}elapsed: ${elapsedLabel} | entries: ${entriesLabel}${cwdLabel}${cacheLabel} | goal: ${stats.goalStatus} | subagents: ${stats.runningSubagents} running`,
	];
	const ratio =
		stats.contextTokens !== null && stats.contextWindow !== null && stats.contextWindow > 0
			? stats.contextTokens / stats.contextWindow
			: null;
	if (ratio !== null && ratio >= FREEHAND_CONTEXT_CRITICAL_RATIO) {
		lines.push(
			`[Freehand Context] context is at ${(ratio * 100).toFixed(1)}% of the window and auto-compaction is disabled — compact before the next request: \`fh context info\` to find the heaviest entries, then \`fh context drop <from>..<to> --summary "..."\` or \`fh context prune --keep-last <N>\`.`,
		);
	} else if (ratio !== null && ratio >= FREEHAND_CONTEXT_WARN_RATIO) {
		lines.push(
			`[Freehand Context] context is at ${(ratio * 100).toFixed(1)}% of the window — summarize or drop finished entries soon (\`fh context info\` lists the heaviest entries).`,
		);
	}
	const fb = stats.feedback;
	if (fb?.error) {
		lines.push(
			`[Freehand Context] invalid transcript.json (using previous valid context): ${fb.error} — fix file or run: fh context reset`,
		);
	} else if (fb?.applied) {
		const cacheNote =
			fb.invalidatedFrom === undefined || fb.invalidatedFrom === null
				? "prefix cache intact (tail-only edit)"
				: `prefix cache invalidated from entry ${fb.invalidatedFrom} (~${formatNumber(fb.rePrefillTokens ?? 0)} tokens to re-prefill)`;
		const price = stats.cache?.inputPricePerToken;
		const rePrefillNote =
			price !== undefined && (fb.rePrefillTokens ?? 0) > 0
				? ` (~$${(price * (fb.rePrefillTokens ?? 0)).toFixed(4)})`
				: "";
		lines.push(
			`[Freehand Context] applied transcript edit: ${fb.entriesBefore ?? "?"} -> ${fb.entriesAfter ?? "?"} entries (${formatSignedNumber(fb.charsDelta ?? 0)} chars) — ${cacheNote}${rePrefillNote}`,
		);
	}
	if (fb?.repairs && fb.repairs.length > 0) {
		lines.push(`[Freehand Context] repaired transcript structure: ${fb.repairs.join("; ")}`);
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
