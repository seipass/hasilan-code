import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { record } from "./common.ts";

function isSafeSessionId(sessionId: string): boolean {
	if (!sessionId || sessionId === "." || sessionId === ".." || sessionId.includes("\0")) return false;
	if (sessionId.includes("/") || sessionId.includes("\\")) return false;
	return basename(sessionId) === sessionId;
}

function parseRowJson(value: unknown, label: string, warnings: string[]): Record<string, unknown> | undefined {
	if (typeof value !== "string") return undefined;
	try {
		return record(JSON.parse(value.replace(/^\uFEFF/, "")));
	} catch {
		warnings.push(`${label} の JSON が破損しているため読み飛ばしました。`);
		return undefined;
	}
}

/** Runs in a short-lived child process so database work never blocks the HTTP event loop. */
process.once("message", (raw: unknown) => {
	const request = record(raw);
	let db: DatabaseSync | undefined;
	let reply: { result: unknown } | { error: string };
	try {
		if (typeof request.path !== "string") throw new Error("Database path is required");
		db = new DatabaseSync(request.path, { readOnly: true, allowExtension: false, timeout: 3000 });
		db.exec("PRAGMA query_only = ON; BEGIN");
		const tables = new Set(
			db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
				.all()
				.map((row) => row.name),
		);
		let result: unknown;
		if (request.source === "antigravity") {
			if (!tables.has("conversation_summaries")) {
				throw new Error("Antigravity の会話一覧テーブルが見つかりません。");
			}
			if (request.op === "list") {
				result = db
					.prepare(
						"SELECT conversation_id, title, preview, workspace_uris, last_modified_time, step_count FROM conversation_summaries WHERE nesting_depth = 0 ORDER BY last_modified_time DESC LIMIT 20001",
					)
					.all();
			} else if (request.op === "read" && typeof request.sessionId === "string") {
				if (!isSafeSessionId(request.sessionId)) {
					throw new Error("Antigravity のセッションIDが不正です。");
				}
				const summary = db
					.prepare(
						"SELECT conversation_id, title, preview, workspace_uris, last_modified_time, step_count FROM conversation_summaries WHERE conversation_id = ?",
					)
					.get(request.sessionId);
				if (!summary) throw new Error("Antigravity のセッションが見つかりません。");
				const conversationsDir = resolve(dirname(request.path), "conversations");
				const convDbPath = resolve(conversationsDir, `${request.sessionId}.db`);
				if (dirname(convDbPath) !== conversationsDir) {
					throw new Error("Antigravity の会話データベースパスが不正です。");
				}
				let steps: Array<{
					idx: number;
					step_type: number;
					status: number;
					metadataBase64?: string;
					payloadBase64?: string;
				}> = [];
				let missingConversationDb = false;
				let skippedStepCount = 0;
				if (existsSync(convDbPath)) {
					let convDb: DatabaseSync | undefined;
					try {
						convDb = new DatabaseSync(convDbPath, { readOnly: true, allowExtension: false, timeout: 3000 });
						convDb.exec("PRAGMA query_only = ON; BEGIN");
						const rows = convDb
							.prepare(
								"SELECT idx, step_type, status, metadata, step_payload FROM steps WHERE step_type IN (14, 15) ORDER BY idx",
							)
							.all();
						const totalRow = convDb.prepare("SELECT COUNT(*) AS total FROM steps").get();
						const totalSteps =
							typeof totalRow?.total === "number" ? totalRow.total : Number(totalRow?.total ?? 0);
						if (Number.isFinite(totalSteps) && totalSteps > rows.length) {
							skippedStepCount = totalSteps - rows.length;
						}
						steps = rows.map((row) => ({
							idx: Number(row.idx),
							step_type: Number(row.step_type),
							status: Number(row.status),
							...(row.metadata instanceof Uint8Array
								? { metadataBase64: Buffer.from(row.metadata).toString("base64") }
								: {}),
							...(row.step_payload instanceof Uint8Array
								? { payloadBase64: Buffer.from(row.step_payload).toString("base64") }
								: {}),
						}));
					} finally {
						convDb?.close();
					}
				} else {
					missingConversationDb = true;
				}
				result = {
					summary,
					steps,
					...(missingConversationDb ? { missingConversationDb: true } : {}),
					...(skippedStepCount > 0 ? { skippedStepCount } : {}),
				};
			} else {
				throw new Error("Unknown Antigravity database request");
			}
		} else if (request.source === "codex") {
			if (!tables.has("threads")) throw new Error("Codex の会話一覧が見つかりません。");
			const columns = new Set(
				db
					.prepare("PRAGMA table_info(threads)")
					.all()
					.map((row) => row.name),
			);
			result = db
				.prepare(
					`SELECT id, title, ${columns.has("name") ? "name" : "NULL AS name"} FROM threads ORDER BY updated_at DESC LIMIT 20001`,
				)
				.all();
		} else {
			const sessionTables = ["session_v2", "session"].filter((name) => tables.has(name));
			if (!sessionTables.length) throw new Error("OpenCode のセッションテーブルが見つかりません。");
			if (request.op === "list") {
				const rows = sessionTables.flatMap((table) =>
					db!
						.prepare(
							`SELECT id, directory, title, time_updated FROM ${table} ORDER BY time_updated DESC LIMIT 20001`,
						)
						.all(),
				);
				const unique = new Map<string, Record<string, unknown>>();
				for (const row of rows) if (!unique.has(String(row.id))) unique.set(String(row.id), row);
				result = [...unique.values()]
					.sort((a, b) => Number(b.time_updated) - Number(a.time_updated))
					.slice(0, 20001);
			} else if (request.op === "read" && typeof request.sessionId === "string") {
				let info: Record<string, unknown> | undefined;
				for (const table of sessionTables) {
					info = db
						.prepare(`SELECT id, directory, title, revert FROM ${table} WHERE id = ?`)
						.get(request.sessionId);
					if (info) break;
				}
				if (!info) throw new Error("OpenCode のセッションが見つかりません。");
				const rowWarnings: string[] = [];
				if (typeof info.revert === "string") {
					const parsedRevert = parseRowJson(info.revert, "OpenCode revert", rowWarnings);
					info.revert = parsedRevert ?? undefined;
				}
				const modern = tables.has("session_message")
					? db
							.prepare("SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY seq")
							.all(request.sessionId)
					: [];
				let messages: unknown[];
				if (modern.length) {
					messages = [];
					for (const row of modern) {
						const parsed = parseRowJson(row.data, `OpenCode message ${String(row.id)}`, rowWarnings);
						if (!parsed) continue;
						messages.push({ ...parsed, id: row.id, type: row.type });
					}
				} else if (tables.has("message") && tables.has("part")) {
					const parts = db
						.prepare("SELECT id, message_id, data FROM part WHERE session_id = ? ORDER BY id")
						.all(request.sessionId);
					const byMessage = new Map<string, unknown[]>();
					for (const part of parts) {
						const parsed = parseRowJson(part.data, `OpenCode part ${String(part.id)}`, rowWarnings);
						if (!parsed) continue;
						const key = String(part.message_id);
						const items = byMessage.get(key) ?? [];
						items.push({ ...parsed, id: part.id });
						byMessage.set(key, items);
					}
					messages = [];
					for (const row of db
						.prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id")
						.all(request.sessionId)) {
						const parsed = parseRowJson(row.data, `OpenCode message ${String(row.id)}`, rowWarnings);
						if (!parsed) continue;
						messages.push({
							info: { ...parsed, id: row.id },
							parts: byMessage.get(String(row.id)) ?? [],
						});
					}
				} else messages = [];
				result = { info, messages, ...(rowWarnings.length ? { warnings: rowWarnings } : {}) };
			} else throw new Error("Unknown database request");
		}
		reply = { result };
	} catch (error) {
		reply = { error: error instanceof Error ? error.message : String(error) };
	} finally {
		db?.close();
	}
	// Large IPC messages are queued; disconnecting before the callback truncates the snapshot.
	process.send?.(reply, (error) => {
		if (error) process.exitCode = 1;
		process.disconnect?.();
	});
});
