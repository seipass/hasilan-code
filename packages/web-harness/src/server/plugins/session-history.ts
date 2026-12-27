import { rm, unlink } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { ArchivedSession } from "../../shared/session-archive.ts";
import { HttpError, sendJson } from "../http-host.ts";
import { listArchivedSessions, readArchivedSession, transcriptPathKey } from "../session-archive.ts";
import { handleSessionImport } from "../session-import/routes.ts";
import { SessionImportService } from "../session-import/service.ts";
import {
	HarnessError,
	type SessionDescriptor,
	type SessionRegistry,
	type WorkspaceDirectory,
} from "../session-registry.ts";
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

/** Substring search over user and assistant text, newest conversations first. */
export function searchSessions(
	registry: SessionRegistry,
	query: string,
	limit = 50,
): { sessionId: string; snippet: string; role: string }[] {
	const needle = query.trim().toLowerCase();
	if (needle.length < 2) return [];
	const results: { sessionId: string; snippet: string; role: string }[] = [];
	const ordered = [...registry.state.sessions].reverse();
	for (const session of ordered) {
		if (results.length >= limit) break;
		let entries: ReturnType<SessionRegistry["getSessionEntries"]>;
		try {
			entries = registry.getSessionEntries(session.sessionId);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (results.length >= limit) break;
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role !== "user" && message.role !== "assistant") continue;
			const text =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n");
			const index = text.toLowerCase().indexOf(needle);
			if (index < 0) continue;
			const start = Math.max(0, index - 40);
			results.push({
				sessionId: session.sessionId,
				role: message.role,
				snippet: `${start > 0 ? "…" : ""}${text.slice(start, index + needle.length + 60).replace(/\s+/g, " ")}${index + needle.length + 60 < text.length ? "…" : ""}`,
			});
		}
	}
	return results;
}

export async function listArchivedSessionsForRegistry(registry: SessionRegistry): Promise<ArchivedSession[]> {
	const storage = registry.sessionStorage;
	if (!storage) return [];
	const entries = await listArchivedSessions(storage.sessionsDirectory, registry.sessionPaths());
	return entries.map((entry) => ({
		...entry,
		title: registry.state.archiveMetadata?.[entry.file]?.title ?? entry.title,
	}));
}

export async function changeArchivedSessionForRegistry(
	registry: SessionRegistry,
	file: string,
	action: "restore" | "delete",
): Promise<void> {
	await registry.mutate(async () => {
		if (!registry.isAccepting) throw new HarnessError("Host is shutting down", 503);
		const storage = registry.sessionStorage;
		if (!storage) throw new HarnessError("Session storage is disabled", 404);
		const entry = await readArchivedSession(storage.sessionsDirectory, file);
		if (!entry) throw new HarnessError("アーカイブが見つかりません。", 404);
		const path = join(storage.sessionsDirectory, entry.file);
		const key = transcriptPathKey(path);
		if (registry.sessionPaths().some((active) => transcriptPathKey(active) === key))
			throw new HarnessError("使用中の会話です。", 409);
		if (action === "delete") {
			await unlink(path);
			if (
				entry.sessionId &&
				entry.sessionId !== "." &&
				entry.sessionId !== ".." &&
				!entry.sessionId.includes("/") &&
				!entry.sessionId.includes("\\") &&
				basename(entry.sessionId) === entry.sessionId
			) {
				await rm(join(storage.importAssetsDirectory, entry.sessionId), { recursive: true, force: true }).catch(
					() => undefined,
				);
			}
			if (registry.state.archiveMetadata?.[file]) {
				delete registry.state.archiveMetadata[file];
				await registry.persist();
			}
			return;
		}
		if (registry.state.sessions.some((session) => session.sessionId === entry.sessionId))
			throw new HarnessError("同じIDの会話がすでにあります。", 409);
		if (!isAbsolute(entry.cwd)) throw new HarnessError("元の作業フォルダーを特定できません。", 409);
		let workspace: WorkspaceDirectory;
		try {
			workspace = await registry.registerWorkspacePath(entry.cwd);
		} catch {
			throw new HarnessError("元の作業フォルダーを開けません。", 409);
		}
		const metadata = registry.state.archiveMetadata?.[file];
		const descriptor: SessionDescriptor = {
			sessionId: entry.sessionId,
			workspaceId: workspace.id,
			cwd: workspace.path,
			path,
			materialized: true,
			availability: "ready",
			title: metadata?.title ?? entry.title,
			model: metadata?.model,
			thinkingLevel: metadata?.thinkingLevel,
		};
		registry.state.sessions.push(descriptor);
		if (registry.state.archiveMetadata) delete registry.state.archiveMetadata[file];
		try {
			await registry.persist();
		} catch (error) {
			registry.state.sessions.pop();
			if (metadata && registry.state.archiveMetadata) registry.state.archiveMetadata[file] = metadata;
			throw error;
		}
		registry.notifyWorkspaceChanged(workspace.id);
	});
}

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
				sendJson(response, 200, searchSessions(ctx.requireService(CORE_SERVICES.registry), query));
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
					sendJson(response, 200, await listArchivedSessionsForRegistry(registry));
					return true;
				}
				if (parts.length !== 3 || (request.method !== "POST" && request.method !== "DELETE")) return false;
				await changeArchivedSessionForRegistry(
					registry,
					parts[2],
					request.method === "POST" ? "restore" : "delete",
				);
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
					await readStorageUsage(
						ctx.agentDir,
						new Set(registry.sessionPaths()),
						registry.sessionStorage,
						new Set(registry.state.sessions.map((session) => session.sessionId)),
					),
				);
				return true;
			});
		},
	});
}
