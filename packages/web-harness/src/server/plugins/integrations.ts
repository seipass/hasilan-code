import { readAccountUsage } from "../account-usage.ts";
import { readExternalAccountUsage } from "../external-agents/external-usage.ts";
import { GithubDashboardReader } from "../github-dashboard.ts";
import { sendJson } from "../http-host.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const GITHUB_DASHBOARD_META = {
	label: "GitHubダッシュボード",
	description: "ホーム画面にPull Requestやコントリビューション状況を表示します。",
	category: "workspace",
} as const;

export const ACCOUNT_USAGE_META = {
	label: "アカウント利用量",
	description: "プロバイダーごとの使用量・クォータを設定画面に表示します。",
	category: "sessions",
} as const;

export function githubDashboardPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: GITHUB_DASHBOARD_META,
		hotReloadable: true,
		activate(ctx) {
			const reader = new GithubDashboardReader();
			ctx.registerApi(async (request, response, url) => {
				if (request.method !== "GET" || url.pathname !== "/api/home/github") return false;
				sendJson(response, 200, await reader.read());
				return true;
			});
		},
	});
}

export function accountUsagePlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: ACCOUNT_USAGE_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi(async (request, response, url) => {
				if (request.method !== "GET" || url.pathname !== "/api/account-usage") return false;
				const controller = new AbortController();
				const abort = () => controller.abort();
				response.once("close", abort);
				try {
					const runtime = ctx.requireService(CORE_SERVICES.modelRuntime);
					const externalAgents = ctx.getService(CORE_SERVICES.externalAgents);
					const cwd = ctx.getService(CORE_SERVICES.cwd) ?? process.cwd();
					const [nativeViews, externalViews] = await Promise.all([
						readAccountUsage(runtime, controller.signal),
						externalAgents
							? readExternalAccountUsage(externalAgents, cwd, controller.signal).catch(() => [])
							: Promise.resolve([]),
					]);
					sendJson(response, 200, [...nativeViews, ...externalViews]);
					return true;
				} finally {
					response.off("close", abort);
				}
			});
		},
	});
}
