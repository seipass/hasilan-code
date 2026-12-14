import { workspaceSwarmStartSchema } from "../../shared/swarm.ts";
import { readJson, sendJson } from "../http-host.ts";
import { HarnessError } from "../session-registry.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { HyakkiEngine } from "./hyakki-engine.ts";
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
			let engine: HyakkiEngine | undefined;
			ctx.onServiceAvailable(CORE_SERVICES.teams, (teams) => {
				const instance = new HyakkiEngine(teams);
				engine = instance;
				const unprovide = ctx.provideService(CORE_SERVICES.hyakkiEngine, instance);
				return () => {
					unprovide();
					instance.dispose();
					if (engine === instance) engine = undefined;
				};
			});
			const requireEngine = (): HyakkiEngine => {
				if (!engine) throw new HarnessError("Hyakki-Yako engine is not ready", 503);
				return engine;
			};
			ctx.registerContext(({ sessionId }) => {
				const registry = ctx.getService(CORE_SERVICES.registry);
				if (!registry || !registry.swarmEnabled) return [];
				return swarmContextSections(registry.descriptor(sessionId), registry.state);
			});
			ctx.registerApi(async (request, response, _url, parts) => {
				const [, section, id, feature, action] = parts;
				if (request.method !== "POST" || !id || feature !== "swarm") return false;
				const hyakkiEngine = requireEngine();
				if (section === "workspaces" && parts.length === 4) {
					sendJson(
						response,
						202,
						await hyakkiEngine.startWorkspaceSwarm(id, await readJson(request, workspaceSwarmStartSchema)),
					);
					return true;
				}
				if (section === "sessions" && parts.length === 5 && action === "continue") {
					sendJson(response, 202, await hyakkiEngine.continueSwarm(id));
					return true;
				}
				if (section === "sessions" && parts.length === 5 && action === "pause") {
					sendJson(response, 200, await hyakkiEngine.pauseSwarm(id));
					return true;
				}
				return false;
			});
		},
	});
}
