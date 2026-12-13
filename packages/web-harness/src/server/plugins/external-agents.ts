import { AcpRegistryService } from "../external-agents/registry.ts";
import { ExternalAgentsService } from "../external-agents/store.ts";
import { sendJson } from "../http-host.ts";
import { handleExternalAgentsRoute } from "../routes/external-agents.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const EXTERNAL_AGENTS_META = {
	label: "外部エージェント連携",
	description: "Codex や ACP 対応の外部AIエージェントを接続・管理します。",
	category: "tools",
} as const;

export function externalAgentsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: EXTERNAL_AGENTS_META,
		hotReloadable: true,
		async activate(ctx) {
			const cwd = ctx.getService(CORE_SERVICES.cwd) ?? process.cwd();
			const externalAgents = await ExternalAgentsService.open(ctx.agentDir);
			const acpRegistry = new AcpRegistryService({ agentDir: ctx.agentDir, store: externalAgents });
			ctx.provideService(CORE_SERVICES.externalAgents, externalAgents);
			ctx.provideService(CORE_SERVICES.acpRegistry, acpRegistry);

			// Refresh external models lazily only when this plugin is active.
			void externalAgents
				.refreshCodexModels(cwd, { minIntervalMs: 60_000, timeoutMs: 8_000 })
				.catch(() => undefined);
			void externalAgents.refreshAcpAgents(cwd, { minIntervalMs: 60_000, timeoutMs: 12_000 }).catch(() => undefined);

			ctx.registerApi(async (request, response, url, parts) => {
				if (parts[1] !== "external-agents") return false;
				return await handleExternalAgentsRoute({
					request,
					response,
					url,
					method: request.method,
					parts,
					cwd,
					externalAgents,
					acpRegistry,
					settings: ctx.requireService(CORE_SERVICES.settings),
					registry: ctx.requireService(CORE_SERVICES.registry),
					reply: (data, status = 200) => {
						sendJson(response, status, data);
						return true;
					},
				});
			});
		},
	});
}
