import type { AgentMessage } from "@hasilan-code/pi-agent-core";

/** Minimal view of the session registry needed to price a session tree. */
export interface CostRegistryView {
	readonly state: { readonly sessions: readonly { sessionId: string; parentSessionId?: string }[] };
	getSessionUsageView(sessionId: string): {
		liveUsage?: { snapshot(): readonly { cost: number }[] };
	};
	getSessionEntries(sessionId: string): readonly unknown[];
}

/** Cost reported by the messages a turn actually sends (fallback when the registry is unavailable). */
export function computeMessageCost(messages: readonly AgentMessage[]): number {
	let total = 0;
	for (const message of messages) {
		if (message.role === "assistant") total += message.usage?.cost?.total ?? 0;
	}
	return Number.isFinite(total) ? total : 0;
}

/** Cost recorded in persisted session entries, so edited or compacted transcripts do not change billing. */
export function computeEntryCost(entries: readonly unknown[]): number {
	let total = 0;
	for (const raw of entries) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as { type?: string; message?: unknown; usage?: unknown };
		if (entry.type === "message") {
			const message = entry.message as { role?: string; usage?: { cost?: { total?: number } } } | undefined;
			if (message?.role === "assistant") total += message.usage?.cost?.total ?? 0;
		} else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
			const usage = entry.usage as { cost?: { total?: number } } | undefined;
			total += usage?.cost?.total ?? 0;
		}
	}
	return Number.isFinite(total) ? total : 0;
}

/** Session IDs of every descendant of `sessionId` (children, grandchildren, ...), excluding `sessionId`. */
export function collectDescendantSessionIds(
	sessions: readonly { sessionId: string; parentSessionId?: string }[],
	sessionId: string,
): string[] {
	const childrenByParent = new Map<string, string[]>();
	for (const session of sessions) {
		if (!session.parentSessionId) continue;
		const siblings = childrenByParent.get(session.parentSessionId);
		if (siblings) siblings.push(session.sessionId);
		else childrenByParent.set(session.parentSessionId, [session.sessionId]);
	}
	const descendants: string[] = [];
	const seen = new Set<string>([sessionId]);
	const stack = [...(childrenByParent.get(sessionId) ?? [])];
	while (stack.length > 0) {
		const next = stack.pop()!;
		if (seen.has(next)) continue;
		seen.add(next);
		descendants.push(next);
		stack.push(...(childrenByParent.get(next) ?? []));
	}
	return descendants;
}

function sessionCost(registry: CostRegistryView, sessionId: string): number | undefined {
	const live = registry.getSessionUsageView(sessionId).liveUsage;
	if (live) return live.snapshot().reduce((sum, model) => sum + model.cost, 0);
	const entries = registry.getSessionEntries(sessionId);
	if (entries.length === 0) return undefined;
	return computeEntryCost(entries);
}

export interface SessionTreeCost {
	/** Cost of the session itself plus every descendant session. */
	totalUsd: number;
	/** Share of `totalUsd` spent by descendant (subagent) sessions. */
	subagentUsd: number;
}

/**
 * Cumulative cost for a session including subagent sessions. Falls back to the visible messages when the
 * registry cannot price the session (for example in unit tests).
 */
export function computeSessionTreeCost(
	registry: CostRegistryView | undefined,
	sessionId: string,
	messages: readonly AgentMessage[],
): SessionTreeCost {
	if (!registry) return { totalUsd: computeMessageCost(messages), subagentUsd: 0 };
	const own = sessionCost(registry, sessionId) ?? computeMessageCost(messages);
	let subagentUsd = 0;
	for (const descendantId of collectDescendantSessionIds(registry.state.sessions, sessionId)) {
		subagentUsd += sessionCost(registry, descendantId) ?? 0;
	}
	return { totalUsd: own + subagentUsd, subagentUsd };
}

export interface FreehandCacheStats {
	/** Prompt tokens billed on the most recent turn: fresh input + cache reads + cache writes. */
	promptTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	freshTokens: number;
	/** Share of the prompt served from the provider's prefix cache (0..1). */
	hitRate: number;
	/** False when the provider reported no cache tokens at all (cache unsupported or unreported). */
	reported: boolean;
	/** Gross dollars saved by cache reads against the full input price. */
	savedUsd: number;
	/** `savedUsd` minus the cache-write premium (e.g. Anthropic 1.25x writes). */
	netSavedUsd: number;
	/** Hit rate of the turn before the last one, to show the effect of an edit. */
	previousHitRate?: number;
	/** Full input price per token from this turn, used to price re-prefills. */
	inputPricePerToken?: number;
}

/**
 * Prompt-cache accounting for the most recent assistant turn, when the provider reported it.
 * Providers that do not cache report no cache tokens, which is surfaced as `reported: false`
 * instead of a misleading 0% hit rate.
 */
export function computeLastTurnCache(messages: readonly AgentMessage[]): FreehandCacheStats | undefined {
	let last: AgentMessage | undefined;
	let previous: AgentMessage | undefined;
	let providerCaches = false;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "assistant" || !message.usage) continue;
		if ((message.usage.cacheRead ?? 0) > 0 || (message.usage.cacheWrite ?? 0) > 0) providerCaches = true;
		if (!last) last = message;
		else if (!previous) previous = message;
	}
	if (!last || last.role !== "assistant") return undefined;
	const usage = last.usage;
	const freshTokens = usage.input ?? 0;
	const cacheReadTokens = usage.cacheRead ?? 0;
	const cacheWriteTokens = usage.cacheWrite ?? 0;
	const promptTokens = freshTokens + cacheReadTokens + cacheWriteTokens;
	if (promptTokens <= 0) return undefined;
	const inputPricePerToken = freshTokens > 0 && usage.cost ? usage.cost.input / freshTokens : undefined;
	const cacheReadCost = usage.cost?.cacheRead ?? 0;
	const cacheWriteCost = usage.cost?.cacheWrite ?? 0;
	const savedUsd =
		inputPricePerToken !== undefined ? Math.max(0, cacheReadTokens * inputPricePerToken - cacheReadCost) : 0;
	const writePremium =
		inputPricePerToken !== undefined ? Math.max(0, cacheWriteCost - cacheWriteTokens * inputPricePerToken) : 0;
	let previousHitRate: number | undefined;
	if (previous?.role === "assistant" && previous.usage) {
		const prevPrompt =
			(previous.usage.input ?? 0) + (previous.usage.cacheRead ?? 0) + (previous.usage.cacheWrite ?? 0);
		if (prevPrompt > 0) previousHitRate = (previous.usage.cacheRead ?? 0) / prevPrompt;
	}
	return {
		promptTokens,
		cacheReadTokens,
		cacheWriteTokens,
		freshTokens,
		hitRate: cacheReadTokens / promptTokens,
		reported: providerCaches || cacheReadTokens > 0 || cacheWriteTokens > 0,
		savedUsd,
		netSavedUsd: Math.max(0, savedUsd - writePremium),
		...(previousHitRate !== undefined ? { previousHitRate } : {}),
		...(inputPricePerToken !== undefined ? { inputPricePerToken } : {}),
	};
}

export interface FreehandCacheTotals {
	turns: number;
	readTokens: number;
	writeTokens: number;
	freshTokens: number;
	/** Net dollars saved by caching (reads saved minus write premiums), when the provider reports costs. */
	netSavedUsd: number;
}

/** Session-wide cache accounting over persisted entries, so compacted history still counts. */
export function computeEntryCacheTotals(entries: readonly unknown[]): FreehandCacheTotals {
	let turns = 0;
	let readTokens = 0;
	let writeTokens = 0;
	let freshTokens = 0;
	let savedUsd = 0;
	for (const raw of entries) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as { type?: string; message?: unknown };
		if (entry.type !== "message" || !entry.message) continue;
		const message = entry.message as {
			role?: string;
			usage?: {
				input?: number;
				cacheRead?: number;
				cacheWrite?: number;
				cost?: { input?: number; cacheRead?: number; cacheWrite?: number };
			};
		};
		if (message.role !== "assistant" || !message.usage) continue;
		const usage = message.usage;
		const input = usage.input ?? 0;
		const read = usage.cacheRead ?? 0;
		const write = usage.cacheWrite ?? 0;
		turns++;
		readTokens += read;
		writeTokens += write;
		freshTokens += input;
		const price = input > 0 && usage.cost?.input ? usage.cost.input / input : undefined;
		if (price !== undefined) {
			const gross = read * price - (usage.cost?.cacheRead ?? 0);
			const premium = Math.max(0, (usage.cost?.cacheWrite ?? 0) - write * price);
			savedUsd += gross - premium;
		}
	}
	return { turns, readTokens, writeTokens, freshTokens, netSavedUsd: Math.max(0, savedUsd) };
}
