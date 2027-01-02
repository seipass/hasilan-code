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
