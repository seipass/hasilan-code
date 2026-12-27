import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { PythonKernelManager } from "../tools/python-worker.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const PYTHON_KERNEL_META = {
	label: "Python 常駐カーネル",
	description: "セッションごとに独立した常駐 Python 3 実行環境とツールコールバック橋渡しを提供します。",
	category: "tools",
} as const;

export function pythonKernelPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: PYTHON_KERNEL_META,
		hotReloadable: true,
		activate(ctx) {
			const manager = new PythonKernelManager();
			ctx.registerTools(({ sessionId, cwd }) => [manager.createTool(sessionId, cwd) as unknown as ToolDefinition]);
			ctx.onSessionClose((sessionId) => manager.closeSession(sessionId));
			ctx.scope.onDispose(() => manager.close());
			ctx.onServiceAvailable(CORE_SERVICES.environmentStatus, (envStatus) =>
				envStatus.register("python-kernel", () => manager.checkAvailability()),
			);
		},
	});
}
