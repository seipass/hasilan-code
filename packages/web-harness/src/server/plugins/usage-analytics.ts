import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { SessionManager } from "@hasilan-code/pi-coding-agent";
import { aggregateDailyUsage, type DailyUsagePoint, type UsageAttribution } from "../../shared/usage.ts";
import { sendJson } from "../http-host.ts";
import type { SessionRegistry } from "../session-registry.ts";
import { SessionUsage } from "../session-usage.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const USAGE_ANALYTICS_META = {
	label: "使用量分析",
	description: "日別トークン集計とセッション単位の使用量内訳 API を提供します。",
	category: "sessions",
} as const;

export function computeDailyUsage(registry: SessionRegistry): DailyUsagePoint[] {
	const groups: DailyUsagePoint[][] = [];
	for (const session of registry.state.sessions) {
		const view = registry.getSessionUsageView(session.sessionId);
		if (view.liveUsage) {
			groups.push(view.liveUsage.dailySnapshot());
			continue;
		}
		if (view.cachedDaily) {
			groups.push(view.cachedDaily);
			continue;
		}
		if (session.materialized && session.path && session.availability !== "missing" && existsSync(session.path)) {
			try {
				const manager = SessionManager.open(session.path, dirname(session.path));
				if (manager.getSessionId() === session.sessionId) {
					const usage = new SessionUsage(manager);
					groups.push(registry.cacheSessionUsageSummary(session.sessionId, usage));
				}
			} catch {
				/* Skip unreadable transcripts; hydration logs failures. */
			}
		}
	}
	return aggregateDailyUsage(groups);
}

export function computeUsageAttribution(registry: SessionRegistry, sessionId: string): UsageAttribution {
	registry.descriptor(sessionId);
	const now = Date.now();
	const since5h = now - 5 * 60 * 60 * 1000;
	const since7d = now - 7 * 24 * 60 * 60 * 1000;
	let thisChatTokens = 0;
	let otherChatsTokens = 0;
	const weeklyByModel = new Map<string, { provider: string; model: string; tokens: number }>();
	let weeklyTotalTokens = 0;
	for (const session of registry.state.sessions) {
		const view = registry.getSessionUsageView(session.sessionId);
		const tokens5h = view.liveUsage ? view.liveUsage.windowTokens(since5h).totalTokens : (view.cached5h ?? 0);
		if (session.sessionId === sessionId) thisChatTokens += tokens5h;
		else otherChatsTokens += tokens5h;
		const entries7d = view.liveUsage
			? [...view.liveUsage.windowTokens(since7d).byModel.values()]
			: (view.cached7d ?? []);
		for (const entry of entries7d) {
			weeklyTotalTokens += entry.tokens;
			const key = `${entry.provider}\0${entry.model}`;
			const existing = weeklyByModel.get(key);
			if (existing) existing.tokens += entry.tokens;
			else weeklyByModel.set(key, { ...entry });
		}
	}
	const models = [...weeklyByModel.values()].sort((a, b) => b.tokens - a.tokens);
	return {
		window5h: { thisChatTokens, otherChatsTokens },
		window7d: { models, totalTokens: weeklyTotalTokens },
	};
}

export function usageAnalyticsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: USAGE_ANALYTICS_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi((request, response, url, parts) => {
				if (request.method !== "GET") return false;
				if (url.pathname === "/api/usage/daily") {
					sendJson(response, 200, { days: computeDailyUsage(ctx.requireService(CORE_SERVICES.registry)) });
					return true;
				}
				if (parts[1] === "sessions" && parts[2] && parts[3] === "usage-attribution" && parts.length === 4) {
					sendJson(response, 200, computeUsageAttribution(ctx.requireService(CORE_SERVICES.registry), parts[2]));
					return true;
				}
				return false;
			});
		},
	});
}
