import { getSupportedThinkingLevels } from "@hasilan-code/pi-ai";
import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { type AgentModels, agentModelsSchema } from "../../shared/agent-categories.ts";
import { responsibilitySchema, teamMessageSchema } from "../../shared/contracts.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { teamContextSections } from "./runtime-context.ts";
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

			ctx.registerContext(({ sessionId }) => {
				const registry = ctx.requireService(CORE_SERVICES.registry);
				return teamContextSections(registry.descriptor(sessionId), registry.state, registry.swarmEnabled);
			});

			ctx.onServiceAvailable(CORE_SERVICES.events, (hub) =>
				hub.registerProjectionExtender("workspace", (workspaceId, base) => {
					const teams = ctx.getService(CORE_SERVICES.teams);
					if (!teams) return base;
					return { ...base, teams: teams.snapshot(workspaceId) };
				}),
			);

			ctx.registerApi(async (request, response, _url, parts) => {
				if (parts[1] === "sessions" && parts[2] && parts[3] === "team-message" && parts.length === 4) {
					if (request.method !== "POST") return false;
					const { agentId, message } = await readJson(request, teamMessageSchema);
					sendJson(response, 202, await ctx.requireService(CORE_SERVICES.teams).send(parts[2], agentId, message));
					return true;
				}
				if (
					parts[1] === "workspaces" &&
					parts[2] &&
					parts[3] === "agents" &&
					parts[4] &&
					parts.length === 5 &&
					request.method === "PATCH"
				) {
					const teams = ctx.requireService(CORE_SERVICES.teams);
					const registry = ctx.requireService(CORE_SERVICES.registry);
					const { responsibility } = await readJson(request, responsibilitySchema);
					const team = teams.snapshot(parts[2]).teams.find((entry) => entry.scope === "workspace");
					const root = registry.state.agents.find((agent) => agent.agentId === team?.rootAgentId);
					if (!root) throw new HttpError(404, "Workspace team not found");
					sendJson(response, 200, await teams.describe(root.sessionId, parts[4], responsibility));
					return true;
				}
				return false;
			});
		},
	});
}
