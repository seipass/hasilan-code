import type { IncomingMessage, ServerResponse } from "node:http";
import {
	acpAgentInputSchema,
	acpAuthenticateSchema,
	acpProviderId,
	acpStoreInstallSchema,
	attachExternalSessionSchema,
	CODEX_APP_SERVER_PROVIDER,
	codexAuthCancelSchema,
	codexAuthLoginSchema,
	codexConfigPatchSchema,
	EXTERNAL_DEFAULT_MODEL_ID,
	externalProbeRequestSchema,
	isCodexAppServerProvider,
	parseAcpProviderId,
} from "../../shared/external-agents.ts";
import { stringArraysEqual, stringRecordsEqual } from "../../shared/object-utils.ts";
import { isAntigravityAgent } from "../external-agents/antigravity-acp.ts";
import { checkAntigravityCliUpdate } from "../external-agents/antigravity-cli-release.ts";
import { probeAntigravityUsageLimits } from "../external-agents/antigravity-usage-limits.ts";
import { buildCodexProcessEnv } from "../external-agents/codex-discovery.ts";
import {
	type CodexAuthLoginManager,
	runCodexCliLogin,
	runCodexCliLogout,
} from "../external-agents/external-agent-auth.ts";
import type { AcpRegistryService } from "../external-agents/registry.ts";
import type { ExternalAgentsService } from "../external-agents/store.ts";
import { HttpError, readJson } from "../http-host.ts";
import type { ModelCatalogService } from "../model-catalog.ts";
import type { SessionRegistry } from "../session-registry.ts";

export interface ExternalAgentsRouteContext {
	request: IncomingMessage;
	response: ServerResponse;
	url: URL;
	method: string | undefined;
	parts: readonly string[];
	cwd: string;
	externalAgents: ExternalAgentsService;
	acpRegistry: AcpRegistryService;
	codexAuthManager?: CodexAuthLoginManager;
	modelCatalog: ModelCatalogService;
	registry: SessionRegistry;
	reply: (data: unknown, status?: number) => boolean;
}

export async function handleExternalAgentsRoute(ctx: ExternalAgentsRouteContext): Promise<boolean> {
	const {
		request,
		response,
		url,
		method,
		parts,
		cwd,
		externalAgents,
		acpRegistry,
		codexAuthManager,
		modelCatalog,
		registry,
		reply,
	} = ctx;
	if (parts[1] !== "external-agents") return false;

	if (url.pathname === "/api/external-agents" && method === "GET") {
		return reply(externalAgents.getConfig());
	}
	if (url.pathname === "/api/external-agents/health" && method === "GET") {
		const agents = await externalAgents.getHealthSummaries();
		return reply({ agents });
	}
	if (url.pathname === "/api/external-agents/codex" && method === "PATCH") {
		const config = await externalAgents.updateCodex(await readJson(request, codexConfigPatchSchema, 64 * 1024), {
			cwd,
		});
		registry.resetIdleExternalAdapters(CODEX_APP_SERVER_PROVIDER);
		return reply({ config, catalog: modelCatalog.getModels() });
	}
	if (url.pathname === "/api/external-agents/codex/threads" && method === "GET") {
		const workspaceId = url.searchParams.get("workspaceId")?.trim();
		const targetCwd = workspaceId ? registry.getWorkspaceRoot(workspaceId) : cwd;
		const listed = await externalAgents.listCodexThreads(targetCwd);
		return reply(listed);
	}
	if (url.pathname === "/api/external-agents/attach-session" && method === "POST") {
		const body = await readJson(request, attachExternalSessionSchema, 32 * 1024);
		const provider = body.provider.trim();
		const externalThreadId = body.externalThreadId.trim();
		let modelId = body.modelId?.trim();
		if (isCodexAppServerProvider(provider)) {
			modelId = externalAgents.resolveCodexModelId(modelId || EXTERNAL_DEFAULT_MODEL_ID);
		} else {
			const acpId = parseAcpProviderId(provider);
			if (!acpId) {
				throw new HttpError(400, "外部エージェントのプロバイダー ID が不正です。");
			}
			modelId = externalAgents.resolveAcpModelId(acpId, modelId || EXTERNAL_DEFAULT_MODEL_ID);
		}
		externalAgents.assertReady(provider, modelId);
		const created = await registry.create({
			workspaceId: body.workspaceId,
			model: { provider, id: modelId },
			externalThreadId,
			...(body.title?.trim() ? { title: body.title.trim() } : {}),
		});
		return reply({ session: registry.page(created.sessionId) }, 201);
	}
	if (url.pathname === "/api/external-agents/acp" && method === "POST") {
		const body = await readJson(request, acpAgentInputSchema, 64 * 1024);
		const agentId = body.id.trim();
		const before = externalAgents.getAcpAgent(agentId);
		await externalAgents.upsertAcpAgent(body);
		registry.resetIdleExternalAdapters(acpProviderId(agentId));
		const after = externalAgents.getAcpAgent(agentId);
		const connectionChanged =
			!before ||
			!after ||
			before.command !== after.command ||
			!stringArraysEqual(before.args, after.args) ||
			!stringRecordsEqual(before.env, after.env);
		const probe = body.enabled
			? await externalAgents
					.refreshAcpAgent(agentId, cwd, { force: connectionChanged, timeoutMs: 12_000 })
					.catch(() => undefined)
			: undefined;
		return reply(
			{
				config: externalAgents.getConfig(),
				catalog: modelCatalog.getModels(),
				...(probe ? { probe } : {}),
			},
			201,
		);
	}
	if (url.pathname === "/api/external-agents/acp/store" && method === "GET") {
		const refresh = url.searchParams.get("refresh") === "1";
		return reply(await acpRegistry.getStoreCatalog({ refresh }));
	}
	if (url.pathname === "/api/external-agents/acp/store/install" && method === "POST") {
		request.setTimeout(10 * 60 * 1000);
		response.setTimeout(10 * 60 * 1000);
		const body = await readJson(request, acpStoreInstallSchema, 64 * 1024);
		const agentId = body.agentId.trim();
		await acpRegistry.installAgent(body);
		registry.resetIdleExternalAdapters(acpProviderId(agentId));
		const probe = await externalAgents
			.refreshAcpAgent(agentId, cwd, { force: true, timeoutMs: 12_000 })
			.catch(() => undefined);
		return reply(
			{
				config: externalAgents.getConfig(),
				catalog: modelCatalog.getModels(),
				store: await acpRegistry.getStoreCatalog(),
				...(probe ? { probe } : {}),
			},
			201,
		);
	}
	if (
		parts[2] === "acp" &&
		parts[3] &&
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
		return reply({ result, config: externalAgents.getConfig(), catalog: modelCatalog.getModels() });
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
		return reply({ config, catalog: modelCatalog.getModels() });
	}
	if (url.pathname === "/api/external-agents/probe" && method === "POST") {
		const body = await readJson(request, externalProbeRequestSchema, 64 * 1024);
		const result = await externalAgents.probe(body, cwd);
		return reply({ result, config: externalAgents.getConfig(), catalog: modelCatalog.getModels() });
	}
	if (url.pathname === "/api/external-agents/antigravity/usage" && method === "GET") {
		const agy = externalAgents.getConfig().acp.find((agent) => isAntigravityAgent(agent.id, agent.name));
		const result = await probeAntigravityUsageLimits({
			command: agy?.command || "agy",
			cwd,
			env: agy?.env,
			version: agy?.version,
		});
		return reply(result);
	}
	if (url.pathname === "/api/external-agents/antigravity/release" && method === "GET") {
		const agy = externalAgents.getConfig().acp.find((agent) => isAntigravityAgent(agent.id, agent.name));
		const status = await checkAntigravityCliUpdate({
			currentVersion: agy?.version,
		});
		return reply(status);
	}
	if (url.pathname === "/api/external-agents/codex/auth/login" && method === "POST") {
		const body = await readJson(request, codexAuthLoginSchema, 16 * 1024);
		const codex = externalAgents.getConfig().codex;
		const env = buildCodexProcessEnv(codex);
		const result = codexAuthManager
			? await codexAuthManager.startLogin({
					command: codex.command,
					args: codex.args,
					cwd,
					env,
					method: body.method ?? "chatgpt",
					apiKey: body.apiKey,
				})
			: await runCodexCliLogin({
					command: codex.command,
					args: codex.args,
					cwd,
					env,
					method: body.method ?? "chatgpt",
					apiKey: body.apiKey,
				});
		if (result.ok && result.status === "authenticated") {
			if (result.accountEmail) {
				await externalAgents.recordCodexModels([], { accountEmail: result.accountEmail }).catch(() => undefined);
			}
			registry.resetIdleExternalAdapters(CODEX_APP_SERVER_PROVIDER);
		}
		return reply({
			...result,
			config: externalAgents.getConfig(),
			catalog: modelCatalog.getModels(),
		});
	}
	if (url.pathname === "/api/external-agents/codex/auth/status" && method === "GET") {
		const loginId = url.searchParams.get("loginId")?.trim() ?? "";
		if (!codexAuthManager) {
			return reply({ ok: false, status: "cancelled" as const });
		}
		const state = loginId
			? await codexAuthManager.getStatus(loginId)
			: await codexAuthManager.getLatestPendingStatus();
		if (!state) {
			return reply({ ok: true, status: "idle" as const });
		}
		if (state.status === "authenticated") {
			if (state.accountEmail) {
				await externalAgents.recordCodexModels([], { accountEmail: state.accountEmail }).catch(() => undefined);
			}
			registry.resetIdleExternalAdapters(CODEX_APP_SERVER_PROVIDER);
		}
		return reply({
			...state,
			config: externalAgents.getConfig(),
			catalog: modelCatalog.getModels(),
		});
	}
	if (url.pathname === "/api/external-agents/codex/auth/cancel" && method === "POST") {
		const body = await readJson(request, codexAuthCancelSchema, 16 * 1024);
		const result = codexAuthManager
			? codexAuthManager.cancelLogin(body.loginId)
			: { ok: true, status: "cancelled" as const };
		return reply(result);
	}
	if (url.pathname === "/api/external-agents/codex/auth/logout" && method === "POST") {
		codexAuthManager?.cancelLogin();
		const codex = externalAgents.getConfig().codex;
		const result = await runCodexCliLogout({
			command: codex.command,
			args: codex.args,
			cwd,
			env: buildCodexProcessEnv(codex),
		});
		if (result.ok) {
			await externalAgents.clearCodexAccountEmail().catch(() => undefined);
			registry.resetIdleExternalAdapters(CODEX_APP_SERVER_PROVIDER);
		}
		return reply({
			...result,
			config: externalAgents.getConfig(),
			catalog: modelCatalog.getModels(),
		});
	}
	return false;
}
