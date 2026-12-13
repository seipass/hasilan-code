import { credentialSchema } from "../../shared/contracts.ts";
import { AuthLoginManager, authLoginPromptSchema, authLoginSchema } from "../auth-login.ts";
import { CustomProviders, customProviderCreateSchema } from "../custom-providers.ts";
import { readJson, sendJson } from "../http-host.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const AUTH_PROVIDERS_META = {
	label: "プロバイダー認証・カスタム追加",
	description: "OAuth ログイン・API キー保存・カスタムプロバイダー登録 API を提供します。",
	category: "core",
} as const;

export function authProvidersPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: AUTH_PROVIDERS_META,
		hotReloadable: true,
		activate(ctx) {
			let authLogin: AuthLoginManager | undefined;
			let customProvidersPromise: Promise<CustomProviders> | undefined;

			ctx.onServiceAvailable(CORE_SERVICES.modelRuntime, (modelRuntime) => {
				const getDeviceId = ctx.getService(CORE_SERVICES.getDeviceId);
				const manager = new AuthLoginManager(modelRuntime, getDeviceId ? { getDeviceId } : undefined);
				authLogin = manager;
				const releaseAuth = ctx.provideService(CORE_SERVICES.authLogin, manager);
				customProvidersPromise = CustomProviders.open(ctx.agentDir, modelRuntime);
				const ready = customProvidersPromise
					.then((providers) => {
						if (!ctx.scope.disposed) {
							ctx.provideService(CORE_SERVICES.customProviders, providers);
						}
					})
					.catch(() => undefined);
				const releaseReady = ctx.provideService(CORE_SERVICES.customProvidersReady, ready);
				return () => {
					releaseReady();
					releaseAuth();
					authLogin = undefined;
					customProvidersPromise = undefined;
					void manager.close();
				};
			});

			ctx.registerApi(async (request, response, url, parts) => {
				const method = request.method;
				if (url.pathname === "/api/providers" && method === "POST") {
					if (!customProvidersPromise) return false;
					const customProviders = await customProvidersPromise;
					const modelCatalog = ctx.requireService(CORE_SERVICES.modelCatalog);
					await customProviders.add(await readJson(request, customProviderCreateSchema, 64 * 1024));
					sendJson(response, 201, modelCatalog.getModels());
					return true;
				}
				if (url.pathname === "/api/auth/login" && method === "POST") {
					if (!authLogin) return false;
					const { provider } = await readJson(request, authLoginSchema, 64 * 1024);
					sendJson(response, 202, authLogin.start(provider));
					return true;
				}
				if (parts[1] === "auth" && parts[2] === "login" && parts[3]) {
					if (!authLogin) return false;
					const id = parts[3];
					if (parts.length === 4 && method === "GET") {
						sendJson(response, 200, authLogin.get(id));
						return true;
					}
					if (parts.length === 4 && method === "DELETE") {
						sendJson(response, 200, authLogin.cancel(id));
						return true;
					}
					if (parts.length === 5 && parts[4] === "prompt" && method === "POST") {
						const { promptId, value } = await readJson(request, authLoginPromptSchema, 64 * 1024);
						sendJson(response, 200, authLogin.submit(id, promptId, value));
						return true;
					}
				}
				if (parts[1] === "credentials" && parts[2] === "llm" && parts[3] && method === "PUT") {
					const { key } = await readJson(request, credentialSchema);
					await ctx.requireService(CORE_SERVICES.modelCatalog).saveApiKey(parts[3], key);
					sendJson(response, 200, { configured: true, persistent: true });
					return true;
				}
				return false;
			});
		},
	});
}
