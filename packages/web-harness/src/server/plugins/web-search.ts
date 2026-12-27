import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { credentialSchema } from "../../shared/contracts.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { DEFAULT_RUSTXNG_URL, type SearchProviderId, searchProviderSchema } from "../search-providers/types.ts";
import { SearchService } from "../tools/search.ts";
import { WebFetchService } from "../tools/web-fetch.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const WEB_SEARCH_META = {
	label: "Web検索",
	description: "検索エンジン経由で最新のWeb情報を取得します。",
	category: "tools",
} as const;

const webSearchConfigSchema = Type.Object(
	{
		defaultProvider: Type.Optional(searchProviderSchema),
		rustxngUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
	},
	{ additionalProperties: false },
);

export interface WebSearchConfig {
	defaultProvider: SearchProviderId;
	rustxngUrl?: string;
}

export function normalizeRustxngUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		throw new PluginConfigValidationError("RustXNGの接続先にはHTTPまたはHTTPSのURLを指定してください。");
	}
	if (
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new PluginConfigValidationError("RustXNGの接続先には認証情報・クエリ・フラグメントを含めないでください。");
	return url.href.replace(/\/$/, "");
}

export function webSearchPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: WEB_SEARCH_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerConfigHandler({
				validate(next, existing) {
					const payload = { ...next };
					delete payload.configured;
					if (!Check(webSearchConfigSchema, payload)) {
						throw new PluginConfigValidationError("検索設定の形式が正しくありません。");
					}
					const defaultProvider =
						payload.defaultProvider ??
						(typeof existing?.defaultProvider === "string"
							? (existing.defaultProvider as SearchProviderId)
							: "brave");
					const rustxngUrl =
						payload.rustxngUrl !== undefined
							? normalizeRustxngUrl(payload.rustxngUrl)
							: typeof existing?.rustxngUrl === "string"
								? existing.rustxngUrl
								: undefined;
					return {
						defaultProvider,
						...(rustxngUrl !== undefined ? { rustxngUrl } : {}),
					};
				},
				async transformGet(stored) {
					const defaultProvider =
						typeof stored?.defaultProvider === "string" ? (stored.defaultProvider as SearchProviderId) : "brave";
					const rustxngUrl = typeof stored?.rustxngUrl === "string" ? stored.rustxngUrl : DEFAULT_RUSTXNG_URL;
					const [brave, tavily, exa, firecrawl] = await Promise.all([
						ctx.secrets.has("brave"),
						ctx.secrets.has("tavily"),
						ctx.secrets.has("exa"),
						ctx.secrets.has("firecrawl"),
					]);
					return {
						defaultProvider,
						rustxngUrl,
						configured: { brave, tavily, exa, firecrawl, rustxng: true },
					};
				},
			});

			ctx.registerApi(async (request, response, _url, parts) => {
				if (parts[1] !== "plugins" || parts[2] !== "web-search" || parts[3] !== "credentials" || !parts[4]) {
					return false;
				}
				if (parts.length !== 5) return false;
				const provider = parts[4];
				if (provider !== "brave" && provider !== "tavily" && provider !== "exa" && provider !== "firecrawl") {
					throw new HttpError(400, "Unknown search provider");
				}
				if (request.method === "PUT") {
					const { key } = await readJson(request, credentialSchema);
					if (typeof key !== "string" || !key.trim()) {
						throw new HttpError(400, "API key must not be empty; use Delete to remove a saved key");
					}
					await ctx.secrets.set(provider, key.trim());
					sendJson(response, 200, { configured: true });
					return true;
				}
				if (request.method === "DELETE") {
					await ctx.secrets.delete(provider);
					sendJson(response, 200, { configured: false });
					return true;
				}
				throw new HttpError(405, "Method is not allowed");
			});

			let search: SearchService | undefined;
			let webFetch: WebFetchService | undefined;
			ctx.registerTools(({ sessionId }) => {
				search ??= new SearchService({
					getConfig: async () => {
						const stored = await ctx.config.get<Partial<WebSearchConfig>>();
						return {
							defaultProvider: stored?.defaultProvider ?? "brave",
							rustxngUrl: stored?.rustxngUrl ?? DEFAULT_RUSTXNG_URL,
						};
					},
					getSearchKey: (provider) => ctx.secrets.get(provider),
				});
				webFetch ??= new WebFetchService({
					getFirecrawlKey: () => ctx.secrets.get("firecrawl"),
				});
				return [
					search.createTool() as unknown as ToolDefinition,
					webFetch.createTool(sessionId) as unknown as ToolDefinition,
				];
			});
			ctx.onSessionClose((sessionId) => {
				webFetch?.closeSession(sessionId);
			});
			ctx.scope.onDispose(() => {
				webFetch?.clear();
			});
		},
	});
}
