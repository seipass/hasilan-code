import { sessionCompactSchema } from "../../shared/contracts.ts";
import { readJson, sendJson } from "../http-host.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";
import { pluginSession } from "./session.ts";

export const COMPACTION_META = {
	label: "コンテキスト圧縮",
	description: "会話履歴の要約圧縮 API と差し替え可能な圧縮戦略を提供します。",
	category: "sessions",
} as const;

export function compactionPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: COMPACTION_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.provideService(CORE_SERVICES.compactionStrategy, {
				async compact(sessionId, customInstructions) {
					const registry = ctx.requireService(CORE_SERVICES.registry);
					const runOnCompaction = ctx.getService(CORE_SERVICES.runOnCompaction);
					const toolSession = pluginSession(registry.descriptor(sessionId));
					const nextInstructions = runOnCompaction
						? await runOnCompaction(toolSession, customInstructions)
						: customInstructions;
					return await registry.compact(sessionId, nextInstructions);
				},
			});

			ctx.registerApi(async (request, response, _url, parts) => {
				if (parts[1] !== "sessions" || !parts[2] || parts[3] !== "compact" || parts.length !== 4) return false;
				if (request.method !== "POST") return false;
				const { instructions } = await readJson(request, sessionCompactSchema);
				const strategy = ctx.requireService(CORE_SERVICES.compactionStrategy);
				sendJson(response, 200, await strategy.compact(parts[2], instructions));
				return true;
			});
		},
	});
}
