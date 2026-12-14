import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { goalActionSchema } from "../../shared/goals.ts";
import { readJson, sendJson } from "../http-host.ts";
import { HarnessError } from "../session-registry.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { GoalEngine } from "./goal-engine.ts";
import { goalContextSections } from "./runtime-context.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const GOAL_META = {
	label: "目標管理（Goal）",
	description: "/goal コマンドで会話ごとの達成目標と進捗を管理します。",
	category: "workspace",
} as const;

export function goalPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: GOAL_META,
		hotReloadable: true,
		activate(ctx) {
			let engine: GoalEngine | undefined;
			ctx.onServiceAvailable(CORE_SERVICES.teams, (teams) => {
				const instance = new GoalEngine(teams);
				engine = instance;
				const unprovide = ctx.provideService(CORE_SERVICES.goalEngine, instance);
				return () => {
					unprovide();
					instance.dispose();
					if (engine === instance) engine = undefined;
				};
			});
			const requireEngine = (): GoalEngine => {
				if (!engine) throw new HarnessError("Goal engine is not ready", 503);
				return engine;
			};
			ctx.registerTools(({ sessionId }) => [requireEngine().createGoalTool(sessionId) as unknown as ToolDefinition]);
			ctx.registerContext(({ sessionId }) => {
				const registry = ctx.getService(CORE_SERVICES.registry);
				if (!registry || !registry.goalEnabled) return [];
				return goalContextSections(registry.descriptor(sessionId));
			});
			ctx.registerApi(async (request, response, _url, parts) => {
				const [, section, id, feature] = parts;
				if (section !== "sessions" || !id || feature !== "goal" || parts.length !== 4) return false;
				const goalEngine = requireEngine();
				if (request.method === "GET") {
					sendJson(response, 200, await goalEngine.goal(id, { op: "get" }));
					return true;
				}
				if (request.method !== "POST") return false;
				sendJson(response, 200, await goalEngine.goal(id, await readJson(request, goalActionSchema)));
				return true;
			});
		},
	});
}
