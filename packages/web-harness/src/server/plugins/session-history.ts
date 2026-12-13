import { HttpError, sendJson } from "../http-host.ts";
import { handleSessionImport } from "../session-import/routes.ts";
import { SessionImportService } from "../session-import/service.ts";
import { readStorageUsage } from "../storage-usage.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const SESSION_SEARCH_META = {
	label: "会話の全文検索",
	description: "サイドバーから会話タイトルとメッセージ本文を横断検索します。",
	category: "sessions",
} as const;

export const SESSION_IMPORT_META = {
	label: "セッション引き継ぎ",
	description: "外部や既存環境から会話履歴をインポートします。",
	category: "sessions",
} as const;

export const SESSION_ARCHIVE_META = {
	label: "会話アーカイブ",
	description: "古い会話を設定画面からアーカイブ・復元します。",
	category: "sessions",
} as const;

export const STORAGE_USAGE_META = {
	label: "ストレージ使用量",
	description: "設定画面で会話や添付データの容量確認と整理を行います。",
	category: "sessions",
} as const;

export function sessionSearchPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: SESSION_SEARCH_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi((request, response, url) => {
				if (request.method !== "GET" || url.pathname !== "/api/sessions/search") return false;
				const query = url.searchParams.get("q") ?? "";
				if (query.length > 200) throw new HttpError(400, "Search text is too long");
				sendJson(response, 200, ctx.requireService(CORE_SERVICES.registry).searchText(query));
				return true;
			});
		},
	});
}

export function sessionImportPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: SESSION_IMPORT_META,
		hotReloadable: true,
		activate(ctx) {
			let imports: SessionImportService | undefined;
			ctx.registerApi((request, response, url, parts) => {
				if (parts[1] !== "session-imports") return false;
				const registry = ctx.requireService(CORE_SERVICES.registry);
				if (!registry.sessionStorage) return false;
				const teams = ctx.requireService(CORE_SERVICES.teams);
				imports ??= new SessionImportService();
				return handleSessionImport(request, response, url, imports, registry, (id) => teams.ensureRoot(id));
			});
		},
	});
}

export function sessionArchivePlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: SESSION_ARCHIVE_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi(async (request, response, url, parts) => {
				if (parts[1] !== "session-archive") return false;
				const registry = ctx.requireService(CORE_SERVICES.registry);
				if (!registry.sessionStorage) return false;
				if (url.pathname === "/api/session-archive" && request.method === "GET") {
					sendJson(response, 200, await registry.listSessionArchive());
					return true;
				}
				if (parts.length !== 3 || (request.method !== "POST" && request.method !== "DELETE")) return false;
				await registry.changeArchivedSession(parts[2], request.method === "POST" ? "restore" : "delete");
				sendJson(response, 200, { ok: true });
				return true;
			});
		},
	});
}

export function storageUsagePlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: STORAGE_USAGE_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi(async (request, response, url) => {
				if (request.method !== "GET" || url.pathname !== "/api/storage") return false;
				const registry = ctx.requireService(CORE_SERVICES.registry);
				sendJson(
					response,
					200,
					await readStorageUsage(ctx.agentDir, new Set(registry.sessionPaths()), registry.sessionStorage),
				);
				return true;
			});
		},
	});
}
