import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { WORKSPACE_ROUTER_ID } from "../../shared/plugin-profile.ts";
import { type JevSelection, jevSelectionSchema } from "../../shared/workspace-routing.ts";
import { JevComputer } from "../tools/computer/jev.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const JEV_COMPUTER_META = {
	label: "デスクトップ操作（JEV）",
	description: "JEVバックエンド経由でデスクトップ環境を操作します。",
	category: "tools",
} as const;

const jevComputerConfigSchema = Type.Object(
	{
		textModel: Type.Optional(Type.Union([jevSelectionSchema, Type.Null()])),
	},
	{ additionalProperties: false },
);

export function jevComputerPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: JEV_COMPUTER_META,
		requires: ["computer-tools"],
		hotReloadable: true,
		activate(ctx) {
			ctx.registerConfigHandler({
				validate(next, existing) {
					if (!Check(jevComputerConfigSchema, next)) {
						throw new PluginConfigValidationError("文章生成モデル設定の形式が正しくありません。");
					}
					const textModel =
						next.textModel === null
							? undefined
							: next.textModel !== undefined
								? next.textModel
								: (existing?.textModel as JevSelection | undefined);
					const modelRuntime = ctx.getService(CORE_SERVICES.modelRuntime);
					if (
						textModel &&
						modelRuntime &&
						!modelRuntime
							.getModels()
							.some((entry) => entry.provider === textModel.provider && entry.id === textModel.id)
					) {
						throw new PluginConfigValidationError("利用できる文章生成モデルを選択してください。");
					}
					return textModel ? { textModel: { ...textModel } } : {};
				},
				transformGet(stored) {
					const textModel = stored?.textModel as JevSelection | undefined;
					return textModel ? { textModel: { ...textModel } } : {};
				},
			});

			let jevComputer: JevComputer | undefined;
			ctx.registerTools(({ sessionId }) => {
				jevComputer ??= new JevComputer(
					ctx.requireService(CORE_SERVICES.computerManager),
					ctx.requireService(CORE_SERVICES.modelRuntime),
					() => {
						const configStore = ctx.requireService(CORE_SERVICES.configStore);
						const jev = configStore.getSync<{ model?: JevSelection }>(WORKSPACE_ROUTER_ID)?.model;
						const textModel = ctx.config.getSync<{ textModel?: JevSelection }>()?.textModel;
						return { jev, textModel };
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
