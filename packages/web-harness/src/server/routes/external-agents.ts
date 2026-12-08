import type { IncomingMessage, ServerResponse } from "node:http";
import {
	acpAgentInputSchema,
	acpAuthenticateSchema,
	acpProviderId,
	acpStoreInstallSchema,
	CODEX_APP_SERVER_PROVIDER,
	codexConfigPatchSchema,
	externalProbeRequestSchema,
} from "../../shared/external-agents.ts";
import type { AcpRegistryService } from "../external-agents/registry.ts";
import type { ExternalAgentsService } from "../external-agents/store.ts";
import { HttpError, readJson } from "../http-host.ts";
import type { SessionRegistry } from "../session-registry.ts";
import type { SettingsService } from "../settings.ts";

export interface ExternalAgentsRouteContext {
	request: IncomingMessage;
	response: ServerResponse;
	url: URL;
	method: string | undefined;
	parts: readonly string[];
	cwd: string;
	externalAgents: ExternalAgentsService;
	acpRegistry: AcpRegistryService;
	settings: SettingsService;
	registry: SessionRegistry;
	reply: (data: unknown, status?: number) => boolean;
}

export async function handleExternalAgentsRoute(ctx: ExternalAgentsRouteContext): Promise<boolean> {
	const { request, response, url, method, parts, cwd, externalAgents, acpRegistry, settings, registry, reply } = ctx;
	if (parts[1] !== "external-agents") return false;

	if (url.pathname === "/api/external-agents" && method === "GET") {
		return reply(externalAgents.getConfig());
	}
	if (url.pathname === "/api/external-agents/codex" && method === "PATCH") {
		const config = await externalAgents.updateCodex(await readJson(request, codexConfigPatchSchema, 64 * 1024), {
			cwd,
		});
		registry.resetIdleExternalAdapters(CODEX_APP_SERVER_PROVIDER);
		return reply({ config, catalog: settings.getModels() });
	}
	if (url.pathname === "/api/external-agents/acp" && method === "POST") {
		const body = await readJson(request, acpAgentInputSchema, 64 * 1024);
		await externalAgents.upsertAcpAgent(body);
		registry.resetIdleExternalAdapters(acpProviderId(body.id.trim()));
		if (body.enabled) {
			await externalAgents
				.refreshAcpAgents(cwd, { ids: [body.id.trim()], timeoutMs: 12_000 })
				.catch(() => undefined);
		}
		return reply({ config: externalAgents.getConfig(), catalog: settings.getModels() }, 201);
	}
	if (url.pathname === "/api/external-agents/acp/store" && method === "GET") {
		const refresh = url.searchParams.get("refresh") === "1";
		return reply(await acpRegistry.getStoreCatalog({ refresh }));
	}
	if (url.pathname === "/api/external-agents/acp/store/install" && method === "POST") {
		request.setTimeout(10 * 60 * 1000);
		response.setTimeout(10 * 60 * 1000);
		const body = await readJson(request, acpStoreInstallSchema, 64 * 1024);
		await acpRegistry.installAgent(body);
		registry.resetIdleExternalAdapters(acpProviderId(body.agentId.trim()));
		await externalAgents
			.refreshAcpAgents(cwd, { ids: [body.agentId.trim()], force: true, timeoutMs: 12_000 })
			.catch(() => undefined);
		return reply(
			{
				config: externalAgents.getConfig(),
				catalog: settings.getModels(),
				store: await acpRegistry.getStoreCatalog(),
			},
			201,
		);
	}
	if (
		parts[2] === "acp" &&
		parts[3] === "icon" &&
		parts[4] &&
		parts.length === 5 &&
		(method === "GET" || method === "HEAD")
	) {
		const icon = await acpRegistry.getIcon(parts[4]);
		if (!icon) throw new HttpError(404, "Icon not found");
		response.writeHead(200, {
			"Content-Type": icon.contentType,
			"Content-Length": icon.bytes.length,
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "public, max-age=86400",
		});
		response.end(method === "HEAD" ? undefined : icon.bytes);
		return true;
	}
	if (parts[2] === "acp" && parts[3] && parts[4] === "authenticate" && parts.length === 5 && method === "POST") {
		const { methodId } = await readJson(request, acpAuthenticateSchema, 16 * 1024);
		const result = await externalAgents.authenticateAcpAgent(parts[3], methodId, cwd);
		registry.resetIdleExternalAdapters(acpProviderId(parts[3]));
		return reply({ result, config: externalAgents.getConfig(), catalog: settings.getModels() });
	}
	if (parts[2] === "acp" && parts[3] && parts[4] === "sessions" && parts.length === 5 && method === "GET") {
		const workspaceId = url.searchParams.get("workspaceId")?.trim();
		const targetCwd = workspaceId ? registry.getWorkspaceRoot(workspaceId) : cwd;
		const listed = await externalAgents.listAcpSessions(parts[3], targetCwd);
		return reply(listed);
	}
	if (parts[2] === "acp" && parts[3] && parts.length === 4 && method === "DELETE") {
		registry.resetIdleExternalAdapters(acpProviderId(parts[3]));
		const config = await externalAgents.deleteAcpAgent(parts[3]);
		return reply({ config, catalog: settings.getModels() });
	}
	if (url.pathname === "/api/external-agents/probe" && method === "POST") {
		const body = await readJson(request, externalProbeRequestSchema, 64 * 1024);
		const result = await externalAgents.probe(body, cwd);
		return reply({ result, config: externalAgents.getConfig(), catalog: settings.getModels() });
	}
	return false;
}
