import { Check } from "typebox/value";
import {
	normalizeSudoAskpassConfig,
	type SudoAskpassConfig,
	sudoAskpassConfigSchema,
} from "../../shared/sudo-askpass.ts";
import { SudoAskpassBridge } from "../sudo-askpass/bridge.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { CORE_SERVICES, type EnvironmentStatusItem } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const SUDO_ASKPASS_META = {
	label: "sudo パスワード入力連携",
	description: "AI が sudo を実行した際に会話ログ上で安全なパスワード入力を求めます（Linux / macOS）。",
	category: "tools",
} as const;

export interface SudoAskpassPluginOptions {
	readonly platform?: NodeJS.Platform;
	readonly realSudoPath?: string;
	readonly nodePath?: string;
}

export function detectSudoAskpassEnvironmentStatus(
	platform: NodeJS.Platform = process.platform,
	realSudoPath?: string,
): EnvironmentStatusItem {
	if (platform === "win32") {
		return {
			ready: false,
			error: "Windows 環境では Unix sudo パスワード連携は利用できません。",
		};
	}
	if (!realSudoPath) {
		return {
			ready: false,
			error: "システムに sudo コマンドが見つかりません。",
			setup: ["PATH 上に sudo がインストールされていることを確認してください。"],
		};
	}
	return { ready: true };
}

export function sudoAskpassPlugin(options?: SudoAskpassPluginOptions): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: SUDO_ASKPASS_META,
		hotReloadable: true,
		activate(ctx) {
			let config: SudoAskpassConfig = normalizeSudoAskpassConfig(ctx.config.getSync());
			const bridge = new SudoAskpassBridge({
				agentDir: ctx.agentDir,
				getSurfaces: () => ctx.getService(CORE_SERVICES.surfaces),
				getConfig: () => config,
				platform: options?.platform,
				realSudoPath: options?.realSudoPath,
				nodePath: options?.nodePath,
			});

			ctx.provideService(CORE_SERVICES.sudoAskpass, bridge);
			ctx.onServiceAvailable(CORE_SERVICES.surfaces, (surfaces) => bridge.registerSurfaceHandler(surfaces));
			ctx.onServiceAvailable(CORE_SERVICES.environmentStatus, (envStatus) =>
				envStatus.register("sudo-askpass", async () =>
					detectSudoAskpassEnvironmentStatus(options?.platform ?? process.platform, bridge.resolveRealSudo()),
				),
			);

			ctx.registerConfigHandler({
				validate(next) {
					if (!Check(sudoAskpassConfigSchema, next)) {
						throw new PluginConfigValidationError(
							"sudo パスワード連携の設定形式が正しくありません（timeoutSeconds: 10〜600, cacheTtlSeconds: 30〜1800）。",
						);
					}
					return { ...normalizeSudoAskpassConfig(next) };
				},
				transformGet(stored) {
					return { ...normalizeSudoAskpassConfig(stored) };
				},
				onChange(next) {
					config = normalizeSudoAskpassConfig(next);
				},
			});

			ctx.registerHooks({
				onSessionAbort: ({ sessionId }) => {
					bridge.onSessionAbort(sessionId);
				},
				onSessionDelete: async ({ sessionId }) => {
					await bridge.closeSession(sessionId);
				},
			});

			ctx.onSessionClose((sessionId) => bridge.closeSession(sessionId));
			ctx.scope.onDispose(() => bridge.dispose());
		},
	});
}
