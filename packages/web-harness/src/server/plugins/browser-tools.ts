import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { LazyBrowserManager } from "../tools/lazy-browser.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const BROWSER_TOOLS_META = {
	label: "ブラウザ操作",
	description: "ヘッドレスブラウザでWebページの閲覧・操作・撮影を行います。",
	category: "tools",
} as const;

export function browserToolsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: BROWSER_TOOLS_META,
		hotReloadable: true,
		activate(ctx) {
			let browser: LazyBrowserManager | undefined;
			const ensureBrowser = () => {
				browser ??= new LazyBrowserManager(ctx.requireService(CORE_SERVICES.artifacts));
				return browser;
			};
			ctx.registerTools(({ sessionId }) => [
				ensureBrowser().createTool(
					sessionId,
					ctx.requireService(CORE_SERVICES.teams).agentIdForSession(sessionId),
				) as unknown as ToolDefinition,
			]);
			ctx.onSessionClose((sessionId) => browser?.closeSession(sessionId));
			ctx.scope.onDispose(() => browser?.close());
			ctx.onServiceAvailable(CORE_SERVICES.environmentStatus, (envStatus) =>
				envStatus.register("browser", () => ensureBrowser().status()),
			);
		},
	});
}
