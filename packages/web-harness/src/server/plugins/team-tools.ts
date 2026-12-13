import { getSupportedThinkingLevels } from "@hasilan-code/pi-ai";
import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { type AgentModels, agentModelsSchema } from "../../shared/agent-categories.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const TEAM_TOOLS_META = {
	label: "チーム・サブエージェント",
	description: "複数のサブエージェントを立ち上げて並行作業を管理します。",
	category: "tools",
} as const;

export interface TeamToolsConfig {
	maxConcurrentAgents: number;
	maxDepth: number;
	agentModels?: AgentModels;
}

const teamToolsConfigPatchSchema = Type.Object(
	{
		maxConcurrentAgents: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
		maxDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
		agentModels: Type.Optional(agentModelsSchema),
	},
	{ additionalProperties: false },
);

export function teamToolsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: TEAM_TOOLS_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerConfigHandler({
				validate(next, existing) {
					if (!Check(teamToolsConfigPatchSchema, next)) {
						throw new PluginConfigValidationError("Invalid settings; concurrency must be 1..32 and depth 1..8");
					}
					const modelRuntime = ctx.getService(CORE_SERVICES.modelRuntime);
					if (next.agentModels && modelRuntime) {
						for (const selection of Object.values(next.agentModels)) {
							const model = modelRuntime
								.getModels()
								.find((entry) => entry.provider === selection.provider && entry.id === selection.id);
							if (
								!model ||
								!modelRuntime.hasConfiguredAuth(model.provider) ||
								!getSupportedThinkingLevels(model).includes(selection.thinkingLevel)
							) {
								throw new PluginConfigValidationError(
									"認証済みのモデルと、対応するThinkingレベルを選択してください。",
								);
							}
						}
					}
					const maxConcurrentAgents =
						next.maxConcurrentAgents ??
						(typeof existing?.maxConcurrentAgents === "number" ? existing.maxConcurrentAgents : 4);
					const maxDepth = next.maxDepth ?? (typeof existing?.maxDepth === "number" ? existing.maxDepth : 3);
					const agentModels =
						next.agentModels !== undefined
							? next.agentModels
							: (existing?.agentModels as AgentModels | undefined);
					return {
						maxConcurrentAgents,
						maxDepth,
						...(agentModels ? { agentModels: structuredClone(agentModels) } : {}),
					};
				},
				transformGet(stored) {
					const maxConcurrentAgents =
						typeof stored?.maxConcurrentAgents === "number" ? stored.maxConcurrentAgents : 4;
					const maxDepth = typeof stored?.maxDepth === "number" ? stored.maxDepth : 3;
					const agentModels = stored?.agentModels as AgentModels | undefined;
					return {
						maxConcurrentAgents,
						maxDepth,
						...(agentModels ? { agentModels: structuredClone(agentModels) } : {}),
					};
				},
			});

			ctx.registerTools(({ sessionId }) => [
				ctx.requireService(CORE_SERVICES.teams).createTool(sessionId) as unknown as ToolDefinition,
			]);
		},
	});
}
