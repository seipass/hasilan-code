import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentSessionEvent, SessionManager } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { EventHub } from "../src/server/events.ts";
import { HttpError, sendJson } from "../src/server/http-host.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import {
	type BuiltinPluginSpec,
	defineBuiltinPlugin,
	loadServerProfile,
} from "../src/server/plugins/server-profile.ts";
import { sessionCheckpointsPlugin } from "../src/server/plugins/session-checkpoints.ts";
import { type ExecutionAdapter, HarnessError, SessionRegistry } from "../src/server/session-registry.ts";
import { TeamManager } from "../src/server/team-manager.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { SESSION_CHECKPOINTS_ID } from "../src/shared/plugin-profile.ts";
import type {
	CheckpointRestoreResult,
	ForkSessionResult,
	HandoffResult,
	SessionCheckpoint,
} from "../src/shared/session-checkpoints.ts";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const servers: Server[] = [];
const registries: SessionRegistry[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, { cwd });
	return stdout.trim();
}

async function initTempGitRepo(): Promise<string> {
	const repo = await makeTempDir("hcode-cp-repo-");
	await git(repo, "init");
	await git(repo, "config", "user.email", "test@example.com");
	await git(repo, "config", "user.name", "Test User");
	await writeFile(join(repo, "a.txt"), "initial-a\n", "utf8");
	await git(repo, "add", ".");
	await git(repo, "commit", "-m", "initial");
	return repo;
}

function createScriptedAdapter(
	onPrompt: (text: string, emit: (event: AgentSessionEvent) => void) => Promise<void>,
	manager: SessionManager,
): ExecutionAdapter {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	return {
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async prompt(text: string) {
			const userMessage = {
				role: "user" as const,
				content: [{ type: "text" as const, text }],
				timestamp: Date.now(),
			};
			manager.appendMessage(userMessage);
			emit({ type: "message_start", message: userMessage });
			emit({ type: "message_end", message: userMessage });
			await onPrompt(text, emit);
			emit({ type: "agent_settled", aborted: false });
		},
		async deliverInput() {},
		async injectContext() {
			return false;
		},
		async resumeContext() {},
		hasQueuedInput() {
			return false;
		},
		mutateQueuedInput() {
			return false;
		},
		async abort() {},
		async waitForIdle() {},
		clearQueue() {},
		getActiveToolNames() {
			return ["read", "edit", "write"];
		},
		async setModel() {},
		dispose() {
			listeners.clear();
		},
	};
}

function appendAssistantText(manager: SessionManager, emit: (event: AgentSessionEvent) => void, text: string) {
	const assistantMessage = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
	manager.appendMessage(assistantMessage);
	emit({ type: "message_start", message: assistantMessage });
	emit({ type: "message_end", message: assistantMessage });
}

interface HarnessFixture {
	repo: string;
	agentDir: string;
	baseUrl: string;
	registry: SessionRegistry;
	teams: TeamManager;
	filesChangedEvents: Array<{ workspaceId: string; paths: string[] }>;
}

async function createFixture(
	repo: string,
	onPrompt: (
		text: string,
		emit: (event: AgentSessionEvent) => void,
		manager: Parameters<typeof createScriptedAdapter>[1],
	) => Promise<void>,
): Promise<HarnessFixture> {
	const agentDir = await makeTempDir("hcode-cp-agent-");
	const filesChangedEvents: Array<{ workspaceId: string; paths: string[] }> = [];
	const events = new EventHub(() => undefined);
	const originalPublish = events.publish.bind(events);
	events.publish = (channel, id, payload) => {
		if (
			channel === "workspace" &&
			typeof payload === "object" &&
			payload !== null &&
			"type" in payload &&
			payload.type === "files_changed" &&
			"paths" in payload &&
			Array.isArray(payload.paths)
		) {
			filesChangedEvents.push({ workspaceId: id, paths: payload.paths as string[] });
		}
		originalPublish(channel, id, payload);
	};

	const builtins = new Map<string, BuiltinPluginSpec>([
		[
			SESSION_CHECKPOINTS_ID,
			defineBuiltinPlugin({
				id: SESSION_CHECKPOINTS_ID,
				hotReloadable: true,
				load: () => sessionCheckpointsPlugin(),
			}),
		],
	]);
	const runtime = await loadServerProfile(agentDir, builtins);
	const files = new WorkspaceFiles({
		onChanged: (event) => events.publish("workspace", event.workspaceId, event),
	});
	const registry = new SessionRegistry({
		agentDir,
		workspaceFiles: files,
		pluginHooks: {
			beforeTurn: (session, runId) => runtime.runBeforeTurn(session, runId),
			afterTurn: (session, runId, outcome) => runtime.runAfterTurn(session, runId, outcome),
			onSessionCreate: (session) => runtime.runOnSessionCreate(session),
			onSessionDelete: (sessionId) => runtime.runOnSessionDelete(sessionId),
			onExecutionEvent: (sessionId, event) => runtime.runOnExecutionEvent(sessionId, event),
		},
		adapterFactory: async (_descriptor, manager) =>
			createScriptedAdapter((text, emit) => onPrompt(text, emit, manager), manager),
	});
	await registry.initialize();
	const teams = new TeamManager(registry);

	runtime.services.provide(CORE_SERVICES.registry, registry);
	runtime.services.provide(CORE_SERVICES.teams, teams);
	runtime.services.provide(CORE_SERVICES.files, files);
	runtime.services.provide(CORE_SERVICES.events, events);

	registries.push(registry);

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
	if (!address || typeof address === "string") throw new Error("Failed to bind test server");
	return {
		repo,
		agentDir,
		baseUrl: `http://127.0.0.1:${address.port}`,
		registry,
		teams,
		filesChangedEvents,
	};
}

async function runTurnAndWait(fixture: HarnessFixture, sessionId: string, text: string): Promise<void> {
	const result = await fixture.teams.prompt(sessionId, { text, mode: "prompt" });
	for (let i = 0; i < 100; i++) {
		const snap = fixture.registry.projection(sessionId);
		if (!snap.currentRun) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Run ${result.runId} did not settle in time`);
}

afterEach(async () => {
	while (servers.length > 0) {
		const server = servers.pop();
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	while (registries.length > 0) {
		const reg = registries.pop();
		if (reg) await reg.close();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("session-checkpoints plugin", () => {
	it("captures checkpoints on beforeTurn and restores files, conversation, or both with undoable safety backup", async () => {
		const repo = await initTempGitRepo();
		let turn = 0;
		const fixture = await createFixture(repo, async (_text, emit, manager) => {
			turn += 1;
			if (turn === 1) {
				await writeFile(join(repo, "a.txt"), "turn-1-a\n", "utf8");
				await writeFile(join(repo, "b.txt"), "created-in-turn-1\n", "utf8");
				appendAssistantText(manager, emit, "turn 1 done");
			} else if (turn === 2) {
				await writeFile(join(repo, "a.txt"), "turn-2-a\n", "utf8");
				await writeFile(join(repo, "c.txt"), "created-in-turn-2\n", "utf8");
				await unlink(join(repo, "b.txt"));
				appendAssistantText(manager, emit, "turn 2 done");
			}
		});

		const ws = await fixture.registry.addWorkspace(repo);
		const session = await fixture.registry.create({ workspaceId: ws.id });
		await fixture.teams.ensureRoot(session.sessionId);

		await runTurnAndWait(fixture, session.sessionId, "first prompt");
		await runTurnAndWait(fixture, session.sessionId, "second prompt");

		const listRes = await fetch(`${fixture.baseUrl}/api/sessions/${session.sessionId}/checkpoints`);
		expect(listRes.status).toBe(200);
		const listBody = (await listRes.json()) as { checkpoints: SessionCheckpoint[] };
		// Newest first: [before turn 2, before turn 1]
		expect(listBody.checkpoints).toHaveLength(2);
		const beforeTurn2 = listBody.checkpoints[0]!;
		const beforeTurn1 = listBody.checkpoints[1]!;
		expect(beforeTurn2.gitTree).toMatch(/^[0-9a-f]{40}$/);
		expect(beforeTurn1.gitTree).toMatch(/^[0-9a-f]{40}$/);
		expect(beforeTurn2.leafId).toBeTruthy();
		expect(beforeTurn1.leafId).toBeUndefined();

		// 1) Restore FILES only to beforeTurn2 (should restore a.txt=turn-1-a, re-create b.txt, delete c.txt)
		const filesRestoreRes = await fetch(
			`${fixture.baseUrl}/api/sessions/${session.sessionId}/checkpoints/${beforeTurn2.id}/restore`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "files" }),
			},
		);
		expect(filesRestoreRes.status).toBe(200);
		const filesRestore = (await filesRestoreRes.json()) as CheckpointRestoreResult;
		expect(filesRestore.restoredFiles).toBe(true);
		expect(filesRestore.restoredConversation).toBe(false);
		expect(filesRestore.safetyBackupId).toBeTruthy();
		expect(filesRestore.changedPaths.sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
		expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("turn-1-a\n");
		expect(await readFile(join(repo, "b.txt"), "utf8")).toBe("created-in-turn-1\n");
		expect(existsSync(join(repo, "c.txt"))).toBe(false);
		expect(fixture.registry.projection(session.sessionId).messages).toHaveLength(4);
		expect(fixture.filesChangedEvents.length).toBeGreaterThan(0);

		// Undo using the auto-created safetyBackupId -> restores turn-2 working tree byte-for-byte
		const undoRes = await fetch(
			`${fixture.baseUrl}/api/sessions/${session.sessionId}/checkpoints/${filesRestore.safetyBackupId}/restore`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "both" }),
			},
		);
		expect(undoRes.status).toBe(200);
		expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("turn-2-a\n");
		expect(existsSync(join(repo, "b.txt"))).toBe(false);
		expect(await readFile(join(repo, "c.txt"), "utf8")).toBe("created-in-turn-2\n");

		// 2) Restore CONVERSATION only to beforeTurn2
		const convRestoreRes = await fetch(
			`${fixture.baseUrl}/api/sessions/${session.sessionId}/checkpoints/${beforeTurn2.id}/restore`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "conversation" }),
			},
		);
		expect(convRestoreRes.status).toBe(200);
		expect(fixture.registry.projection(session.sessionId).messages).toHaveLength(2);
		// Files untouched when mode === "conversation"
		expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("turn-2-a\n");

		// 3) Restore BOTH to beforeTurn1 (empty conversation + initial repo files)
		const bothRestoreRes = await fetch(
			`${fixture.baseUrl}/api/sessions/${session.sessionId}/checkpoints/${beforeTurn1.id}/restore`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "both" }),
			},
		);
		expect(bothRestoreRes.status).toBe(200);
		const bothRestore = (await bothRestoreRes.json()) as CheckpointRestoreResult;
		expect(bothRestore.restoredFiles).toBe(true);
		expect(bothRestore.restoredConversation).toBe(true);
		expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("initial-a\n");
		expect(existsSync(join(repo, "b.txt"))).toBe(false);
		expect(existsSync(join(repo, "c.txt"))).toBe(false);
		expect(fixture.registry.projection(session.sessionId).messages).toHaveLength(0);

		// Safety backup entry is marked safetyBackup: true and visible in listing
		const afterList = (await (
			await fetch(`${fixture.baseUrl}/api/sessions/${session.sessionId}/checkpoints`)
		).json()) as { checkpoints: SessionCheckpoint[] };
		expect(afterList.checkpoints.some((cp) => cp.safetyBackup === true)).toBe(true);

		// HEAD commit itself is untouched
		expect(await git(repo, "log", "-1", "--pretty=%s")).toBe("initial");
	});

	it("records conversation-only checkpoints cleanly in non-Git workspaces", async () => {
		const nonGitDir = await makeTempDir("hcode-cp-nongit-");
		await mkdir(join(nonGitDir, "sub"), { recursive: true });
		const fixture = await createFixture(nonGitDir, async (_text, emit, manager) => {
			appendAssistantText(manager, emit, "non-git reply");
		});
		const ws = await fixture.registry.addWorkspace(nonGitDir);
		const session = await fixture.registry.create({ workspaceId: ws.id });
		await fixture.teams.ensureRoot(session.sessionId);
		await runTurnAndWait(fixture, session.sessionId, "hello");

		const res = await fetch(`${fixture.baseUrl}/api/sessions/${session.sessionId}/checkpoints`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { checkpoints: SessionCheckpoint[] };
		expect(body.checkpoints).toHaveLength(1);
		expect(body.checkpoints[0]?.gitTree).toBeUndefined();

		const failRestore = await fetch(
			`${fixture.baseUrl}/api/sessions/${session.sessionId}/checkpoints/${body.checkpoints[0]!.id}/restore`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "files" }),
			},
		);
		expect(failRestore.status).toBe(409);
	});

	it("forks conversation history up to entryId without modifying parent session", async () => {
		const repo = await initTempGitRepo();
		let turn = 0;
		const fixture = await createFixture(repo, async (_text, emit, manager) => {
			turn += 1;
			appendAssistantText(manager, emit, `reply-${turn}`);
		});
		const ws = await fixture.registry.addWorkspace(repo);
		const session = await fixture.registry.create({ workspaceId: ws.id });
		await fixture.registry.renameSession(session.sessionId, "Parent Chat");
		await fixture.teams.ensureRoot(session.sessionId);

		await runTurnAndWait(fixture, session.sessionId, "first message");
		const entriesAfterTurn1 = fixture.registry.getSessionEntries(session.sessionId);
		const firstAssistantEntry = entriesAfterTurn1.find(
			(entry) => entry.type === "message" && entry.message.role === "assistant",
		);
		expect(firstAssistantEntry).toBeDefined();

		await runTurnAndWait(fixture, session.sessionId, "second message");
		expect(fixture.registry.projection(session.sessionId).messages).toHaveLength(4);

		const forkRes = await fetch(`${fixture.baseUrl}/api/sessions/${session.sessionId}/fork`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ entryId: firstAssistantEntry!.id }),
		});
		expect(forkRes.status).toBe(201);
		const forked = (await forkRes.json()) as ForkSessionResult<{
			sessionId: string;
			title?: string;
			messages: Array<{ role: string; content: unknown }>;
		}>;
		expect(forked.session.sessionId).not.toBe(session.sessionId);
		expect(forked.workspace.id).toBe(ws.id);
		expect(forked.session.title).toContain("Parent Chat");
		// Only first user + first assistant messages retained in fork
		expect(forked.session.messages).toHaveLength(2);
		// Parent session remains completely untouched
		expect(fixture.registry.projection(session.sessionId).messages).toHaveLength(4);
	});

	it("creates a linked handoff child session with structured context and modified files", async () => {
		const repo = await initTempGitRepo();
		const fixture = await createFixture(repo, async (_text, emit, manager) => {
			const toolCallMsg = {
				role: "assistant" as const,
				content: [
					{
						type: "toolCall" as const,
						id: "call-edit-1",
						name: "edit",
						arguments: { path: "src/feature.ts" },
					},
				],
				api: "anthropic-messages" as const,
				provider: "faux",
				model: "faux-1",
				usage: {
					input: 5,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 10,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse" as const,
				timestamp: Date.now(),
			};
			manager.appendMessage(toolCallMsg);
			emit({ type: "message_start", message: toolCallMsg });
			emit({ type: "message_end", message: toolCallMsg });
			emit({
				type: "tool_execution_start",
				toolCallId: "call-edit-1",
				toolName: "edit",
				args: { path: "src/feature.ts" },
			});
			emit({
				type: "tool_execution_end",
				toolCallId: "call-edit-1",
				toolName: "edit",
				result: { details: { path: "src/feature.ts" } },
				isError: false,
			});
			appendAssistantText(manager, emit, "Implemented initial feature in src/feature.ts.");
		});

		const ws = await fixture.registry.addWorkspace(repo);
		const session = await fixture.registry.create({ workspaceId: ws.id });
		await fixture.registry.renameSession(session.sessionId, "Feature Work");
		await fixture.teams.ensureRoot(session.sessionId);

		await runTurnAndWait(fixture, session.sessionId, "Update src/feature.ts");

		const handoffRes = await fetch(`${fixture.baseUrl}/api/sessions/${session.sessionId}/handoff`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ goal: "Add unit tests and run typecheck" }),
		});
		expect(handoffRes.status).toBe(201);
		const body = (await handoffRes.json()) as HandoffResult<{
			sessionId: string;
			parentSessionId?: string;
			title?: string;
			messages: Array<{ role: string; content: unknown }>;
		}>;
		expect(body.session.parentSessionId).toBe(session.sessionId);
		expect(body.session.title).toContain("Feature Work");
		expect(body.workspace.id).toBe(ws.id);
		expect(body.modifiedFiles).toEqual(["src/feature.ts"]);
		expect(body.handoffSummary).toContain("Feature Work");
		expect(body.handoffSummary).toContain("src/feature.ts");
		expect(body.handoffSummary).toContain("Add unit tests and run typecheck");
		expect(body.session.messages).toHaveLength(1);
		expect(body.session.messages[0]?.role).toBe("custom");
	});
});
