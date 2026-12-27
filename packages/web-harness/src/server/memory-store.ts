import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	isMemoryKind,
	isMemoryScope,
	MEMORY_ID_PATTERN,
	MEMORY_MAX_BODY_CHARS,
	MEMORY_MAX_PATHS,
	MEMORY_MAX_TITLE_CHARS,
	MEMORY_RECALL_DEFAULT_LIMIT,
	MEMORY_RECALL_MAX_LIMIT,
	type MemoryEntry,
	type MemoryKind,
	type MemoryScope,
	type MemorySearchResult,
} from "../shared/memory.ts";

export interface RetainMemoryInput {
	id?: string;
	kind: MemoryKind;
	scope: MemoryScope;
	workspacePath?: string;
	title: string;
	body: string;
	paths?: string[];
}

export interface UpdateMemoryPatch {
	kind?: MemoryKind;
	title?: string;
	body?: string;
	paths?: string[];
}

export interface RecallMemoryOptions {
	workspacePath?: string;
	kind?: MemoryKind;
	limit?: number;
}

export interface ListMemoryOptions {
	scope?: MemoryScope;
	workspacePath?: string;
	kind?: MemoryKind;
	limit?: number;
}

interface StoredMemoryRecord {
	entry: MemoryEntry;
	workspaceHash: string;
	filePath: string;
}

const CJK_REGEX = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function canonicalWorkspacePath(cwd: string): string {
	const resolved = resolve(cwd);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

export function workspaceMemoryHash(cwd: string): string {
	return createHash("sha256").update(canonicalWorkspacePath(cwd)).digest("hex").slice(0, 16);
}

function normalizePaths(paths: readonly string[] | undefined): string[] | undefined {
	if (!paths) return undefined;
	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const raw of paths) {
		const trimmed = raw.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		deduped.push(trimmed);
		if (deduped.length >= MEMORY_MAX_PATHS) break;
	}
	return deduped.length > 0 ? deduped : undefined;
}

function parseYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			return typeof parsed === "string" ? parsed : trimmed.slice(1, -1);
		} catch {
			return trimmed.slice(1, -1);
		}
	}
	if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
		return trimmed.slice(1, -1).replace(/''/g, "'");
	}
	return trimmed;
}

function parseInlineArray(raw: string): string[] {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
	const inner = trimmed.slice(1, -1).trim();
	if (!inner) return [];
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (Array.isArray(parsed)) {
			return parsed.filter((item): item is string => typeof item === "string");
		}
	} catch {
		// Fall back to simple comma splitting for unquoted YAML arrays.
	}
	return inner
		.split(",")
		.map((part) => parseYamlScalar(part))
		.filter((part) => part.length > 0);
}

export function serializeMemoryMarkdown(entry: MemoryEntry): string {
	const lines: string[] = [
		"---",
		`id: ${JSON.stringify(entry.id)}`,
		`kind: ${JSON.stringify(entry.kind)}`,
		`scope: ${JSON.stringify(entry.scope)}`,
	];
	if (entry.workspacePath) {
		lines.push(`workspacePath: ${JSON.stringify(entry.workspacePath)}`);
	}
	lines.push(`title: ${JSON.stringify(entry.title)}`);
	if (entry.paths && entry.paths.length > 0) {
		lines.push("paths:");
		for (const p of entry.paths) {
			lines.push(`  - ${JSON.stringify(p)}`);
		}
	}
	lines.push(`createdAt: ${JSON.stringify(entry.createdAt)}`);
	lines.push(`updatedAt: ${JSON.stringify(entry.updatedAt)}`);
	lines.push("---", "");
	const body = entry.body.trimEnd();
	if (body) lines.push(body, "");
	return lines.join("\n");
}

export function parseMemoryMarkdown(content: string): MemoryEntry | undefined {
	const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---\n")) return undefined;
	const endIndex = normalized.indexOf("\n---\n", 4);
	const eofEndIndex = endIndex === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : -1;
	const fmEnd = endIndex !== -1 ? endIndex : eofEndIndex;
	if (fmEnd === -1) return undefined;

	const frontmatter = normalized.slice(4, fmEnd);
	const bodyStart = endIndex !== -1 ? endIndex + 5 : normalized.length;
	const body = normalized.slice(bodyStart).replace(/^\n+/, "").trimEnd();

	const scalars = new Map<string, string>();
	const paths: string[] = [];
	let readingPathsList = false;

	for (const line of frontmatter.split("\n")) {
		if (readingPathsList) {
			const listMatch = /^\s*-\s+(.*)$/.exec(line);
			if (listMatch) {
				const value = parseYamlScalar(listMatch[1]);
				if (value) paths.push(value);
				continue;
			}
			readingPathsList = false;
		}
		if (!line.trim() || line.trimStart().startsWith("#")) continue;
		const colonIndex = line.indexOf(":");
		if (colonIndex <= 0) continue;
		const key = line.slice(0, colonIndex).trim();
		const value = line.slice(colonIndex + 1).trim();
		if (key === "paths") {
			if (!value) {
				readingPathsList = true;
			} else if (value.startsWith("[")) {
				paths.push(...parseInlineArray(value));
			} else {
				const single = parseYamlScalar(value);
				if (single) paths.push(single);
			}
			continue;
		}
		scalars.set(key, parseYamlScalar(value));
	}

	const id = scalars.get("id");
	const kind = scalars.get("kind");
	const scope = scalars.get("scope");
	const title = scalars.get("title");
	const createdAt = scalars.get("createdAt");
	const updatedAt = scalars.get("updatedAt");
	const workspacePath = scalars.get("workspacePath");

	if (!id || !MEMORY_ID_PATTERN.test(id)) return undefined;
	if (!kind || !isMemoryKind(kind)) return undefined;
	if (!scope || !isMemoryScope(scope)) return undefined;
	if (!title || !createdAt || !updatedAt) return undefined;

	const normalizedPaths = normalizePaths(paths);
	return {
		id,
		kind,
		scope,
		...(workspacePath ? { workspacePath } : {}),
		title,
		body,
		...(normalizedPaths ? { paths: normalizedPaths } : {}),
		createdAt,
		updatedAt,
	};
}

function writeFileAtomic(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tempPath = `${filePath}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
		renameSync(tempPath, filePath);
	} catch (error) {
		rmSync(tempPath, { force: true });
		throw error;
	}
}

function buildFtsMatchQuery(rawQuery: string): string | undefined {
	const tokens = rawQuery
		.normalize("NFKC")
		.split(/[^\p{L}\p{N}_./-]+/u)
		.map((token) => token.trim())
		.filter((token) => token.length > 0);
	if (tokens.length === 0) return undefined;
	const unique = [...new Set(tokens)].slice(0, 16);
	return unique.map((token) => `"${token.replace(/"/g, '""')}"`).join(" OR ");
}

function extractSubstringTerms(rawQuery: string): string[] {
	return [
		...new Set(
			rawQuery
				.normalize("NFKC")
				.toLowerCase()
				.split(/\s+/)
				.map((term) => term.trim())
				.filter((term) => term.length > 0),
		),
	].slice(0, 12);
}

function rowToEntry(row: Record<string, unknown>): MemoryEntry {
	let paths: string[] | undefined;
	if (typeof row.paths_json === "string") {
		try {
			const parsed: unknown = JSON.parse(row.paths_json);
			if (Array.isArray(parsed)) {
				const filtered = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
				if (filtered.length > 0) paths = filtered;
			}
		} catch {
			paths = undefined;
		}
	}
	const workspacePath = typeof row.workspace_path === "string" && row.workspace_path ? row.workspace_path : undefined;
	const rawKind = String(row.kind);
	const rawScope = String(row.scope);
	return {
		id: String(row.id),
		kind: isMemoryKind(rawKind) ? rawKind : "workflow",
		scope: isMemoryScope(rawScope) ? rawScope : "global",
		...(workspacePath ? { workspacePath } : {}),
		title: String(row.title),
		body: String(row.body),
		...(paths ? { paths } : {}),
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

function isCorruptionError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const msg = error.message.toLowerCase();
	return (
		msg.includes("malformed") ||
		msg.includes("corrupt") ||
		msg.includes("not a database") ||
		msg.includes("file is not a database") ||
		msg.includes("no such table") ||
		msg.includes("no such column") ||
		msg.includes("fts5")
	);
}

export class MemoryStore {
	private readonly rootDir: string;
	private readonly globalDir: string;
	private readonly workspacesDir: string;
	private readonly dbPath: string;
	private db: DatabaseSync | undefined;

	constructor(agentDir: string) {
		this.rootDir = join(agentDir, "memory");
		this.globalDir = join(this.rootDir, "global");
		this.workspacesDir = join(this.rootDir, "workspaces");
		this.dbPath = join(this.rootDir, "index.sqlite");
		this.ensureOpen();
	}

	private initSchema(db: DatabaseSync): void {
		db.exec(`
			CREATE TABLE IF NOT EXISTS memories (
				id TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				scope TEXT NOT NULL,
				workspace_hash TEXT NOT NULL,
				workspace_path TEXT,
				title TEXT NOT NULL,
				body TEXT NOT NULL,
				paths_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				file_path TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_memories_scope_ws ON memories(scope, workspace_hash, updated_at);
			CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
				id UNINDEXED,
				title,
				body,
				paths_text,
				tokenize = 'unicode61'
			);
		`);
	}

	private removeDbFiles(): void {
		rmSync(this.dbPath, { force: true });
		rmSync(`${this.dbPath}-wal`, { force: true });
		rmSync(`${this.dbPath}-shm`, { force: true });
	}

	private ensureOpen(): DatabaseSync {
		if (this.db) return this.db;
		mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
		const dbExisted = existsSync(this.dbPath);

		try {
			const db = new DatabaseSync(this.dbPath, { allowExtension: false, timeout: 5000 });
			db.exec("PRAGMA busy_timeout = 5000;");
			this.initSchema(db);
			const integrity = db.prepare("SELECT COUNT(*) AS total FROM memories").get();
			const ftsCount = db.prepare("SELECT COUNT(*) AS total FROM memories_fts").get();
			this.db = db;
			if (!dbExisted || Number(integrity?.total ?? 0) !== Number(ftsCount?.total ?? 0)) {
				this.rebuildIndex();
			} else if (Number(integrity?.total ?? 0) === 0 && this.hasMarkdownFiles()) {
				this.rebuildIndex();
			}
			return db;
		} catch (error) {
			this.closeQuietly();
			if (!isCorruptionError(error)) {
				throw error;
			}
			this.removeDbFiles();
			const rebuilt = new DatabaseSync(this.dbPath, { allowExtension: false, timeout: 5000 });
			rebuilt.exec("PRAGMA busy_timeout = 5000;");
			this.initSchema(rebuilt);
			this.db = rebuilt;
			this.rebuildIndex();
			return rebuilt;
		}
	}

	private closeQuietly(): void {
		if (!this.db) return;
		try {
			this.db.close();
		} catch {
			// Best effort close during recovery/dispose.
		}
		this.db = undefined;
	}

	private hasMarkdownFiles(): boolean {
		if (existsSync(this.globalDir)) {
			try {
				if (readdirSync(this.globalDir).some((name) => name.endsWith(".md"))) return true;
			} catch {
				// Ignore unreadable dir.
			}
		}
		if (existsSync(this.workspacesDir)) {
			try {
				for (const sub of readdirSync(this.workspacesDir, { withFileTypes: true })) {
					if (!sub.isDirectory()) continue;
					const dir = join(this.workspacesDir, sub.name);
					if (readdirSync(dir).some((name) => name.endsWith(".md"))) return true;
				}
			} catch {
				// Ignore unreadable dir.
			}
		}
		return false;
	}

	private scanMarkdownFiles(): StoredMemoryRecord[] {
		const records: StoredMemoryRecord[] = [];
		const loadDir = (dirPath: string, expectedScope: MemoryScope, expectedHash: string) => {
			if (!existsSync(dirPath)) return;
			let entries: string[];
			try {
				entries = readdirSync(dirPath);
			} catch {
				return;
			}
			for (const name of entries) {
				if (!name.endsWith(".md")) continue;
				const filePath = join(dirPath, name);
				let raw: string;
				try {
					raw = readFileSync(filePath, "utf8");
				} catch {
					continue;
				}
				const parsed = parseMemoryMarkdown(raw);
				if (!parsed) continue;
				const scope = parsed.scope === expectedScope ? parsed.scope : expectedScope;
				const hash =
					scope === "global"
						? ""
						: expectedHash || (parsed.workspacePath ? workspaceMemoryHash(parsed.workspacePath) : "");
				records.push({
					entry: { ...parsed, scope },
					workspaceHash: hash,
					filePath,
				});
			}
		};

		loadDir(this.globalDir, "global", "");
		if (existsSync(this.workspacesDir)) {
			let subs: Array<{ name: string; isDirectory: () => boolean }>;
			try {
				subs = readdirSync(this.workspacesDir, { withFileTypes: true });
			} catch {
				subs = [];
			}
			for (const sub of subs) {
				if (!sub.isDirectory()) continue;
				if (!/^[a-f0-9]{16}$/.test(sub.name)) continue;
				loadDir(join(this.workspacesDir, sub.name), "workspace", sub.name);
			}
		}
		return records;
	}

	private upsertRow(db: DatabaseSync, record: StoredMemoryRecord): void {
		const { entry, workspaceHash, filePath } = record;
		const pathsJson = JSON.stringify(entry.paths ?? []);
		const pathsText = (entry.paths ?? []).join(" ");
		db.prepare(
			`INSERT INTO memories (id, kind, scope, workspace_hash, workspace_path, title, body, paths_json, created_at, updated_at, file_path)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
				kind = excluded.kind,
				scope = excluded.scope,
				workspace_hash = excluded.workspace_hash,
				workspace_path = excluded.workspace_path,
				title = excluded.title,
				body = excluded.body,
				paths_json = excluded.paths_json,
				created_at = excluded.created_at,
				updated_at = excluded.updated_at,
				file_path = excluded.file_path`,
		).run(
			entry.id,
			entry.kind,
			entry.scope,
			workspaceHash,
			entry.workspacePath ?? null,
			entry.title,
			entry.body,
			pathsJson,
			entry.createdAt,
			entry.updatedAt,
			filePath,
		);
		db.prepare("DELETE FROM memories_fts WHERE id = ?").run(entry.id);
		db.prepare("INSERT INTO memories_fts (id, title, body, paths_text) VALUES (?, ?, ?, ?)").run(
			entry.id,
			entry.title,
			entry.body,
			pathsText,
		);
	}

	private resolveMemoryFilePath(id: string, scope: MemoryScope, workspaceHash: string): string {
		if (scope === "global") {
			return join(this.globalDir, `${id}.md`);
		}
		return join(this.workspacesDir, workspaceHash, `${id}.md`);
	}

	private isInsideRoot(filePath: string): boolean {
		const rel = relative(this.rootDir, resolve(filePath));
		return Boolean(rel) && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
	}

	private withRecovery<T>(fn: (db: DatabaseSync) => T): T {
		try {
			return fn(this.ensureOpen());
		} catch (error) {
			if (!isCorruptionError(error)) throw error;
			this.closeQuietly();
			this.removeDbFiles();
			return fn(this.ensureOpen());
		}
	}

	rebuildIndex(): number {
		const db = this.ensureOpen();
		const records = this.scanMarkdownFiles();
		db.exec("BEGIN IMMEDIATE");
		try {
			db.exec("DELETE FROM memories; DELETE FROM memories_fts;");
			for (const record of records) {
				this.upsertRow(db, record);
			}
			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
		return records.length;
	}

	retain(input: RetainMemoryInput): MemoryEntry {
		const id = input.id?.trim() || `mem-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
		if (!MEMORY_ID_PATTERN.test(id)) {
			throw new Error(`Invalid memory id: "${id}".`);
		}
		const title = input.title.trim();
		const body = input.body.trim();
		if (!title || title.length > MEMORY_MAX_TITLE_CHARS) {
			throw new Error(`Memory title must be 1..${MEMORY_MAX_TITLE_CHARS} characters.`);
		}
		if (!body || body.length > MEMORY_MAX_BODY_CHARS) {
			throw new Error(`Memory body must be 1..${MEMORY_MAX_BODY_CHARS} characters.`);
		}
		if (input.scope === "workspace" && !input.workspacePath?.trim()) {
			throw new Error("workspacePath is required for workspace-scoped memory.");
		}
		const canonicalCwd =
			input.scope === "workspace" && input.workspacePath ? canonicalWorkspacePath(input.workspacePath) : undefined;
		const wsHash = canonicalCwd ? workspaceMemoryHash(canonicalCwd) : "";
		const paths = normalizePaths(input.paths);
		const now = new Date().toISOString();

		const existing = this.get(id);
		const entry: MemoryEntry = {
			id,
			kind: input.kind,
			scope: input.scope,
			...(canonicalCwd ? { workspacePath: canonicalCwd } : {}),
			title,
			body,
			...(paths ? { paths } : {}),
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
		};

		const filePath = this.resolveMemoryFilePath(id, entry.scope, wsHash);
		writeFileAtomic(filePath, serializeMemoryMarkdown(entry));

		this.withRecovery((db) => {
			if (existing && (existing.scope !== entry.scope || existing.workspacePath !== entry.workspacePath)) {
				const prevRow = db.prepare("SELECT file_path FROM memories WHERE id = ?").get(id);
				const prevPath = typeof prevRow?.file_path === "string" ? prevRow.file_path : undefined;
				if (prevPath && prevPath !== filePath && this.isInsideRoot(prevPath)) {
					rmSync(prevPath, { force: true });
				}
			}
			this.upsertRow(db, { entry, workspaceHash: wsHash, filePath });
		});

		return entry;
	}

	get(id: string): MemoryEntry | undefined {
		if (!MEMORY_ID_PATTERN.test(id)) return undefined;
		return this.withRecovery((db) => {
			const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(id);
			return row ? rowToEntry(row) : undefined;
		});
	}

	update(id: string, patch: UpdateMemoryPatch): MemoryEntry | undefined {
		if (!MEMORY_ID_PATTERN.test(id)) return undefined;
		return this.withRecovery((db) => {
			const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(id);
			if (!row) return undefined;
			const current = rowToEntry(row);
			const nextTitle = patch.title !== undefined ? patch.title.trim() : current.title;
			const nextBody = patch.body !== undefined ? patch.body.trim() : current.body;
			if (!nextTitle || nextTitle.length > MEMORY_MAX_TITLE_CHARS) {
				throw new Error(`Memory title must be 1..${MEMORY_MAX_TITLE_CHARS} characters.`);
			}
			if (!nextBody || nextBody.length > MEMORY_MAX_BODY_CHARS) {
				throw new Error(`Memory body must be 1..${MEMORY_MAX_BODY_CHARS} characters.`);
			}
			const nextPaths = patch.paths !== undefined ? normalizePaths(patch.paths) : current.paths;
			const updated: MemoryEntry = {
				...current,
				kind: patch.kind ?? current.kind,
				title: nextTitle,
				body: nextBody,
				...(nextPaths ? { paths: nextPaths } : {}),
				updatedAt: new Date().toISOString(),
			};
			if (!nextPaths) delete updated.paths;

			const wsHash = String(row.workspace_hash ?? "");
			const filePath = this.resolveMemoryFilePath(id, updated.scope, wsHash);
			writeFileAtomic(filePath, serializeMemoryMarkdown(updated));
			this.upsertRow(db, { entry: updated, workspaceHash: wsHash, filePath });
			return updated;
		});
	}

	forget(id: string): boolean {
		if (!MEMORY_ID_PATTERN.test(id)) return false;
		return this.withRecovery((db) => {
			const row = db.prepare("SELECT file_path FROM memories WHERE id = ?").get(id);
			const filePath = typeof row?.file_path === "string" ? row.file_path : undefined;
			if (filePath && this.isInsideRoot(filePath)) {
				rmSync(filePath, { force: true });
			}
			const deleted = db.prepare("DELETE FROM memories WHERE id = ?").run(id);
			db.prepare("DELETE FROM memories_fts WHERE id = ?").run(id);
			return Number(deleted.changes) > 0 || Boolean(filePath);
		});
	}

	list(options: ListMemoryOptions = {}): MemoryEntry[] {
		const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
		const conditions: string[] = [];
		const params: Array<string | number> = [];

		if (options.scope === "global") {
			conditions.push("scope = 'global'");
		} else if (options.scope === "workspace") {
			conditions.push("scope = 'workspace'");
			if (options.workspacePath) {
				conditions.push("workspace_hash = ?");
				params.push(workspaceMemoryHash(options.workspacePath));
			}
		} else if (options.workspacePath) {
			conditions.push("(scope = 'global' OR (scope = 'workspace' AND workspace_hash = ?))");
			params.push(workspaceMemoryHash(options.workspacePath));
		}

		if (options.kind) {
			conditions.push("kind = ?");
			params.push(options.kind);
		}

		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		params.push(limit);

		return this.withRecovery((db) => {
			const rows = db
				.prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC, id ASC LIMIT ?`)
				.all(...params);
			return rows.map((row) => rowToEntry(row));
		});
	}

	recall(query: string, options: RecallMemoryOptions = {}): MemorySearchResult[] {
		const limit = Math.max(1, Math.min(options.limit ?? MEMORY_RECALL_DEFAULT_LIMIT, MEMORY_RECALL_MAX_LIMIT));
		const trimmedQuery = query.trim();
		const wsHash = options.workspacePath ? workspaceMemoryHash(options.workspacePath) : undefined;

		if (!trimmedQuery) {
			const conditions: string[] = [];
			const params: Array<string | number> = [];
			if (wsHash) {
				conditions.push("(m.scope = 'global' OR (m.scope = 'workspace' AND m.workspace_hash = ?))");
				params.push(wsHash);
			} else {
				conditions.push("m.scope = 'global'");
			}
			if (options.kind) {
				conditions.push("m.kind = ?");
				params.push(options.kind);
			}
			params.push(limit);
			const where = `WHERE ${conditions.join(" AND ")}`;
			return this.withRecovery((db) => {
				const rows = db
					.prepare(
						`SELECT m.* FROM memories m ${where}
						 ORDER BY CASE WHEN m.scope = 'workspace' THEN 0 ELSE 1 END, m.updated_at DESC, m.id ASC
						 LIMIT ?`,
					)
					.all(...params);
				return rows.map((row) => rowToEntry(row));
			});
		}

		return this.withRecovery((db) => {
			const results: MemorySearchResult[] = [];
			const seen = new Set<string>();

			const scopeConditions: string[] = [];
			const scopeParams: Array<string | number> = [];
			if (wsHash) {
				scopeConditions.push("(m.scope = 'global' OR (m.scope = 'workspace' AND m.workspace_hash = ?))");
				scopeParams.push(wsHash);
			} else {
				scopeConditions.push("m.scope = 'global'");
			}
			if (options.kind) {
				scopeConditions.push("m.kind = ?");
				scopeParams.push(options.kind);
			}

			const ftsQuery = buildFtsMatchQuery(trimmedQuery);
			if (ftsQuery) {
				try {
					const ftsRows = db
						.prepare(
							`SELECT m.*, bm25(memories_fts, 0.0, 4.0, 1.0, 2.0) AS rank
							 FROM memories_fts
							 JOIN memories m ON m.id = memories_fts.id
							 WHERE memories_fts MATCH ? AND ${scopeConditions.join(" AND ")}
							 ORDER BY rank ASC, m.updated_at DESC
							 LIMIT ?`,
						)
						.all(ftsQuery, ...scopeParams, limit);
					for (const row of ftsRows) {
						const entry = rowToEntry(row);
						seen.add(entry.id);
						const rank = typeof row.rank === "number" ? -row.rank : undefined;
						results.push({ ...entry, ...(rank !== undefined ? { score: rank } : {}) });
					}
				} catch {
					// Fall back to substring matching below if FTS5 rejects a query expression.
				}
			}

			const needsSubstringFallback =
				results.length < limit && (results.length === 0 || CJK_REGEX.test(trimmedQuery));
			if (needsSubstringFallback) {
				const terms = extractSubstringTerms(trimmedQuery);
				if (terms.length > 0) {
					const candidateRows = db
						.prepare(
							`SELECT m.* FROM memories m WHERE ${scopeConditions.join(" AND ")} ORDER BY m.updated_at DESC`,
						)
						.all(...scopeParams);
					const scored: MemorySearchResult[] = [];
					for (const row of candidateRows) {
						const entry = rowToEntry(row);
						if (seen.has(entry.id)) continue;
						const titleLower = entry.title.normalize("NFKC").toLowerCase();
						const bodyLower = entry.body.normalize("NFKC").toLowerCase();
						const pathsLower = (entry.paths ?? []).join(" ").normalize("NFKC").toLowerCase();
						let score = 0;
						for (const term of terms) {
							if (titleLower.includes(term)) score += 4;
							if (pathsLower.includes(term)) score += 2;
							if (bodyLower.includes(term)) score += 1;
						}
						if (score > 0) {
							scored.push({ ...entry, score });
						}
					}
					scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.updatedAt.localeCompare(a.updatedAt));
					for (const item of scored) {
						if (results.length >= limit) break;
						results.push(item);
					}
				}
			}

			return results.slice(0, limit);
		});
	}

	dispose(): void {
		this.closeQuietly();
	}
}
