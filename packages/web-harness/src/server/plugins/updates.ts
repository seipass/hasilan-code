import { sendJson } from "../http-host.ts";
import type { UpdateChecker } from "../updates.ts";
import type { ServerPlugin } from "./server-profile.ts";

export function updatesPlugin(getUpdateChecker: () => UpdateChecker): ServerPlugin {
	return {
		apiVersion: 1,
		hotReloadable: true,
		async handleApi(request, response, url) {
			if (url.pathname === "/api/updates" && request.method === "GET") {
				sendJson(response, 200, getUpdateChecker().getState());
				return true;
			}
			if (url.pathname === "/api/updates/check" && request.method === "POST") {
				const force = url.searchParams.get("force") === "1";
				sendJson(response, 200, await getUpdateChecker().check({ force }));
				return true;
			}
			return false;
		},
	};
}
