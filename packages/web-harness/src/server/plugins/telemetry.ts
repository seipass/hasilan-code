import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { HttpError, sendJson } from "../http-host.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const TELEMETRY_META = {
	label: "テレメトリ・性能計測",
	description: "ツール実行時間・エラー率・LSP 診断回数・ターン所要時間を SQLite に記録・集計します。",
	category: "sessions",
} as const;

export const TELEMETRY_RETENTION_DAYS = 7;
export const TELEMETRY_RETENTION_MS = TELEMETRY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const LSP_DIAGNOSTICS_MARKER = "[LSP Diagnostics]";
const EDIT_TOOL_NAMES = new Set(["edit", "write", "apply_patch", "ast_edit", "multi_edit"]);
const DEFAULT_WINDOW_HOURS = 24;
const MAX_WINDOW_HOURS = TELEMETRY_RETENTION_DAYS * 24;
const DEFAULT_TRACE_LIMIT = 50;
const MAX_TRACE_LIMIT = 500;

export interface ToolSpanRecord {
	readonly sessionId: string;
	readonly toolName: string;
	readonly durationMs: number;
	readonly isError: boolean;
	readonly hadLspDiagnostics: boolean;
	readonly createdAt?: number;
}

export interface TurnSpanRecord {
	readonly sessionId: string;
	readonly runId: string;
	readonly durationMs: number;
	readonly aborted: boolean;
	readonly hasError: boolean;
	readonly createdAt?: number;
}

export interface TelemetryToolSpan {
	readonly id: number;
	readonly sessionId: string;
	readonly toolName: string;
	readonly durationMs: number;
	readonly isError: boolean;
	readonly hadLspDiagnostics: boolean;
	readonly createdAt: number;
}

export interface TelemetryTurnSpan {
	readonly id: number;
	readonly sessionId: string;
	readonly runId: string;
	readonly durationMs: number;
	readonly aborted: boolean;
	readonly hasError: boolean;
	readonly createdAt: number;
}

export interface TelemetryToolSummary {
	readonly toolName: string;
	readonly calls: number;
	readonly errors: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
}

export interface TelemetrySummary {
	readonly windowHours: number;
	readonly totalTurns: number;
	readonly abortedTurns: number;
	readonly failedTurns: number;
	readonly avgTurnDurationMs: number;
	readonly totalToolCalls: number;
	readonly toolErrorRate: number;
	readonly editFirstTrySuccessRate: number;
	readonly lspDiagnosticTriggers: number;
	readonly byTool: TelemetryToolSummary[];
}

export interface TelemetryTracesResponse {
	readonly toolSpans: TelemetryToolSpan[];
	readonly turnSpans: TelemetryTurnSpan[];
}

type ToolSpanRow = {
	id: number;
	session_id: string;
	tool_name: string;
	duration_ms: number;
	is_error: number;
	had_lsp_diagnostics: number;
	created_at: number;
};

type TurnSpanRow = {
	id: number;
	session_id: string;
	run_id: string;
	duration_ms: number;
	aborted: number;
	has_error: number;
	created_at: number;
};

type TurnAggregateRow = {
	total_turns: number;
	aborted_turns: number;
	failed_turns: number;
	avg_duration_ms: number | null;
};

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[index];
}

function contentHasLspDiagnostics(items: readonly unknown[]): boolean {
	for (const item of items) {
		if (
			item &&
			typeof item === "object" &&
			"type" in item &&
			item.type === "text" &&
			"text" in item &&
			typeof item.text === "string" &&
			item.text.includes(LSP_DIAGNOSTICS_MARKER)
		) {
			return true;
		}
	}
	return false;
}

function resultHasLspDiagnostics(result: unknown): boolean {
	if (typeof result === "string") return result.includes(LSP_DIAGNOSTICS_MARKER);
	if (Array.isArray(result)) return contentHasLspDiagnostics(result);
	if (result && typeof result === "object" && "content" in result && Array.isArray(result.content)) {
		return contentHasLspDiagnostics(result.content);
	}
	return false;
}

function parseWindowHours(raw: string | null): number {
	if (raw === null || raw.trim() === "") return DEFAULT_WINDOW_HOURS;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		throw new HttpError(400, "windowHours must be a positive number");
	}
	return Math.min(parsed, MAX_WINDOW_HOURS);
}

function parseTraceLimit(raw: string | null): number {
	if (raw === null || raw.trim() === "") return DEFAULT_TRACE_LIMIT;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new HttpError(400, "limit must be a positive integer");
	}
	return Math.min(parsed, MAX_TRACE_LIMIT);
}

function mapToolSpanRow(row: ToolSpanRow): TelemetryToolSpan {
	return {
		id: row.id,
		sessionId: row.session_id,
		toolName: row.tool_name,
		durationMs: row.duration_ms,
		isError: row.is_error === 1,
		hadLspDiagnostics: row.had_lsp_diagnostics === 1,
		createdAt: row.created_at,
	};
}

function mapTurnSpanRow(row: TurnSpanRow): TelemetryTurnSpan {
	return {
		id: row.id,
		sessionId: row.session_id,
		runId: row.run_id,
		durationMs: row.duration_ms,
		aborted: row.aborted === 1,
		hasError: row.has_error === 1,
		createdAt: row.created_at,
	};
}

export class TelemetryStore {
	private readonly db: DatabaseSync;
	private closed = false;

	constructor(dbPath: string) {
		if (dbPath !== ":memory:") {
			mkdirSync(dirname(dbPath), { recursive: true });
		}
		this.db = new DatabaseSync(dbPath, { timeout: 5000 });
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = NORMAL;
			CREATE TABLE IF NOT EXISTS tool_spans (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				tool_name TEXT NOT NULL,
				duration_ms REAL NOT NULL,
				is_error INTEGER NOT NULL,
				had_lsp_diagnostics INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_tool_spans_created_at ON tool_spans (created_at);
			CREATE INDEX IF NOT EXISTS idx_tool_spans_session_id ON tool_spans (session_id, created_at);
			CREATE TABLE IF NOT EXISTS turn_spans (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				run_id TEXT NOT NULL,
				duration_ms REAL NOT NULL,
				aborted INTEGER NOT NULL,
				has_error INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_turn_spans_created_at ON turn_spans (created_at);
			CREATE INDEX IF NOT EXISTS idx_turn_spans_session_id ON turn_spans (session_id, created_at);
		`);
	}

	recordToolSpan(span: ToolSpanRecord): void {
		if (this.closed) return;
		const stmt = this.db.prepare(
			"INSERT INTO tool_spans (session_id, tool_name, duration_ms, is_error, had_lsp_diagnostics, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		stmt.run(
			span.sessionId,
			span.toolName,
			Math.max(0, span.durationMs),
			span.isError ? 1 : 0,
			span.hadLspDiagnostics ? 1 : 0,
			span.createdAt ?? Date.now(),
		);
	}

	recordTurnSpan(span: TurnSpanRecord): void {
		if (this.closed) return;
		const stmt = this.db.prepare(
			"INSERT INTO turn_spans (session_id, run_id, duration_ms, aborted, has_error, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		stmt.run(
			span.sessionId,
			span.runId,
			Math.max(0, span.durationMs),
			span.aborted ? 1 : 0,
			span.hasError ? 1 : 0,
			span.createdAt ?? Date.now(),
		);
	}

	prune(nowMs: number = Date.now()): { deletedToolSpans: number; deletedTurnSpans: number } {
		if (this.closed) return { deletedToolSpans: 0, deletedTurnSpans: 0 };
		const cutoff = nowMs - TELEMETRY_RETENTION_MS;
		const toolResult = this.db.prepare("DELETE FROM tool_spans WHERE created_at < ?").run(cutoff);
		const turnResult = this.db.prepare("DELETE FROM turn_spans WHERE created_at < ?").run(cutoff);
		return {
			deletedToolSpans: Number(toolResult.changes),
			deletedTurnSpans: Number(turnResult.changes),
		};
	}

	summary(windowHours: number = DEFAULT_WINDOW_HOURS, nowMs: number = Date.now()): TelemetrySummary {
		const since = nowMs - windowHours * 60 * 60 * 1000;
		const turnRow = this.db
			.prepare(
				`SELECT
					COUNT(*) AS total_turns,
					COALESCE(SUM(aborted), 0) AS aborted_turns,
					COALESCE(SUM(has_error), 0) AS failed_turns,
					AVG(duration_ms) AS avg_duration_ms
				FROM turn_spans
				WHERE created_at >= ?`,
			)
			.get(since) as TurnAggregateRow | undefined;

		const toolRows = this.db
			.prepare("SELECT tool_name, duration_ms, is_error, had_lsp_diagnostics FROM tool_spans WHERE created_at >= ?")
			.all(since) as Array<Pick<ToolSpanRow, "tool_name" | "duration_ms" | "is_error" | "had_lsp_diagnostics">>;

		let totalErrors = 0;
		let lspDiagnosticTriggers = 0;
		let editCalls = 0;
		let editFirstTrySuccesses = 0;
		const grouped = new Map<string, { errors: number; durations: number[] }>();

		for (const row of toolRows) {
			const isError = row.is_error === 1;
			const hadLsp = row.had_lsp_diagnostics === 1;
			if (isError) totalErrors += 1;
			if (hadLsp) lspDiagnosticTriggers += 1;
			if (EDIT_TOOL_NAMES.has(row.tool_name)) {
				editCalls += 1;
				if (!isError && !hadLsp) editFirstTrySuccesses += 1;
			}
			const existing = grouped.get(row.tool_name);
			if (existing) {
				if (isError) existing.errors += 1;
				existing.durations.push(row.duration_ms);
			} else {
				grouped.set(row.tool_name, {
					errors: isError ? 1 : 0,
					durations: [row.duration_ms],
				});
			}
		}

		const byTool: TelemetryToolSummary[] = [...grouped.entries()]
			.map(([toolName, entry]) => {
				const sorted = entry.durations.slice().sort((a, b) => a - b);
				return {
					toolName,
					calls: sorted.length,
					errors: entry.errors,
					p50Ms: percentile(sorted, 50),
					p95Ms: percentile(sorted, 95),
				};
			})
			.sort((a, b) => b.calls - a.calls || a.toolName.localeCompare(b.toolName));

		const totalToolCalls = toolRows.length;
		return {
			windowHours,
			totalTurns: turnRow?.total_turns ?? 0,
			abortedTurns: turnRow?.aborted_turns ?? 0,
			failedTurns: turnRow?.failed_turns ?? 0,
			avgTurnDurationMs: turnRow?.avg_duration_ms ?? 0,
			totalToolCalls,
			toolErrorRate: totalToolCalls > 0 ? totalErrors / totalToolCalls : 0,
			editFirstTrySuccessRate: editCalls > 0 ? editFirstTrySuccesses / editCalls : 0,
			lspDiagnosticTriggers,
			byTool,
		};
	}

	traces(options: { limit?: number; sessionId?: string } = {}): TelemetryTracesResponse {
		const limit = options.limit ?? DEFAULT_TRACE_LIMIT;
		const sessionId = options.sessionId;
		if (sessionId) {
			const toolRows = this.db
				.prepare(
					"SELECT id, session_id, tool_name, duration_ms, is_error, had_lsp_diagnostics, created_at FROM tool_spans WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
				)
				.all(sessionId, limit) as ToolSpanRow[];
			const turnRows = this.db
				.prepare(
					"SELECT id, session_id, run_id, duration_ms, aborted, has_error, created_at FROM turn_spans WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
				)
				.all(sessionId, limit) as TurnSpanRow[];
			return {
				toolSpans: toolRows.map(mapToolSpanRow),
				turnSpans: turnRows.map(mapTurnSpanRow),
			};
		}
		const toolRows = this.db
			.prepare(
				"SELECT id, session_id, tool_name, duration_ms, is_error, had_lsp_diagnostics, created_at FROM tool_spans ORDER BY created_at DESC, id DESC LIMIT ?",
			)
			.all(limit) as ToolSpanRow[];
		const turnRows = this.db
			.prepare(
				"SELECT id, session_id, run_id, duration_ms, aborted, has_error, created_at FROM turn_spans ORDER BY created_at DESC, id DESC LIMIT ?",
			)
			.all(limit) as TurnSpanRow[];
		return {
			toolSpans: toolRows.map(mapToolSpanRow),
			turnSpans: turnRows.map(mapTurnSpanRow),
		};
	}

	isClosed(): boolean {
		return this.closed;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}
}

export function telemetryPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: TELEMETRY_META,
		hotReloadable: true,
		activate(ctx) {
			const dbPath = join(ctx.agentDir, "telemetry.sqlite");
			const store = new TelemetryStore(dbPath);
			store.prune();

			const activeTools = new Map<string, number[]>();
			const activeTurns = new Map<string, number>();

			const clearSessionPending = (sessionId: string) => {
				const prefix = `${sessionId}\0`;
				for (const key of activeTools.keys()) {
					if (key.startsWith(prefix)) activeTools.delete(key);
				}
				for (const key of activeTurns.keys()) {
					if (key.startsWith(prefix)) activeTurns.delete(key);
				}
			};

			const pruneTimer = setInterval(() => {
				try {
					store.prune();
				} catch {
					/* Retention pruning is best-effort and must not crash the host. */
				}
			}, PRUNE_INTERVAL_MS);
			pruneTimer.unref?.();

			ctx.scope.onDispose(() => {
				clearInterval(pruneTimer);
				activeTools.clear();
				activeTurns.clear();
				store.close();
			});

			ctx.registerHooks({
				beforeToolCall({ session, toolName }) {
					const key = `${session.sessionId}\0${toolName}`;
					const queue = activeTools.get(key);
					if (queue) queue.push(performance.now());
					else activeTools.set(key, [performance.now()]);
					return undefined;
				},
				afterToolCallSettled({ session, toolName, result, isError, appendedText }) {
					const key = `${session.sessionId}\0${toolName}`;
					const queue = activeTools.get(key);
					const startedAt = queue?.shift();
					if (queue && queue.length === 0) activeTools.delete(key);
					const durationMs = startedAt === undefined ? 0 : Math.max(0, performance.now() - startedAt);
					const hadLspDiagnostics =
						(appendedText?.includes(LSP_DIAGNOSTICS_MARKER) ?? false) || resultHasLspDiagnostics(result);
					store.recordToolSpan({
						sessionId: session.sessionId,
						toolName,
						durationMs,
						isError,
						hadLspDiagnostics,
					});
				},
				beforeTurn({ session, runId }) {
					activeTurns.set(`${session.sessionId}\0${runId}`, performance.now());
					return undefined;
				},
				afterTurn({ session, runId, aborted, error }) {
					const key = `${session.sessionId}\0${runId}`;
					const startedAt = activeTurns.get(key);
					activeTurns.delete(key);
					const durationMs = startedAt === undefined ? 0 : Math.max(0, performance.now() - startedAt);
					store.recordTurnSpan({
						sessionId: session.sessionId,
						runId,
						durationMs,
						aborted,
						hasError: error !== undefined && error.length > 0,
					});
				},
				onSessionDelete({ sessionId }) {
					clearSessionPending(sessionId);
				},
			});

			ctx.registerApi((request, response, url) => {
				if (request.method !== "GET") return false;
				if (url.pathname === "/api/telemetry/summary") {
					const windowHours = parseWindowHours(url.searchParams.get("windowHours"));
					sendJson(response, 200, store.summary(windowHours));
					return true;
				}
				if (url.pathname === "/api/telemetry/traces") {
					const limit = parseTraceLimit(url.searchParams.get("limit"));
					const rawSessionId = url.searchParams.get("sessionId")?.trim();
					sendJson(
						response,
						200,
						store.traces({
							limit,
							...(rawSessionId ? { sessionId: rawSessionId } : {}),
						}),
					);
					return true;
				}
				return false;
			});
		},
	});
}
