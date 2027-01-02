import { delimiter } from "node:path";
import {
	createBashToolDefinition,
	createLocalBashOperations,
	type ToolDefinition,
} from "@hasilan-code/pi-coding-agent";
import { FREEHAND_ID, NATIVE_PI_RUNTIME_ID } from "../../shared/plugin-profile.ts";
import { createHarnessSettings } from "../config.ts";
import { FreehandBridge, type FreehandSessionCredentials } from "../freehand/bridge.ts";
import { computeLastTurnCache, computeSessionTreeCost } from "../freehand/cost.ts";
import {
	appendFreehandMeter,
	appendFreehandViews,
	buildFreehandSystemPrompt,
	formatFreehandMeter,
	freehandCacheColdMs,
} from "../freehand/prompt.ts";
import { FreehandTranscriptManager } from "../freehand/transcript.ts";
import { CORE_SERVICES } from "./core-services.ts";
import type { HarnessModeRuntimeContext, HarnessModeSetupContext } from "./harness-mode.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const FREEHAND_META = {
	label: "Freehand（最小ハーネス）",
	description:
		"bash 1 ツール、編集可能な会話ファイル、ランタイムメーター、fh CLI による最小構成ハーネスを提供します。",
	category: "workspace",
} as const;

export function freehandPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: FREEHAND_META,
		requires: [NATIVE_PI_RUNTIME_ID],
		hotReloadable: true,
		activate(ctx) {
			const transcripts = new FreehandTranscriptManager(ctx.agentDir);
			const sessionCwd = new Map<string, string>();
			const bridge = new FreehandBridge({
				agentDir: ctx.agentDir,
				transcripts,
				getRegistry: () => ctx.getService(CORE_SERVICES.registry),
				getTeams: () => ctx.getService(CORE_SERVICES.teams),
				getGoalEngine: () => ctx.getService(CORE_SERVICES.goalEngine),
				getHarnessModes: () => ctx.getService(CORE_SERVICES.harnessModes),
				getSessionCwd: (sessionId) => sessionCwd.get(sessionId),
				setSessionCwd: (sessionId, cwd) => {
					sessionCwd.set(sessionId, cwd);
				},
			});
			const sessionCredentials = new Map<string, FreehandSessionCredentials>();

			const ensureCredentials = async (sessionId: string): Promise<FreehandSessionCredentials> => {
				const cached = sessionCredentials.get(sessionId);
				if (cached) return cached;
				const issued = await bridge.issueSessionCredentials(sessionId);
				sessionCredentials.set(sessionId, issued);
				return issued;
			};

			const createFreehandBashTool = (setupCtx: HarnessModeSetupContext): ToolDefinition => {
				const sessionId = setupCtx.descriptor.sessionId;
				const cwd = setupCtx.descriptor.cwd;
				const settings = createHarnessSettings(cwd, setupCtx.agentDir);
				const shellPath = settings.getShellPath();
				const commandPrefix = settings.getShellCommandPrefix();
				const operations = createLocalBashOperations({ shellPath });
				const base = createBashToolDefinition(cwd, {
					operations,
					commandPrefix,
					shellPath,
					spawnHook: (spawnCtx) => {
						const creds = sessionCredentials.get(sessionId);
						const env: NodeJS.ProcessEnv = { ...spawnCtx.env };
						env.HCODE_FREEHAND_TRANSCRIPT = transcripts.getTranscriptPath(sessionId);
						env.HCODE_SESSION_ID = sessionId;
						env.HCODE_FREEHAND_CHILD = setupCtx.descriptor.parentSessionId ? "1" : "0";
						// Never export the bridge token itself: `env` / `ps e` output is mirrored into the transcript.
						delete env.HCODE_FREEHAND_TOKEN;
						delete env.HCODE_FREEHAND_TOKEN_FILE;
						if (creds) {
							const currentPath = env.PATH ?? process.env.PATH ?? "";
							env.PATH = currentPath ? `${creds.binDir}${delimiter}${currentPath}` : creds.binDir;
							env.HCODE_FREEHAND_URL = creds.url;
							env.HCODE_FREEHAND_TOKEN_FILE = creds.tokenPath;
						}
						return { ...spawnCtx, env };
					},
				});
				const wrappedExecute: typeof base.execute = async (toolCallId, params, signal, onUpdate, extCtx) => {
					await ensureCredentials(sessionId);
					const activeCwd = sessionCwd.get(sessionId);
					const nextCtx = activeCwd && extCtx ? { ...extCtx, cwd: activeCwd } : extCtx;
					return base.execute(toolCallId, params, signal, onUpdate, nextCtx);
				};
				return {
					...base,
					execute: wrappedExecute,
				} as unknown as ToolDefinition;
			};

			const countRunningSubagents = (sessionId: string): number => {
				const registry = ctx.getService(CORE_SERVICES.registry);
				const teams = ctx.getService(CORE_SERVICES.teams);
				if (!registry || !teams) return 0;
				const caller = registry.state.agents.find((entry) => entry.sessionId === sessionId);
				if (!caller) return 0;
				let count = 0;
				for (const entry of registry.state.agents) {
					if (entry.teamId !== caller.teamId || entry.agentId === caller.agentId) continue;
					if (teams.currentRun(entry)) count++;
				}
				return count;
			};

			ctx.registerHarnessMode({
				id: FREEHAND_ID,
				label: "Freehand",
				description: "bash 1 ツールと編集可能な会話ファイル、fh CLI のみで動作する最小自律ハーネス。",
				order: 30,
				runtime: {
					allowedTools: ["bash"],
					lockActiveTools: true,
					disableAutoCompaction: true,
					promptPolicy: {
						kind: "exact",
						build: (setupCtx) =>
							buildFreehandSystemPrompt(setupCtx.descriptor.cwd, {
								child: Boolean(setupCtx.descriptor.parentSessionId),
							}),
					},
					suppressDefaultRuntimeContext: true,
					suppressStandardExtensions: true,
					inheritInChildSessions: true,
					customTools: (setupCtx) => [createFreehandBashTool(setupCtx)],
					createSessionHook: async (runtimeCtx: HarnessModeRuntimeContext) => {
						const sessionId = runtimeCtx.descriptor.sessionId;
						let activeMs = 0;
						let lastTickAt = Date.now();
						const IDLE_GAP_MS = 5 * 60 * 1000;
						await ensureCredentials(sessionId);
						return {
							prepareRequest: async (messages) => {
								const now = Date.now();
								const gap = now - lastTickAt;
								const cacheIdleMs = gap;
								// Idle gaps (waiting for the user) are not working time; only short gaps accumulate.
								if (gap > 0 && gap < IDLE_GAP_MS) activeMs += gap;
								lastTickAt = now;
								const prepared = await transcripts.prepareRequest(sessionId, messages);
								const usage = runtimeCtx.getContextUsage();
								const goal = runtimeCtx.runtimeGoal();
								const cost = computeSessionTreeCost(
									ctx.getService(CORE_SERVICES.registry),
									sessionId,
									messages,
								);
								const meter = formatFreehandMeter({
									contextTokens: usage?.tokens ?? null,
									contextWindow: usage?.contextWindow ?? runtimeCtx.model.contextWindow ?? null,
									cumulativeCostUsd: cost.totalUsd,
									subagentCostUsd: cost.subagentUsd,
									elapsedMs: activeMs,
									turns: messages.reduce(
										(count, message) => (message.role === "assistant" ? count + 1 : count),
										0,
									),
									entryCount: prepared.entryCount,
									cwd: sessionCwd.get(sessionId) ?? runtimeCtx.descriptor.cwd,
									goalStatus: goal ? goal.status : "none",
									runningSubagents: countRunningSubagents(sessionId),
									cache: computeLastTurnCache(messages),
									cacheIdleMs,
									cacheColdMs: freehandCacheColdMs(),
									feedback: prepared.feedback,
								});
								const views = bridge.takePendingViews(sessionId);
								const withViews = appendFreehandViews(
									prepared.messages,
									views,
									Array.isArray(runtimeCtx.model.input) && runtimeCtx.model.input.includes("image"),
								);
								return appendFreehandMeter(withViews, meter);
							},
						};
					},
				},
			});

			ctx.onSessionClose(async (sessionId) => {
				await bridge.revokeSession(sessionId);
				sessionCredentials.delete(sessionId);
				sessionCwd.delete(sessionId);
				// Keep transcript.json + edits.log on disk so transcript edits survive a restart.
				transcripts.closeSession(sessionId);
			});

			ctx.registerHooks({
				onSessionDelete: async ({ sessionId }) => {
					await transcripts.cleanupSession(sessionId);
				},
			});

			ctx.scope.onDispose(async () => {
				sessionCredentials.clear();
				await bridge.dispose();
			});
		},
	});
}
