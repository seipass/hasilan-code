import { Check } from "typebox/value";
import {
	MINIMAL_TOOL_IDS,
	type MinimalModeSettings,
	minimalModeSettingsSchema,
	normalizeMinimalTools,
} from "../../shared/harness-mode.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const NATIVE_PI_RUNTIME_META = {
	label: "標準 Pi 実行ランタイム",
	description: "ネイティブモデル実行および Minimal モードの許可ツールを管理します。",
	category: "core",
} as const;

export function nativePiRuntimePlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: NATIVE_PI_RUNTIME_META,
		activate(ctx) {
			ctx.registerConfigHandler({
				validate(next) {
					if (!Check(minimalModeSettingsSchema, next)) {
						throw new PluginConfigValidationError("Minimal モードの設定形式が正しくありません。");
					}
					if (next.tools.some((tool) => !MINIMAL_TOOL_IDS.has(tool))) {
						throw new PluginConfigValidationError("Minimal モードに指定できないツールが含まれています。");
					}
					return { tools: normalizeMinimalTools(next.tools) };
				},
				transformGet(stored) {
					const tools = Array.isArray(stored?.tools)
						? normalizeMinimalTools(stored.tools.filter((item): item is string => typeof item === "string"))
						: normalizeMinimalTools(undefined);
					return { tools } satisfies MinimalModeSettings;
				},
				onChange() {
					ctx.getService(CORE_SERVICES.registry)?.resetIdleMinimalAdapters();
				},
			});
		},
	});
}
