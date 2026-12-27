import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { zstdCompressSync } from "node:zlib";
import { fauxAssistantMessage } from "@hasilan-code/pi-ai/compat";
import type { AgentSessionEvent, SessionManager } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpHost } from "../src/server/http-host.ts";
import { changeArchivedSessionForRegistry } from "../src/server/plugins/session-history.ts";
import { importSessionForRegistry } from "../src/server/session-import/registry-ops.ts";
import { handleSessionImport } from "../src/server/session-import/routes.ts";
import { readSessionDatabase, SessionImportService, sessionImportPaths } from "../src/server/session-import/service.ts";
import { type ExecutionAdapter, SessionRegistry } from "../src/server/session-registry.ts";
import { readStorageUsage } from "../src/server/storage-usage.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import type {
	SessionDiscovery,
	SessionImportPreview,
	SessionImportResult,
	SessionImportSource,
} from "../src/shared/session-import.ts";

const executeFile = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
	const home = await mkdtemp(join(tmpdir(), "hasilan-import-"));
	roots.push(home);
	const cwd = join(home, "workspace");
	await mkdir(cwd);
	const service = new SessionImportService({ home, env: {} });
	return { home, cwd, service };
}
async function jsonl(path: string, rows: unknown[], compressed = false) {
	await mkdir(dirname(path), { recursive: true });
	const bytes = Buffer.from(`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
	await writeFile(
		path,
		compressed ? Buffer.concat(rows.map((row) => zstdCompressSync(Buffer.from(`${JSON.stringify(row)}\n`)))) : bytes,
	);
}
async function sources(home: string, cwd: string): Promise<Record<SessionImportSource, string>> {
	const paths = {
		codex: join(home, ".codex/sessions/2026/10/22/rollout-codex-example.jsonl.zst"),
		antigravity: join(home, ".gemini/antigravity-cli/conversation_summaries.db"),
		"claude-code": join(home, ".claude/projects/project/claude-example.jsonl"),
		"grok-build": join(home, ".grok/sessions/project/grok-example/summary.json"),
		opencode: join(home, ".local/share/opencode/opencode.db"),
		"oh-my-pi": join(home, ".omp/agent/sessions/project/omp-example.jsonl"),
		"deepseek-harness": join(home, ".dsh/sessions/project/deepseek-example/session.v4.jsonl.zstd"),
	};
	await jsonl(
		paths.codex,
		[
			{ type: "session_meta", payload: { id: "codex-example", cwd } },
			{
				type: "response_item",
				payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex user" }] },
			},
			{
				type: "response_item",
				payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Codex answer" }] },
			},
		],
		true,
	);
	await jsonl(paths["claude-code"], [
		{
			type: "user",
			uuid: "u",
			parentUuid: null,
			sessionId: "claude-example",
			cwd,
			message: { content: "Claude user" },
		},
		{
			type: "assistant",
			uuid: "a",
			parentUuid: "u",
			sessionId: "claude-example",
			message: { content: [{ type: "text", text: "Claude answer" }] },
		},
	]);
	await mkdir(dirname(paths["grok-build"]), { recursive: true });
	await writeFile(
		paths["grok-build"],
		JSON.stringify({ info: { id: "grok-example", cwd }, generated_title: "Grok example", chat_format_version: 1 }),
	);
	await jsonl(join(dirname(paths["grok-build"]), "updates.jsonl"), [
		{
			method: "session/update",
			params: {
				sessionId: "grok-example",
				update: {
					sessionUpdate: "user_message_chunk",
					content: { type: "text", text: "Grok user" },
					_meta: { promptIndex: 0 },
				},
			},
		},
		{
			method: "session/update",
			params: {
				sessionId: "grok-example",
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Grok answer" } },
			},
		},
	]);
	await mkdir(dirname(paths.opencode), { recursive: true });
	await executeFile(process.execPath, [
		"--disable-warning=ExperimentalWarning",
		fileURLToPath(new URL("./session-import-sqlite-fixture.ts", import.meta.url)),
		paths.opencode,
		"modern",
		cwd,
	]);
	await jsonl(paths["oh-my-pi"], [
		{ type: "title", title: "OMP example", v: 1 },
		{ type: "session", id: "omp-example", version: 3, cwd },
		{ type: "message", id: "u", parentId: null, message: { role: "user", content: "OMP user" } },
		{
			type: "message",
			id: "a",
			parentId: "u",
			message: { role: "assistant", content: [{ type: "text", text: "OMP answer" }] },
		},
	]);
	await jsonl(
		paths["deepseek-harness"],
		[
			{ type: "session", id: "deepseek-example", version: 4, cwd },
			{
				type: "user/message",
				seq: 0,
				surfaceOp: "append",
				data: { role: "user", content: [{ type: "text", text: "DeepSeek user" }] },
			},
			{
				type: "assistant/message",
				seq: 1,
				surfaceOp: "append",
				data: { message: { role: "assistant", content: [{ type: "text", text: "DeepSeek answer" }] } },
			},
		],
		true,
	);
	await mkdir(join(dirname(paths.antigravity), "conversations"), { recursive: true });
	const encodeVarint = (n: number): Buffer => {
		const out: number[] = [];
		let v = n;
		while (v >= 0x80) {
			out.push((v & 0x7f) | 0x80);
			v >>>= 7;
		}
		out.push(v);
		return Buffer.from(out);
	};
	const encodeLenField = (field: number, data: Buffer | string): Buffer => {
		const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
		return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf]);
	};
	const agySummaryDb = new DatabaseSync(paths.antigravity);
	try {
		agySummaryDb.exec(
			"CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, preview text, step_count integer, last_modified_time text, workspace_uris text, nesting_depth integer DEFAULT 0);",
		);
		agySummaryDb
			.prepare(
				"INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, nesting_depth) VALUES (?, ?, ?, ?, ?, ?, 0)",
			)
			.run(
				"antigravity-example",
				"Antigravity example",
				"Antigravity user",
				2,
				"2026-12-13T03:00:00Z",
				JSON.stringify([pathToFileURL(cwd).href]),
			);
	} finally {
		agySummaryDb.close();
	}
	const agyConvDb = new DatabaseSync(join(dirname(paths.antigravity), "conversations", "antigravity-example.db"));
	try {
		agyConvDb.exec(
			"CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, metadata blob, step_payload blob);",
		);
		const userPayload = encodeLenField(19, encodeLenField(2, "Antigravity user"));
		const toolCallBuf = Buffer.concat([
			encodeLenField(1, "call_1"),
			encodeLenField(2, "read_file"),
			encodeLenField(3, JSON.stringify({ Path: "README.md" })),
		]);
		const plannerPayload = encodeLenField(
			20,
			Buffer.concat([
				encodeLenField(3, "Checking repository"),
				encodeLenField(7, toolCallBuf),
				encodeLenField(8, "Antigravity answer"),
			]),
		);
		const insertStep = agyConvDb.prepare(
			"INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, 3, NULL, ?)",
		);
		insertStep.run(0, 14, userPayload);
		insertStep.run(1, 15, plannerPayload);
	} finally {
		agyConvDb.close();
	}
	return paths;
}

describe("session import discovery and persistence", () => {
	it("imports JSONL without combining the entire source into one buffer", async () => {
		const { home, cwd, service } = await fixture();
		const path = join(home, ".codex/sessions/rollout-stream-limit.jsonl");
		await jsonl(path, [
			{ type: "session_meta", payload: { id: "stream-limit", cwd } },
			...Array.from({ length: 5 }, (_, index) => ({ type: "source-metadata", index, padding: "x".repeat(300_000) })),
			{ type: "response_item", payload: { type: "message", role: "user", content: "complete history" } },
		]);
		const candidate = (await service.discover({ source: "codex" })).candidates[0];
		const concat = Buffer.concat;
		const limited = vi.spyOn(Buffer, "concat").mockImplementation((list, totalLength) => {
			if ((totalLength ?? list.reduce((sum, item) => sum + item.byteLength, 0)) > 1_000_000)
				throw new Error("Cannot create a string longer than 0x1fffffe8 characters");
			return concat(list, totalLength);
		});
		try {
			const preview = await service.preview(candidate.candidateId);
			expect(preview.messages[0].text).toBe("complete history");
			expect((await service.read(candidate.candidateId, preview.revision)).data.records).toHaveLength(7);
		} finally {
			limited.mockRestore();
		}
	});
	it("streams plain JSONL across chunks and preserves a partially written final line warning", async () => {
		const { home, cwd, service } = await fixture();
		const path = join(home, ".codex/sessions/rollout-streamed.jsonl");
		await mkdir(dirname(path), { recursive: true });
		const rows = [
			{ type: "session_meta", payload: { id: "streamed", cwd } },
			{ type: "response_item", payload: { type: "message", role: "user", content: `${"a".repeat(65530)}あ` } },
		];
		await writeFile(path, `\uFEFF${rows.map((row) => JSON.stringify(row)).join("\r\n")}\r\n{"type":`);
		const candidate = (await service.discover({ source: "codex" })).candidates[0];
		const preview = await service.preview(candidate.candidateId);
		const { data } = await service.read(candidate.candidateId, preview.revision);
		expect(data.messages[0].text).toBe(rows[1].payload.content);
		expect(data.warnings.join(" ")).toContain("書き込み途中の最終行");
		await writeFile(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n{broken}\n`);
		await expect(service.read(candidate.candidateId)).rejects.toThrow("3 行目");
	});
	it("lists user conversations without Codex's internal subagent sessions", async () => {
		const { home, cwd, service } = await fixture();
		for (const [id, source] of [
			["parent", "cli"],
			["child", { subagent: { thread_spawn: { parent_thread_id: "parent", agent_path: "/root/research" } } }],
		] as const) {
			await jsonl(join(home, `.codex/sessions/rollout-${id}.jsonl`), [
				{ type: "session_meta", payload: { id, cwd, source } },
				{ type: "response_item", payload: { type: "message", role: "user", content: `${id} request` } },
			]);
		}
		expect(
			(await service.discover({ source: "codex" }, cwd)).candidates.map((entry) => entry.sourceSessionId),
		).toEqual(["parent"]);
	});
	it("shows the saved Codex thread name and keeps injected setup out of user messages", async () => {
		const { home, cwd, service } = await fixture();
		await jsonl(join(home, ".codex/sessions/rollout-named-thread.jsonl"), [
			{ type: "session_meta", payload: { id: "named-thread", cwd } },
			{
				type: "response_item",
				payload: {
					type: "message",
					role: "user",
					content: "# AGENTS.md instructions for project\n<INSTRUCTIONS>Project rules</INSTRUCTIONS>",
				},
			},
			{
				type: "response_item",
				payload: {
					type: "message",
					role: "user",
					content: "<environment_context><cwd>project</cwd></environment_context>",
				},
			},
			{ type: "response_item", payload: { type: "message", role: "user", content: "Understand this project" } },
		]);
		await jsonl(join(home, ".codex/session_index.jsonl"), [
			{ id: "named-thread", thread_name: "Old name", updated_at: "2026-10-21T00:00:00Z" },
			{ id: "named-thread", thread_name: "Project architecture", updated_at: "2026-10-22T00:00:00Z" },
		]);
		const discovery = await service.discover({ source: "codex" });
		expect(discovery.candidates[0].title).toBe("Project architecture");
		const preview = await service.preview(discovery.candidates[0].candidateId);
		expect(preview.title).toBe("Project architecture");
		expect(preview.messageCount).toBe(3);
		expect(preview.messages.filter((message) => message.role === "user").map((message) => message.text)).toEqual([
			"Understand this project",
		]);
		const registry = new SessionRegistry({ agentDir: join(home, "target"), workspaceFiles: new WorkspaceFiles() });
		await registry.initialize();
		const workspace = await registry.addWorkspace(cwd);
		const { data, revision } = await service.read(preview.candidateId);
		const imported = await importSessionForRegistry(registry, workspace.id, data, revision);
		expect(registry.get(imported.sessionId).messages.map((message) => message.importedContext ?? false)).toEqual([
			true,
			true,
			false,
		]);
		await registry.close();
	});
	it("uses Codex database names when there is no JSONL title index without changing the database", async () => {
		const { home, cwd, service } = await fixture();
		await sources(home, cwd);
		const path = join(home, ".codex/state_5.sqlite");
		await executeFile(process.execPath, [
			"--disable-warning=ExperimentalWarning",
			fileURLToPath(new URL("./session-import-sqlite-fixture.ts", import.meta.url)),
			path,
			"codex",
			cwd,
		]);
		const before = await readFile(path);
		const discovery = await service.discover({ source: "codex" }, cwd);
		expect(discovery.candidates[0].title).toBe("Renamed Codex session");
		expect((await service.preview(discovery.candidates[0].candidateId)).title).toBe("Renamed Codex session");
		expect(await readFile(path)).toEqual(before);
	});
	it("refuses to put another workspace's session into the current workspace for every harness", async () => {
		const { home, cwd, service } = await fixture();
		const paths = await sources(home, cwd);
		const other = join(home, "other-project");
		await mkdir(other);
		const registry = new SessionRegistry({ agentDir: join(home, "target"), workspaceFiles: new WorkspaceFiles() });
		await registry.initialize();
		const workspace = await registry.addWorkspace(other);
		const original = await registry.addWorkspace(cwd);
		const host = createHttpHost({
			port: 0,
			handleApi: (request, response, url) =>
				handleSessionImport(request, response, url, service, registry, async () => {}),
		});
		const launch = await host.listen();
		try {
			const login = await fetch(launch.launchUrl, { redirect: "manual" });
			const cookie = login.headers.get("set-cookie")!.split(";")[0];
			for (const source of Object.keys(paths)) {
				const discovery = await service.discover({ source: source as SessionImportSource });
				const preview = await service.preview(discovery.candidates[0].candidateId);
				const originalScope = await service.discover({ source: source as SessionImportSource }, original.path);
				expect(originalScope.candidates, source).toHaveLength(1);
				const scoped = await fetch(`${launch.origin}/api/session-imports/discover`, {
					method: "POST",
					headers: { Cookie: cookie, Origin: launch.origin, "Content-Type": "application/json" },
					body: JSON.stringify({ source, workspaceId: workspace.id }),
				});
				expect(scoped.status, source).toBe(200);
				expect(((await scoped.json()) as SessionDiscovery).candidates, source).toEqual([]);
				const foreignPreview = await fetch(`${launch.origin}/api/session-imports/preview`, {
					method: "POST",
					headers: { Cookie: cookie, Origin: launch.origin, "Content-Type": "application/json" },
					body: JSON.stringify({ candidateId: preview.candidateId, workspaceId: workspace.id }),
				});
				expect(foreignPreview.status, source).toBe(409);
				const response = await fetch(`${launch.origin}/api/session-imports`, {
					method: "POST",
					headers: { Cookie: cookie, Origin: launch.origin, "Content-Type": "application/json" },
					body: JSON.stringify({
						candidateId: preview.candidateId,
						revision: preview.revision,
						workspaceId: workspace.id,
					}),
				});
				expect(response.status, source).toBe(409);
				const { data, revision } = await service.read(preview.candidateId);
				await expect(importSessionForRegistry(registry, workspace.id, data, revision), source).rejects.toThrow(
					"現在のワークスペース",
				);
				expect(registry.list()).toEqual([]);
			}
		} finally {
			await host.close();
			await registry.close();
		}
	});
	it("discovers and previews all six local formats including SQLite and compressed JSONL without modifying source bytes", async () => {
		const { home, cwd, service } = await fixture();
		const paths = await sources(home, cwd);
		for (const [source, path] of Object.entries(paths)) {
			const before = await readFile(path);
			const discovery = await service.discover({ source: source as SessionImportSource });
			expect(discovery.warnings, source).toEqual([]);
			expect(discovery.candidates, source).toHaveLength(1);
			const preview = await service.preview(discovery.candidates[0].candidateId);
			expect(preview.messageCount, source).toBe(2);
			expect(preview.cwd, source).toBe(cwd);
			expect(
				preview.messages.map((message) => message.role),
				source,
			).toEqual(["user", "assistant"]);
			expect(await readFile(path), source).toEqual(before);
		}
	});
	it("reads both legacy and modern OpenCode schemas through a read-only snapshot", async () => {
		const { home, cwd } = await fixture();
		for (const mode of ["legacy", "modern"]) {
			const path = join(home, `${mode}.db`);
			await executeFile(process.execPath, [
				"--disable-warning=ExperimentalWarning",
				fileURLToPath(new URL("./session-import-sqlite-fixture.ts", import.meta.url)),
				path,
				mode,
				cwd,
			]);
			const bytes = await readFile(path);
			const index = await readSessionDatabase(path, "opencode");
			expect(index).toHaveLength(1);
			const snapshot = await readSessionDatabase(path, "opencode", "oc-synthetic");
			expect(JSON.stringify(snapshot)).toContain("SQLite user");
			expect(JSON.stringify(snapshot)).toContain("SQLite answer");
			expect(await readFile(path)).toEqual(bytes);
			const customPath = join(home, `${mode}-custom-session-store`);
			await rename(path, customPath);
			const custom = new SessionImportService({ home, env: { OPENCODE_DB: customPath } });
			const discovered = await custom.discover({ source: "opencode" });
			expect(discovered.candidates).toHaveLength(1);
			expect((await custom.preview(discovered.candidates[0].candidateId)).messageCount).toBe(2);
		}
	});
	it("uses environment overrides without guessing project slugs or treating OpenCode config as its data root", async () => {
		const { home } = await fixture();
		expect(sessionImportPaths("codex", home, { CODEX_HOME: join(home, "codex-custom") })).toEqual([
			join(home, "codex-custom/sessions"),
			join(home, "codex-custom/archived_sessions"),
		]);
		expect(sessionImportPaths("claude-code", home, { CLAUDE_CONFIG_DIR: join(home, "claude-custom") })).toEqual([
			join(home, "claude-custom/projects"),
		]);
		expect(sessionImportPaths("oh-my-pi", home, { OMP_PROFILE: "work" })).toEqual([
			join(home, ".omp/profiles/work/agent/sessions"),
		]);
		expect(
			sessionImportPaths("opencode", home, {
				XDG_DATA_HOME: join(home, "data"),
				OPENCODE_DB: "custom.db",
				OPENCODE_CONFIG_DIR: "ignored",
			}),
		).toEqual([join(home, "data/opencode/custom.db")]);
		expect(sessionImportPaths("opencode", home, { OPENCODE_DB: ":memory:" })).toEqual([]);
	});
	it("rejects a source changed after preview", async () => {
		const { home, cwd, service } = await fixture();
		const paths = await sources(home, cwd);
		const discovery = await service.discover({ source: "claude-code" });
		const preview = await service.preview(discovery.candidates[0].candidateId);
		await writeFile(
			paths["claude-code"],
			`${(await readFile(paths["claude-code"], "utf8")).trim()}\n${JSON.stringify({ type: "user", uuid: "new", parentUuid: "a", sessionId: "claude-example", cwd, message: { content: "new user" } })}\n`,
		);
		await expect(service.read(preview.candidateId, preview.revision)).rejects.toThrow("更新されました");
	});
	it("rejects a corrupt trailing Zstandard frame instead of importing only its valid header", async () => {
		const { home, cwd, service } = await fixture();
		const paths = await sources(home, cwd);
		const discovery = await service.discover({ source: "codex" });
		await writeFile(
			paths.codex,
			Buffer.concat([
				zstdCompressSync(
					Buffer.from(`${JSON.stringify({ type: "session_meta", payload: { id: "codex-example", cwd } })}\n`),
				),
				Buffer.from("invalid-zstd-frame"),
			]),
		);
		await expect(service.preview(discovery.candidates[0].candidateId)).rejects.toThrow();
	});
	it("selects DeepSeek's highest generation and never falls back from an unknown future version", async () => {
		const { home, cwd, service } = await fixture();
		const paths = await sources(home, cwd);
		await jsonl(join(dirname(paths["deepseek-harness"]), "session.v99.jsonl"), [
			{ type: "session", id: "deepseek-example", version: 99, cwd },
		]);
		const discovery = await service.discover({ source: "deepseek-harness" });
		expect(discovery.candidates).toHaveLength(1);
		await expect(service.preview(discovery.candidates[0].candidateId)).rejects.toThrow("99");
	});
	it("prefers a plain Codex sibling and includes inherited parent rollouts before child messages", async () => {
		const { home, cwd, service } = await fixture();
		const root = join(home, ".codex/sessions");
		const parent = join(root, "rollout-parent-id.jsonl");
		await jsonl(parent, [
			{ type: "session_meta", ordinal: 0, payload: { id: "parent-id", cwd } },
			{ type: "response_item", ordinal: 1, payload: { type: "message", role: "user", content: "inherited" } },
		]);
		await jsonl(
			`${parent}.zst`,
			[
				{ type: "session_meta", payload: { id: "parent-id", cwd } },
				{ type: "response_item", payload: { type: "message", role: "user", content: "stale compressed sibling" } },
			],
			true,
		);
		await jsonl(join(root, "rollout-child-id.jsonl"), [
			{
				type: "session_meta",
				ordinal: 0,
				payload: { id: "child-id", cwd, history_base: { thread_id: "parent-id", end_ordinal_exclusive: 2 } },
			},
			{
				type: "response_item",
				ordinal: 2,
				payload: { type: "message", role: "assistant", content: "child answer" },
			},
		]);
		const discovery = await service.discover({ source: "codex" });
		expect(discovery.candidates).toHaveLength(2);
		const preview = await service.preview(
			discovery.candidates.find((candidate) => candidate.sourceSessionId === "child-id")!.candidateId,
		);
		expect(preview.messages.map((message) => message.text)).toEqual(["inherited", "child answer"]);
	});
	it("supports manually selected large OpenCode exports and rejects opaque IDs and relative paths", async () => {
		const { home, cwd, service } = await fixture();
		const path = join(home, "export.json");
		await writeFile(
			path,
			JSON.stringify({
				info: { id: "export", directory: cwd },
				messages: [{ type: "user", text: "x".repeat(300000) }],
			}),
		);
		const discovery = await service.discover({ source: "opencode", path });
		expect(discovery.candidates).toHaveLength(1);
		expect((await service.preview(discovery.candidates[0].candidateId)).messages[0].text).toHaveLength(4000);
		await expect(service.preview("arbitrary-path")).rejects.toThrow("有効期限");
		await expect(service.discover({ source: "codex", path: "relative" })).rejects.toThrow("絶対パス");
	});
	it("does not follow directory symlinks while discovering histories", async () => {
		const { home, cwd, service } = await fixture();
		const outside = join(home, "outside");
		await mkdir(outside);
		await jsonl(join(outside, "secret.jsonl"), [{ type: "session_meta", payload: { id: "outside", cwd } }]);
		const base = join(home, ".codex/sessions");
		await mkdir(base, { recursive: true });
		await symlink(outside, join(base, "external"), process.platform === "win32" ? "junction" : "dir");
		expect((await service.discover({ source: "codex" })).candidates).toEqual([]);
	});
	it("persists imported roles, title and provenance, survives restart, deduplicates retries, and continues only on explicit prompt", async () => {
		const { home, cwd, service } = await fixture();
		await sources(home, cwd);
		const discovery = await service.discover({ source: "codex" });
		const preview = await service.preview(discovery.candidates[0].candidateId);
		const { data, revision } = await service.read(preview.candidateId, preview.revision);
		const agentDir = join(home, "target");
		const files = new WorkspaceFiles();
		let loaded = 0;
		const registry = new SessionRegistry({
			agentDir,
			workspaceFiles: files,
			adapterFactory: async (_descriptor, manager) => {
				loaded++;
				return continuationAdapter(manager);
			},
		});
		await registry.initialize();
		const workspace = await registry.addWorkspace(cwd);
		const imported = await importSessionForRegistry(registry, workspace.id, data, revision, {
			provider: "fixture",
			id: "model",
		});
		expect(loaded).toBe(0);
		expect(registry.get(imported.sessionId).messages.map((message) => message.role)).toEqual(["user", "assistant"]);
		expect(registry.get(imported.sessionId).usage).toEqual([]);
		expect(
			(
				await Promise.all([
					importSessionForRegistry(registry, workspace.id, data, revision),
					importSessionForRegistry(registry, workspace.id, data, revision),
				])
			).map((entry) => entry.sessionId),
		).toEqual([imported.sessionId, imported.sessionId]);
		expect(registry.list()).toHaveLength(1);
		await registry.close();
		const restored = new SessionRegistry({
			agentDir,
			workspaceFiles: new WorkspaceFiles(),
			adapterFactory: async (_descriptor, manager) => {
				loaded++;
				return continuationAdapter(manager);
			},
		});
		await restored.initialize();
		expect(restored.get(imported.sessionId).title).toBe("Codex user");
		expect(restored.get(imported.sessionId).importedFrom?.source).toBe("codex");
		expect(loaded).toBe(0);
		expect(restored.get(imported.sessionId).messages.at(-1)?.content).toEqual([
			{ type: "text", text: "Codex answer" },
		]);
		const result = await restored.execute(
			imported.sessionId,
			"explicit-run",
			"Continue",
			new AbortController().signal,
		);
		expect(result.result).toBe("Continued from imported history");
		expect(loaded).toBe(1);
		await restored.close();
		expect(
			(await readdir(join(agentDir, "web-harness/sessions"))).filter((name) => name.endsWith(".jsonl")),
		).toHaveLength(1);
	});
	it("exposes authenticated discover, preview and import routes with schema and revision enforcement", async () => {
		const { home, cwd, service } = await fixture();
		await sources(home, cwd);
		const registry = new SessionRegistry({ agentDir: join(home, "target"), workspaceFiles: new WorkspaceFiles() });
		await registry.initialize();
		const workspace = await registry.addWorkspace(cwd);
		let ensured = 0;
		const host = createHttpHost({
			port: 0,
			handleApi: (request, response, url) =>
				handleSessionImport(request, response, url, service, registry, async () => {
					ensured++;
				}),
		});
		const launch = await host.listen();
		try {
			expect((await fetch(`${launch.origin}/api/session-imports/sources`)).status).toBe(401);
			const login = await fetch(launch.launchUrl, { redirect: "manual" });
			const cookie = login.headers.get("set-cookie")!.split(";")[0];
			const post = (path: string, body: unknown) =>
				fetch(`${launch.origin}${path}`, {
					method: "POST",
					headers: { Cookie: cookie, Origin: launch.origin, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
			expect((await post("/api/session-imports/discover", { source: "unknown" })).status).toBe(400);
			const discovery = (await (
				await post("/api/session-imports/discover", { source: "oh-my-pi", workspaceId: workspace.id })
			).json()) as SessionDiscovery;
			const preview = (await (
				await post("/api/session-imports/preview", {
					candidateId: discovery.candidates[0].candidateId,
					workspaceId: workspace.id,
				})
			).json()) as SessionImportPreview;
			expect(
				(
					await post("/api/session-imports", {
						candidateId: preview.candidateId,
						revision: "stale",
						workspaceId: workspace.id,
					})
				).status,
			).toBe(409);
			const response = await post("/api/session-imports", {
				candidateId: preview.candidateId,
				revision: preview.revision,
				workspaceId: workspace.id,
			});
			expect(response.status).toBe(201);
			expect(ensured).toBe(1);
			expect(registry.list()).toHaveLength(1);
			expect(registry.list()[0].currentRun).toBeUndefined();
		} finally {
			await host.close();
			await registry.close();
		}
	});
	it("removes a newly written import when state persistence fails and permits a clean retry", async () => {
		const { home, cwd, service } = await fixture();
		await sources(home, cwd);
		const discovery = await service.discover({ source: "oh-my-pi" });
		const { data, revision } = await service.read(discovery.candidates[0].candidateId);
		const agentDir = join(home, "target");
		const registry = new SessionRegistry({ agentDir, workspaceFiles: new WorkspaceFiles() });
		await registry.initialize();
		const workspace = await registry.addWorkspace(cwd);
		const statePath = join(agentDir, "web-harness/state.json");
		const backup = `${statePath}.fixture-backup`;
		await rename(statePath, backup);
		await mkdir(statePath);
		try {
			await expect(importSessionForRegistry(registry, workspace.id, data, revision)).rejects.toThrow();
			expect(registry.list()).toEqual([]);
			expect(await readdir(join(agentDir, "web-harness/sessions"))).toEqual([]);
		} finally {
			await rm(statePath, { recursive: true });
			await rename(backup, statePath);
		}
		await importSessionForRegistry(registry, workspace.id, data, revision);
		expect(registry.list()).toHaveLength(1);
		await registry.close();
	});
	it("supports source=all discovery, sourceCounts, roots, and rejects custom path with source=all", async () => {
		const { home, cwd, service } = await fixture();
		await sources(home, cwd);
		const all = await service.discover({ source: "all" }, cwd);
		expect(all.candidates).toHaveLength(7);
		expect(all.roots?.length).toBeGreaterThanOrEqual(7);
		for (const source of Object.keys(all.sourceCounts ?? {})) {
			expect(all.sourceCounts?.[source as SessionImportSource]).toBe(1);
		}
		await expect(service.discover({ source: "all", path: cwd }, cwd)).rejects.toThrow("保存先パス");
	});
	it("reports workspaceMatch, allows explicit mismatch/missing override, annotates existingImport, deduplicates with 200, and supports forceReimport", async () => {
		const { home, cwd, service } = await fixture();
		await sources(home, cwd);
		const other = join(home, "other-ws");
		await mkdir(other);
		const missingPath = join(home, "deleted-ws");
		await jsonl(join(home, ".omp/agent/sessions/project/omp-missing.jsonl"), [
			{ type: "session", id: "omp-missing", version: 3, cwd: missingPath },
			{ type: "message", id: "u", parentId: null, message: { role: "user", content: "missing ws user" } },
			{ type: "message", id: "a", parentId: "u", message: { role: "assistant", content: "missing ws reply" } },
		]);
		const registry = new SessionRegistry({ agentDir: join(home, "target"), workspaceFiles: new WorkspaceFiles() });
		await registry.initialize();
		const workspace = await registry.addWorkspace(other);
		const host = createHttpHost({
			port: 0,
			handleApi: (request, response, url) =>
				handleSessionImport(request, response, url, service, registry, async () => {}),
		});
		const launch = await host.listen();
		try {
			const login = await fetch(launch.launchUrl, { redirect: "manual" });
			const cookie = login.headers.get("set-cookie")!.split(";")[0];
			const post = (path: string, body: unknown) =>
				fetch(`${launch.origin}${path}`, {
					method: "POST",
					headers: { Cookie: cookie, Origin: launch.origin, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
			const discovery = (await (
				await post("/api/session-imports/discover", {
					source: "oh-my-pi",
					workspaceId: workspace.id,
					includeAllWorkspaces: true,
				})
			).json()) as SessionDiscovery;
			const mismatchCandidate = discovery.candidates.find((c) => c.sourceSessionId === "omp-example")!;
			const missingCandidate = discovery.candidates.find((c) => c.sourceSessionId === "omp-missing")!;
			expect(mismatchCandidate.workspaceMatch).toBe("mismatch");
			expect(missingCandidate.workspaceMatch).toBe("missing");

			// Without override -> 409
			expect(
				(
					await post("/api/session-imports/preview", {
						candidateId: missingCandidate.candidateId,
						workspaceId: workspace.id,
					})
				).status,
			).toBe(409);

			// With override -> 200 and summary populated
			const previewRes = await post("/api/session-imports/preview", {
				candidateId: missingCandidate.candidateId,
				workspaceId: workspace.id,
				allowWorkspaceMismatch: true,
			});
			expect(previewRes.status).toBe(200);
			const preview = (await previewRes.json()) as SessionImportPreview;
			expect(preview.workspaceMatch).toBe("missing");
			expect(preview.summary).toMatchObject({
				activeMessageCount: 2,
				archivedMessageCount: 2,
				userMessageCount: 1,
				assistantMessageCount: 1,
				previewTruncated: false,
			});

			// First import -> 201 deduplicated: false
			const firstRes = await post("/api/session-imports", {
				candidateId: preview.candidateId,
				revision: preview.revision,
				workspaceId: workspace.id,
				allowWorkspaceMismatch: true,
			});
			expect(firstRes.status).toBe(201);
			const first = (await firstRes.json()) as SessionImportResult<{ sessionId: string }>;
			expect(first.deduplicated).toBe(false);

			// Discovery & preview now annotate existingImport
			const afterDiscover = (await (
				await post("/api/session-imports/discover", {
					source: "oh-my-pi",
					workspaceId: workspace.id,
					includeAllWorkspaces: true,
				})
			).json()) as SessionDiscovery;
			const existingOnDiscover = afterDiscover.candidates.find(
				(c) => c.sourceSessionId === "omp-missing",
			)?.existingImport;
			expect(existingOnDiscover).toMatchObject({
				sessionId: first.session.sessionId,
				workspaceId: workspace.id,
			});
			expect(existingOnDiscover?.sameRevision).toBeUndefined();
			const afterPreview = (await (
				await post("/api/session-imports/preview", {
					candidateId: preview.candidateId,
					workspaceId: workspace.id,
					allowWorkspaceMismatch: true,
				})
			).json()) as SessionImportPreview;
			expect(afterPreview.existingImport?.sameRevision).toBe(true);

			// Second import same revision -> 200 deduplicated: true
			const dedupRes = await post("/api/session-imports", {
				candidateId: preview.candidateId,
				revision: preview.revision,
				workspaceId: workspace.id,
				allowWorkspaceMismatch: true,
			});
			expect(dedupRes.status).toBe(200);
			const dedup = (await dedupRes.json()) as SessionImportResult<{ sessionId: string }>;
			expect(dedup.deduplicated).toBe(true);
			expect(dedup.session.sessionId).toBe(first.session.sessionId);

			// forceReimport -> 201 new session
			const forceRes = await post("/api/session-imports", {
				candidateId: preview.candidateId,
				revision: preview.revision,
				workspaceId: workspace.id,
				allowWorkspaceMismatch: true,
				forceReimport: true,
			});
			expect(forceRes.status).toBe(201);
			const forced = (await forceRes.json()) as SessionImportResult<{ sessionId: string }>;
			expect(forced.deduplicated).toBe(false);
			expect(forced.session.sessionId).not.toBe(first.session.sessionId);
			expect(registry.list()).toHaveLength(2);
		} finally {
			await host.close();
			await registry.close();
		}
	});
	it("streams past 64 KiB first line during discovery instead of dropping large-header sessions", async () => {
		const { home, cwd, service } = await fixture();
		await jsonl(join(home, ".codex/sessions/rollout-huge-first.jsonl"), [
			{ type: "padding", data: "x".repeat(80_000) },
			{ type: "session_meta", payload: { id: "huge-first", cwd } },
			{ type: "response_item", payload: { type: "message", role: "user", content: "found past 64k" } },
		]);
		const discovery = await service.discover({ source: "codex" }, cwd);
		expect(discovery.candidates.map((c) => c.sourceSessionId)).toEqual(["huge-first"]);
	});
	it("reports symlinked source roots as unreadable in roots and warnings", async () => {
		const { home, cwd, service } = await fixture();
		const target = join(home, "real-codex-sessions");
		await mkdir(target, { recursive: true });
		await mkdir(join(home, ".codex"), { recursive: true });
		await symlink(target, join(home, ".codex/sessions"), process.platform === "win32" ? "junction" : "dir");
		const discovery = await service.discover({ source: "codex" }, cwd);
		expect(
			discovery.roots?.some((root) => root.readable === false && root.error?.includes("シンボリックリンク")),
		).toBe(true);
		expect(discovery.warnings.join(" ")).toContain("シンボリックリンク");
	});
	it("skips corrupt JSON rows in OpenCode SQLite DB with warnings and rejects path-traversal Antigravity IDs", async () => {
		const { home, cwd } = await fixture();
		const dbPath = join(home, "opencode-corrupt.db");
		await executeFile(process.execPath, [
			"--disable-warning=ExperimentalWarning",
			fileURLToPath(new URL("./session-import-sqlite-fixture.ts", import.meta.url)),
			dbPath,
			"modern",
			cwd,
		]);
		const db = new DatabaseSync(dbPath);
		try {
			db.prepare("INSERT INTO session_message (id, session_id, seq, type, data) VALUES (?, ?, ?, ?, ?)").run(
				"bad-row",
				"oc-synthetic",
				99,
				"user",
				"{not valid json",
			);
		} finally {
			db.close();
		}
		const snapshot = (await readSessionDatabase(dbPath, "opencode", "oc-synthetic")) as {
			messages: unknown[];
			warnings?: string[];
		};
		expect(snapshot.messages.length).toBe(2);
		expect(snapshot.warnings?.join(" ")).toContain("bad-row");

		const agyDbPath = (await sources(home, cwd)).antigravity;
		await expect(readSessionDatabase(agyDbPath, "antigravity", "../escape")).rejects.toThrow("セッションIDが不正");
	});
	it("deletes imported asset directories when permanently deleting an archived session and counts orphan asset dirs", async () => {
		const { home, cwd, service } = await fixture();
		const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5r8AAAAASUVORK5CYII=";
		await jsonl(join(home, ".claude/projects/p/img.jsonl"), [
			{
				type: "user",
				uuid: "u1",
				parentUuid: null,
				sessionId: "img-session",
				cwd,
				message: {
					content: [
						{ type: "text", text: "with image" },
						{ type: "image", source: { type: "base64", media_type: "image/png", data: image } },
					],
				},
			},
		]);
		const discovery = await service.discover({ source: "claude-code" }, cwd);
		const { data, revision } = await service.read(discovery.candidates[0].candidateId);
		const agentDir = join(home, "target");
		const registry = new SessionRegistry({ agentDir, workspaceFiles: new WorkspaceFiles() });
		await registry.initialize();
		const workspace = await registry.addWorkspace(cwd);
		const imported = await importSessionForRegistry(registry, workspace.id, data, revision);
		const assetDir = join(registry.sessionStorage!.importAssetsDirectory, imported.sessionId);
		expect((await readdir(assetDir)).length).toBe(1);

		const usageActive = await readStorageUsage(
			agentDir,
			new Set(registry.sessionPaths()),
			registry.sessionStorage,
			new Set(registry.state.sessions.map((s) => s.sessionId)),
		);
		expect(usageActive.orphans).toBe(0);

		await registry.deleteSession(imported.sessionId);
		const usageArchived = await readStorageUsage(
			agentDir,
			new Set(registry.sessionPaths()),
			registry.sessionStorage,
			new Set(registry.state.sessions.map((s) => s.sessionId)),
		);
		expect(usageArchived.orphans).toBeGreaterThanOrEqual(2);

		const archiveFile = imported.path!.split(/[/\\]/).pop()!;
		await changeArchivedSessionForRegistry(registry, archiveFile, "delete");
		await expect(readdir(assetDir)).rejects.toThrow();
		await registry.close();
	});
	it("counts data: URL attachments as available in preview summary", async () => {
		const { home, cwd, service } = await fixture();
		const dataUrl =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5r8AAAAASUVORK5CYII=";
		await jsonl(join(home, ".claude/projects/p/data-url.jsonl"), [
			{
				type: "user",
				uuid: "u1",
				parentUuid: null,
				sessionId: "data-url-session",
				cwd,
				message: {
					content: [
						{ type: "text", text: "inline url image" },
						{ type: "image_url", image_url: { url: dataUrl } },
					],
				},
			},
		]);
		const discovery = await service.discover({ source: "claude-code" }, cwd);
		const preview = await service.preview(discovery.candidates[0].candidateId);
		expect(preview.summary?.attachmentCount).toBe(1);
		expect(preview.summary?.unavailableAttachmentCount).toBe(0);
	});
	it("isolates unexpected per-source failures during source=all discovery", async () => {
		const { home, cwd } = await fixture();
		await sources(home, cwd);
		const faulty = new SessionImportService({ home, env: { OMP_PROFILE: "../invalid!" } });
		const result = await faulty.discover({ source: "all" }, cwd);
		expect(result.candidates.length).toBe(6);
		expect(result.sourceCounts?.["oh-my-pi"]).toBeUndefined();
		expect(result.warnings.some((warning) => warning.includes("oh-my-pi"))).toBe(true);
		expect(result.roots?.some((root) => root.source === "oh-my-pi" && !root.readable)).toBe(true);
	});
});

function continuationAdapter(manager: SessionManager): ExecutionAdapter {
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	return {
		subscribe: (callback) => {
			listener = callback;
			return () => {
				listener = undefined;
			};
		},
		prompt: async (text) => {
			expect(
				manager
					.buildSessionContext()
					.messages.filter((message) => message.role === "user" || message.role === "assistant"),
			).toHaveLength(2);
			manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
			const message = fauxAssistantMessage("Continued from imported history");
			manager.appendMessage(message);
			listener?.({ type: "message_end", message });
		},
		deliverInput: async () => {},
		injectContext: async () => false,
		resumeContext: async () => {},
		hasQueuedInput: () => false,
		mutateQueuedInput: () => false,
		abort: async () => {},
		waitForIdle: async () => {},
		clearQueue: () => {},
		getActiveToolNames: () => [],
		setModel: async () => {},
		dispose: () => {},
	};
}
