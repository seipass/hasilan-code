import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineBuiltinPlugin, defineServerPlugin, loadServerProfile } from "../src/server/plugins/server-profile.ts";
import {
	TELEMETRY_RETENTION_MS,
	TelemetryStore,
	type TelemetrySummary,
	type TelemetryTracesResponse,
	telemetryPlugin,
} from "../src/server/plugins/telemetry.ts";
import { TELEMETRY_ID } from "../src/shared/plugin-profile.ts";

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "hcode-telemetry-"));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function withApiServer(
	handler: (req: IncomingMessage, res: ServerResponse, url: URL, parts: string[]) => boolean | Promise<boolean>,
	run: (origin: string) => Promise<void>,
): Promise<void> {
	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const parts = url.pathname.split("/").filter(Boolean);
		try {
			const handled = await handler(req, res, url, parts);
			if (!handled) {
				res.statusCode = 404;
				res.end(JSON.stringify({ error: "Not found" }));
			}
		} catch (error) {
			const statusCode =
				error && typeof error === "object" && "status" in error && typeof error.status === "number"
					? error.status
					: 500;
			res.statusCode = statusCode;
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("Expected TCP server address");
	}
	try {
		await run(`http://127.0.0.1:${address.port}`);
	} finally {
		await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
	}
}

describe("TelemetryStore", () => {
	it("computes p50/p95, toolErrorRate, editFirstTrySuccessRate, lspDiagnosticTriggers, and window filtering", () => {
		const now = 1_700_000_000_000;
		const store = new TelemetryStore(join(dir, "telemetry.sqlite"));
		try {
			for (let i = 1; i <= 20; i++) {
				store.recordToolSpan({
					sessionId: "s1",
					toolName: "read",
					durationMs: i * 10,
					isError: i === 20,
					hadLspDiagnostics: false,
					createdAt: now - 1000,
				});
			}

			// 4 edit-like calls: 2 clean, 1 with LSP diagnostics, 1 error => 2/4 = 0.5
			store.recordToolSpan({
				sessionId: "s1",
				toolName: "edit",
				durationMs: 40,
				isError: false,
				hadLspDiagnostics: false,
				createdAt: now - 500,
			});
			store.recordToolSpan({
				sessionId: "s1",
				toolName: "write",
				durationMs: 60,
				isError: false,
				hadLspDiagnostics: false,
				createdAt: now - 400,
			});
			store.recordToolSpan({
				sessionId: "s2",
				toolName: "edit",
				durationMs: 80,
				isError: false,
				hadLspDiagnostics: true,
				createdAt: now - 300,
			});
			store.recordToolSpan({
				sessionId: "s2",
				toolName: "ast_edit",
				durationMs: 100,
				isError: true,
				hadLspDiagnostics: false,
				createdAt: now - 200,
			});

			// Outside 1h window (2h ago)
			store.recordToolSpan({
				sessionId: "s-old",
				toolName: "edit",
				durationMs: 999,
				isError: true,
				hadLspDiagnostics: true,
				createdAt: now - 2 * 60 * 60 * 1000,
			});

			store.recordTurnSpan({
				sessionId: "s1",
				runId: "r1",
				durationMs: 1000,
				aborted: false,
				hasError: false,
				createdAt: now - 1000,
			});
			store.recordTurnSpan({
				sessionId: "s1",
				runId: "r2",
				durationMs: 2000,
				aborted: true,
				hasError: false,
				createdAt: now - 500,
			});
			store.recordTurnSpan({
				sessionId: "s2",
				runId: "r3",
				durationMs: 3000,
				aborted: false,
				hasError: true,
				createdAt: now - 200,
			});

			const summary = store.summary(1, now);
			expect(summary.windowHours).toBe(1);
			expect(summary.totalTurns).toBe(3);
			expect(summary.abortedTurns).toBe(1);
			expect(summary.failedTurns).toBe(1);
			expect(summary.avgTurnDurationMs).toBe(2000);
			expect(summary.totalToolCalls).toBe(24);
			expect(summary.toolErrorRate).toBeCloseTo(2 / 24, 6);
			expect(summary.editFirstTrySuccessRate).toBeCloseTo(0.5, 6);
			expect(summary.lspDiagnosticTriggers).toBe(1);

			const readStats = summary.byTool.find((item) => item.toolName === "read");
			expect(readStats).toEqual({
				toolName: "read",
				calls: 20,
				errors: 1,
				p50Ms: 100,
				p95Ms: 190,
			});
		} finally {
			store.close();
		}
	});

	it("prunes spans older than 7 days", () => {
		const now = 1_700_000_000_000;
		const store = new TelemetryStore(join(dir, "telemetry.sqlite"));
		try {
			store.recordToolSpan({
				sessionId: "old",
				toolName: "bash",
				durationMs: 50,
				isError: false,
				hadLspDiagnostics: false,
				createdAt: now - TELEMETRY_RETENTION_MS - 1,
			});
			store.recordToolSpan({
				sessionId: "fresh",
				toolName: "bash",
				durationMs: 50,
				isError: false,
				hadLspDiagnostics: false,
				createdAt: now - TELEMETRY_RETENTION_MS + 1000,
			});
			store.recordTurnSpan({
				sessionId: "old",
				runId: "r-old",
				durationMs: 500,
				aborted: false,
				hasError: false,
				createdAt: now - TELEMETRY_RETENTION_MS - 5000,
			});
			store.recordTurnSpan({
				sessionId: "fresh",
				runId: "r-fresh",
				durationMs: 500,
				aborted: false,
				hasError: false,
				createdAt: now - 1000,
			});

			const pruned = store.prune(now);
			expect(pruned).toEqual({ deletedToolSpans: 1, deletedTurnSpans: 1 });

			const traces = store.traces({ limit: 50 });
			expect(traces.toolSpans.map((span) => span.sessionId)).toEqual(["fresh"]);
			expect(traces.turnSpans.map((span) => span.sessionId)).toEqual(["fresh"]);
		} finally {
			store.close();
		}
	});
});

describe("telemetryPlugin", () => {
	it("records hook spans, serves summary/traces APIs, uses WAL mode, and closes SQLite on dispose", async () => {
		const builtins = new Map([
			[TELEMETRY_ID, defineBuiltinPlugin({ id: TELEMETRY_ID, hotReloadable: true, load: telemetryPlugin })],
		]);
		const runtime = await loadServerProfile(dir, builtins);
		const dbPath = join(dir, "telemetry.sqlite");
		expect(existsSync(dbPath)).toBe(true);

		const session1 = { sessionId: "session-1", workspaceId: "ws-1", cwd: dir };
		const session2 = { sessionId: "session-2", workspaceId: "ws-1", cwd: dir };

		await runtime.runBeforeTurn(session1, "run-1");
		await runtime.runBeforeToolCall(session1, "edit", { path: "a.ts" });
		await runtime.runAfterToolCall(session1, "edit", false, { path: "a.ts" }, [
			{ type: "text", text: "Updated a.ts\n\n[LSP Diagnostics]\nerror TS2322" },
		]);
		await runtime.runBeforeToolCall(session1, "edit", { path: "b.ts" });
		await runtime.runAfterToolCall(session1, "edit", false, { path: "b.ts" }, [
			{ type: "text", text: "Updated b.ts" },
		]);
		await runtime.runAfterTurn(session1, "run-1", { aborted: false, result: "ok" });

		await runtime.runBeforeTurn(session2, "run-2");
		await runtime.runBeforeToolCall(session2, "bash", { command: "false" });
		await runtime.runAfterToolCall(session2, "bash", true, { command: "false" }, "failed");
		await runtime.runAfterTurn(session2, "run-2", { aborted: true, error: "cancelled" });

		await withApiServer(
			(req, res, url, parts) => runtime.handleApi(req, res, url, parts),
			async (origin) => {
				const summaryRes = await fetch(`${origin}/api/telemetry/summary?windowHours=24`);
				expect(summaryRes.status).toBe(200);
				const summary = (await summaryRes.json()) as TelemetrySummary;
				expect(summary.windowHours).toBe(24);
				expect(summary.totalTurns).toBe(2);
				expect(summary.abortedTurns).toBe(1);
				expect(summary.failedTurns).toBe(1);
				expect(summary.totalToolCalls).toBe(3);
				expect(summary.toolErrorRate).toBeCloseTo(1 / 3, 6);
				expect(summary.editFirstTrySuccessRate).toBeCloseTo(0.5, 6);
				expect(summary.lspDiagnosticTriggers).toBe(1);
				expect(summary.byTool.map((entry) => entry.toolName)).toEqual(["edit", "bash"]);

				const badWindow = await fetch(`${origin}/api/telemetry/summary?windowHours=-5`);
				expect(badWindow.status).toBe(400);

				const tracesRes = await fetch(`${origin}/api/telemetry/traces?limit=10&sessionId=session-1`);
				expect(tracesRes.status).toBe(200);
				const traces = (await tracesRes.json()) as TelemetryTracesResponse;
				expect(traces.toolSpans).toHaveLength(2);
				expect(traces.toolSpans.every((span) => span.sessionId === "session-1")).toBe(true);
				expect(traces.toolSpans.some((span) => span.hadLspDiagnostics)).toBe(true);
				expect(traces.turnSpans).toHaveLength(1);
				expect(traces.turnSpans[0].runId).toBe("run-1");

				const badLimit = await fetch(`${origin}/api/telemetry/traces?limit=0`);
				expect(badLimit.status).toBe(400);
			},
		);

		await runtime.close();

		// Re-open directly to verify WAL mode and persisted rows after clean disposal.
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const modeRow = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
			expect(modeRow.journal_mode.toLowerCase()).toBe("wal");
			const toolCount = db.prepare("SELECT COUNT(*) AS count FROM tool_spans").get() as { count: number };
			const turnCount = db.prepare("SELECT COUNT(*) AS count FROM turn_spans").get() as { count: number };
			expect(toolCount.count).toBe(3);
			expect(turnCount.count).toBe(2);
		} finally {
			db.close();
		}
	});

	it.each(["before", "after"] as const)(
		"detects aggregated [LSP Diagnostics] appendText regardless of plugin order (lsp %s telemetry) and inside { content }",
		async (order) => {
			const lspStubSpec = defineBuiltinPlugin({
				id: "lsp-stub",
				hotReloadable: true,
				load: () =>
					defineServerPlugin({
						apiVersion: 2,
						hotReloadable: true,
						activate(ctx) {
							ctx.registerHooks({
								afterToolCall({ toolName }) {
									if (toolName === "edit") {
										return { appendText: "\n\n[LSP Diagnostics]\nerror TS2322: Type mismatch" };
									}
									return undefined;
								},
							});
						},
					}),
			});
			const telemetrySpec = defineBuiltinPlugin({
				id: TELEMETRY_ID,
				hotReloadable: true,
				load: telemetryPlugin,
			});

			const entries: Array<[string, typeof telemetrySpec]> =
				order === "before"
					? [
							["lsp-stub", lspStubSpec],
							[TELEMETRY_ID, telemetrySpec],
						]
					: [
							[TELEMETRY_ID, telemetrySpec],
							["lsp-stub", lspStubSpec],
						];
			const runtime = await loadServerProfile(dir, new Map(entries));
			try {
				const session = { sessionId: `order-${order}`, workspaceId: "ws-1", cwd: dir };
				// Case 1: [LSP Diagnostics] comes only via sibling plugin's appendText
				await runtime.runBeforeToolCall(session, "edit", { path: "a.ts" });
				const settled = await runtime.runAfterToolCall(session, "edit", false, { path: "a.ts" }, [
					{ type: "text", text: "Updated a.ts" },
				]);
				expect(settled.appendText).toContain("[LSP Diagnostics]");

				// Case 2: [LSP Diagnostics] comes inside { content: [...] } result object
				await runtime.runBeforeToolCall(session, "write", { path: "b.ts" });
				await runtime.runAfterToolCall(
					session,
					"write",
					false,
					{ path: "b.ts" },
					{ content: [{ type: "text", text: "Wrote b.ts\n\n[LSP Diagnostics]\nerror TS2304" }] },
				);

				// Case 3: Clean edit with no diagnostics (using non-stubbed tool name)
				await runtime.runBeforeToolCall(session, "ast_edit", { path: "c.ts" });
				await runtime.runAfterToolCall(
					session,
					"ast_edit",
					false,
					{ path: "c.ts" },
					{ content: [{ type: "text", text: "Clean" }] },
				);

				await withApiServer(
					(req, res, url, parts) => runtime.handleApi(req, res, url, parts),
					async (origin) => {
						const summaryRes = await fetch(`${origin}/api/telemetry/summary?windowHours=24`);
						expect(summaryRes.status).toBe(200);
						const summary = (await summaryRes.json()) as TelemetrySummary;
						expect(summary.totalToolCalls).toBe(3);
						expect(summary.lspDiagnosticTriggers).toBe(2);
						expect(summary.editFirstTrySuccessRate).toBeCloseTo(1 / 3, 6);
					},
				);
			} finally {
				await runtime.close();
			}
		},
	);
});
