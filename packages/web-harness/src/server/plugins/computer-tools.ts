import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { PythonDesktop } from "../tools/computer/backend.ts";
import { ComputerManager } from "../tools/computer/index.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const COMPUTER_TOOLS_META = {
	label: "デスクトップ操作",
	description: "画面キャプチャとマウス・キーボード入力によるPC操作を行います。",
	category: "tools",
} as const;

export function computerToolsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: COMPUTER_TOOLS_META,
		hotReloadable: true,
		activate(ctx) {
			let computer: ComputerManager | undefined;
			const ensureComputer = () => {
				computer ??= new ComputerManager(
					new PythonDesktop(ctx.agentDir),
					ctx.requireService(CORE_SERVICES.artifacts),
				);
				return computer;
			};
			ctx.provideService(CORE_SERVICES.computerManager, ensureComputer());
			ctx.registerTools(({ sessionId }) => [
				ensureComputer().createTool(
					sessionId,
					ctx.requireService(CORE_SERVICES.teams).agentIdForSession(sessionId),
				) as unknown as ToolDefinition,
			]);
			ctx.onSessionClose((sessionId) => computer?.closeSession(sessionId));
			ctx.scope.onDispose(() => computer?.close());
			ctx.onServiceAvailable(CORE_SERVICES.environmentStatus, (envStatus) =>
				envStatus.register("computer", () => ensureComputer().status()),
			);
			ctx.onServiceAvailable(CORE_SERVICES.teams, (teams) => {
				const unsubscribe = teams.subscribe(() => {
					const registry = ctx.getService(CORE_SERVICES.registry);
					if (!registry || !computer) return;
					void computer
						.releaseIdle((sessionId) => {
							const agent = registry.state.agents.find((entry) => entry.sessionId === sessionId);
							return (
								!!agent &&
								registry.state.runs.some(
									(run) =>
										run.agentId === agent.agentId &&
										!["completed", "failed", "cancelled", "interrupted"].includes(run.status),
								)
							);
						})
						.catch(() => undefined);
				});
				return unsubscribe;
			});
		},
	});
}
