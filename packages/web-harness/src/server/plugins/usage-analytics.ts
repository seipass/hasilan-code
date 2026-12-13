import { sendJson } from "../http-host.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const USAGE_ANALYTICS_META = {
	label: "使用量分析",
	description: "日別トークン集計とセッション単位の使用量内訳 API を提供します。",
	category: "sessions",
} as const;

export function usageAnalyticsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: USAGE_ANALYTICS_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi((request, response, url, parts) => {
				if (request.method !== "GET") return false;
				if (url.pathname === "/api/usage/daily") {
					sendJson(response, 200, { days: ctx.requireService(CORE_SERVICES.registry).dailyUsage() });
					return true;
				}
				if (parts[1] === "sessions" && parts[2] && parts[3] === "usage-attribution" && parts.length === 4) {
					sendJson(response, 200, ctx.requireService(CORE_SERVICES.registry).usageAttribution(parts[2]));
					return true;
				}
				return false;
			});
		},
	});
}
