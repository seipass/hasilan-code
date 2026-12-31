import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	type CheckpointRestoreResult,
	type ForkSessionResult,
	forkSessionRequestSchema,
	type HandoffResult,
	handoffSessionRequestSchema,
	restoreCheckpointRequestSchema,
	SESSION_CHECKPOINT_CUSTOM_TYPE,
	SESSION_HANDOFF_CUSTOM_TYPE,
	type SessionCheckpoint,
} from "../../shared/session-checkpoints.ts";
import { captureWorktreeTreeWithScratchIndex } from "../checkpoint-capture-index.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { HarnessError, type SessionRegistry, type SessionSnapshot } from "../session-registry.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

const execFileAsync = promisify(execFile);

export const SESSION_CHECKPOINTS_META = {
	label: "チェックポイント・分岐・引き継ぎ",
	description: "会話状態のチェックポイント保存・巻き戻し・分岐・引き継ぎを提供します。",
	category: "sessions",
} as const;

const REQUEST_MAX_BYTES = 256 * 1024;
const MAX_HANDOFF_MESSAGES = 6;
const MAX_HANDOFF_MESSAGE_CHARS = 400;
const MAX_HANDOFF_FILES = 50;
const FILE_MUTATING_TOOLS = new Set(["edit", "write", "ast_edit", "hashline_edit"]);

const restoreQueues = new Map<string, Promise<void>>();

function cleanGitEnv(indexFile?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX", "LC_ALL"]) {
		delete env[key];
	}
	env.LC_MESSAGES = "C";
	env.LANGUAGE = "C";
	if (indexFile) env.GIT_INDEX_FILE = indexFile;
	return env;
}

async function serializeByCwd<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
	const previous = restoreQueues.get(cwd) ?? Promise.resolve();
	const run = previous.then(operation, operation);
	const tail = run.then(
		() => undefined,
		() => undefined,
	);
	restoreQueues.set(cwd, tail);
	try {
		return await run;
	} finally {
		if (restoreQueues.get(cwd) === tail) restoreQueues.delete(cwd);
	}
}

async function restoreWorktreeFromTree(cwd: string, currentTree: string, targetTree: string): Promise<string[]> {
	const tempDir = await mkdtemp(join(tmpdir(), "hcode-checkpoint-restore-"));
	const scratchIndex = join(tempDir, "index");
	const env = cleanGitEnv(scratchIndex);
	try {
		const diffOut = await execFileAsync(
			"git",
			["-c", "core.fsmonitor=false", "diff", "--name-only", "-z", currentTree, targetTree],
			{ cwd, env: cleanGitEnv(), timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
		);
		const changedPaths = diffOut.stdout.split("\0").filter((entry) => entry.length > 0);
		if (changedPaths.length === 0) return [];
		await execFileAsync(
			"git",
			["-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", "read-tree", currentTree],
			{
				cwd,
				env,
				timeout: 15_000,
			},
		);
		await execFileAsync(
			"git",
			["-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", "read-tree", "--reset", "-u", targetTree],
			{
				cwd,
				env,
				timeout: 30_000,
			},
		);
		await execFileAsync(
			"git",
			["-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", "checkout-index", "-a", "-f"],
			{
				cwd,
				env,
				timeout: 30_000,
			},
		);
		return changedPaths;
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
	}
}

function asCheckpoint(entry: { id: string; timestamp: string; data: unknown }): SessionCheckpoint {
	const raw =
		typeof entry.data === "object" && entry.data !== null ? (entry.data as Record<string, unknown>) : undefined;
	return {
		id: entry.id,
		runId: typeof raw?.runId === "string" ? raw.runId : "unknown",
		...(typeof raw?.leafId === "string" && raw.leafId ? { leafId: raw.leafId } : {}),
		...(typeof raw?.gitTree === "string" && raw.gitTree ? { gitTree: raw.gitTree } : {}),
		...(typeof raw?.externalTurnId === "string" && raw.externalTurnId ? { externalTurnId: raw.externalTurnId } : {}),
		createdAt: typeof raw?.createdAt === "string" && raw.createdAt ? raw.createdAt : entry.timestamp,
		...(typeof raw?.label === "string" && raw.label ? { label: raw.label } : {}),
		...(raw?.safetyBackup === true ? { safetyBackup: true } : {}),
	};
}

function listCheckpoints(registry: SessionRegistry, sessionId: string): SessionCheckpoint[] {
	// Validate session existence first so unknown IDs return 404.
	registry.descriptor(sessionId);
	return registry.listCustomEntries<unknown>(sessionId, SESSION_CHECKPOINT_CUSTOM_TYPE).map(asCheckpoint).reverse();
}

function extractModifiedFiles(snapshot: SessionSnapshot): string[] {
	const paths = new Set<string>();
	for (const tool of snapshot.toolCalls) {
		if (tool.status !== "success" || !FILE_MUTATING_TOOLS.has(tool.name)) continue;
		const input =
			typeof tool.input === "object" && tool.input !== null ? (tool.input as Record<string, unknown>) : undefined;
		const result =
			typeof tool.result === "object" && tool.result !== null ? (tool.result as Record<string, unknown>) : undefined;
		const details =
			result && typeof result.details === "object" && result.details !== null
				? (result.details as Record<string, unknown>)
				: result;
		if (typeof details?.path === "string" && details.path.trim()) {
			paths.add(details.path.trim());
		} else if (Array.isArray(details?.paths)) {
			for (const item of details.paths) {
				if (typeof item === "string" && item.trim()) paths.add(item.trim());
			}
		} else if (typeof input?.path === "string" && input.path.trim()) {
			paths.add(input.path.trim());
		} else if (typeof details?.diff === "string") {
			for (const match of details.diff.matchAll(/^\+\+\+ (.+)$/gm)) {
				const candidate = match[1]?.trim();
				if (candidate && candidate !== "/dev/null") paths.add(candidate.replace(/^b\//, ""));
			}
		}
	}
	return [...paths].sort().slice(0, MAX_HANDOFF_FILES);
}

function extractPlainText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const chunks: string[] = [];
	for (const part of content) {
		if (typeof part === "object" && part !== null && "type" in part && part.type === "text" && "text" in part) {
			if (typeof part.text === "string" && part.text.trim()) chunks.push(part.text.trim());
		}
	}
	return chunks.join("\n");
}

function truncate(text: string, maxChars: number): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxChars) return normalized;
	return `${normalized.slice(0, maxChars)}…`;
}

function buildHandoffBrief(
	snapshot: SessionSnapshot,
	goalOverride?: string,
): { summary: string; modifiedFiles: string[] } {
	const title = snapshot.title?.trim() || "無題の会話";
	const modifiedFiles = extractModifiedFiles(snapshot);
	const recentDecisions = snapshot.messages
		.filter((message) => (message.role === "user" || message.role === "assistant") && !message.importedContext)
		.map((message) => ({
			role: message.role === "user" ? "ユーザー" : "アシスタント",
			text: truncate(extractPlainText(message.content), MAX_HANDOFF_MESSAGE_CHARS),
		}))
		.filter((entry) => entry.text.length > 0)
		.slice(-MAX_HANDOFF_MESSAGES);
	const remainingGoal = goalOverride?.trim() || snapshot.goal?.objective?.trim() || "前の会話の作業を継続する";

	const lines: string[] = [
		"## セッション引き継ぎ",
		"",
		`- 元セッション: ${title} (\`${snapshot.sessionId}\`)`,
		`- ワークスペース: \`${snapshot.cwd}\``,
		`- 残りの目標: ${remainingGoal}`,
		"",
		"### 変更したファイル",
	];
	if (modifiedFiles.length > 0) {
		for (const file of modifiedFiles) lines.push(`- \`${file}\``);
	} else {
		lines.push("- なし（または記録された編集ツール呼び出しなし）");
	}
	lines.push("", "### 直近の経緯・決定事項");
	if (recentDecisions.length > 0) {
		for (const item of recentDecisions) lines.push(`- **${item.role}**: ${item.text}`);
	} else {
		lines.push("- 会話履歴はありません。");
	}
	return { summary: lines.join("\n"), modifiedFiles };
}

export function sessionCheckpointsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: SESSION_CHECKPOINTS_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerHooks({
				async beforeTurn({ session, runId }) {
					const registry = ctx.getService(CORE_SERVICES.registry);
					if (!registry) return;
					const leafId = registry.getLeafId(session.sessionId);
					const externalTurnId = registry.getLastExternalTurnId(session.sessionId);
					let gitTree: string | undefined;
					try {
						const captured = await captureWorktreeTreeWithScratchIndex(
							session.cwd,
							`checkpoint-${session.sessionId}`,
						);
						gitTree = captured.tree;
					} catch {
						// Non-Git directories still record conversation-only checkpoints.
					}
					const payload: Omit<SessionCheckpoint, "id"> = {
						runId,
						...(leafId ? { leafId } : {}),
						...(gitTree ? { gitTree } : {}),
						...(externalTurnId ? { externalTurnId } : {}),
						createdAt: new Date().toISOString(),
						label: `ターン ${runId.slice(0, 8)} 実行前`,
					};
					registry.recordCustomEntry(session.sessionId, SESSION_CHECKPOINT_CUSTOM_TYPE, payload);
				},
			});

			ctx.registerApi(async (request, response, _url, parts) => {
				if (parts[1] !== "sessions" || !parts[2]) return false;
				const sessionId = parts[2];

				// GET /api/sessions/:id/checkpoints
				if (parts.length === 4 && parts[3] === "checkpoints" && request.method === "GET") {
					const registry = ctx.requireService(CORE_SERVICES.registry);
					sendJson(response, 200, { checkpoints: listCheckpoints(registry, sessionId) });
					return true;
				}

				// POST /api/sessions/:id/checkpoints/:checkpointId/restore
				if (
					parts.length === 6 &&
					parts[3] === "checkpoints" &&
					parts[4] &&
					parts[5] === "restore" &&
					request.method === "POST"
				) {
					const checkpointId = parts[4];
					const registry = ctx.requireService(CORE_SERVICES.registry);
					const events = ctx.getService(CORE_SERVICES.events);
					const input = await readJson(request, restoreCheckpointRequestSchema, REQUEST_MAX_BYTES);
					const snapshot = registry.projection(sessionId);
					if (snapshot.currentRun) {
						throw new HarnessError("実行中のセッションは復元できません。停止してから実行してください。", 409);
					}
					const checkpoint = listCheckpoints(registry, sessionId).find((entry) => entry.id === checkpointId);
					if (!checkpoint) {
						throw new HttpError(404, "指定されたチェックポイントが見つかりません。");
					}
					const wantsFiles = input.mode === "files" || input.mode === "both";
					const wantsConversation = input.mode === "conversation" || input.mode === "both";
					if (wantsFiles && !checkpoint.gitTree) {
						throw new HttpError(409, "このチェックポイントにはファイルのスナップショットがありません。");
					}

					const descriptor = registry.descriptor(sessionId);
					let safetyBackupId: string | undefined;
					let changedPaths: string[] = [];

					if (wantsFiles && checkpoint.gitTree) {
						const targetTree = checkpoint.gitTree;
						const outcome = await serializeByCwd(descriptor.cwd, async () => {
							const currentLeafId = registry.getLeafId(sessionId);
							const current = await captureWorktreeTreeWithScratchIndex(
								descriptor.cwd,
								`checkpoint-${sessionId}`,
							);
							const backupId = registry.recordCustomEntry(sessionId, SESSION_CHECKPOINT_CUSTOM_TYPE, {
								runId: "safety-backup",
								...(currentLeafId ? { leafId: currentLeafId } : {}),
								gitTree: current.tree,
								createdAt: new Date().toISOString(),
								label: "復元前の安全バックアップ",
								safetyBackup: true,
							} satisfies Omit<SessionCheckpoint, "id">);
							const paths = await restoreWorktreeFromTree(descriptor.cwd, current.tree, targetTree);
							return { backupId, paths };
						});
						safetyBackupId = outcome.backupId;
						changedPaths = outcome.paths;
						if (changedPaths.length > 0) {
							events?.publish("workspace", descriptor.workspaceId, {
								type: "files_changed",
								workspaceId: descriptor.workspaceId,
								paths: changedPaths,
							});
						}
						registry.notifyWorkspaceChanged(descriptor.workspaceId);
					}

					if (wantsConversation) {
						await registry.navigateConversationTree(sessionId, checkpoint.leafId, {
							...(checkpoint.externalTurnId ? { externalTurnId: checkpoint.externalTurnId } : {}),
						});
					} else {
						registry.changed(sessionId);
					}

					const result: CheckpointRestoreResult = {
						checkpointId: checkpoint.id,
						mode: input.mode,
						restoredFiles: wantsFiles,
						restoredConversation: wantsConversation,
						...(safetyBackupId ? { safetyBackupId } : {}),
						changedPaths,
						...(checkpoint.leafId ? { leafId: checkpoint.leafId } : {}),
					};
					sendJson(response, 200, result);
					return true;
				}

				// POST /api/sessions/:id/fork
				if (parts.length === 4 && parts[3] === "fork" && request.method === "POST") {
					const registry = ctx.requireService(CORE_SERVICES.registry);
					const input = await readJson(request, forkSessionRequestSchema, REQUEST_MAX_BYTES);
					const forked = await registry.forkConversationFromEntry(sessionId, input.entryId, {
						title: input.title,
					});
					const result: ForkSessionResult = {
						session: registry.page(forked.sessionId),
						workspace: {
							id: forked.workspaceId,
							path: registry.getWorkspaceRoot(forked.workspaceId),
						},
					};
					sendJson(response, 201, result);
					return true;
				}

				// POST /api/sessions/:id/handoff
				if (parts.length === 4 && parts[3] === "handoff" && request.method === "POST") {
					const registry = ctx.requireService(CORE_SERVICES.registry);
					const input = await readJson(request, handoffSessionRequestSchema, REQUEST_MAX_BYTES);
					const snapshot = registry.projection(sessionId);
					const { summary, modifiedFiles } = buildHandoffBrief(snapshot, input.goal);
					const parentTitle = snapshot.title?.trim() || "無題の会話";
					const childTitle = `${parentTitle} (引き継ぎ)`.slice(0, 200);

					const child = await registry.mutate(async () => {
						const created = await registry.createWithinMutation({
							workspaceId: snapshot.workspaceId,
							parentSessionId: sessionId,
							model: snapshot.model ? { ...snapshot.model } : undefined,
							thinkingLevel: snapshot.thinkingLevel,
							...(snapshot.approvalMode ? { approvalMode: snapshot.approvalMode } : {}),
							...(snapshot.externalMode ? { externalMode: snapshot.externalMode } : {}),
							...(snapshot.serviceTier !== undefined ? { serviceTier: snapshot.serviceTier } : {}),
							...(snapshot.harnessMode ? { harnessMode: snapshot.harnessMode } : {}),
							skipWorktreeCreation: true,
							deferPersist: true,
						});
						const descriptor = registry.descriptor(created.sessionId);
						descriptor.title = childTitle;
						registry.recordCustomMessage(created.sessionId, SESSION_HANDOFF_CUSTOM_TYPE, summary, true, {
							parentSessionId: sessionId,
							modifiedFiles,
						});
						await registry.persist();
						registry.changed(created.sessionId);
						registry.notifyWorkspaceChanged(created.workspaceId);
						return descriptor;
					});

					const result: HandoffResult = {
						session: registry.page(child.sessionId),
						workspace: {
							id: child.workspaceId,
							path: registry.getWorkspaceRoot(child.workspaceId),
						},
						handoffSummary: summary,
						modifiedFiles,
					};
					sendJson(response, 201, result);
					return true;
				}

				return false;
			});
		},
	});
}
