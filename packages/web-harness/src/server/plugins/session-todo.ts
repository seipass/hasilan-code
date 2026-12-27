import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import type { Static } from "typebox";
import {
	isSessionTodoStatus,
	normalizeSessionTodoItems,
	SESSION_TODO_CUSTOM_TYPE,
	SESSION_TODO_MAX_ITEMS,
	type SessionTodoItem,
	type SessionTodoSnapshot,
	todoWriteParamsSchema,
} from "../../shared/session-todo.ts";
import { HttpError, sendJson } from "../http-host.ts";
import type { SessionRegistry } from "../session-registry.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const SESSION_TODO_META = {
	label: "セッション Todo",
	description: "会話単位の作業チェックリストを管理し、コンポーザー上部に進捗を表示します。",
	category: "sessions",
} as const;

function parseSnapshot(raw: unknown, fallbackTimestamp: string): SessionTodoSnapshot {
	if (typeof raw !== "object" || raw === null) {
		return { items: [], updatedAt: null };
	}
	const record = raw as Record<string, unknown>;
	const rawItems = Array.isArray(record.items) ? record.items : [];
	const items: SessionTodoItem[] = [];
	const seen = new Set<string>();
	for (const entry of rawItems) {
		if (typeof entry !== "object" || entry === null) continue;
		const item = entry as Record<string, unknown>;
		if (typeof item.id !== "string" || typeof item.title !== "string" || typeof item.status !== "string") continue;
		const id = item.id.trim();
		const title = item.title.trim();
		if (!id || !title || !isSessionTodoStatus(item.status) || seen.has(id)) continue;
		seen.add(id);
		items.push({ id, title, status: item.status });
		if (items.length >= SESSION_TODO_MAX_ITEMS) break;
	}
	const updatedAt = typeof record.updatedAt === "string" && record.updatedAt ? record.updatedAt : fallbackTimestamp;
	return { items, updatedAt };
}

export function sessionTodoPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: SESSION_TODO_META,
		hotReloadable: true,
		activate(ctx) {
			const cache = new Map<string, SessionTodoSnapshot>();

			ctx.scope.onDispose(() => {
				cache.clear();
			});

			ctx.onSessionClose((sessionId) => {
				cache.delete(sessionId);
			});

			const readTodos = (registry: SessionRegistry, sessionId: string): SessionTodoSnapshot => {
				// Validate session existence so unknown IDs return 404.
				registry.descriptor(sessionId);
				const cached = cache.get(sessionId);
				if (cached) return cached;
				const entries = registry.listCustomEntries<unknown>(sessionId, SESSION_TODO_CUSTOM_TYPE);
				const latest = entries.at(-1);
				const snapshot = latest ? parseSnapshot(latest.data, latest.timestamp) : { items: [], updatedAt: null };
				cache.set(sessionId, snapshot);
				return snapshot;
			};

			const writeTodos = (
				registry: SessionRegistry,
				sessionId: string,
				rawItems: readonly SessionTodoItem[],
			): SessionTodoSnapshot => {
				registry.descriptor(sessionId);
				const items = normalizeSessionTodoItems(rawItems);
				const snapshot: SessionTodoSnapshot = {
					items,
					updatedAt: new Date().toISOString(),
				};
				registry.recordCustomEntry(sessionId, SESSION_TODO_CUSTOM_TYPE, snapshot);
				cache.set(sessionId, snapshot);
				registry.changed(sessionId);
				return snapshot;
			};

			ctx.registerTools(({ sessionId }) => {
				const todoWriteTool: ToolDefinition<typeof todoWriteParamsSchema> = {
					name: "todo_write",
					label: "Todo Write",
					description:
						"Replace the current session's lightweight task checklist (max 50 items) to track multi-step progress in the UI.",
					promptSnippet:
						"Use todo_write to maintain a concise checklist of steps when working on multi-step tasks.",
					executionMode: "sequential",
					parameters: todoWriteParamsSchema,
					execute: async (_callId, params: Static<typeof todoWriteParamsSchema>) => {
						const registry = ctx.requireService(CORE_SERVICES.registry);
						const snapshot = writeTodos(registry, sessionId, params.items);
						const completed = snapshot.items.filter((item) => item.status === "completed").length;
						return {
							content: [
								{
									type: "text",
									text: `Updated session todo list (${completed}/${snapshot.items.length} completed).`,
								},
							],
							details: snapshot,
						};
					},
				};
				return [todoWriteTool as unknown as ToolDefinition];
			});

			ctx.registerApi((request, response, _url, parts) => {
				if (
					parts[0] !== "api" ||
					parts[1] !== "sessions" ||
					!parts[2] ||
					parts[3] !== "todos" ||
					parts.length !== 4
				) {
					return false;
				}
				if (request.method !== "GET") {
					throw new HttpError(405, "Method is not allowed");
				}
				const registry = ctx.requireService(CORE_SERVICES.registry);
				let sessionId: string;
				try {
					sessionId = decodeURIComponent(parts[2]);
				} catch {
					throw new HttpError(400, "無効な URL エンコーディングです。");
				}
				sendJson(response, 200, readTodos(registry, sessionId));
				return true;
			});
		},
	});
}
