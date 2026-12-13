import { prCreateSchema } from "../../shared/contracts.ts";
import type { PrLifecycleSurface } from "../../shared/pr-lifecycle.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { PrLifecycleManager } from "../pr-lifecycle.ts";
import { HarnessError } from "../session-registry.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const PR_LIFECYCLE_META = {
	label: "PR ライフサイクル",
	description: "Git 状態の監視・PR 作成・CI 修正・マージを会話内カードから操作します。",
	category: "workspace",
} as const;

export function prLifecyclePlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: PR_LIFECYCLE_META,
		hotReloadable: true,
		activate(ctx) {
			let manager: PrLifecycleManager | undefined;
			ctx.onServiceAvailable(CORE_SERVICES.surfaces, (surfaces) => {
				manager = new PrLifecycleManager(surfaces);
				const releaseService = ctx.provideService(CORE_SERVICES.prLifecycle, manager);
				const releaseSurface = surfaces.registerHandler<PrLifecycleSurface>("pr_lifecycle", {
					async handleAction({ sessionId, surface, action }) {
						const pr = manager;
						if (!pr) throw new HarnessError("PR ライフサイクル機能が利用できません。", 503);
						const registry = ctx.requireService(CORE_SERVICES.registry);
						const teams = ctx.requireService(CORE_SERVICES.teams);
						if (action.type === "set_pr_view_mode") {
							return pr.setViewMode(sessionId, surface.surfaceId, action.viewMode);
						}
						if (action.type === "refresh_pr") {
							return await pr.refresh(sessionId, surface.surfaceId, registry.descriptor(sessionId).cwd);
						}
						if (action.type === "resolve_conflicts") {
							const descriptor = registry.descriptor(sessionId);
							return await pr.startResolveConflicts(
								sessionId,
								surface.surfaceId,
								descriptor.cwd,
								async (promptText) => {
									const current = registry.projection(sessionId).currentRun;
									await teams.prompt(sessionId, { text: promptText, mode: current ? "steer" : "prompt" });
								},
							);
						}
						if (action.type === "fix_ci") {
							return await pr.startFixCi(sessionId, surface.surfaceId, action.checkName, async (promptText) => {
								const current = registry.projection(sessionId).currentRun;
								await teams.prompt(sessionId, { text: promptText, mode: current ? "steer" : "prompt" });
							});
						}
						if (action.type === "merge_pr") {
							return await pr.merge(
								sessionId,
								surface.surfaceId,
								registry.descriptor(sessionId).cwd,
								action.method,
							);
						}
						throw new HarnessError("この操作には対応していません。", 400);
					},
				});
				return () => {
					releaseSurface();
					releaseService();
					manager?.close();
					manager = undefined;
				};
			});

			ctx.registerHooks({
				onExecutionEvent({ sessionId, event }) {
					if (event.type !== "agent_settled" || !manager) return;
					const registry = ctx.getService(CORE_SERVICES.registry);
					const sessionRecord = registry?.state.sessions.find((entry) => entry.sessionId === sessionId);
					if (sessionRecord) {
						void manager.onAgentSettled(sessionId, sessionRecord.cwd);
					}
				},
			});

			ctx.onSessionClose((sessionId) => {
				manager?.closeSession(sessionId);
			});

			ctx.registerApi(async (request, response, _url, parts) => {
				const pr = manager;
				if (!pr) return false;
				if (
					parts[1] === "workspaces" &&
					parts[2] &&
					parts[3] === "git-status" &&
					parts.length === 4 &&
					request.method === "GET"
				) {
					const registry = ctx.requireService(CORE_SERVICES.registry);
					const folder = registry.listWorkspaces().find((entry) => entry.id === parts[2]);
					if (!folder) throw new HttpError(404, "ワークスペースが見つかりません。");
					sendJson(response, 200, await pr.inspect(folder.path));
					return true;
				}
				if (parts[1] === "sessions" && parts[2] && parts[3] === "git-status" && parts.length === 4) {
					if (request.method !== "GET") return false;
					const descriptor = ctx.requireService(CORE_SERVICES.registry).descriptor(parts[2]);
					sendJson(response, 200, await pr.inspect(descriptor.cwd));
					return true;
				}
				if (parts[1] === "sessions" && parts[2] && parts[3] === "pr" && parts.length === 4) {
					if (request.method !== "POST") return false;
					const descriptor = ctx.requireService(CORE_SERVICES.registry).descriptor(parts[2]);
					const input = await readJson(request, prCreateSchema, 64 * 1024);
					sendJson(response, 202, await pr.createOrAttach(parts[2], descriptor.cwd, input));
					return true;
				}
				return false;
			});
		},
	});
}
