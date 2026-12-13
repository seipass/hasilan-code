import type { IncomingMessage } from "node:http";
import type { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { ATTACHMENT_LIMITS } from "../../shared/attachments.ts";
import {
	modelSchema,
	pendingInputActionSchema,
	prCreateSchema,
	promptSchema,
	sessionApprovalModeSchema,
	sessionCompactSchema,
	sessionConfigOptionSchema,
	sessionCreateSchema,
	sessionExternalModeSchema,
	sessionHarnessModeSchema,
	sessionRenameSchema,
	sessionServiceTierSchema,
	sessionSplitSchema,
	teamMessageSchema,
	thinkingSchema,
} from "../../shared/contracts.ts";
import { TOOL_RESULT_PAGE_CHARS } from "../../shared/session-history.ts";
import { surfaceActionSchema } from "../../shared/surfaces.ts";
import type { JevSelection } from "../../shared/workspace-routing.ts";
import type { ArtifactStore } from "../artifacts.ts";
import { HttpError, readJson } from "../http-host.ts";
import { pluginSession, type ToolSession } from "../plugins/session.ts";
import type { PrLifecycleManager } from "../pr-lifecycle.ts";
import { savePromptAttachments } from "../prompt-attachments.ts";
import type { SessionRegistry } from "../session-registry.ts";
import {
	classifyMidTurnSplit,
	createSplitProposalSurface,
	deriveSplitMetadata,
	resolveSplitProposalSurface,
} from "../session-splitter.ts";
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
	modelRuntime: ModelRuntime;
	getJevModel: () => JevSelection | undefined;
	prLifecycle: PrLifecycleManager;
	artifacts: ArtifactStore;
	closePluginSession: (sessionId: string) => Promise<void>;
	runBeforePrompt?: (session: ToolSession, text: string) => Promise<string>;
	runAfterPrompt?: (session: ToolSession, text: string) => Promise<void>;
	runOnCompaction?: (session: ToolSession, instructions?: string) => Promise<string | undefined>;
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
		modelRuntime,
		getJevModel,
		prLifecycle,
		artifacts,
		closePluginSession,
		runBeforePrompt,
		runAfterPrompt,
		runOnCompaction,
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
		for (const sessionId of deletedSessionIds) prLifecycle.closeSession(sessionId);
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
			const decision = await classifyMidTurnSplit({
				currentTask: snapshot.title ?? snapshot.currentRun.task,
				incomingText: input.text,
				runtime: modelRuntime,
				getClassifier: getJevModel,
			});
			if (decision.shouldSplit) {
				const proposal = createSplitProposalSurface(registry.surfaces, id, {
					promptText: input.text,
					suggestedTitle: decision.suggestedTitle,
					branchName: decision.branchName,
					explanation: decision.explanation,
				});
				return reply(
					{
						runId: snapshot.currentRun.runId,
						disposition: "split_proposed",
						surfaceId: proposal.surfaceId,
					},
					202,
				);
			}
		}
		const attachments = await savePromptAttachments(files, descriptor.workspaceId, input.attachments ?? []);
		const toolSession = pluginSession(registry.descriptor(id));
		const finalText = runBeforePrompt ? await runBeforePrompt(toolSession, input.text) : input.text;
		const result = await teams.prompt(id, { text: finalText, mode: input.mode, attachments });
		if (runAfterPrompt) await runAfterPrompt(toolSession, finalText);
		return reply(result, 202);
	}
	if (parts[3] === "split" && parts.length === 4 && method === "POST") {
		const input = await readJson(request, sessionSplitSchema, ATTACHMENT_LIMITS.requestBytes);
		const meta = deriveSplitMetadata(input.text);
		const child = await registry.createSplitSession(id, {
			title: input.title ?? meta.suggestedTitle,
			branchName: input.branchName ?? meta.branchName,
		});
		await teams.ensureRoot(child.sessionId);
		await teams.prompt(child.sessionId, { text: input.text, mode: "prompt" });
		return reply({ session: registry.page(child.sessionId) }, 201);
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
	if (parts[3] === "team-message" && parts.length === 4 && method === "POST") {
		const { agentId, message } = await readJson(request, teamMessageSchema);
		return reply(await teams.send(id, agentId, message), 202);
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
	if (parts[3] === "compact" && parts.length === 4 && method === "POST") {
		const { instructions } = await readJson(request, sessionCompactSchema);
		const toolSession = pluginSession(registry.descriptor(id));
		const nextInstructions = runOnCompaction ? await runOnCompaction(toolSession, instructions) : instructions;
		return reply(await registry.compact(id, nextInstructions));
	}
	if (parts[3] === "usage-attribution" && parts.length === 4 && method === "GET") {
		return reply(registry.usageAttribution(id));
	}
	if (parts[3] === "git-status" && parts.length === 4 && method === "GET") {
		const descriptor = registry.descriptor(id);
		return reply(await prLifecycle.inspect(descriptor.cwd));
	}
	if (parts[3] === "pr" && parts.length === 4 && method === "POST") {
		const descriptor = registry.descriptor(id);
		const input = await readJson(request, prCreateSchema, 64 * 1024);
		return reply(await prLifecycle.createOrAttach(id, descriptor.cwd, input), 202);
	}
	if (parts[3] === "surfaces" && parts[4] && parts[5] === "action" && parts.length === 6 && method === "POST") {
		const action = await readJson(request, surfaceActionSchema, 256 * 1024);
		if (action.type === "set_pr_view_mode") {
			return reply(prLifecycle.setViewMode(id, parts[4], action.viewMode));
		}
		if (action.type === "refresh_pr") {
			const descriptor = registry.descriptor(id);
			return reply(await prLifecycle.refresh(id, parts[4], descriptor.cwd));
		}
		if (action.type === "resolve_conflicts") {
			const descriptor = registry.descriptor(id);
			return reply(
				await prLifecycle.startResolveConflicts(id, parts[4], descriptor.cwd, async (promptText) => {
					const current = registry.projection(id).currentRun;
					await teams.prompt(id, { text: promptText, mode: current ? "steer" : "prompt" });
				}),
			);
		}
		if (action.type === "fix_ci") {
			return reply(
				await prLifecycle.startFixCi(id, parts[4], action.checkName, async (promptText) => {
					const current = registry.projection(id).currentRun;
					await teams.prompt(id, { text: promptText, mode: current ? "steer" : "prompt" });
				}),
			);
		}
		if (action.type === "merge_pr") {
			const descriptor = registry.descriptor(id);
			return reply(await prLifecycle.merge(id, parts[4], descriptor.cwd, action.method));
		}
		if (action.type === "accept_split" || action.type === "keep_here") {
			const surface = registry.surfaces.get(id, parts[4]);
			if (!surface || surface.kind !== "split_proposal")
				throw new HttpError(404, "対象の分割提案が見つかりません。");
			if (surface.status !== "pending") throw new HttpError(409, "この分割提案はすでに処理されています。");
			if (action.type === "accept_split") {
				const child = await registry.createSplitSession(id, {
					title: surface.suggestedTitle,
					branchName: surface.branchName,
				});
				await teams.ensureRoot(child.sessionId);
				await teams.prompt(child.sessionId, { text: surface.promptText, mode: "prompt" });
				return reply(resolveSplitProposalSurface(registry.surfaces, id, parts[4], "split", child.sessionId));
			}
			const resolved = resolveSplitProposalSurface(registry.surfaces, id, parts[4], "kept");
			const current = registry.projection(id).currentRun;
			await teams.prompt(id, { text: surface.promptText, mode: current ? "steer" : "prompt" });
			return reply(resolved);
		}
		return reply(registry.surfaces.handleAction(id, parts[4], action));
	}

	return false;
}
