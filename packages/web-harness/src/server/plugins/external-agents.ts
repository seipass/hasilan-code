import type { AcpRegistryService } from "../external-agents/registry.ts";
import type { ExternalAgentsService } from "../external-agents/store.ts";
import { sendJson } from "../http-host.ts";
import { handleExternalAgentsRoute } from "../routes/external-agents.ts";
import type { SessionRegistry } from "../session-registry.ts";
import type { SettingsService } from "../settings.ts";
import type { ServerPlugin } from "./server-profile.ts";

export interface ExternalAgentsPluginDeps {
	cwd: string;
	getExternalAgents: () => ExternalAgentsService;
	getAcpRegistry: () => AcpRegistryService;
	getSettings: () => SettingsService;
	getRegistry: () => SessionRegistry;
}

export function externalAgentsPlugin(deps: ExternalAgentsPluginDeps): ServerPlugin {
	return {
		apiVersion: 1,
		hotReloadable: true,
		async handleApi(request, response, url, parts) {
			if (parts[1] !== "external-agents") return false;
			return await handleExternalAgentsRoute({
				request,
				response,
				url,
				method: request.method,
				parts,
				cwd: deps.cwd,
				externalAgents: deps.getExternalAgents(),
				acpRegistry: deps.getAcpRegistry(),
				settings: deps.getSettings(),
				registry: deps.getRegistry(),
				reply: (data, status = 200) => {
					sendJson(response, status, data);
					return true;
				},
			});
		},
	};
}
