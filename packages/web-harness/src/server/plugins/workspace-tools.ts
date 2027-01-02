import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { createHarnessSettings } from "../config.ts";
import { createHashlineTools } from "../tools/hashline/index.ts";
import { ShellProcessManager } from "../tools/shell-process.ts";
import type { WorkspaceFiles } from "../workspace-files.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const HASHLINE_META = {
	label: "ファイル操作（Hashline）",
	description: "行ハッシュ検証付きでワークスペース内のファイルを閲覧・検索・編集します。",
	category: "tools",
} as const;

export const SHELL_PROCESS_META = {
	label: "シェルコマンド実行",
	description: "ワークスペース内でコマンドやスクリプトを実行・監視します。",
	category: "tools",
} as const;

export function hashlinePlugin(filesOverride?: WorkspaceFiles, isolatedFilesOverride?: WorkspaceFiles): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: HASHLINE_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerTools(({ isolated, sessionId, workspaceId }) => {
				const files = filesOverride ?? ctx.requireService(CORE_SERVICES.files);
				const isolatedFiles = isolatedFilesOverride ?? ctx.requireService(CORE_SERVICES.isolatedFiles);
				return createHashlineTools(isolated ? isolatedFiles : files, isolated ? sessionId : workspaceId, () =>
					ctx.getService(CORE_SERVICES.astBlockResolver),
				);
			});
		},
	});
}

export function shellProcessPlugin(agentDirOverride?: string): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: SHELL_PROCESS_META,
		hotReloadable: true,
		activate(ctx) {
			const processes = new ShellProcessManager();
			const agentDir = agentDirOverride ?? ctx.agentDir;
			ctx.registerTools(({ sessionId, cwd, selectedTools, harnessMode }) => {
				if (selectedTools && !selectedTools.includes("bash")) return [];
				const settings = createHarnessSettings(cwd, agentDir);
				const isStandardMode = !harnessMode || harnessMode === "standard";
				return [
					processes.createTool(sessionId, cwd, {
						shellPath: settings.getShellPath(),
						commandPrefix: settings.getShellCommandPrefix(),
						getSandbox: () => ctx.getService(CORE_SERVICES.commandSandbox),
						...(isStandardMode ? { getSudoAskpass: () => ctx.getService(CORE_SERVICES.sudoAskpass) } : {}),
					}) as unknown as ToolDefinition,
				];
			});
			ctx.onSessionClose((id) => processes.closeSession(id));
			ctx.scope.onDispose(() => processes.close());
		},
	});
}
