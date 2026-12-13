import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { BraveSearchProvider } from "../search-providers/brave.ts";
import { ExaSearchProvider } from "../search-providers/exa.ts";
import { FirecrawlSearchProvider } from "../search-providers/firecrawl.ts";
import { RustxngSearchProvider } from "../search-providers/rustxng.ts";
import { TavilySearchProvider } from "../search-providers/tavily.ts";
import {
	type SearchFetch,
	type SearchProvider,
	type SearchProviderId,
	type SearchResult,
	searchProviderSchema,
} from "../search-providers/types.ts";

export const webSearchSchema = Type.Object(
	{
		query: Type.String({ minLength: 1 }),
		provider: Type.Optional(searchProviderSchema),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
		timeRange: Type.Optional(
			Type.Union([Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")]),
		),
	},
	{ additionalProperties: false },
);
export type WebSearchInput = Static<typeof webSearchSchema>;

export interface SearchConfigReader {
	getConfig():
		| { defaultProvider: SearchProviderId; rustxngUrl?: string }
		| Promise<{ defaultProvider: SearchProviderId; rustxngUrl?: string }>;
	getSearchKey(provider: SearchProviderId): string | undefined | Promise<string | undefined>;
}

export class SearchService {
	private readonly config: SearchConfigReader;
	private readonly providers: Record<SearchProviderId, SearchProvider>;

	constructor(config: SearchConfigReader, fetcher: SearchFetch = fetch) {
		this.config = config;
		this.providers = {
			brave: new BraveSearchProvider(() => config.getSearchKey("brave"), fetcher),
			tavily: new TavilySearchProvider(() => config.getSearchKey("tavily"), fetcher),
			exa: new ExaSearchProvider(() => config.getSearchKey("exa"), fetcher),
			firecrawl: new FirecrawlSearchProvider(() => config.getSearchKey("firecrawl"), fetcher),
			rustxng: new RustxngSearchProvider(async () => (await config.getConfig()).rustxngUrl, fetcher),
		};
	}

	async search(input: unknown, signal?: AbortSignal): Promise<SearchResult> {
		if (!Check(webSearchSchema, input))
			throw new Error("Invalid search request; choose a configured provider in Settings and a limit of 1..20");
		const query = input.query.trim();
		if (!query) throw new Error("Search query must not be empty");
		const provider = input.provider ?? (await this.config.getConfig()).defaultProvider;
		return this.providers[provider].search(
			{ query, limit: input.limit ?? 5, ...(input.timeRange ? { timeRange: input.timeRange } : {}) },
			signal,
		);
	}

	createTool(): ToolDefinition<typeof webSearchSchema, SearchResult> {
		return {
			name: "web_search",
			label: "Web search",
			description:
				"Search the web using the configured Brave, Tavily, Exa, Firecrawl, or RustXNG provider. Results contain source title, URL, and snippet. No provider fallback or automatic retry is performed.",
			promptSnippet: "Search the web with the configured provider and return source links",
			parameters: webSearchSchema,
			execute: async (_toolCallId, params, signal) => {
				const result = await this.search(params, signal);
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
			},
		};
	}
}
