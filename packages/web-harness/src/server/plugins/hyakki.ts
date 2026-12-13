import { workspaceSwarmStartSchema } from "../../shared/swarm.ts";
import { readJson, sendJson } from "../http-host.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { swarmContextSections } from "./runtime-context.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const HYAKKI_META = {
	label: "百鬼夜行（スウォーム）",
	description: "/hyakki コマンドで自律エージェント群による大規模作業を実行します。",
	category: "workspace",
} as const;

export function hyakkiPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: HYAKKI_META,
		requires: ["team-tools"],
		hotReloadable: true,
		activate(ctx) {
			ctx.registerContext(({ sessionId }) => {
				const registry = ctx.getService(CORE_SERVICES.registry);
				if (!registry || !registry.swarmEnabled) return [];
				return swarmContextSections(registry.descriptor(sessionId), registry.state);
			});
			ctx.registerApi(async (request, response, _url, parts) => {
				const [, section, id, feature, action] = parts;
				if (request.method !== "POST" || !id || feature !== "swarm") return false;
				const teams = ctx.requireService(CORE_SERVICES.teams);
				if (section === "workspaces" && parts.length === 4) {
					sendJson(
						response,
						202,
						await teams.startWorkspaceSwarm(id, await readJson(request, workspaceSwarmStartSchema)),
					);
					return true;
				}
				if (section === "sessions" && parts.length === 5 && action === "continue") {
					sendJson(response, 202, await teams.continueSwarm(id));
					return true;
				}
				if (section === "sessions" && parts.length === 5 && action === "pause") {
					sendJson(response, 200, await teams.pauseSwarm(id));
					return true;
				}
				return false;
			});
		},
	});
}
