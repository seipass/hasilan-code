import { createCodemodeExtension, createToolSearchExtension } from "@hasilan-code/pi-coding-agent";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const CODEMODE_TOOLS_META = {
	label: "CodeMode（JS サンドボックス）",
	description: "QuickJS サンドボックス内で複数ツールを連携・並列実行できる codemode ツールを提供します。",
	category: "tools",
} as const;

export const TOOL_SEARCH_META = {
	label: "ツール遅延検索（BM25）",
	description: "大量のツールや MCP ツールを必要に応じて BM25 で検索・有効化する tool_search ツールを提供します。",
	category: "tools",
} as const;

export function codemodeToolsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: CODEMODE_TOOLS_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerPiExtension(() => createCodemodeExtension());
		},
	});
}

export function toolSearchPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: TOOL_SEARCH_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerPiExtension(() => createToolSearchExtension());
		},
	});
}
