import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { JevComputer } from "../tools/computer/jev.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const JEV_COMPUTER_META = {
	label: "デスクトップ操作（JEV）",
	description: "JEVバックエンド経由でデスクトップ環境を操作します。",
	category: "tools",
} as const;

export function jevComputerPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: JEV_COMPUTER_META,
		requires: ["computer-tools"],
		hotReloadable: true,
		activate(ctx) {
			let jevComputer: JevComputer | undefined;
			ctx.registerTools(({ sessionId }) => {
				jevComputer ??= new JevComputer(
					ctx.requireService(CORE_SERVICES.computerManager),
					ctx.requireService(CORE_SERVICES.modelRuntime),
					() => {
						const current = ctx.requireService(CORE_SERVICES.settings).get();
						return { jev: current.jev.model, textModel: current.jevComputer?.textModel };
					},
				);
				return [
					jevComputer.createTool(
						sessionId,
						ctx.requireService(CORE_SERVICES.teams).agentIdForSession(sessionId),
					) as unknown as ToolDefinition,
				];
			});
		},
	});
}
