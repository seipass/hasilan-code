import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type { ImageContent } from "@hasilan-code/pi-ai";
import type { AgentSessionEvent, SessionManager } from "@hasilan-code/pi-coding-agent";
import { isVisionImage, type PromptAttachment, parseAttachmentPrompt } from "../../shared/attachments.ts";
import type { PendingInputAction } from "../../shared/contracts.ts";
import {
	CODEX_APP_SERVER_PROVIDER,
	type CodexAppServerConfig,
	type ExternalApprovalMode,
	type ExternalModelConfig,
} from "../../shared/external-agents.ts";
import type { ExternalApprovalChoice, ExternalApprovalQuestion } from "../../shared/surfaces.ts";
import type { ContextUsageSnapshot, ExecutionAdapter, ModelSelection } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import { type JsonRpcNotificationHandler, JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";
import { asRecord, ExternalTurnSession } from "./message-builder.ts";
import { mapCodexServerModel, mapThinkingLevelToCodexEffort } from "./store.ts";

interface QueuedFollowUp {
	inputId: string;
	text: string;
}

export interface CodexAdapterOptions {
	sessionId: string;
	cwd: string;
	config: CodexAppServerConfig;
	modelId: string;
	thinkingLevel?: ThinkingLevel;
	approvalMode: ExternalApprovalMode;
	externalThreadId?: string;
	manager: SessionManager;
	surfaces: SurfaceManager;
	readAttachments?: (attachments: PromptAttachment[]) => Promise<ImageContent[]>;
	onThreadId?: (threadId: string) => void;
	onModelsDiscovered?: (models: ExternalModelConfig[]) => void;
}

function sandboxPolicyFor(sandbox: CodexAppServerConfig["sandbox"], cwd: string): Record<string, unknown> {
	if (sandbox === "read-only") return { type: "readOnly" };
	if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
	return { type: "workspaceWrite", writableRoots: [cwd] };
}

function extractDiffPreview(changes: unknown): { paths: string[]; diffPreview: string } {
	if (!Array.isArray(changes)) return { paths: [], diffPreview: "" };
	const paths: string[] = [];
	const diffs: string[] = [];
	for (const change of changes) {
		const rec = asRecord(change);
		if (!rec) continue;
		const path = typeof rec.path === "string" ? rec.path : "";
		const diff = typeof rec.diff === "string" ? rec.diff : "";
		if (path) paths.push(path);
		if (diff) diffs.push(path ? `--- ${path}\n${diff}` : diff);
	}
	return { paths, diffPreview: diffs.join("\n").slice(0, 12_000) };
}

function summarizePlanSteps(plan: unknown, explanation?: string | null): string {
	const lines: string[] = [];
	if (explanation?.trim()) lines.push(explanation.trim());
	if (Array.isArray(plan)) {
		for (const item of plan) {
			const step = asRecord(item);
			const text = typeof step?.step === "string" ? step.step : "";
			const status = typeof step?.status === "string" ? step.status : "pending";
			if (text) lines.push(`[${status}] ${text}`);
		}
	}
	return lines.join("\n");
}

export class CodexAppServerAdapter implements ExecutionAdapter {
	private readonly options: CodexAdapterOptions;
	private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
	private readonly followUpQueue: QueuedFollowUp[] = [];
	private readonly commandOutputBuffers = new Map<string, string>();
	private transport?: JsonRpcStdioTransport;
	private initPromise?: Promise<void>;
	private threadId?: string;
	private modelId: string;
	private thinkingLevel?: ThinkingLevel;
	private approvalMode: ExternalApprovalMode;
	private activeTurn?: ExternalTurnSession;
	private activeTurnId?: string;
	private activeTurnAbort?: AbortController;
	private idlePromise: Promise<void> = Promise.resolve();
	private resolveIdle?: () => void;
	private abortRequested = false;
	private lastTurnError?: string;
	private contextUsage?: ContextUsageSnapshot;
	private disposed = false;

	constructor(options: CodexAdapterOptions) {
		this.options = options;
		this.threadId = options.externalThreadId;
		this.modelId = options.modelId;
		this.thinkingLevel = options.thinkingLevel;
		this.approvalMode = options.approvalMode;
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(event: AgentSessionEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// Keep event dispatch resilient across listeners.
			}
		}
	}

	setApprovalMode(mode: ExternalApprovalMode): void {
		this.approvalMode = mode;
	}

	private async ensureReady(): Promise<void> {
		if (this.disposed) throw new Error("Codex adapter is disposed");
		if (this.transport && !this.transport.isClosed && this.threadId) return;
		if (this.initPromise) {
			await this.initPromise;
			return;
		}
		this.initPromise = this.bootAndConnect().finally(() => {
			this.initPromise = undefined;
		});
		await this.initPromise;
	}

	private async bootAndConnect(): Promise<void> {
		const config = this.options.config;
		const transport = new JsonRpcStdioTransport({
			command: config.command,
			args: [...config.args, "app-server", "--stdio"],
			cwd: this.options.cwd,
			omitJsonrpcHeader: true,
			defaultTimeoutMs: 30_000,
		});
		this.transport = transport;
		const onNote: JsonRpcNotificationHandler = (method, params) => this.handleNotification(method, params);
		transport.onNotification(onNote);
		transport.onRequest((method, params) => this.handleServerRequest(method, params));
		transport.onClose(({ code, signal, error }) => {
			if (this.transport !== transport) return;
			this.transport = undefined;
			if (this.activeTurn) {
				const errMsg = this.abortRequested
					? undefined
					: (error?.message ??
						this.lastTurnError ??
						(signal
							? `Codex App Server terminated (${signal})`
							: code && code !== 0
								? `Codex App Server exited with code ${code}`
								: undefined));
				this.finishTurn({ aborted: this.abortRequested, errorMessage: errMsg });
			}
		});

		await transport.request("initialize", {
			clientInfo: { name: "hasilan-code", title: "Hasilan Code", version: "0.1.0" },
			capabilities: { experimentalApi: true },
		});

		// Refresh Codex catalog if we only had synthetic fallback.
		if (
			this.options.onModelsDiscovered &&
			(config.models.length === 0 || (config.models.length === 1 && config.models[0].id === "default"))
		) {
			try {
				const list = asRecord(await transport.request("model/list", {}));
				const data = Array.isArray(list?.data) ? list.data : [];
				const discovered = data
					.filter((item) => asRecord(item)?.hidden !== true)
					.map((item) => mapCodexServerModel(item))
					.filter((item): item is ExternalModelConfig => item !== undefined);
				if (discovered.length > 0) this.options.onModelsDiscovered(discovered);
			} catch {
				// Model discovery refresh is optional during runtime bootstrap.
			}
		}

		const approvalPolicy = this.approvalMode === "auto" ? "never" : "on-request";
		const modelOverride = this.modelId === "default" ? null : this.modelId;

		if (this.threadId) {
			try {
				const resumed = asRecord(
					await transport.request("thread/resume", {
						threadId: this.threadId,
						cwd: this.options.cwd,
						model: modelOverride,
						approvalPolicy,
						sandbox: config.sandbox,
					}),
				);
				const resumedId = asRecord(resumed?.thread)?.id;
				if (typeof resumedId === "string" && resumedId) {
					this.threadId = resumedId;
					this.options.onThreadId?.(resumedId);
					return;
				}
			} catch {
				// If stored thread is unavailable, fall back to a fresh thread below.
				this.threadId = undefined;
			}
		}

		const started = asRecord(
			await transport.request("thread/start", {
				cwd: this.options.cwd,
				model: modelOverride,
				approvalPolicy,
				sandbox: config.sandbox,
			}),
		);
		const threadObj = asRecord(started?.thread);
		const newId = typeof threadObj?.id === "string" ? threadObj.id : "";
		if (!newId) throw new Error("Codex App Server did not return a thread id");
		this.threadId = newId;
		this.options.onThreadId?.(newId);
	}

	private async buildUserInput(rawText: string): Promise<{ input: unknown[]; images: ImageContent[] }> {
		const { text, attachments } = parseAttachmentPrompt(rawText);
		const images =
			attachments.length && this.options.readAttachments ? await this.options.readAttachments(attachments) : [];
		const input: unknown[] = [];
		const extraRefs: string[] = [];

		for (const attachment of attachments) {
			const absPath = resolve(this.options.cwd, attachment.path);
			if (isVisionImage(attachment.mimeType) && existsSync(absPath)) {
				input.push({ type: "localImage", path: absPath });
			} else {
				extraRefs.push(absPath);
			}
		}

		const promptText =
			extraRefs.length > 0 ? `${text}\n\nAttached files:\n${extraRefs.map((p) => `- ${p}`).join("\n")}` : text;
		input.unshift({ type: "text", text: promptText || " " });
		return { input, images };
	}

	async prompt(text: string): Promise<void> {
		this.abortRequested = false;
		await this.ensureReady();
		await this.startSingleTurn(text);
	}

	private async startSingleTurn(rawText: string): Promise<void> {
		if (!this.transport || !this.threadId) throw new Error("Codex App Server session is not connected");
		this.lastTurnError = undefined;
		this.commandOutputBuffers.clear();
		const { input, images } = await this.buildUserInput(rawText);
		this.activeTurnAbort = new AbortController();
		this.activeTurn = new ExternalTurnSession({
			emit: (event) => this.emit(event),
			manager: this.options.manager,
			provider: CODEX_APP_SERVER_PROVIDER,
			modelId: this.modelId,
			api: "codex-app-server",
		});
		this.idlePromise = new Promise<void>((resolve) => {
			this.resolveIdle = resolve;
		});
		this.activeTurn.beginUserPrompt(rawText, images);

		const approvalPolicy = this.approvalMode === "auto" ? "never" : "on-request";
		const effort = mapThinkingLevelToCodexEffort(this.thinkingLevel);
		try {
			const response = asRecord(
				await this.transport.request("turn/start", {
					threadId: this.threadId,
					input,
					cwd: this.options.cwd,
					...(this.modelId !== "default" ? { model: this.modelId } : {}),
					...(effort ? { effort } : {}),
					approvalPolicy,
					sandboxPolicy: sandboxPolicyFor(this.options.config.sandbox, this.options.cwd),
				}),
			);
			const turnRec = asRecord(response?.turn);
			if (typeof turnRec?.id === "string" && turnRec.id) {
				this.activeTurnId = turnRec.id;
			}
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.finishTurn({ aborted: this.abortRequested, errorMessage: msg });
			throw error;
		}
	}

	async deliverInput(text: string, mode: "steer" | "followUp", inputId: string): Promise<void> {
		if (mode === "steer" && this.activeTurn && this.activeTurnId && this.threadId && this.transport) {
			const { input } = await this.buildUserInput(text);
			await this.transport.request("turn/steer", {
				threadId: this.threadId,
				expectedTurnId: this.activeTurnId,
				input,
			});
			return;
		}
		this.followUpQueue.push({ inputId, text });
		this.emit({
			type: "queue_update",
			steering: [],
			followUp: this.followUpQueue.map((entry) => entry.text),
		});
	}

	async injectContext(): Promise<boolean> {
		return false;
	}

	async resumeContext(): Promise<void> {
		// External subprocess threads manage their own context; nothing to resume here.
	}

	hasQueuedInput(inputId: string): boolean {
		return this.followUpQueue.some((entry) => entry.inputId === inputId);
	}

	mutateQueuedInput(inputId: string, action: PendingInputAction): boolean {
		const index = this.followUpQueue.findIndex((entry) => entry.inputId === inputId);
		if (index === -1) return false;
		if (action.type === "delete") {
			this.followUpQueue.splice(index, 1);
		} else if (action.type === "edit") {
			this.followUpQueue[index] = { inputId, text: action.text };
		} else if (action.type === "sendNow") {
			const [entry] = this.followUpQueue.splice(index, 1);
			if (entry && this.activeTurn && this.activeTurnId && this.threadId && this.transport) {
				void this.deliverInput(entry.text, "steer", entry.inputId).catch(() => undefined);
			}
		}
		this.emit({
			type: "queue_update",
			steering: [],
			followUp: this.followUpQueue.map((entry) => entry.text),
		});
		return true;
	}

	async abort(): Promise<void> {
		this.abortRequested = true;
		this.followUpQueue.length = 0;
		this.activeTurnAbort?.abort();
		if (this.transport && !this.transport.isClosed && this.threadId && this.activeTurnId) {
			try {
				await this.transport.request(
					"turn/interrupt",
					{ threadId: this.threadId, turnId: this.activeTurnId },
					{ timeoutMs: 5_000 },
				);
			} catch {
				// If interrupt fails or times out, fall through to force turn completion.
			}
		}
	}

	async waitForIdle(): Promise<void> {
		for (;;) {
			await this.idlePromise;
			if (this.abortRequested || this.followUpQueue.length === 0 || this.disposed) break;
			const next = this.followUpQueue.shift();
			this.emit({
				type: "queue_update",
				steering: [],
				followUp: this.followUpQueue.map((entry) => entry.text),
			});
			if (!next) break;
			await this.startSingleTurn(next.text);
		}
	}

	clearQueue(): unknown {
		const cleared = [...this.followUpQueue];
		this.followUpQueue.length = 0;
		this.emit({ type: "queue_update", steering: [], followUp: [] });
		return cleared;
	}

	getActiveToolNames(): string[] {
		return ["bash", "edit", "read", "write", "web_search"];
	}

	getContextUsage(): ContextUsageSnapshot | undefined {
		return this.contextUsage;
	}

	getThinkingLevel(): ThinkingLevel {
		return this.thinkingLevel ?? "medium";
	}

	setThinkingLevel(level: ThinkingLevel): void {
		this.thinkingLevel = level;
	}

	async setModel(selection: ModelSelection): Promise<void> {
		this.modelId = selection.id;
	}

	dispose(): void {
		this.disposed = true;
		this.abortRequested = true;
		this.followUpQueue.length = 0;
		this.activeTurnAbort?.abort();
		this.finishTurn({ aborted: true });
		this.transport?.dispose();
		this.transport = undefined;
	}

	private finishTurn(options: { aborted: boolean; errorMessage?: string }): void {
		const turn = this.activeTurn;
		this.activeTurn = undefined;
		this.activeTurnId = undefined;
		this.activeTurnAbort = undefined;
		if (turn) turn.settle(options);
		this.resolveIdle?.();
		this.resolveIdle = undefined;
	}

	private handleNotification(method: string, params: unknown): void {
		const rec = asRecord(params);
		if (method === "thread/started") {
			const id = asRecord(rec?.thread)?.id;
			if (typeof id === "string" && id && id !== this.threadId) {
				this.threadId = id;
				this.options.onThreadId?.(id);
			}
			return;
		}
		if (method === "thread/tokenUsage/updated") {
			const usage = asRecord(rec?.tokenUsage);
			const last = asRecord(usage?.last);
			const contextWindow = typeof usage?.modelContextWindow === "number" ? usage.modelContextWindow : undefined;
			const input = typeof last?.inputTokens === "number" ? last.inputTokens : 0;
			const output = typeof last?.outputTokens === "number" ? last.outputTokens : 0;
			const cacheRead = typeof last?.cachedInputTokens === "number" ? last.cachedInputTokens : 0;
			const cacheWrite = typeof last?.cacheWriteInputTokens === "number" ? last.cacheWriteInputTokens : 0;
			const reasoning = typeof last?.reasoningOutputTokens === "number" ? last.reasoningOutputTokens : undefined;
			const totalTokens = typeof last?.totalTokens === "number" ? last.totalTokens : input + output;
			if (this.activeTurn) {
				this.activeTurn.updateUsage({ input, output, cacheRead, cacheWrite, reasoning, totalTokens });
			}
			if (contextWindow && contextWindow > 0) {
				this.contextUsage = {
					tokens: totalTokens,
					contextWindow,
					percent: (totalTokens / contextWindow) * 100,
				};
			}
			return;
		}

		const turn = this.activeTurn;
		if (!turn) return;

		if (method === "item/agentMessage/delta") {
			const itemId = typeof rec?.itemId === "string" ? rec.itemId : "msg";
			const delta = typeof rec?.delta === "string" ? rec.delta : "";
			turn.appendTextDelta(`text:${itemId}`, delta);
			return;
		}

		if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
			const itemId = typeof rec?.itemId === "string" ? rec.itemId : "reason";
			const delta = typeof rec?.delta === "string" ? rec.delta : "";
			turn.appendThinkingDelta(`thinking:${itemId}`, delta);
			return;
		}

		if (method === "item/commandExecution/outputDelta") {
			const itemId = typeof rec?.itemId === "string" ? rec.itemId : "";
			const delta = typeof rec?.delta === "string" ? rec.delta : "";
			if (!itemId || !delta) return;
			const next = (this.commandOutputBuffers.get(itemId) ?? "") + delta;
			this.commandOutputBuffers.set(itemId, next);
			turn.updateTool(itemId, "bash", { text: next });
			return;
		}

		if (method === "turn/plan/updated") {
			const text = summarizePlanSteps(rec?.plan, typeof rec?.explanation === "string" ? rec.explanation : undefined);
			if (text) turn.setFinalThinking(`plan:${typeof rec?.turnId === "string" ? rec.turnId : "current"}`, text);
			return;
		}

		if (method === "item/started") {
			const item = asRecord(rec?.item);
			if (!item || typeof item.id !== "string") return;
			switch (item.type) {
				case "commandExecution":
					turn.startTool(item.id, "bash", {
						command: typeof item.command === "string" ? item.command : "",
						...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
					});
					return;
				case "fileChange":
					turn.startTool(item.id, "edit", { changes: item.changes });
					return;
				case "mcpToolCall":
					turn.startTool(
						item.id,
						typeof item.tool === "string"
							? item.tool
							: typeof item.server === "string"
								? item.server
								: "mcp_tool",
						item.arguments,
					);
					return;
				case "dynamicToolCall":
					turn.startTool(item.id, typeof item.tool === "string" ? item.tool : "dynamic_tool", item.arguments);
					return;
				case "webSearch":
					turn.startTool(item.id, "web_search", { query: item.query });
					return;
				case "collabAgentToolCall":
					turn.startTool(item.id, typeof item.tool === "string" ? item.tool : "collab", {
						prompt: item.prompt,
						model: item.model,
					});
					return;
			}
			return;
		}

		if (method === "item/completed") {
			const item = asRecord(rec?.item);
			if (!item || typeof item.id !== "string") return;
			switch (item.type) {
				case "agentMessage":
					if (typeof item.text === "string") turn.setFinalText(`text:${item.id}`, item.text);
					return;
				case "reasoning": {
					const summary = Array.isArray(item.summary)
						? item.summary.filter((s): s is string => typeof s === "string").join("\n")
						: "";
					const body = Array.isArray(item.content)
						? item.content.filter((s): s is string => typeof s === "string").join("\n")
						: "";
					const combined = [summary, body].filter(Boolean).join("\n\n");
					if (combined) turn.setFinalThinking(`thinking:${item.id}`, combined);
					return;
				}
				case "commandExecution": {
					const isError = item.status === "failed" || item.status === "declined";
					const output =
						typeof item.aggregatedOutput === "string"
							? item.aggregatedOutput
							: (this.commandOutputBuffers.get(item.id) ?? "");
					turn.endTool(
						item.id,
						"bash",
						{
							text: output,
							details: {
								exitCode: typeof item.exitCode === "number" ? item.exitCode : undefined,
								durationMs: typeof item.durationMs === "number" ? item.durationMs : undefined,
								status: item.status,
							},
						},
						isError,
					);
					return;
				}
				case "fileChange": {
					const { paths, diffPreview } = extractDiffPreview(item.changes);
					const isError = item.status === "failed" || item.status === "declined";
					turn.endTool(
						item.id,
						"edit",
						{
							text: paths.length > 0 ? `Modified: ${paths.join(", ")}` : `File change (${String(item.status)})`,
							details: {
								diff: diffPreview,
								paths,
								status: item.status,
							},
						},
						isError,
					);
					return;
				}
				case "mcpToolCall": {
					const isError = item.status === "failed" || Boolean(item.error);
					turn.endTool(
						item.id,
						typeof item.tool === "string" ? item.tool : "mcp_tool",
						item.error ?? item.result ?? {},
						isError,
					);
					return;
				}
				case "dynamicToolCall":
					turn.endTool(
						item.id,
						typeof item.tool === "string" ? item.tool : "dynamic_tool",
						item.contentItems ?? {},
						item.status === "failed" || item.success === false,
					);
					return;
				case "webSearch":
					turn.endTool(item.id, "web_search", item.results ?? { query: item.query }, false);
					return;
			}
			return;
		}

		if (method === "error") {
			const errorRec = asRecord(rec?.error);
			const msg = typeof errorRec?.message === "string" ? errorRec.message : undefined;
			if (msg && rec?.willRetry !== true) {
				this.lastTurnError = msg;
			}
			return;
		}

		if (method === "turn/completed") {
			const turnObj = asRecord(rec?.turn);
			const status = typeof turnObj?.status === "string" ? turnObj.status : "completed";
			const errorMsg = asRecord(turnObj?.error)?.message;
			if (status === "interrupted" || this.abortRequested) {
				this.finishTurn({ aborted: true });
			} else if (status === "failed") {
				this.finishTurn({
					aborted: false,
					errorMessage: typeof errorMsg === "string" ? errorMsg : (this.lastTurnError ?? "Codex turn failed"),
				});
			} else {
				this.finishTurn({ aborted: false });
			}
		}
	}

	private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
		const rec = asRecord(params);
		const signal = this.activeTurnAbort?.signal;

		if (method === "item/commandExecution/requestApproval") {
			if (this.approvalMode === "auto") return { decision: "accept" };
			const command = typeof rec?.command === "string" ? rec.command : undefined;
			const cwd = typeof rec?.cwd === "string" ? rec.cwd : undefined;
			const reason = typeof rec?.reason === "string" ? rec.reason : undefined;
			const choices: ExternalApprovalChoice[] = [
				{ id: "accept", label: "1回許可", kind: "allow_once" },
				{ id: "acceptForSession", label: "セッション中許可", kind: "allow_always" },
				{ id: "decline", label: "拒否して続行", kind: "reject_once" },
				{ id: "cancel", label: "中断", kind: "reject_always" },
			];
			const outcome = await this.options.surfaces.requestExternalDecision(
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "command",
					title: "コマンド実行の承認",
					...(reason ? { reason } : {}),
					...(command ? { command } : {}),
					...(cwd ? { cwd } : {}),
					choices,
				},
				signal,
			);
			return { decision: outcome.status === "choice" ? outcome.choiceId : "cancel" };
		}

		if (method === "item/fileChange/requestApproval") {
			if (this.approvalMode === "auto") return { decision: "accept" };
			const grantRoot = typeof rec?.grantRoot === "string" ? rec.grantRoot : undefined;
			const reason = typeof rec?.reason === "string" ? rec.reason : undefined;
			const choices: ExternalApprovalChoice[] = [
				{ id: "accept", label: "1回許可", kind: "allow_once" },
				{ id: "acceptForSession", label: "セッション中許可", kind: "allow_always" },
				{ id: "decline", label: "拒否して続行", kind: "reject_once" },
				{ id: "cancel", label: "中断", kind: "reject_always" },
			];
			const outcome = await this.options.surfaces.requestExternalDecision(
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "file_change",
					title: "ファイル変更の承認",
					...(reason ? { reason } : {}),
					...(grantRoot ? { paths: [grantRoot] } : {}),
					choices,
				},
				signal,
			);
			return { decision: outcome.status === "choice" ? outcome.choiceId : "cancel" };
		}

		if (method === "item/permissions/requestApproval") {
			if (this.approvalMode === "auto") {
				return { permissions: rec?.permissions ?? {}, scope: "turn" };
			}
			const reason = typeof rec?.reason === "string" ? rec.reason : undefined;
			const outcome = await this.options.surfaces.requestExternalDecision(
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "permission",
					title: "追加権限の承認",
					...(reason ? { reason } : {}),
					...(typeof rec?.cwd === "string" ? { cwd: rec.cwd } : {}),
					choices: [
						{ id: "turn", label: "このターンのみ許可", kind: "allow_once" },
						{ id: "session", label: "セッション中許可", kind: "allow_always" },
						{ id: "deny", label: "拒否", kind: "reject_once" },
					],
				},
				signal,
			);
			if (outcome.status === "choice" && (outcome.choiceId === "turn" || outcome.choiceId === "session")) {
				return { permissions: rec?.permissions ?? {}, scope: outcome.choiceId };
			}
			return { permissions: {} };
		}

		if (method === "item/tool/requestUserInput") {
			const rawQuestions = Array.isArray(rec?.questions) ? rec.questions : [];
			const questions: ExternalApprovalQuestion[] = rawQuestions
				.map((entry): ExternalApprovalQuestion | undefined => {
					const q = asRecord(entry);
					if (!q || typeof q.id !== "string" || typeof q.question !== "string") return undefined;
					const options = Array.isArray(q.options)
						? q.options
								.map((opt) => {
									const o = asRecord(opt);
									if (!o || typeof o.label !== "string") return undefined;
									return {
										label: o.label,
										...(typeof o.description === "string" ? { description: o.description } : {}),
									};
								})
								.filter((opt): opt is { label: string; description?: string } => opt !== undefined)
						: undefined;
					return {
						id: q.id,
						header: typeof q.header === "string" ? q.header : q.id,
						question: q.question,
						...(q.isSecret === true ? { isSecret: true } : {}),
						...(q.isOther === true ? { isOther: true } : {}),
						...(options && options.length > 0 ? { options } : {}),
					};
				})
				.filter((q): q is ExternalApprovalQuestion => q !== undefined);
			if (questions.length === 0) return { answers: {} };
			const outcome = await this.options.surfaces.requestExternalDecision(
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "user_input",
					title: "追加入力が必要です",
					questions,
				},
				signal,
			);
			if (outcome.status !== "answers") return { answers: {} };
			const formatted: Record<string, { answers: string[] }> = {};
			for (const question of questions) {
				formatted[question.id] = { answers: outcome.answers[question.id] ?? [] };
			}
			return { answers: formatted };
		}

		if (method === "execCommandApproval" || method === "applyPatchApproval") {
			if (this.approvalMode === "auto") return { decision: "approved" };
			const isPatch = method === "applyPatchApproval";
			const outcome = await this.options.surfaces.requestExternalDecision(
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: isPatch ? "file_change" : "command",
					title: isPatch ? "パッチ適用の承認" : "コマンド実行の承認",
					...(typeof rec?.reason === "string" ? { reason: rec.reason } : {}),
					...(typeof rec?.cwd === "string" ? { cwd: rec.cwd } : {}),
					choices: [
						{ id: "approved", label: "1回許可", kind: "allow_once" },
						{ id: "approved_for_session", label: "セッション中許可", kind: "allow_always" },
						{ id: "denied", label: "拒否", kind: "reject_once" },
						{ id: "abort", label: "中断", kind: "reject_always" },
					],
				},
				signal,
			);
			return { decision: outcome.status === "choice" ? outcome.choiceId : "abort" };
		}

		throw new Error(`Unsupported Codex App Server request: ${method}`);
	}
}
