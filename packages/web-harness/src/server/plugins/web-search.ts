import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { SearchService } from "../tools/search.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const WEB_SEARCH_META = {
	label: "Web検索",
	description: "検索エンジン経由で最新のWeb情報を取得します。",
	category: "tools",
} as const;

export function webSearchPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: WEB_SEARCH_META,
		hotReloadable: true,
		activate(ctx) {
			let search: SearchService | undefined;
			ctx.registerTools(() => {
				search ??= new SearchService(ctx.requireService(CORE_SERVICES.settings));
				return [search.createTool() as unknown as ToolDefinition];
			});
		},
	});
}
