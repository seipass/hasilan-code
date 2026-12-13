import { sendJson } from "../http-host.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const WORK_OVERVIEW_META = {
	label: "作業一覧オーバーレイ",
	description: "全ワークスペースの進行中・最近の作業を一覧表示して素早く切り替えます。",
	category: "workspace",
} as const;

export function workOverviewPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: WORK_OVERVIEW_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi(async (request, response, url, parts) => {
				if (request.method !== "GET") return false;
				if (url.pathname === "/api/work") {
					sendJson(response, 200, ctx.requireService(CORE_SERVICES.teams).workOverview());
					return true;
				}
				if (parts[1] === "work" && parts[2] && parts[3] === "diff" && parts.length === 4) {
					sendJson(response, 200, await ctx.requireService(CORE_SERVICES.teams).agentWork(parts[2], "diff"));
					return true;
				}
				return false;
			});
		},
	});
}
