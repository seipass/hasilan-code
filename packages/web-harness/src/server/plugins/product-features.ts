import { workspaceRouteSchema } from "../../shared/workspace-routing.ts";
import { browserAdjustmentSchema, suggestBrowserAdjustments } from "../browser-adjustments.ts";
import { gitReview } from "../git-review.ts";
import { readJson, sendJson } from "../http-host.ts";
import { textTransformSchema, transformText } from "../text-transform.ts";
import { WorkspaceRouter } from "../workspace-router.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const GIT_REVIEW_META = {
	label: "Git差分レビュー",
	description: "変更差分の閲覧とレビューコメントの作成を行います。",
	category: "workspace",
} as const;

export const TEXT_TRANSFORM_META = {
	label: "テキスト翻訳・要約",
	description: "ファイルタブや文章の翻訳・要約アクションを追加します。",
	category: "workspace",
} as const;

export const BROWSER_ADJUSTMENTS_META = {
	label: "内蔵ブラウザ連携",
	description: "内蔵ブラウザからの注釈添付とAI支援を有効にします。",
	category: "workspace",
} as const;

export const WORKSPACE_ROUTER_META = {
	label: "送信先の自動ルーティング",
	description: "ホーム画面の入力内容から最適なワークスペースや会話を判定します。",
	category: "workspace",
} as const;

export function gitReviewPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: GIT_REVIEW_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi(async (request, response, url, parts) => {
				if (parts[1] !== "sessions" || !parts[2] || parts[3] !== "git-review" || parts.length !== 4) return false;
				if (request.method !== "GET") return false;
				sendJson(
					response,
					200,
					await gitReview(
						ctx.requireService(CORE_SERVICES.registry).descriptor(parts[2]).cwd,
						url.searchParams.get("mode"),
						url.searchParams.get("base"),
					),
				);
				return true;
			});
		},
	});
}

export function textTransformPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: TEXT_TRANSFORM_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi(async (request, response, url) => {
				if (url.pathname !== "/api/text-transform" || request.method !== "POST") return false;
				const input = await readJson(request, textTransformSchema, 512 * 1024);
				const controller = new AbortController();
				const abort = () => controller.abort();
				response.once("close", abort);
				try {
					sendJson(
						response,
						200,
						await transformText(
							input,
							ctx.requireService(CORE_SERVICES.settings),
							ctx.requireService(CORE_SERVICES.modelRuntime),
							ctx.requireService(CORE_SERVICES.files),
							controller.signal,
						),
					);
					return true;
				} finally {
					response.off("close", abort);
				}
			});
		},
	});
}

export function browserAdjustmentsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: BROWSER_ADJUSTMENTS_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi(async (request, response, url) => {
				if (url.pathname !== "/api/browser-adjustments" || request.method !== "POST") return false;
				const input = await readJson(request, browserAdjustmentSchema, 32 * 1024);
				const controller = new AbortController();
				const abort = () => controller.abort();
				response.once("close", abort);
				try {
					sendJson(
						response,
						200,
						await suggestBrowserAdjustments(
							input,
							ctx.requireService(CORE_SERVICES.modelRuntime),
							AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
						),
					);
					return true;
				} finally {
					response.off("close", abort);
				}
			});
		},
	});
}

export function workspaceRouterPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: WORKSPACE_ROUTER_META,
		hotReloadable: true,
		activate(ctx) {
			let router: WorkspaceRouter | undefined;
			ctx.registerApi(async (request, response, url) => {
				if (url.pathname !== "/api/workspaces/route" || request.method !== "POST") return false;
				router ??= new WorkspaceRouter(
					ctx.requireService(CORE_SERVICES.files),
					ctx.requireService(CORE_SERVICES.modelRuntime),
					() => ctx.requireService(CORE_SERVICES.settings).get().jev.model,
					ctx.requireService(CORE_SERVICES.registry),
				);
				sendJson(response, 200, await router.select(await readJson(request, workspaceRouteSchema)));
				return true;
			});
		},
	});
}
