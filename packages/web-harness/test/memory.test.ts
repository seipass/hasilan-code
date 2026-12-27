import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { HttpError, sendJson } from "../src/server/http-host.ts";
import { MemoryStore, parseMemoryMarkdown, workspaceMemoryHash } from "../src/server/memory-store.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import { memoryPlugin } from "../src/server/plugins/memory.ts";
import {
	type BuiltinPluginSpec,
	defineBuiltinPlugin,
	loadServerProfile,
} from "../src/server/plugins/server-profile.ts";
import { formatRecalledMemory, MEMORY_RECALL_MAX_CHARS, type MemoryEntry } from "../src/shared/memory.ts";
import { MEMORY_ID } from "../src/shared/plugin-profile.ts";

const tempDirs: string[] = [];
const servers: Server[] = [];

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
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function startMemoryHarness(agentDir: string, defaultCwd: string) {
	const builtins = new Map<string, BuiltinPluginSpec>([
		[
			MEMORY_ID,
			defineBuiltinPlugin({
				id: MEMORY_ID,
				hotReloadable: true,
				load: () => memoryPlugin(),
			}),
		],
	]);
	const runtime = await loadServerProfile(agentDir, builtins, {
		initialServices(services) {
			services.provide(CORE_SERVICES.cwd, defaultCwd);
		},
	});
	const server = createServer(async (request, response) => {
		try {
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			const parts = url.pathname.split("/").filter(Boolean);
			const handled = await runtime.handleApi(request, response, url, parts);
			if (!handled) sendJson(response, 404, { error: "Not found" });
		} catch (error) {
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
		baseUrl: `http://127.0.0.1:${address.port}`,
	};
}

describe("MemoryStore (Markdown + SQLite FTS5)", () => {
	it("persists memories as Markdown files with YAML frontmatter", async () => {
		const agentDir = await makeTempDir("hcode-mem-agent-");
		const wsA = await makeTempDir("hcode-mem-wsa-");
		const store = new MemoryStore(agentDir);
		try {
			const globalEntry = store.retain({
				kind: "preference",
				scope: "global",
				title: 'Prefer concise Japanese "要約" style',
				body: "Keep explanations direct and omit emojis.",
				paths: ["AGENTS.md"],
			});
			const globalFile = join(agentDir, "memory", "global", `${globalEntry.id}.md`);
			expect(existsSync(globalFile)).toBe(true);
			const parsedGlobal = parseMemoryMarkdown(await readFile(globalFile, "utf8"));
			expect(parsedGlobal).toEqual(globalEntry);

			const wsEntry = store.retain({
				kind: "architecture",
				scope: "workspace",
				workspacePath: wsA,
				title: "Use EffectScope for plugin cleanup",
				body: "Always bind side effects in activate(ctx).",
				paths: ["packages/web-harness/src/server/plugins/kernel.ts"],
			});
			const wsFile = join(agentDir, "memory", "workspaces", workspaceMemoryHash(wsA), `${wsEntry.id}.md`);
			expect(existsSync(wsFile)).toBe(true);
			const parsedWs = parseMemoryMarkdown(await readFile(wsFile, "utf8"));
			expect(parsedWs?.workspacePath).toBe(wsEntry.workspacePath);
			expect(parsedWs?.title).toBe(wsEntry.title);
		} finally {
			store.dispose();
		}
	});

	it("supports English FTS5 BM25 recall and Japanese/CJK substring fallback", async () => {
		const agentDir = await makeTempDir("hcode-mem-agent-");
		const ws = await makeTempDir("hcode-mem-ws-");
		const store = new MemoryStore(agentDir);
		try {
			store.retain({
				kind: "pitfall",
				scope: "workspace",
				workspacePath: ws,
				title: "Policy check must precede sandbox wrap",
				body: "Always evaluate allowCommands against the raw bash command before wrapping with bwrap.",
			});
			store.retain({
				kind: "workflow",
				scope: "global",
				title: "データベース移行手順",
				body: "SQLiteのインデックス破損時はMarkdownファイルから再構築を実行する。",
			});
			store.retain({
				kind: "preference",
				scope: "global",
				title: "Unrelated formatting note",
				body: "Use tabs for TypeScript indentation.",
			});

			const enHits = store.recall("bwrap policy command", { workspacePath: ws, limit: 5 });
			expect(enHits.length).toBeGreaterThanOrEqual(1);
			expect(enHits[0]?.title).toContain("Policy check");

			const jaHits = store.recall("インデックス破損", { workspacePath: ws, limit: 5 });
			expect(jaHits).toHaveLength(1);
			expect(jaHits[0]?.title).toBe("データベース移行手順");

			const jaPartialHits = store.recall("移行", { workspacePath: ws, limit: 5 });
			expect(jaPartialHits).toHaveLength(1);
			expect(jaPartialHits[0]?.title).toBe("データベース移行手順");
		} finally {
			store.dispose();
		}
	});

	it("rebuilds index automatically when index.sqlite is deleted or corrupted", async () => {
		const agentDir = await makeTempDir("hcode-mem-agent-");
		const ws = await makeTempDir("hcode-mem-ws-");
		const dbPath = join(agentDir, "memory", "index.sqlite");

		const first = new MemoryStore(agentDir);
		const saved = first.retain({
			kind: "architecture",
			scope: "workspace",
			workspacePath: ws,
			title: "Markdown is source of truth",
			body: "Deleting index.sqlite must not lose stored memories.",
		});
		first.dispose();

		// Delete index.sqlite and verify auto-rebuild
		await rm(dbPath, { force: true });
		const second = new MemoryStore(agentDir);
		try {
			const recalled = second.recall("source of truth", { workspacePath: ws });
			expect(recalled.map((entry) => entry.id)).toContain(saved.id);
		} finally {
			second.dispose();
		}

		// Corrupt index.sqlite with garbage bytes and verify recovery
		await writeFile(dbPath, "not a sqlite database at all!!!", "utf8");
		const third = new MemoryStore(agentDir);
		try {
			const recovered = third.get(saved.id);
			expect(recovered?.title).toBe("Markdown is source of truth");
		} finally {
			third.dispose();
		}
	});

	it("isolates workspace memories while sharing global memories", async () => {
		const agentDir = await makeTempDir("hcode-mem-agent-");
		const wsA = await makeTempDir("hcode-mem-wsa-");
		const wsB = await makeTempDir("hcode-mem-wsb-");
		const store = new MemoryStore(agentDir);
		try {
			const globalMem = store.retain({
				kind: "preference",
				scope: "global",
				title: "Global rule",
				body: "Shared across all repos.",
			});
			const memA = store.retain({
				kind: "architecture",
				scope: "workspace",
				workspacePath: wsA,
				title: "Workspace A secret",
				body: "Only visible in repo A.",
			});
			const memB = store.retain({
				kind: "architecture",
				scope: "workspace",
				workspacePath: wsB,
				title: "Workspace B secret",
				body: "Only visible in repo B.",
			});

			const forA = store.recall("", { workspacePath: wsA, limit: 10 }).map((m) => m.id);
			expect(forA).toContain(globalMem.id);
			expect(forA).toContain(memA.id);
			expect(forA).not.toContain(memB.id);

			const forB = store.recall("", { workspacePath: wsB, limit: 10 }).map((m) => m.id);
			expect(forB).toContain(globalMem.id);
			expect(forB).toContain(memB.id);
			expect(forB).not.toContain(memA.id);

			const forNone = store.recall("", { limit: 10 }).map((m) => m.id);
			expect(forNone).toEqual([globalMem.id]);
		} finally {
			store.dispose();
		}
	});

	it("updates and forgets memories across Markdown and index", async () => {
		const agentDir = await makeTempDir("hcode-mem-agent-");
		const store = new MemoryStore(agentDir);
		try {
			const created = store.retain({
				kind: "workflow",
				scope: "global",
				title: "Initial title",
				body: "Initial body",
				paths: ["a.ts"],
			});
			const filePath = join(agentDir, "memory", "global", `${created.id}.md`);

			const updated = store.update(created.id, {
				title: "Updated title",
				body: "Updated body text",
				paths: ["b.ts"],
			});
			expect(updated?.title).toBe("Updated title");
			expect(updated?.paths).toEqual(["b.ts"]);
			expect(store.recall("Updated body").map((m) => m.id)).toEqual([created.id]);

			expect(store.forget(created.id)).toBe(true);
			expect(existsSync(filePath)).toBe(false);
			expect(store.get(created.id)).toBeUndefined();
			expect(store.forget(created.id)).toBe(false);
		} finally {
			store.dispose();
		}
	});

	it("caps formatted recalled memory context at 6,000 characters and emits empty string for 0 items", () => {
		expect(formatRecalledMemory([])).toBe("");

		const largeEntries: MemoryEntry[] = Array.from({ length: 10 }, (_, index) => ({
			id: `mem-${index}`,
			kind: "architecture",
			scope: "global",
			title: `Memory ${index}`,
			body: "A".repeat(1_500),
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}));
		const formatted = formatRecalledMemory(largeEntries, MEMORY_RECALL_MAX_CHARS);
		expect(formatted.startsWith("<recalled_memory>\n")).toBe(true);
		expect(formatted.endsWith("\n</recalled_memory>")).toBe(true);
		expect(formatted.length).toBeLessThanOrEqual(MEMORY_RECALL_MAX_CHARS);
	});
});

describe("memoryPlugin() tools, context, HTTP API, and disposal", () => {
	it("exposes memory tools, auto-recall context toggle, and HTTP CRUD endpoints", async () => {
		const agentDir = await makeTempDir("hcode-mem-agent-");
		const ws = await makeTempDir("hcode-mem-ws-");
		const { runtime, baseUrl } = await startMemoryHarness(agentDir, ws);

		const session = { sessionId: "s-1", workspaceId: "w-1", cwd: ws };

		// Empty store yields zero context overhead
		expect(runtime.contextForSession(session)).toEqual([]);

		// Tool execution: retain, recall, forget
		const tools = runtime.toolsForSession(session) as ToolDefinition[];
		const retainTool = tools.find((t) => t.name === "memory_retain")!;
		const recallTool = tools.find((t) => t.name === "memory_recall")!;
		const forgetTool = tools.find((t) => t.name === "memory_forget")!;
		expect(retainTool).toBeDefined();
		expect(recallTool).toBeDefined();
		expect(forgetTool).toBeDefined();

		const retainResult = await retainTool.execute(
			"call-1",
			{
				title: "Use Vitest offline fixtures",
				body: "Never invoke real provider APIs in unit tests.",
				kind: "workflow",
				scope: "workspace",
				paths: ["packages/web-harness/test"],
			},
			undefined,
			undefined,
			{} as never,
		);
		const createdId = (retainResult.details as { memory: MemoryEntry }).memory.id;

		// Auto-recall context is populated
		const ctxSections = runtime.contextForSession(session);
		expect(ctxSections).toHaveLength(1);
		expect(ctxSections[0]).toContain("<recalled_memory>");
		expect(ctxSections[0]).toContain("Use Vitest offline fixtures");

		// Disable autoRecall via config store
		const configStore = runtime.services.require(CORE_SERVICES.configStore);
		await configStore.set(MEMORY_ID, { autoRecall: false });
		expect(runtime.contextForSession(session)).toEqual([]);

		// Re-enable autoRecall
		await configStore.patch(MEMORY_ID, { autoRecall: true });
		expect(runtime.contextForSession(session)).toHaveLength(1);

		// Recall via tool
		const recallResult = await recallTool.execute(
			"call-2",
			{ query: "Vitest offline", limit: 5 },
			undefined,
			undefined,
			{} as never,
		);
		expect((recallResult.details as { memories: MemoryEntry[] }).memories.map((m) => m.id)).toContain(createdId);

		// HTTP GET /api/memories
		const listRes = await fetch(`${baseUrl}/api/memories?q=Vitest&workspacePath=${encodeURIComponent(ws)}`);
		expect(listRes.status).toBe(200);
		const listJson = (await listRes.json()) as { memories: MemoryEntry[] };
		expect(listJson.memories.map((m) => m.id)).toContain(createdId);

		// HTTP POST /api/memories
		const createRes = await fetch(`${baseUrl}/api/memories`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				kind: "preference",
				scope: "global",
				title: "HTTP created memory",
				body: "Created via REST API.",
			}),
		});
		expect(createRes.status).toBe(201);
		const httpMemory = ((await createRes.json()) as { memory: MemoryEntry }).memory;

		// HTTP PATCH /api/memories/:id
		const patchRes = await fetch(`${baseUrl}/api/memories/${encodeURIComponent(httpMemory.id)}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "HTTP updated memory" }),
		});
		expect(patchRes.status).toBe(200);
		expect(((await patchRes.json()) as { memory: MemoryEntry }).memory.title).toBe("HTTP updated memory");

		// HTTP DELETE /api/memories/:id
		const deleteRes = await fetch(`${baseUrl}/api/memories/${encodeURIComponent(httpMemory.id)}`, {
			method: "DELETE",
		});
		expect(deleteRes.status).toBe(200);

		const deleteMissingRes = await fetch(`${baseUrl}/api/memories/${encodeURIComponent(httpMemory.id)}`, {
			method: "DELETE",
		});
		expect(deleteMissingRes.status).toBe(404);

		// Invalid id returns 400
		const badIdRes = await fetch(`${baseUrl}/api/memories/INVALID!ID`, { method: "DELETE" });
		expect(badIdRes.status).toBe(400);

		// Forget first memory via tool
		const forgetResult = await forgetTool.execute("call-3", { id: createdId }, undefined, undefined, {} as never);
		expect((forgetResult.details as { deleted: boolean }).deleted).toBe(true);

		// Disabling plugin live disposes EffectScope and unregisters API routes
		await runtime.togglePlugin(MEMORY_ID, false);
		const afterDisable = await fetch(`${baseUrl}/api/memories`);
		expect(afterDisable.status).toBe(404);
	});
});
