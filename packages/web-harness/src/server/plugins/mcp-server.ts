import { Check } from "typebox/value";
import {
	isMcpClientId,
	type McpRemoteTokenResponse,
	type McpServerConfig,
	type McpServerStatusResponse,
	mcpRemoteTokenRequestSchema,
	mcpServerConfigSchema,
	mcpTailscaleActionSchema,
	normalizeMcpServerConfig,
} from "../../shared/mcp-server.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { InternalDaemonApiClient } from "../mcp-server/api-bridge.ts";
import {
	buildGenericStdioJson,
	buildRemoteHttpSnippets,
	type ClientInstallerEnv,
	installMcpClient,
	listMcpClientStatuses,
	resolveHcodeMcpLaunchCommand,
	uninstallMcpClient,
} from "../mcp-server/client-installer.ts";
import { HcodeMcpProtocolServer } from "../mcp-server/protocol.ts";
import { type TailscaleCliAdapter, TailscaleMcpListener } from "../mcp-server/tailscale.ts";
import { HcodeMcpToolkit } from "../mcp-server/tools.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const MCP_SERVER_META = {
	label: "MCP サーバー公開",
	description:
		"外部の AI クライアントから hCode を MCP 経由で操作できるようにします（stdio / Streamable HTTP / Tailscale）。",
	category: "tools",
} as const;

export interface McpServerPluginOptions {
	readonly installerEnv?: ClientInstallerEnv;
	readonly serverVersion?: string;
	readonly tailscaleAdapter?: TailscaleCliAdapter;
}

function isLoopbackRemote(address: string | undefined): boolean {
	return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

export function mcpServerPlugin(options?: McpServerPluginOptions): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: MCP_SERVER_META,
		hotReloadable: true,
		activate(ctx) {
			let config: McpServerConfig = normalizeMcpServerConfig(ctx.config.getSync());
			const apiClient = new InternalDaemonApiClient(
				() => ctx.getService(CORE_SERVICES.hostRuntime),
				() => ctx.getService(CORE_SERVICES.surfaces),
			);
			const toolkit = new HcodeMcpToolkit({
				getRegistry: () => ctx.getService(CORE_SERVICES.registry),
				getTeams: () => ctx.getService(CORE_SERVICES.teams),
				getSurfaces: () => ctx.getService(CORE_SERVICES.surfaces),
				getFiles: () => ctx.getService(CORE_SERVICES.files),
				getTerminals: () => ctx.getService(CORE_SERVICES.terminals),
				getSudoAskpass: () => ctx.getService(CORE_SERVICES.sudoAskpass),
				getHostRuntime: () => ctx.getService(CORE_SERVICES.hostRuntime),
				apiClient,
			});
			const protocol = new HcodeMcpProtocolServer(toolkit, options?.serverVersion ?? "0.6.0");
			const tailscale = new TailscaleMcpListener({
				getDeviceTokens: () => ctx.getService(CORE_SERVICES.hostRuntime)?.getDeviceTokens(),
				handleMcpHttp: (request, response, scope) => protocol.handleHttp(request, response, scope),
				adapter: options?.tailscaleAdapter,
			});
			ctx.scope.onDispose(async () => {
				await tailscale.dispose();
				protocol.dispose();
			});

			if (config.tailscaleEnabled) {
				void tailscale.applyConfig(config);
			}

			ctx.onServiceAvailable(CORE_SERVICES.hostRuntime, (hostRuntime) =>
				hostRuntime.onPluginProfileChanged(() => {
					protocol.notifyToolsListChanged();
				}),
			);

			const buildStatus = async (): Promise<McpServerStatusResponse> => {
				const hostRuntime = ctx.getService(CORE_SERVICES.hostRuntime);
				const origin = hostRuntime?.getOrigin();
				const lanOrigins = hostRuntime?.getLanOrigins() ?? [];
				const stdio = resolveHcodeMcpLaunchCommand(options?.installerEnv);
				const tools = toolkit.listTools();
				const [clients, tailscaleStatus] = await Promise.all([
					listMcpClientStatuses(options?.installerEnv),
					tailscale.getStatus(),
				]);
				const tailscaleUrls = [
					...new Set([
						...tailscaleStatus.urls.map((entry) => entry.url),
						...lanOrigins.map((entry) => `${entry}/api/mcp`),
					]),
				];
				return {
					httpEnabled: config.httpEnabled,
					stdio,
					httpEndpoints: {
						...(origin ? { local: `${origin}/api/mcp` } : {}),
						tailscale: tailscaleUrls,
					},
					tailscale: tailscaleStatus,
					toolCount: tools.length,
					activeTools: tools.map((tool) => tool.name),
					clients,
					genericStdioJson: buildGenericStdioJson(stdio),
					genericCliCommand: stdio.displayCommand,
				};
			};

			ctx.registerConfigHandler({
				validate(next) {
					if (!Check(mcpServerConfigSchema, next)) {
						throw new PluginConfigValidationError("MCP サーバー設定の形式が正しくありません。");
					}
					return { ...normalizeMcpServerConfig(next) };
				},
				transformGet(stored) {
					return { ...normalizeMcpServerConfig(stored) };
				},
				async onChange(next) {
					config = normalizeMcpServerConfig(next);
					await tailscale.applyConfig(config);
				},
			});

			ctx.registerApi(async (request, response, url, parts) => {
				const hostRuntime = ctx.getService(CORE_SERVICES.hostRuntime);
				const scope = hostRuntime?.getRequestScope(request) ?? "full";

				if (url.pathname === "/api/mcp") {
					const isLocalStdioBridge =
						request.headers["x-hcode-mcp-transport"] === "stdio" &&
						isLoopbackRemote(request.socket.remoteAddress);
					if (!config.httpEnabled && !isLocalStdioBridge) {
						throw new HttpError(
							403,
							"MCP HTTP エンドポイント（/api/mcp）は現在無効です。設定 > MCP から有効化してください。",
						);
					}
					await protocol.handleHttp(request, response, scope);
					return true;
				}

				if (parts[1] !== "mcp-server") return false;
				if (scope !== "full") {
					throw new HttpError(403, "MCP サーバー設定の操作にはフル権限（full）が必要です。");
				}

				if (parts.length === 3 && parts[2] === "status" && request.method === "GET") {
					sendJson(response, 200, await buildStatus());
					return true;
				}

				if (parts.length === 3 && parts[2] === "test" && request.method === "POST") {
					sendJson(response, 200, await protocol.runSelfTest("full"));
					return true;
				}

				if (parts.length === 3 && parts[2] === "tailscale" && request.method === "POST") {
					const input = await readJson(request, mcpTailscaleActionSchema);
					const patch: Record<string, unknown> = {};
					if (input.enabled !== undefined) patch.tailscaleEnabled = input.enabled;
					if (input.port !== undefined) patch.tailscalePort = input.port;
					if (input.serveHttps !== undefined) patch.tailscaleServeHttps = input.serveHttps;
					if (input.httpsPort !== undefined) patch.tailscaleHttpsPort = input.httpsPort;
					await ctx.config.patch(patch);
					sendJson(response, 200, { status: await buildStatus() });
					return true;
				}

				if (parts.length === 3 && parts[2] === "remote-token" && request.method === "POST") {
					const store = hostRuntime?.getDeviceTokens();
					if (!store) throw new HttpError(503, "デバイストークン管理が利用できません。");
					const input = await readJson(request, mcpRemoteTokenRequestSchema);
					const issued = await store.issue(input.name, input.scope);
					const origin = hostRuntime?.getOrigin();
					const lanOrigins = hostRuntime?.getLanOrigins() ?? [];
					const tailscaleStatus = await tailscale.getStatus();
					const seenUrls = new Set<string>();
					const endpoints: { label: string; url: string }[] = [];
					const pushEndpoint = (label: string, endpointUrl: string) => {
						if (seenUrls.has(endpointUrl)) return;
						seenUrls.add(endpointUrl);
						endpoints.push({ label, url: endpointUrl });
					};
					for (const entry of tailscaleStatus.urls) {
						pushEndpoint(entry.label, entry.url);
					}
					for (const [idx, entry] of lanOrigins.entries()) {
						pushEndpoint(
							lanOrigins.length > 1 ? `Tailscale / LAN ${idx + 1}` : "Tailscale / LAN",
							`${entry}/api/mcp`,
						);
					}
					if (origin) {
						pushEndpoint("ローカル (127.0.0.1)", `${origin}/api/mcp`);
					}
					const result: McpRemoteTokenResponse = {
						token: issued.token,
						record: {
							id: issued.record.id,
							name: issued.record.name,
							scope: issued.record.scope,
							createdAt: issued.record.createdAt,
						},
						snippets: buildRemoteHttpSnippets(endpoints, issued.token),
					};
					sendJson(response, 201, result);
					return true;
				}

				if (
					parts.length === 5 &&
					parts[2] === "clients" &&
					(parts[4] === "install" || parts[4] === "uninstall") &&
					(request.method === "POST" || (parts[4] === "uninstall" && request.method === "DELETE"))
				) {
					const clientId = decodeURIComponent(parts[3]);
					if (!isMcpClientId(clientId)) {
						throw new HttpError(400, `未対応の AI クライアント ID です: ${clientId}`);
					}
					try {
						const client =
							parts[4] === "install"
								? await installMcpClient(clientId, options?.installerEnv)
								: await uninstallMcpClient(clientId, options?.installerEnv);
						const status = await buildStatus();
						sendJson(response, 200, { client, status });
						return true;
					} catch (error) {
						throw new HttpError(400, error instanceof Error ? error.message : String(error));
					}
				}

				throw new HttpError(405, "Method is not allowed");
			});
		},
	});
}
