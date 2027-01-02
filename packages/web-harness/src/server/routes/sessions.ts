import type { IncomingMessage } from "node:http";
import { ATTACHMENT_LIMITS } from "../../shared/attachments.ts";
import {
	modelSchema,
	pendingInputActionSchema,
	promptSchema,
	sessionApprovalModeSchema,
	sessionConfigOptionSchema,
	sessionCreateSchema,
	sessionExternalModeSchema,
	sessionHarnessModeSchema,
	sessionRenameSchema,
	sessionServiceTierSchema,
	thinkingSchema,
} from "../../shared/contracts.ts";
import { TOOL_RESULT_PAGE_CHARS } from "../../shared/session-history.ts";
import { surfaceActionSchema } from "../../shared/surfaces.ts";
import type { ArtifactStore } from "../artifacts.ts";
import { HttpError, readJson } from "../http-host.ts";
import type { SplitClassifierService, SudoAskpassService } from "../plugins/core-services.ts";
import { pluginSession, type ToolSession } from "../plugins/session.ts";
import { savePromptAttachments } from "../prompt-attachments.ts";
import type { SessionRegistry } from "../session-registry.ts";
import type { TeamManager } from "../team-manager.ts";
import type { WorkspaceFiles } from "../workspace-files.ts";

export interface SessionsRouteContext {
	request: IncomingMessage;
	url: URL;
	method: string | undefined;
	parts: readonly string[];
	registry: SessionRegistry;
	teams: TeamManager;
	files: WorkspaceFiles;
	artifacts: ArtifactStore;
	getSplitClassifier?: () => SplitClassifierService | undefined;
	getSudoAskpass?: () => SudoAskpassService | undefined;
	closePluginSession: (sessionId: string) => Promise<void>;
	runBeforePrompt?: (session: ToolSession, text: string) => Promise<string>;
	runAfterPrompt?: (session: ToolSession, text: string) => Promise<void>;
	runOnSessionAbort?: (sessionId: string) => Promise<void>;
	reply: (data: unknown, status?: number) => boolean;
}

export async function handleSessionsRoute(ctx: SessionsRouteContext): Promise<boolean> {
	const {
		request,
		url,
		method,
		parts,
		registry,
		teams,
		files,
		artifacts,
		getSplitClassifier,
		getSudoAskpass,
		closePluginSession,
		runBeforePrompt,
		runAfterPrompt,
		runOnSessionAbort,
		reply,
	} = ctx;

	if (url.pathname === "/api/sessions") {
		if (method === "GET") return reply(registry.list(url.searchParams.get("workspaceId") ?? undefined));
		if (method === "POST") {
			const session = await registry.create(await readJson(request, sessionCreateSchema));
			await teams.ensureRoot(session.sessionId);
			return reply(registry.page(session.sessionId), 201);
		}
		return false;
	}

	if (parts[1] !== "sessions" || !parts[2] || url.pathname === "/api/sessions/search") {
		return false;
	}

	const id = parts[2];
	if (parts.length === 3 && method === "GET") return reply(registry.page(id));
	if (parts.length === 3 && method === "PATCH") {
		const { title } = await readJson(request, sessionRenameSchema);
		await registry.renameSession(id, title);
		return reply(registry.page(id));
	}
	if (parts.length === 3 && method === "DELETE") {
		const deletedSessionIds = await registry.deleteSession(id);
		for (const sessionId of deletedSessionIds) await closePluginSession(sessionId);
		for (const sessionId of deletedSessionIds) artifacts.deleteSession(sessionId);
		return reply({ deletedSessionIds });
	}
	if (parts[3] === "history" && parts.length === 4 && method === "GET") {
		const before = url.searchParams.get("before");
		if (!before || before.length > 128) throw new HttpError(400, "before cursor is required");
		return reply(registry.page(id, before));
	}
	if (parts[3] === "tool-result" && parts.length === 4 && method === "GET") {
		const key = url.searchParams.get("key");
		const offset = Number(url.searchParams.get("offset") ?? 0);
		if (!key || !Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, "無効なツール結果の参照です。");
		const json = registry.toolResult(id, key);
		if (json === undefined) throw new HttpError(404, "ツール結果がありません。");
		if (offset >= json.length) throw new HttpError(416, "無効な読み込み位置です。");
		const end = Math.min(json.length, offset + TOOL_RESULT_PAGE_CHARS);
		return reply({
			chunk: json.slice(offset, end),
			total: json.length,
			next: end < json.length ? end : undefined,
		});
	}
	if (parts[3] === "prompt" && method === "POST") {
		const input = await readJson(request, promptSchema, ATTACHMENT_LIMITS.requestBytes);
		const descriptor = registry.descriptor(id);
		if (!input.text.trim() && !input.attachments?.length)
			throw new HttpError(400, "メッセージか添付ファイルを追加してください。");
		const snapshot = registry.projection(id);
		if (
			input.mode === "steer" &&
			!input.skipSplitCheck &&
			!input.attachments?.length &&
			!descriptor.parentSessionId &&
			snapshot.currentRun
		) {
			const split = await getSplitClassifier?.()?.checkSteerSplit(id, input.text);
			if (split) {
				return reply(
					{
						runId: snapshot.currentRun.runId,
						disposition: "split_proposed",
						surfaceId: split.surfaceId,
					},
					202,
				);
			}
		}
		const attachments = await savePromptAttachments(files, descriptor.workspaceId, input.attachments ?? []);
		const toolSession = pluginSession(registry.descriptor(id));
		const finalText = runBeforePrompt ? await runBeforePrompt(toolSession, input.text) : input.text;
		getSudoAskpass?.()?.setSessionOrigin(id, "gui");
		const result = await teams.prompt(id, { text: finalText, mode: input.mode, attachments });
		if (runAfterPrompt) await runAfterPrompt(toolSession, finalText);
		return reply(result, 202);
	}
	if (parts[3] === "pending-inputs" && parts.length === 5 && method === "PATCH") {
		await teams.updatePendingInput(id, parts[4], await readJson(request, pendingInputActionSchema));
		return reply(registry.page(id));
	}
	if (parts[3] === "abort" && method === "POST") {
		const stopped = await teams.stop(id);
		if (runOnSessionAbort) await runOnSessionAbort(id);
		return reply(stopped);
	}
	if (parts[3] === "model" && (method === "POST" || method === "PATCH")) {
		await registry.setModel(id, await readJson(request, modelSchema));
		return reply(registry.page(id));
	}
	if (parts[3] === "thinking" && method === "PATCH") {
		const { level } = await readJson(request, thinkingSchema);
		await registry.setThinkingLevel(id, level);
		return reply(registry.page(id));
	}
	if (parts[3] === "approval-mode" && parts.length === 4 && method === "PATCH") {
		const { approvalMode } = await readJson(request, sessionApprovalModeSchema);
		await registry.setApprovalMode(id, approvalMode);
		return reply(registry.page(id));
	}
	if (parts[3] === "external-mode" && parts.length === 4 && method === "PATCH") {
		const { modeId } = await readJson(request, sessionExternalModeSchema);
		await registry.setExternalMode(id, modeId);
		return reply(registry.page(id));
	}
	if (parts[3] === "config-option" && parts.length === 4 && method === "PATCH") {
		const { configId, value } = await readJson(request, sessionConfigOptionSchema);
		await registry.setConfigOption(id, configId, value);
		return reply(registry.page(id));
	}
	if (parts[3] === "service-tier" && parts.length === 4 && method === "PATCH") {
		const { serviceTier } = await readJson(request, sessionServiceTierSchema);
		await registry.setServiceTier(id, serviceTier);
		return reply(registry.page(id));
	}
	if (parts[3] === "harness-mode" && parts.length === 4 && method === "PATCH") {
		const { harnessMode } = await readJson(request, sessionHarnessModeSchema);
		await registry.setHarnessMode(id, harnessMode);
		return reply(registry.page(id));
	}
	if (parts[3] === "surfaces" && parts[4] && parts[5] === "action" && parts.length === 6 && method === "POST") {
		const action = await readJson(request, surfaceActionSchema, 256 * 1024);
		return reply(await registry.surfaces.handleActionAsync(id, parts[4], action));
	}

	return false;
}
