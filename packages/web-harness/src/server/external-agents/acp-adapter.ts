import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type { ImageContent } from "@hasilan-code/pi-ai";
import type { AgentSessionEvent, SessionManager } from "@hasilan-code/pi-coding-agent";
import { isVisionImage, type PromptAttachment, parseAttachmentPrompt } from "../../shared/attachments.ts";
import type { PendingInputAction } from "../../shared/contracts.ts";
import { type AcpAgentConfig, acpProviderId, type ExternalApprovalMode } from "../../shared/external-agents.ts";
import type { ExternalApprovalChoice } from "../../shared/surfaces.ts";
import type { ContextUsageSnapshot, ExecutionAdapter, ModelSelection } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import { JsonRpcResponseError, JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";
import { asRecord, ExternalTurnSession } from "./message-builder.ts";

interface QueuedFollowUp {
	inputId: string;
	text: string;
}

interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

interface ManagedTerminal {
	child: ChildProcessWithoutNullStreams;
	output: string;
	truncated: boolean;
	byteLimit: number;
	exitStatus: { exitCode: number | null; signal: string | null } | null;
	waiters: Array<(status: { exitCode: number | null; signal: string | null }) => void>;
}

const DEFAULT_TERMINAL_OUTPUT_BYTES = 256 * 1024;

export interface AcpAdapterOptions {
	sessionId: string;
	cwd: string;
	agent: AcpAgentConfig;
	modelId: string;
	approvalMode: ExternalApprovalMode;
	externalThreadId?: string;
	manager: SessionManager;
	surfaces: SurfaceManager;
	readAttachments?: (attachments: PromptAttachment[]) => Promise<ImageContent[]>;
	onThreadId?: (sessionId: string) => void;
}

function isInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
	const rel = relative(rootRealPath, candidateRealPath);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveConfinedPath(rootRealPath: string, rawPath: string): Promise<string> {
	if (!rawPath || typeof rawPath !== "string") {
		throw new JsonRpcResponseError(-32602, "Path is required");
	}
	const resolved = resolve(rootRealPath, rawPath);
	// Walk up to deepest existing ancestor to safely catch symlinks pointing outside workspace root.
	let probe = resolved;
	const missingSegments: string[] = [];
	for (;;) {
		try {
			const real = await realpath(probe);
			const candidate = missingSegments.reduceRight((acc, segment) => resolve(acc, segment), real);
			if (!isInsideRoot(rootRealPath, candidate)) {
				throw new JsonRpcResponseError(-32001, `Path escapes workspace root: ${rawPath}`);
			}
			return candidate;
		} catch (error) {
			if (error instanceof JsonRpcResponseError) throw error;
			const parent = dirname(probe);
			if (parent === probe) {
				throw new JsonRpcResponseError(-32001, `Invalid path: ${rawPath}`);
			}
			missingSegments.push(probe.slice(parent.length + 1).replace(/^[\\/]+/, ""));
			probe = parent;
		}
	}
}

function normalizeAcpToolName(kind: unknown, title: unknown, name: unknown): string {
	if (typeof name === "string" && name.trim()) return name.trim();
	if (typeof kind === "string") {
		if (kind === "execute") return "bash";
		if (kind === "read") return "read";
		if (kind === "edit" || kind === "delete" || kind === "move") return "edit";
		if (kind === "search") return "grep";
		if (kind === "fetch") return "web_search";
	}
	if (typeof title === "string" && title.trim()) return title.trim().slice(0, 60);
	return "tool";
}

function extractAcpToolDetails(
	update: Record<string, unknown>,
	terminals: Map<string, ManagedTerminal>,
): {
	text: string;
	paths: string[];
	diff: string;
} {
	const texts: string[] = [];
	const diffs: string[] = [];
	const paths: string[] = [];

	if (Array.isArray(update.locations)) {
		for (const loc of update.locations) {
			const rec = asRecord(loc);
			if (typeof rec?.path === "string" && rec.path) paths.push(rec.path);
		}
	}

	if (Array.isArray(update.content)) {
		for (const entry of update.content) {
			const item = asRecord(entry);
			if (!item) continue;
			if (item.type === "content") {
				const inner = asRecord(item.content);
				if (inner?.type === "text" && typeof inner.text === "string" && inner.text) {
					texts.push(inner.text);
				}
			} else if (item.type === "diff") {
				const filePath = typeof item.path === "string" ? item.path : "";
				if (filePath && !paths.includes(filePath)) paths.push(filePath);
				const oldText = typeof item.oldText === "string" ? item.oldText : "";
				const newText = typeof item.newText === "string" ? item.newText : "";
				diffs.push(
					[
						filePath ? `--- ${filePath}` : "---",
						filePath ? `+++ ${filePath}` : "+++",
						...(oldText ? oldText.split("\n").map((l) => `-${l}`) : []),
						...(newText ? newText.split("\n").map((l) => `+${l}`) : []),
					].join("\n"),
				);
			} else if (item.type === "terminal" && typeof item.terminalId === "string") {
				const term = terminals.get(item.terminalId);
				if (term?.output) texts.push(term.output);
			}
		}
	}

	if (texts.length === 0 && update.rawOutput !== undefined) {
		texts.push(typeof update.rawOutput === "string" ? update.rawOutput : JSON.stringify(update.rawOutput, null, 2));
	}
	return {
		text: texts.join("\n"),
		paths,
		diff: diffs.join("\n").slice(0, 12_000),
	};
}

function truncateToUtf8ByteLimit(text: string, limit: number): { output: string; truncated: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= limit) return { output: text, truncated: false };
	// Keep tail within byte limit and slice cleanly on valid UTF-8 boundary.
	let start = buf.length - limit;
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
	return { output: buf.subarray(start).toString("utf8"), truncated: true };
}

export class AcpAgentAdapter implements ExecutionAdapter {
	private readonly options: AcpAdapterOptions;
	private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
	private readonly followUpQueue: QueuedFollowUp[] = [];
	private readonly rememberedChoices = new Map<string, string>();
	private readonly terminals = new Map<string, ManagedTerminal>();
	private readonly toolNamesById = new Map<string, string>();
	private transport?: JsonRpcStdioTransport;
	private initPromise?: Promise<void>;
	private cwdRealPath?: string;
	private acpSessionId?: string;
	private modelId: string;
	private approvalMode: ExternalApprovalMode;
	private canLoadSession = false;
	private supportsImages = false;
	private suppressReplayUpdates = false;
	private activeTurn?: ExternalTurnSession;
	private activeTurnAbort?: AbortController;
	private runningTurn = false;
	private idlePromise: Promise<void> = Promise.resolve();
	private resolveIdle?: () => void;
	private abortRequested = false;
	private contextUsage?: ContextUsageSnapshot;
	private disposed = false;

	constructor(options: AcpAdapterOptions) {
		this.options = options;
		this.acpSessionId = options.externalThreadId;
		this.modelId = options.modelId;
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
				// Isolate listener failures.
			}
		}
	}

	setApprovalMode(mode: ExternalApprovalMode): void {
		this.approvalMode = mode;
	}

	private async ensureSession(): Promise<void> {
		if (this.disposed) throw new Error("ACP adapter is disposed");
		if (this.transport && !this.transport.isClosed && this.acpSessionId) return;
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
		this.cwdRealPath = await realpath(this.options.cwd).catch(() => resolve(this.options.cwd));
		const transport = new JsonRpcStdioTransport({
			command: this.options.agent.command,
			args: this.options.agent.args,
			cwd: this.cwdRealPath,
			env: this.options.agent.env,
			omitJsonrpcHeader: false,
			defaultTimeoutMs: 60_000,
		});
		this.transport = transport;
		transport.onNotification((method, params) => this.handleNotification(method, params));
		transport.onRequest((method, params) => this.handleAgentRequest(method, params));
		transport.onClose(({ code, signal, error }) => {
			if (this.transport !== transport) return;
			this.transport = undefined;
			if (this.runningTurn && this.activeTurn) {
				const errMsg = this.abortRequested
					? undefined
					: (error?.message ??
						(signal
							? `ACP agent terminated (${signal})`
							: code && code !== 0
								? `ACP agent exited with code ${code}`
								: undefined));
				this.finishTurn({ aborted: this.abortRequested, errorMessage: errMsg });
			}
		});

		const init = asRecord(
			await transport.request("initialize", {
				protocolVersion: 1,
				clientCapabilities: {
					fs: { readTextFile: true, writeTextFile: true },
					terminal: true,
				},
				clientInfo: { name: "hasilan-code", title: "Hasilan Code", version: "0.1.0" },
			}),
		);
		const caps = asRecord(init?.agentCapabilities);
		this.canLoadSession = caps?.loadSession === true;
		const promptCaps = asRecord(caps?.promptCapabilities);
		this.supportsImages = promptCaps?.image === true;

		if (this.acpSessionId && this.canLoadSession) {
			this.suppressReplayUpdates = true;
			try {
				await transport.request("session/load", {
					sessionId: this.acpSessionId,
					cwd: this.cwdRealPath,
					mcpServers: [],
				});
				this.options.onThreadId?.(this.acpSessionId);
				return;
			} catch {
				// Fall back to starting a fresh session if load fails.
				this.acpSessionId = undefined;
			} finally {
				this.suppressReplayUpdates = false;
			}
		}

		const created = asRecord(
			await transport.request("session/new", {
				cwd: this.cwdRealPath,
				mcpServers: [],
			}),
		);
		const newSessionId = typeof created?.sessionId === "string" ? created.sessionId : "";
		if (!newSessionId) throw new Error("ACP agent did not return a sessionId");
		this.acpSessionId = newSessionId;
		this.options.onThreadId?.(newSessionId);

		if (this.modelId && this.modelId !== "default") {
			await transport
				.request("session/set_model", { sessionId: newSessionId, modelId: this.modelId })
				.catch(() => undefined);
		}
	}

	private async buildPromptBlocks(rawText: string): Promise<{ blocks: unknown[]; images: ImageContent[] }> {
		const { text, attachments } = parseAttachmentPrompt(rawText);
		const images =
			attachments.length && this.options.readAttachments ? await this.options.readAttachments(attachments) : [];
		const blocks: unknown[] = [{ type: "text", text: text || " " }];
		let imageCursor = 0;

		for (const attachment of attachments) {
			const absPath = resolve(this.options.cwd, attachment.path);
			if (isVisionImage(attachment.mimeType)) {
				const img = images[imageCursor++];
				if (img && this.supportsImages) {
					blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
					continue;
				}
			}
			if (existsSync(absPath)) {
				blocks.push({
					type: "resource_link",
					uri: pathToFileURL(absPath).href,
					name: attachment.name,
					mimeType: attachment.mimeType,
				});
			}
		}
		return { blocks, images };
	}

	async prompt(text: string): Promise<void> {
		this.abortRequested = false;
		await this.ensureSession();
		await this.runSingleTurn(text);
	}

	private async runSingleTurn(rawText: string): Promise<void> {
		if (!this.transport || !this.acpSessionId) throw new Error("ACP agent session is not connected");
		const { blocks, images } = await this.buildPromptBlocks(rawText);
		this.activeTurnAbort = new AbortController();
		this.runningTurn = true;
		this.activeTurn = new ExternalTurnSession({
			emit: (event) => this.emit(event),
			manager: this.options.manager,
			provider: acpProviderId(this.options.agent.id),
			modelId: this.modelId,
			api: "acp",
		});
		this.idlePromise = new Promise<void>((resolve) => {
			this.resolveIdle = resolve;
		});
		this.activeTurn.beginUserPrompt(rawText, images);

		// ACP `session/prompt` runs asynchronously for the lifetime of the turn and resolves on completion.
		const transport = this.transport;
		const acpSessionId = this.acpSessionId;
		void transport
			.request("session/prompt", { sessionId: acpSessionId, prompt: blocks }, { timeoutMs: 0 })
			.then((res) => {
				const rec = asRecord(res);
				const stopReason = typeof rec?.stopReason === "string" ? rec.stopReason : "end_turn";
				if (stopReason === "cancelled" || this.abortRequested) {
					this.finishTurn({ aborted: true });
				} else if (stopReason === "refusal") {
					this.finishTurn({ aborted: false, errorMessage: "ACP agent refused the request" });
				} else {
					this.finishTurn({ aborted: false });
				}
			})
			.catch((error: unknown) => {
				const msg = error instanceof Error ? error.message : String(error);
				this.finishTurn({ aborted: this.abortRequested, errorMessage: this.abortRequested ? undefined : msg });
			});
	}

	async deliverInput(text: string, _mode: "steer" | "followUp", inputId: string): Promise<void> {
		// Standard ACP executes one prompt turn at a time; both steer & followUp run sequentially after current turn.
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

	async resumeContext(): Promise<void> {}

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
		if (this.transport && !this.transport.isClosed && this.acpSessionId) {
			this.transport.notify("session/cancel", { sessionId: this.acpSessionId });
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
			await this.runSingleTurn(next.text);
		}
	}

	clearQueue(): unknown {
		const cleared = [...this.followUpQueue];
		this.followUpQueue.length = 0;
		this.emit({ type: "queue_update", steering: [], followUp: [] });
		return cleared;
	}

	getActiveToolNames(): string[] {
		return ["bash", "edit", "read", "write", "grep", "web_search"];
	}

	getContextUsage(): ContextUsageSnapshot | undefined {
		return this.contextUsage;
	}

	getThinkingLevel(): ThinkingLevel {
		return "off";
	}

	setThinkingLevel(): void {}

	async setModel(selection: ModelSelection): Promise<void> {
		this.modelId = selection.id;
		if (this.transport && !this.transport.isClosed && this.acpSessionId && selection.id !== "default") {
			await this.transport
				.request("session/set_model", { sessionId: this.acpSessionId, modelId: selection.id })
				.catch(() => undefined);
		}
	}

	dispose(): void {
		this.disposed = true;
		this.abortRequested = true;
		this.followUpQueue.length = 0;
		this.activeTurnAbort?.abort();
		for (const term of this.terminals.values()) {
			try {
				term.child.kill("SIGTERM");
			} catch {
				// Ignore terminal kill failure.
			}
		}
		this.terminals.clear();
		this.finishTurn({ aborted: true });
		this.transport?.dispose();
		this.transport = undefined;
	}

	private finishTurn(options: { aborted: boolean; errorMessage?: string }): void {
		const turn = this.activeTurn;
		this.activeTurn = undefined;
		this.runningTurn = false;
		this.activeTurnAbort = undefined;
		if (turn) turn.settle(options);
		this.resolveIdle?.();
		this.resolveIdle = undefined;
	}

	private handleNotification(method: string, params: unknown): void {
		if (this.suppressReplayUpdates || method !== "session/update") return;
		const rec = asRecord(params);
		const update = asRecord(rec?.update);
		const turn = this.activeTurn;
		if (!update || !turn) return;

		const kind = update.sessionUpdate;
		if (kind === "agent_message_chunk") {
			const content = asRecord(update.content);
			if (content?.type === "text" && typeof content.text === "string") {
				const msgId = typeof update.messageId === "string" ? update.messageId : "main";
				turn.appendTextDelta(`text:${msgId}`, content.text);
			}
			return;
		}

		if (kind === "agent_thought_chunk") {
			const content = asRecord(update.content);
			if (content?.type === "text" && typeof content.text === "string") {
				const msgId = typeof update.messageId === "string" ? update.messageId : "main";
				turn.appendThinkingDelta(`thinking:${msgId}`, content.text);
			}
			return;
		}

		if (kind === "tool_call" && typeof update.toolCallId === "string") {
			const callId = update.toolCallId;
			const toolName = normalizeAcpToolName(update.kind, update.title, update.name);
			this.toolNamesById.set(callId, toolName);
			const args = update.rawInput ?? {
				title: update.title,
				kind: update.kind,
				...(Array.isArray(update.locations) ? { locations: update.locations } : {}),
			};
			turn.startTool(callId, toolName, args);
			if (update.status === "completed" || update.status === "failed") {
				const details = extractAcpToolDetails(update, this.terminals);
				turn.endTool(callId, toolName, details, update.status === "failed");
			}
			return;
		}

		if (kind === "tool_call_update" && typeof update.toolCallId === "string") {
			const callId = update.toolCallId;
			const toolName =
				typeof update.name === "string" && update.name.trim()
					? update.name.trim()
					: (this.toolNamesById.get(callId) ?? normalizeAcpToolName(update.kind, update.title, update.name));
			this.toolNamesById.set(callId, toolName);
			const details = extractAcpToolDetails(update, this.terminals);
			if (update.status === "completed" || update.status === "failed") {
				turn.endTool(callId, toolName, details, update.status === "failed");
			} else {
				turn.updateTool(callId, toolName, details, update.rawInput);
			}
			return;
		}

		if (kind === "plan" && Array.isArray(update.entries)) {
			const lines = update.entries
				.map((entry) => {
					const item = asRecord(entry);
					if (!item || typeof item.content !== "string") return undefined;
					const status = typeof item.status === "string" ? item.status : "pending";
					return `[${status}] ${item.content}`;
				})
				.filter((line): line is string => Boolean(line));
			if (lines.length > 0) {
				turn.setFinalThinking("plan", lines.join("\n"));
			}
			return;
		}

		if (kind === "usage_update") {
			const used = typeof update.used === "number" ? update.used : undefined;
			const size = typeof update.size === "number" ? update.size : undefined;
			if (used !== undefined && size && size > 0) {
				this.contextUsage = { tokens: used, contextWindow: size, percent: (used / size) * 100 };
			}
		}
	}

	private async handleAgentRequest(method: string, params: unknown): Promise<unknown> {
		const rec = asRecord(params);
		if (method === "session/request_permission") {
			return this.handlePermissionRequest(rec);
		}
		if (method === "fs/read_text_file") {
			return this.handleReadTextFile(rec);
		}
		if (method === "fs/write_text_file") {
			return this.handleWriteTextFile(rec);
		}
		if (method === "terminal/create") {
			return this.handleTerminalCreate(rec);
		}
		if (method === "terminal/output") {
			return this.handleTerminalOutput(rec);
		}
		if (method === "terminal/wait_for_exit") {
			return this.handleTerminalWaitForExit(rec);
		}
		if (method === "terminal/kill") {
			return this.handleTerminalKill(rec);
		}
		if (method === "terminal/release") {
			return this.handleTerminalRelease(rec);
		}
		throw new JsonRpcResponseError(-32601, `Method not implemented: ${method}`);
	}

	private async handlePermissionRequest(rec: Record<string, unknown> | undefined): Promise<unknown> {
		const toolCall = asRecord(rec?.toolCall);
		const rawOptions = Array.isArray(rec?.options) ? rec.options : [];
		const options: AcpPermissionOption[] = rawOptions
			.map((entry): AcpPermissionOption | undefined => {
				const o = asRecord(entry);
				if (!o || typeof o.optionId !== "string" || typeof o.name !== "string") return undefined;
				const kind =
					o.kind === "allow_once" ||
					o.kind === "allow_always" ||
					o.kind === "reject_once" ||
					o.kind === "reject_always"
						? o.kind
						: "allow_once";
				return { optionId: o.optionId, name: o.name, kind };
			})
			.filter((o): o is AcpPermissionOption => o !== undefined);

		const title = typeof toolCall?.title === "string" && toolCall.title ? toolCall.title : "操作の許可";
		const rememberKey = `${typeof toolCall?.kind === "string" ? toolCall.kind : "other"}:${title}`;

		if (this.approvalMode === "auto") {
			const preferred =
				options.find((opt) => opt.kind === "allow_once") ?? options.find((opt) => opt.kind === "allow_always");
			if (preferred) return { outcome: { outcome: "selected", optionId: preferred.optionId } };
		}

		const remembered = this.rememberedChoices.get(rememberKey);
		if (remembered && options.some((opt) => opt.optionId === remembered)) {
			return { outcome: { outcome: "selected", optionId: remembered } };
		}

		const details = toolCall ? extractAcpToolDetails(toolCall, this.terminals) : { text: "", paths: [], diff: "" };
		const rawInput = asRecord(toolCall?.rawInput);
		const command = typeof rawInput?.command === "string" ? rawInput.command : undefined;
		const choices: ExternalApprovalChoice[] = options.map((opt) => ({
			id: opt.optionId,
			label: opt.name,
			kind: opt.kind,
		}));
		if (choices.length === 0) {
			choices.push({ id: "__allow__", label: "許可", kind: "allow_once" });
		}
		choices.push({ id: "__cancel__", label: "中断", kind: "reject_always" });

		const requestKind =
			toolCall?.kind === "execute"
				? "command"
				: toolCall?.kind === "edit" || toolCall?.kind === "delete" || toolCall?.kind === "move"
					? "file_change"
					: "permission";

		const outcome = await this.options.surfaces.requestExternalDecision(
			this.options.sessionId,
			{
				runtime: "acp",
				requestKind,
				title,
				...(command ? { command } : {}),
				...(details.paths.length > 0 ? { paths: details.paths } : {}),
				...(details.diff ? { diffPreview: details.diff } : {}),
				choices,
			},
			this.activeTurnAbort?.signal,
		);

		if (outcome.status !== "choice" || outcome.choiceId === "__cancel__") {
			return { outcome: { outcome: "cancelled" } };
		}
		const chosen = options.find((opt) => opt.optionId === outcome.choiceId);
		if (chosen?.kind === "allow_always" || chosen?.kind === "reject_always") {
			this.rememberedChoices.set(rememberKey, chosen.optionId);
		}
		return { outcome: { outcome: "selected", optionId: outcome.choiceId } };
	}

	private async handleReadTextFile(rec: Record<string, unknown> | undefined): Promise<{ content: string }> {
		const root = this.cwdRealPath ?? resolve(this.options.cwd);
		const target = await resolveConfinedPath(root, typeof rec?.path === "string" ? rec.path : "");
		const text = await readFile(target, "utf8");
		const startLine = typeof rec?.line === "number" && rec.line >= 1 ? Math.floor(rec.line) : undefined;
		const limit = typeof rec?.limit === "number" && rec.limit >= 0 ? Math.floor(rec.limit) : undefined;
		if (startLine === undefined && limit === undefined) {
			return { content: text };
		}
		const lines = text.split("\n");
		const offset = startLine ? startLine - 1 : 0;
		const end = limit !== undefined ? offset + limit : lines.length;
		return { content: lines.slice(offset, end).join("\n") };
	}

	private async handleWriteTextFile(rec: Record<string, unknown> | undefined): Promise<Record<string, never>> {
		const root = this.cwdRealPath ?? resolve(this.options.cwd);
		const target = await resolveConfinedPath(root, typeof rec?.path === "string" ? rec.path : "");
		if (typeof rec?.content !== "string") {
			throw new JsonRpcResponseError(-32602, "content must be a string");
		}
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, rec.content, "utf8");
		return {};
	}

	private async handleTerminalCreate(rec: Record<string, unknown> | undefined): Promise<{ terminalId: string }> {
		const root = this.cwdRealPath ?? resolve(this.options.cwd);
		const command = typeof rec?.command === "string" ? rec.command.trim() : "";
		if (!command) throw new JsonRpcResponseError(-32602, "command is required");
		const args = Array.isArray(rec?.args) ? rec.args.filter((item): item is string => typeof item === "string") : [];
		const cwd = typeof rec?.cwd === "string" && rec.cwd.trim() ? await resolveConfinedPath(root, rec.cwd) : root;
		const env: NodeJS.ProcessEnv = { ...process.env };
		if (Array.isArray(rec?.env)) {
			for (const pair of rec.env) {
				const entry = asRecord(pair);
				if (typeof entry?.name === "string" && typeof entry?.value === "string") {
					env[entry.name] = entry.value;
				}
			}
		}
		const byteLimit =
			typeof rec?.outputByteLimit === "number" && rec.outputByteLimit > 0
				? Math.min(Math.floor(rec.outputByteLimit), 4 * 1024 * 1024)
				: DEFAULT_TERMINAL_OUTPUT_BYTES;

		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const terminalId = `term-${randomUUID()}`;
		const managed: ManagedTerminal = {
			child,
			output: "",
			truncated: false,
			byteLimit,
			exitStatus: null,
			waiters: [],
		};
		this.terminals.set(terminalId, managed);

		const append = (chunk: string | Buffer) => {
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			const bounded = truncateToUtf8ByteLimit(managed.output + text, managed.byteLimit);
			managed.output = bounded.output;
			managed.truncated = managed.truncated || bounded.truncated;
		};
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		const resolveWaiters = (status: { exitCode: number | null; signal: string | null }) => {
			if (managed.exitStatus) return;
			managed.exitStatus = status;
			for (const waiter of managed.waiters.splice(0)) waiter(status);
		};
		child.on("close", (code, signal) => resolveWaiters({ exitCode: code, signal }));
		child.on("error", () => resolveWaiters({ exitCode: 1, signal: null }));
		return { terminalId };
	}

	private handleTerminalOutput(rec: Record<string, unknown> | undefined): {
		output: string;
		truncated: boolean;
		exitStatus: { exitCode: number | null; signal: string | null } | null;
	} {
		const id = typeof rec?.terminalId === "string" ? rec.terminalId : "";
		const term = this.terminals.get(id);
		if (!term) throw new JsonRpcResponseError(-32004, `Unknown terminalId: ${id}`);
		return {
			output: term.output,
			truncated: term.truncated,
			exitStatus: term.exitStatus,
		};
	}

	private async handleTerminalWaitForExit(
		rec: Record<string, unknown> | undefined,
	): Promise<{ exitCode: number | null; signal: string | null }> {
		const id = typeof rec?.terminalId === "string" ? rec.terminalId : "";
		const term = this.terminals.get(id);
		if (!term) throw new JsonRpcResponseError(-32004, `Unknown terminalId: ${id}`);
		if (term.exitStatus) return term.exitStatus;
		return new Promise((resolve) => {
			term.waiters.push(resolve);
		});
	}

	private handleTerminalKill(rec: Record<string, unknown> | undefined): Record<string, never> {
		const id = typeof rec?.terminalId === "string" ? rec.terminalId : "";
		const term = this.terminals.get(id);
		if (!term) throw new JsonRpcResponseError(-32004, `Unknown terminalId: ${id}`);
		try {
			term.child.kill("SIGTERM");
		} catch {
			// Ignore kill error on already exited process.
		}
		return {};
	}

	private handleTerminalRelease(rec: Record<string, unknown> | undefined): Record<string, never> {
		const id = typeof rec?.terminalId === "string" ? rec.terminalId : "";
		const term = this.terminals.get(id);
		if (term) {
			try {
				if (!term.exitStatus) term.child.kill("SIGTERM");
			} catch {
				// Ignore kill failure.
			}
			this.terminals.delete(id);
		}
		return {};
	}
}
