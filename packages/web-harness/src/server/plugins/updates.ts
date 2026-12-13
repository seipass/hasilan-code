import { sendJson } from "../http-host.ts";
import { UpdateChecker } from "../updates.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const UPDATES_META = {
	label: "自動アップデート",
	description: "新バージョンの確認とアップデート通知を提供します。",
	category: "core",
} as const;

export function updatesPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: UPDATES_META,
		hotReloadable: true,
		activate(ctx) {
			const checker = new UpdateChecker({
				getAutoUpdate: () =>
					ctx.getService(CORE_SERVICES.uiPreferences)?.get("pi-web-auto-update-check") !== "false",
			});
			ctx.provideService(CORE_SERVICES.updateChecker, checker);
			ctx.registerApi(async (request, response, url) => {
				if (url.pathname === "/api/updates" && request.method === "GET") {
					sendJson(response, 200, checker.getState());
					return true;
				}
				if (url.pathname === "/api/updates/check" && request.method === "POST") {
					const force = url.searchParams.get("force") === "1";
					sendJson(response, 200, await checker.check({ force }));
					return true;
				}
				return false;
			});
		},
	});
}
