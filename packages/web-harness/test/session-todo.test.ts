import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { HttpError, sendJson } from "../src/server/http-host.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import {
	type BuiltinPluginSpec,
	defineBuiltinPlugin,
	loadServerProfile,
} from "../src/server/plugins/server-profile.ts";
import { sessionTodoPlugin } from "../src/server/plugins/session-todo.ts";
import { HarnessError, SessionRegistry } from "../src/server/session-registry.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { SESSION_TODO_ID } from "../src/shared/plugin-profile.ts";
import {
	normalizeSessionTodoItems,
	SESSION_TODO_CUSTOM_TYPE,
	SESSION_TODO_MAX_ITEMS,
	type SessionTodoSnapshot,
} from "../src/shared/session-todo.ts";

const tempDirs: string[] = [];
const servers: Server[] = [];
const registries: SessionRegistry[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (servers.length > 0) {
		const server = servers.pop();
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	while (registries.length > 0) {
		const registry = registries.pop();
		if (registry) await registry.close();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function startTodoHarness() {
	const agentDir = await makeTempDir("hcode-todo-agent-");
	const workspaceDir = await makeTempDir("hcode-todo-ws-");
	const files = new WorkspaceFiles();
	const workspace = await files.register(workspaceDir);

	const builtins = new Map<string, BuiltinPluginSpec>([
		[
			SESSION_TODO_ID,
			defineBuiltinPlugin({
				id: SESSION_TODO_ID,
				hotReloadable: true,
				load: () => sessionTodoPlugin(),
			}),
		],
	]);
	const runtime = await loadServerProfile(agentDir, builtins);
	const registry = new SessionRegistry({
		agentDir,
		workspaceFiles: files,
	});
	await registry.initialize();
	registries.push(registry);
	runtime.services.provide(CORE_SERVICES.registry, registry);

	const server = createServer(async (request, response) => {
		try {
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			const parts = url.pathname.split("/").filter(Boolean);
			const handled = await runtime.handleApi(request, response, url, parts);
			if (!handled) sendJson(response, 404, { error: "Not found" });
		} catch (error) {
			if (error instanceof HarnessError) {
				sendJson(response, error.statusCode, { error: error.message });
				return;
			}
			if (error instanceof HttpError) {
				sendJson(response, error.status, { error: error.message });
				return;
			}
			sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Failed to bind server");
	return {
		runtime,
		registry,
		workspace,
		baseUrl: `http://127.0.0.1:${address.port}`,
	};
}

describe("session-todo validation", () => {
	it("enforces max 50 items, unique IDs, and non-empty fields", () => {
		expect(() =>
			normalizeSessionTodoItems(
				Array.from({ length: SESSION_TODO_MAX_ITEMS + 1 }, (_, i) => ({
					id: `t-${i}`,
					title: `Task ${i}`,
					status: "pending" as const,
				})),
			),
		).toThrow(/50/);

		expect(() =>
			normalizeSessionTodoItems([
				{ id: "dup", title: "First", status: "pending" },
				{ id: "dup", title: "Second", status: "completed" },
			]),
		).toThrow(/Duplicate/);

		expect(() => normalizeSessionTodoItems([{ id: "  ", title: "Missing id", status: "pending" }])).toThrow(/id/);
		expect(() => normalizeSessionTodoItems([{ id: "1", title: "   ", status: "pending" }])).toThrow(/title/);

		const normalized = normalizeSessionTodoItems([{ id: " 1 ", title: "  Write tests  ", status: "in_progress" }]);
		expect(normalized).toEqual([{ id: "1", title: "Write tests", status: "in_progress" }]);
	});
});

describe("sessionTodoPlugin() persistence and API", () => {
	it("persists todo_write via SessionRegistry custom entries and serves GET /api/sessions/:id/todos", async () => {
		const { runtime, registry, workspace, baseUrl } = await startTodoHarness();
		const created = await registry.create({ workspaceId: workspace.id });
		const sessionId = created.sessionId;

		// Initial state is empty
		const initialRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/todos`);
		expect(initialRes.status).toBe(200);
		expect((await initialRes.json()) as SessionTodoSnapshot).toEqual({ items: [], updatedAt: null });

		// Unknown session returns 404
		const missingRes = await fetch(`${baseUrl}/api/sessions/nonexistent-session/todos`);
		expect(missingRes.status).toBe(404);

		// Execute todo_write
		const tools = runtime.toolsForSession({
			sessionId,
			workspaceId: workspace.id,
			cwd: workspace.path,
		}) as ToolDefinition[];
		const todoWrite = tools.find((tool) => tool.name === "todo_write")!;
		expect(todoWrite).toBeDefined();

		await todoWrite.execute(
			"call-1",
			{
				items: [
					{ id: "1", title: "Design schema", status: "completed" },
					{ id: "2", title: "Implement store", status: "in_progress" },
				],
			},
			undefined,
			undefined,
			{} as never,
		);

		const afterFirst = (await (
			await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/todos`)
		).json()) as SessionTodoSnapshot;
		expect(afterFirst.items).toHaveLength(2);
		expect(afterFirst.updatedAt).toBeTruthy();

		// Replace checklist cleanly
		await todoWrite.execute(
			"call-2",
			{
				items: [
					{ id: "1", title: "Design schema", status: "completed" },
					{ id: "2", title: "Implement store", status: "completed" },
					{ id: "3", title: "Blocked on review", status: "blocked" },
				],
			},
			undefined,
			undefined,
			{} as never,
		);

		// Verify persisted in SessionRegistry custom entries
		const entries = registry.listCustomEntries<SessionTodoSnapshot>(sessionId, SESSION_TODO_CUSTOM_TYPE);
		expect(entries).toHaveLength(2);
		expect(entries[1]?.data.items.map((item) => item.status)).toEqual(["completed", "completed", "blocked"]);

		// Clear cache via close hook and confirm reload from JSONL entries
		await runtime.closeSession(sessionId);
		const reloaded = (await (
			await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/todos`)
		).json()) as SessionTodoSnapshot;
		expect(reloaded.items).toHaveLength(3);
		expect(reloaded.items[2]?.status).toBe("blocked");

		// Unsupported HTTP method returns 405
		const postRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/todos`, {
			method: "POST",
		});
		expect(postRes.status).toBe(405);

		// Hot-reload disable removes API route cleanly
		await runtime.togglePlugin(SESSION_TODO_ID, false);
		const disabledRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/todos`);
		expect(disabledRes.status).toBe(404);
	});
});
