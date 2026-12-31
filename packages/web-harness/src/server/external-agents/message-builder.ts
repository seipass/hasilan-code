import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	JsonObject,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@hasilan-code/pi-ai";
import type { AgentSessionEvent, SessionManager } from "@hasilan-code/pi-coding-agent";
import type {
	AcpAuthMethod,
	AcpConfigOption,
	AcpModeOption,
	ExternalModelConfig,
	ExternalSlashCommand,
} from "../../shared/external-agents.ts";
import { asRecord } from "../../shared/object-utils.ts";
import type { ExternalApprovalQuestion } from "../../shared/surfaces.ts";

export { asRecord };

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

export function asJsonObject(value: unknown): JsonObject {
	const rec = asRecord(value);
	if (!rec) return {};
	try {
		return JSON.parse(JSON.stringify(rec)) as JsonObject;
	} catch {
		return {};
	}
}

export interface RecordedToolCall {
	id: string;
	name: string;
	args: JsonObject;
	result?: unknown;
	isError: boolean;
	settled: boolean;
	startedAtMs: number;
	durationMs?: number;
}

/**
 * Coordinates Pi `AgentSessionEvent` streaming and durable `SessionManager` transcript
 * persistence for one external-runtime turn.
 */
export class ExternalTurnSession {
	private readonly emit: (event: AgentSessionEvent) => void;
	private readonly manager: SessionManager;
	private readonly provider: string;
	private readonly modelId: string;
	private readonly api: string;
	private readonly startedAtMs = Date.now();
	private readonly blockIndexByKey = new Map<string, number>();
	private readonly toolsById = new Map<string, RecordedToolCall>();
	private readonly assistant: AssistantMessage;
	private assistantStarted = false;
	private settled = false;

	constructor(options: {
		emit: (event: AgentSessionEvent) => void;
		manager: SessionManager;
		provider: string;
		modelId: string;
		api: string;
	}) {
		this.emit = options.emit;
		this.manager = options.manager;
		this.provider = options.provider;
		this.modelId = options.modelId;
		this.api = options.api;
		this.assistant = {
			role: "assistant",
			content: [],
			api: this.api,
			provider: this.provider,
			model: this.modelId,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: this.startedAtMs,
		};
	}

	beginUserPrompt(text: string, images?: ImageContent[]): void {
		const content: string | (TextContent | ImageContent)[] =
			images && images.length > 0 ? [{ type: "text", text }, ...images.map((image) => ({ ...image }))] : text;
		const userMessage: UserMessage = {
			role: "user",
			content,
			timestamp: this.startedAtMs,
		};
		this.manager.appendMessage(userMessage);
		this.emit({ type: "agent_start" });
		this.emit({ type: "turn_start" });
		this.emit({ type: "message_start", message: structuredClone(userMessage) });
		this.emit({ type: "message_end", message: structuredClone(userMessage) });
		this.ensureAssistantStarted();
	}

	beginSyntheticTurn(): void {
		this.emit({ type: "agent_start" });
		this.emit({ type: "turn_start" });
		this.ensureAssistantStarted();
	}

	emitSteeredUserMessage(text: string, images?: ImageContent[]): void {
		if (this.settled) return;
		const content: string | (TextContent | ImageContent)[] =
			images && images.length > 0 ? [{ type: "text", text }, ...images.map((image) => ({ ...image }))] : text;
		const userMessage: UserMessage = {
			role: "user",
			content,
			timestamp: Date.now(),
		};
		this.manager.appendMessage(userMessage);
		this.emit({ type: "message_start", message: structuredClone(userMessage) });
		this.emit({ type: "message_end", message: structuredClone(userMessage) });
	}

	private ensureAssistantStarted(): void {
		if (this.assistantStarted) return;
		this.assistantStarted = true;
		this.emit({ type: "message_start", message: structuredClone(this.assistant) });
	}

	appendTextDelta(key: string, delta: string): void {
		if (this.settled || !delta) return;
		this.ensureAssistantStarted();
		let index = this.blockIndexByKey.get(key);
		if (index === undefined) {
			index = this.assistant.content.length;
			const block: TextContent = { type: "text", text: "" };
			this.assistant.content.push(block);
			this.blockIndexByKey.set(key, index);
		}
		const block = this.assistant.content[index];
		if (!block || block.type !== "text") return;
		block.text += delta;
		this.emit({
			type: "message_update",
			message: structuredClone(this.assistant),
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: index,
				delta,
				partial: structuredClone(this.assistant),
			},
		});
	}

	setFinalText(key: string, fullText: string): void {
		if (this.settled) return;
		const index = this.blockIndexByKey.get(key);
		if (index !== undefined) {
			const block = this.assistant.content[index];
			if (block && block.type === "text") {
				if (block.text === fullText || (!fullText && block.text.length > 0)) return;
				const delta = fullText.startsWith(block.text) ? fullText.slice(block.text.length) : fullText;
				block.text = fullText;
				this.emit({
					type: "message_update",
					message: structuredClone(this.assistant),
					assistantMessageEvent: {
						type: "text_delta",
						contentIndex: index,
						delta,
						partial: structuredClone(this.assistant),
					},
				});
				return;
			}
		}
		if (fullText) this.appendTextDelta(key, fullText);
	}

	appendImageBlock(mimeType: string, data: string): void {
		if (this.settled || !mimeType || !data) return;
		this.ensureAssistantStarted();
		const block: ImageContent = { type: "image", mimeType, data };
		this.assistant.content.push(block as unknown as AssistantMessage["content"][number]);
		this.emit({
			type: "message_update",
			message: structuredClone(this.assistant),
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: this.assistant.content.length - 1,
				delta: "",
				partial: structuredClone(this.assistant),
			},
		});
	}

	appendThinkingDelta(key: string, delta: string): void {
		if (this.settled || !delta) return;
		this.ensureAssistantStarted();
		let index = this.blockIndexByKey.get(key);
		if (index === undefined) {
			index = this.assistant.content.length;
			const block: ThinkingContent = { type: "thinking", thinking: "" };
			this.assistant.content.push(block);
			this.blockIndexByKey.set(key, index);
		}
		const block = this.assistant.content[index];
		if (!block || block.type !== "thinking") return;
		block.thinking += delta;
		this.emit({
			type: "message_update",
			message: structuredClone(this.assistant),
			assistantMessageEvent: {
				type: "thinking_delta",
				contentIndex: index,
				delta,
				partial: structuredClone(this.assistant),
			},
		});
	}

	setFinalThinking(key: string, fullText: string): void {
		if (this.settled || !fullText) return;
		const index = this.blockIndexByKey.get(key);
		if (index !== undefined) {
			const block = this.assistant.content[index];
			if (block && block.type === "thinking") {
				if (block.thinking.trim() === fullText.trim() || block.thinking.length >= fullText.length) return;
				const delta = fullText.startsWith(block.thinking) ? fullText.slice(block.thinking.length) : fullText;
				block.thinking = fullText;
				this.emit({
					type: "message_update",
					message: structuredClone(this.assistant),
					assistantMessageEvent: {
						type: "thinking_delta",
						contentIndex: index,
						delta,
						partial: structuredClone(this.assistant),
					},
				});
				return;
			}
		}
		this.appendThinkingDelta(key, fullText);
	}

	private mergeToolArgs(entry: RecordedToolCall, rawArgs: unknown): boolean {
		const incoming = asJsonObject(rawArgs);
		const keys = Object.keys(incoming);
		if (keys.length === 0) return false;
		let changed = false;
		const next: JsonObject = { ...entry.args };
		for (const key of keys) {
			const value = incoming[key];
			if (value === undefined) continue;
			if (next[key] !== value) changed = true;
			next[key] = value;
		}
		if (changed) entry.args = next;
		return changed;
	}

	private syncToolBlock(callId: string, name: string, args: JsonObject): void {
		const part = this.assistant.content.find(
			(item): item is ToolCall => item.type === "toolCall" && item.id === callId,
		);
		if (part) {
			part.name = name;
			part.arguments = structuredClone(args);
		}
	}

	private finalizeTool(entry: RecordedToolCall, result: unknown, isError: boolean): void {
		if (entry.settled) return;
		entry.result = result;
		entry.isError = isError;
		entry.settled = true;
		entry.durationMs = Math.max(0, Date.now() - entry.startedAtMs);
		this.emit({
			type: "tool_execution_end",
			toolCallId: entry.id,
			toolName: entry.name,
			result: structuredClone(result),
			isError,
			durationMs: entry.durationMs,
		});
	}

	startTool(callId: string, toolName: string, rawArgs: unknown): void {
		if (this.settled) return;
		this.ensureAssistantStarted();
		const args = asJsonObject(rawArgs);
		let entry = this.toolsById.get(callId);
		if (!entry) {
			entry = {
				id: callId,
				name: toolName,
				args,
				isError: false,
				settled: false,
				startedAtMs: Date.now(),
			};
			this.toolsById.set(callId, entry);
			const callBlock: ToolCall = {
				type: "toolCall",
				id: callId,
				name: toolName,
				arguments: structuredClone(args),
			};
			this.assistant.content.push(callBlock);
			this.emit({
				type: "tool_execution_start",
				toolCallId: callId,
				toolName,
				args: structuredClone(args),
			});
			return;
		}
		if (entry.settled) return;
		entry.name = toolName;
		this.mergeToolArgs(entry, args);
		this.syncToolBlock(callId, entry.name, entry.args);
	}

	updateTool(callId: string, toolName: string | undefined, partialResult: unknown, argsOverride?: unknown): void {
		if (this.settled) return;
		const existing = this.toolsById.get(callId);
		if (!existing) {
			this.startTool(callId, toolName ?? "tool", argsOverride);
		}
		const entry = this.toolsById.get(callId);
		if (!entry || entry.settled) return;
		if (toolName) entry.name = toolName;
		if (argsOverride !== undefined) {
			this.mergeToolArgs(entry, argsOverride);
		}
		this.syncToolBlock(callId, entry.name, entry.args);
		entry.result = partialResult;
		this.emit({
			type: "tool_execution_update",
			toolCallId: callId,
			toolName: entry.name,
			args: structuredClone(entry.args),
			partialResult: structuredClone(partialResult),
		});
	}

	endTool(
		callId: string,
		toolName: string | undefined,
		result: unknown,
		isError: boolean,
		argsOverride?: unknown,
	): void {
		if (this.settled) return;
		let entry = this.toolsById.get(callId);
		if (!entry) {
			this.startTool(callId, toolName ?? "tool", argsOverride ?? {});
			entry = this.toolsById.get(callId);
		}
		if (!entry || entry.settled) return;
		const prevName = entry.name;
		if (toolName) entry.name = toolName;
		const argsChanged = argsOverride !== undefined && this.mergeToolArgs(entry, argsOverride);
		this.syncToolBlock(callId, entry.name, entry.args);
		if (argsChanged || entry.name !== prevName) {
			this.emit({
				type: "tool_execution_update",
				toolCallId: callId,
				toolName: entry.name,
				args: structuredClone(entry.args),
				partialResult: structuredClone(result),
			});
		}
		this.finalizeTool(entry, result, isError);
	}

	updateUsage(usage: Partial<Usage>): void {
		if (this.settled) return;
		this.assistant.usage = {
			...this.assistant.usage,
			...usage,
			cost: {
				...this.assistant.usage.cost,
				...(usage.cost ?? {}),
			},
		};
	}

	settle(options: { aborted: boolean; errorMessage?: string; stopReason?: AssistantMessage["stopReason"] }): void {
		if (this.settled) return;
		this.settled = true;
		this.ensureAssistantStarted();
		const now = Date.now();
		this.assistant.durationMs = Math.max(0, now - this.startedAtMs);
		if (options.aborted) {
			this.assistant.stopReason = "aborted";
			if (options.errorMessage) this.assistant.errorMessage = options.errorMessage;
		} else if (options.errorMessage) {
			this.assistant.stopReason = "error";
			this.assistant.errorMessage = options.errorMessage;
		} else {
			this.assistant.stopReason = options.stopReason ?? "stop";
		}

		// Close out any tools that remained running when turn stopped.
		for (const tool of this.toolsById.values()) {
			if (!tool.settled) {
				this.finalizeTool(
					tool,
					tool.result ?? { output: "Cancelled" },
					options.aborted || Boolean(options.errorMessage),
				);
			}
		}

		const finalAssistant = structuredClone(this.assistant);
		this.manager.appendMessage(finalAssistant);
		this.emit({ type: "message_end", message: finalAssistant });

		const toolResults: ToolResultMessage[] = [];
		for (const tool of this.toolsById.values()) {
			const normalized = normalizeToolResult(tool.id, tool.name, tool.result, tool.isError, now, tool.durationMs);
			this.manager.appendMessage(normalized);
			toolResults.push(normalized);
		}

		this.emit({ type: "turn_end", message: finalAssistant, toolResults });
		this.emit({ type: "agent_end", messages: [finalAssistant, ...toolResults], willRetry: false });
		this.emit({ type: "agent_settled", aborted: options.aborted });
	}
}

function normalizeToolResult(
	toolCallId: string,
	toolName: string,
	rawResult: unknown,
	isError: boolean,
	timestamp: number,
	durationMs?: number,
): ToolResultMessage {
	const rec = asRecord(rawResult);
	const rawContent = rec?.content;
	let content: (TextContent | ImageContent)[];
	if (Array.isArray(rawContent)) {
		content = rawContent
			.map((item): TextContent | ImageContent | undefined => {
				const part = asRecord(item);
				if (part?.type === "text" && typeof part.text === "string") {
					return { type: "text", text: part.text };
				}
				if (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
					return { type: "image", data: part.data, mimeType: part.mimeType };
				}
				return undefined;
			})
			.filter((part): part is TextContent | ImageContent => part !== undefined);
		if (content.length === 0) content = [{ type: "text", text: "" }];
	} else if (typeof rec?.text === "string") {
		content = [{ type: "text", text: rec.text }];
	} else if (typeof rawResult === "string") {
		content = [{ type: "text", text: rawResult }];
	} else if (rawResult !== undefined) {
		content = [{ type: "text", text: JSON.stringify(rawResult, null, 2) }];
	} else {
		content = [{ type: "text", text: "" }];
	}

	const rawDetails = rec && "details" in rec ? rec.details : rec;
	let details: ToolResultMessage["details"];
	if (rawDetails !== undefined) {
		try {
			details = JSON.parse(JSON.stringify(rawDetails)) as ToolResultMessage["details"];
		} catch {
			details = undefined;
		}
	}

	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content,
		...(details !== undefined ? { details } : {}),
		isError,
		timestamp,
		...(durationMs !== undefined ? { durationMs } : {}),
	};
}

function truncateText(text: string, maxChars: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxChars) return trimmed;
	return `${trimmed.slice(0, maxChars)}… [truncated ${trimmed.length - maxChars} chars]`;
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		const rec = asRecord(part);
		if (rec?.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text.trim());
		} else if (rec?.type === "image") {
			parts.push("[image]");
		}
	}
	return parts.join("\n");
}

function formatHandoffEntry(message: Record<string, unknown>): string | undefined {
	const role = typeof message.role === "string" ? message.role : "";
	if (role === "system") return undefined;

	if (role === "compactionSummary") {
		const summary = typeof message.summary === "string" ? message.summary.trim() : "";
		return summary ? `[Compacted Conversation Summary]\n${truncateText(summary, 6_000)}` : undefined;
	}
	if (role === "branchSummary") {
		const summary = typeof message.summary === "string" ? message.summary.trim() : "";
		return summary ? `[Branch Summary]\n${truncateText(summary, 4_000)}` : undefined;
	}
	if (role === "user") {
		const text = extractMessageText(message.content);
		return text ? `User:\n${truncateText(text, 4_000)}` : undefined;
	}
	if (role === "assistant") {
		const parts: string[] = [];
		const content = Array.isArray(message.content) ? message.content : [];
		for (const item of content) {
			const block = asRecord(item);
			if (!block) continue;
			if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
				parts.push(block.text.trim());
			} else if (block.type === "toolCall" && typeof block.name === "string") {
				const argsStr = block.arguments ? truncateText(JSON.stringify(block.arguments), 240) : "";
				parts.push(`[Tool Call: ${block.name}${argsStr ? ` ${argsStr}` : ""}]`);
			}
		}
		const body = parts.join("\n").trim();
		if (!body) return undefined;
		const modelLabel =
			typeof message.provider === "string" && typeof message.model === "string"
				? ` (${message.provider}/${message.model})`
				: "";
		return `Assistant${modelLabel}:\n${truncateText(body, 6_000)}`;
	}
	if (role === "toolResult") {
		const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
		const isError = message.isError === true;
		const text = extractMessageText(message.content);
		if (!text) return `[Tool Result: ${toolName}${isError ? " (error)" : ""}]`;
		return `[Tool Result: ${toolName}${isError ? " (error)" : ""}]\n${truncateText(text, 700)}`;
	}
	if (role === "custom") {
		const customType = typeof message.customType === "string" ? message.customType : "";
		if (
			customType === "harness-runtime-context" ||
			customType === "harness-goal-continuation" ||
			customType === "harness-swarm-continuation"
		) {
			return undefined;
		}
		const text = extractMessageText(message.content);
		return text ? `[Context (${customType || "note"})]\n${truncateText(text, 2_000)}` : undefined;
	}
	if (role === "bashExecution") {
		const cmd = typeof message.command === "string" ? message.command : "";
		const out = typeof message.output === "string" ? message.output : "";
		return cmd ? `[User Shell Command: ${cmd}]\n${truncateText(out, 700)}` : undefined;
	}
	return undefined;
}

/**
 * Serializes active session history and runtime context into a compact handoff preamble when an
 * external thread starts or switches across runtimes.
 */
export function buildExternalContextHandoff(
	manager: SessionManager,
	options?: {
		runtimeSections?: readonly string[];
		role?: string;
		systemPrompt?: string;
		maxChars?: number;
	},
): string | undefined {
	const maxChars = options?.maxChars ?? 36_000;
	const projection = manager.buildSessionProjection();
	const formattedHistory: string[] = [];
	let leadingSummary: string | undefined;

	for (const raw of projection.messages) {
		const rec = asRecord(raw);
		if (!rec) continue;
		const entry = formatHandoffEntry(rec);
		if (!entry) continue;
		if (!leadingSummary && (rec.role === "compactionSummary" || rec.role === "branchSummary")) {
			leadingSummary = entry;
		} else {
			formattedHistory.push(entry);
		}
	}

	const runtimeParts: string[] = [];
	if (options?.role?.trim()) runtimeParts.push(`Agent role: ${options.role.trim()}`);
	if (options?.systemPrompt?.trim()) runtimeParts.push(options.systemPrompt.trim());
	for (const section of options?.runtimeSections ?? []) {
		if (section.trim()) runtimeParts.push(section.trim());
	}

	const hasHistory = Boolean(leadingSummary) || formattedHistory.length > 0;
	if (!hasHistory && runtimeParts.length === 0) return undefined;

	const blocks: string[] = [];
	let budget = maxChars;

	if (runtimeParts.length > 0) {
		const runtimeBlock = `<session_runtime_context>\n${truncateText(runtimeParts.join("\n\n"), 8_000)}\n</session_runtime_context>`;
		blocks.push(runtimeBlock);
		budget = Math.max(2_000, budget - runtimeBlock.length);
	}

	if (hasHistory) {
		const selectedTail: string[] = [];
		let remaining = budget - (leadingSummary ? leadingSummary.length + 2 : 0);
		let omitted = false;
		for (let i = formattedHistory.length - 1; i >= 0; i--) {
			const item = formattedHistory[i];
			if (selectedTail.length > 0 && item.length + 2 > remaining) {
				omitted = true;
				break;
			}
			const fitted = item.length > remaining ? truncateText(item, Math.max(400, remaining)) : item;
			selectedTail.unshift(fitted);
			remaining -= fitted.length + 2;
		}
		const historyBody = [
			...(leadingSummary ? [leadingSummary] : []),
			...(omitted ? ["[Earlier messages omitted to fit handoff budget]"] : []),
			...selectedTail,
		].join("\n\n");
		blocks.push(
			`<prior_conversation_handoff>\nThis session switched to you from another runtime or restored without a native subprocess thread. Treat the conversation history below as already completed in this thread and continue seamlessly:\n\n${historyBody}\n</prior_conversation_handoff>`,
		);
	}

	return blocks.join("\n\n");
}

export function extractActiveGoalSection(runtimeSections?: readonly string[]): string | undefined {
	if (!runtimeSections) return undefined;
	return runtimeSections.find((section) => section.startsWith("Goal mode:") && section.includes('"status":"active"'));
}

export function buildExternalResumePrompt(
	pendingInjections: readonly string[],
	runtimeSections: readonly string[],
): string | undefined {
	const cleanInjections = pendingInjections.map((part) => part.trim()).filter(Boolean);
	const cleanRuntime = runtimeSections.map((part) => part.trim()).filter(Boolean);
	if (cleanInjections.length === 0 && cleanRuntime.length === 0) return undefined;
	const runtimeBlock =
		cleanRuntime.length > 0
			? `<session_runtime_context>\n${cleanRuntime.join("\n\n")}\n</session_runtime_context>`
			: undefined;
	if (cleanInjections.length > 0) {
		return runtimeBlock ? `${cleanInjections.join("\n\n")}\n\n${runtimeBlock}` : cleanInjections.join("\n\n");
	}
	const hasActiveGoal = Boolean(extractActiveGoalSection(cleanRuntime));
	const lead = hasActiveGoal
		? "Continue pursuing the active goal from existing context. Verify remaining work and do not stop until the objective is achieved."
		: "Continue from existing context.";
	return `${lead}\n\n${runtimeBlock}`;
}

const VALID_ACP_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function mapAcpThinkingValue(raw: unknown): ThinkingLevel | undefined {
	if (typeof raw !== "string") return undefined;
	const value = raw.trim().toLowerCase();
	if (value === "none" || value === "disabled") return "off";
	if (value === "extra_high") return "xhigh";
	return VALID_ACP_THINKING_LEVELS.includes(value as ThinkingLevel) ? (value as ThinkingLevel) : undefined;
}

function flattenAcpSelectOptions(rawOptions: unknown): Array<{ value: string; name: string; description?: string }> {
	if (!Array.isArray(rawOptions)) return [];
	const out: Array<{ value: string; name: string; description?: string }> = [];
	for (const entry of rawOptions) {
		const rec = asRecord(entry);
		if (!rec) continue;
		if (typeof rec.value === "string" && rec.value.trim()) {
			out.push({
				value: rec.value.trim(),
				name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : rec.value.trim(),
				...(typeof rec.description === "string" && rec.description.trim()
					? { description: rec.description.trim() }
					: {}),
			});
			continue;
		}
		if (Array.isArray(rec.options)) {
			const groupLabel = typeof rec.name === "string" && rec.name.trim() ? `${rec.name.trim()} / ` : "";
			for (const nested of rec.options) {
				const opt = asRecord(nested);
				if (!opt || typeof opt.value !== "string" || !opt.value.trim()) continue;
				const baseName = typeof opt.name === "string" && opt.name.trim() ? opt.name.trim() : opt.value.trim();
				out.push({
					value: opt.value.trim(),
					name: `${groupLabel}${baseName}`,
					...(typeof opt.description === "string" && opt.description.trim()
						? { description: opt.description.trim() }
						: {}),
				});
			}
		}
	}
	return out;
}

export interface AcpDiscoveryState {
	models: ExternalModelConfig[];
	currentModelId?: string;
	modelConfigId?: string;
	thoughtConfigId?: string;
	currentThinkingLevel?: ThinkingLevel;
	thinkingLevels?: ThinkingLevel[];
	thoughtValueMap?: Partial<Record<ThinkingLevel, string>>;
	modeConfigId?: string;
	modes?: AcpModeOption[];
	currentModeId?: string;
	configOptions?: AcpConfigOption[];
}

function extractVariantThinkingLevels(
	baseModelIds: readonly string[],
	availableModels: readonly unknown[],
): { hasAnyVariants: boolean; levelsByBaseId: Map<string, ThinkingLevel[]>; exactIds: Set<string> } {
	const levelsByBaseId = new Map<string, ThinkingLevel[]>();
	const exactIds = new Set<string>();
	const sortedBaseIds = [...baseModelIds].sort((a, b) => b.length - a.length);
	let hasAnyVariants = false;

	for (const item of availableModels) {
		const m = asRecord(item);
		const rawId =
			typeof m?.modelId === "string" && m.modelId.trim()
				? m.modelId.trim()
				: typeof m?.id === "string" && m.id.trim()
					? m.id.trim()
					: "";
		if (!rawId) continue;
		exactIds.add(rawId);
		for (const baseId of sortedBaseIds) {
			if (rawId.length <= baseId.length + 1 || !rawId.startsWith(baseId)) continue;
			const sep = rawId[baseId.length];
			if (sep !== "-" && sep !== "_" && sep !== ":") continue;
			const suffix = rawId.slice(baseId.length + 1);
			const mapped = mapAcpThinkingValue(suffix);
			if (!mapped) continue;
			hasAnyVariants = true;
			const list = levelsByBaseId.get(baseId) ?? [];
			if (!list.includes(mapped)) list.push(mapped);
			levelsByBaseId.set(baseId, list);
			break;
		}
	}

	for (const [baseId, list] of levelsByBaseId) {
		list.sort((a, b) => VALID_ACP_THINKING_LEVELS.indexOf(a) - VALID_ACP_THINKING_LEVELS.indexOf(b));
		levelsByBaseId.set(baseId, list);
	}

	return { hasAnyVariants, levelsByBaseId, exactIds };
}

/**
 * Extracts models, reasoning-effort config options, and active defaults from ACP
 * `session/new`, `session/load`, or `config_option_update` payloads.
 */
export function parseAcpSessionDiscovery(
	payload: unknown,
	options?: { supportsImages?: boolean; contextWindow?: number },
): AcpDiscoveryState {
	const rec = asRecord(payload);
	if (!rec) return { models: [] };

	const rawConfigOptions = Array.isArray(rec.configOptions) ? rec.configOptions : [];
	let modelConfigId: string | undefined;
	let thoughtConfigId: string | undefined;
	let modeConfigId: string | undefined;
	let currentModelId: string | undefined;
	let currentModeId: string | undefined;
	let rawModelOpts: Array<{ value: string; name: string; description?: string }> = [];
	const modes: AcpModeOption[] = [];
	const seenModes = new Set<string>();
	const extraConfigOptions: AcpConfigOption[] = [];
	const thinkingLevels: ThinkingLevel[] = [];
	const thoughtValueMap: Partial<Record<ThinkingLevel, string>> = {};
	let defaultThinkingLevel: ThinkingLevel | undefined;

	for (const entry of rawConfigOptions) {
		const opt = asRecord(entry);
		const id = typeof opt?.id === "string" ? opt.id.trim() : "";
		if (!id) continue;
		const category = typeof opt?.category === "string" ? opt.category.trim() : "";
		if (
			category === "thought_level" ||
			(category === "thinking" && opt?.type === "select") ||
			id === "thought_level" ||
			id === "thinking_level" ||
			id === "effort" ||
			id === "reasoning_effort" ||
			id === "reasoning"
		) {
			thoughtConfigId = id;
			defaultThinkingLevel = mapAcpThinkingValue(opt?.currentValue);
			for (const choice of flattenAcpSelectOptions(opt?.options)) {
				const mapped = mapAcpThinkingValue(choice.value);
				if (mapped) {
					if (!thinkingLevels.includes(mapped)) thinkingLevels.push(mapped);
					if (!(mapped in thoughtValueMap)) thoughtValueMap[mapped] = choice.value;
				}
			}
			if (defaultThinkingLevel && !thinkingLevels.includes(defaultThinkingLevel)) {
				thinkingLevels.unshift(defaultThinkingLevel);
				if (typeof opt?.currentValue === "string" && opt.currentValue.trim()) {
					thoughtValueMap[defaultThinkingLevel] = opt.currentValue.trim();
				}
			}
		} else if (category === "model" || id === "model") {
			modelConfigId = id;
			currentModelId =
				typeof opt?.currentValue === "string" && opt.currentValue.trim() ? opt.currentValue.trim() : undefined;
			rawModelOpts = flattenAcpSelectOptions(opt?.options);
		} else if (category === "mode" || id === "mode") {
			modeConfigId = id;
			currentModeId =
				typeof opt?.currentValue === "string" && opt.currentValue.trim() ? opt.currentValue.trim() : undefined;
			for (const choice of flattenAcpSelectOptions(opt?.options)) {
				if (seenModes.has(choice.value)) continue;
				seenModes.add(choice.value);
				modes.push({
					id: choice.value,
					name: choice.name,
					...(choice.description ? { description: choice.description } : {}),
				});
			}
		} else {
			const name = typeof opt?.name === "string" && opt.name.trim() ? opt.name.trim() : id;
			const description =
				typeof opt?.description === "string" && opt.description.trim() ? opt.description.trim() : undefined;
			if (opt?.type === "boolean" || typeof opt?.currentValue === "boolean") {
				extraConfigOptions.push({
					id,
					name,
					...(description ? { description } : {}),
					...(category ? { category } : {}),
					type: "boolean",
					currentValue: Boolean(opt?.currentValue),
				});
			} else {
				const choices = flattenAcpSelectOptions(opt?.options);
				if (choices.length > 0) {
					const val =
						typeof opt?.currentValue === "string" && opt.currentValue.trim()
							? opt.currentValue.trim()
							: choices[0].value;
					extraConfigOptions.push({
						id,
						name,
						...(description ? { description } : {}),
						...(category ? { category } : {}),
						type: "select",
						currentValue: val,
						options: choices,
					});
				}
			}
		}
	}

	if (modes.length === 0) {
		const rawModes = asRecord(rec.modes);
		if (!currentModeId && typeof rawModes?.currentModeId === "string" && rawModes.currentModeId.trim()) {
			currentModeId = rawModes.currentModeId.trim();
		}
		const availableModes = Array.isArray(rawModes?.availableModes) ? rawModes.availableModes : [];
		for (const item of availableModes) {
			const m = asRecord(item);
			const id = typeof m?.id === "string" ? m.id.trim() : "";
			if (!id || seenModes.has(id)) continue;
			seenModes.add(id);
			modes.push({
				id,
				name: typeof m?.name === "string" && m.name.trim() ? m.name.trim() : id,
				...(typeof m?.description === "string" && m.description.trim()
					? { description: m.description.trim() }
					: {}),
			});
		}
	}

	const rawModelsRec = asRecord(rec.models);
	const rawAvailableModels = Array.isArray(rawModelsRec?.availableModels) ? rawModelsRec.availableModels : [];
	const variantInfo =
		rawModelOpts.length > 0 && rawAvailableModels.length > 0
			? extractVariantThinkingLevels(
					rawModelOpts.map((opt) => opt.value),
					rawAvailableModels,
				)
			: undefined;

	const input: ("text" | "image")[] = options?.supportsImages ? ["text", "image"] : ["text"];
	const contextWindow =
		typeof options?.contextWindow === "number" && Number.isFinite(options.contextWindow) && options.contextWindow > 0
			? Math.floor(options.contextWindow)
			: 200_000;
	const models: ExternalModelConfig[] = [];
	const seen = new Set<string>();

	for (const opt of rawModelOpts) {
		if (seen.has(opt.value)) continue;
		seen.add(opt.value);

		let modelThinkingLevels: ThinkingLevel[] | undefined;
		let modelDefaultThinking: ThinkingLevel | undefined;
		if (variantInfo?.hasAnyVariants) {
			const derived = variantInfo.levelsByBaseId.get(opt.value);
			if (derived && derived.length > 0) {
				modelThinkingLevels = [...derived];
				if (opt.value === currentModelId && defaultThinkingLevel && derived.includes(defaultThinkingLevel)) {
					modelDefaultThinking = defaultThinkingLevel;
				} else {
					modelDefaultThinking = derived.includes("medium")
						? "medium"
						: derived.includes("high")
							? "high"
							: derived[0];
				}
			} else if (opt.value === currentModelId && thinkingLevels.length > 0) {
				modelThinkingLevels = [...thinkingLevels];
				modelDefaultThinking = defaultThinkingLevel;
			} else if (!variantInfo.exactIds.has(opt.value) && thinkingLevels.length > 0) {
				modelThinkingLevels = [...thinkingLevels];
				modelDefaultThinking = defaultThinkingLevel;
			} else if (variantInfo.exactIds.has(opt.value)) {
				modelThinkingLevels = ["off"];
			}
		} else if (thinkingLevels.length > 0) {
			modelThinkingLevels = [...thinkingLevels];
			modelDefaultThinking = defaultThinkingLevel;
		}

		models.push({
			id: opt.value,
			name: opt.name,
			...(opt.description ? { description: opt.description } : {}),
			...(opt.value === currentModelId ? { isDefault: true } : {}),
			...(modelThinkingLevels && modelThinkingLevels.length > 0 ? { thinkingLevels: modelThinkingLevels } : {}),
			...(modelDefaultThinking ? { defaultThinkingLevel: modelDefaultThinking } : {}),
			contextWindow,
			input: [...input],
		});
	}

	if (models.length === 0) {
		const legacyCurrent =
			typeof rawModelsRec?.currentModelId === "string" && rawModelsRec.currentModelId.trim()
				? rawModelsRec.currentModelId.trim()
				: undefined;
		if (!currentModelId && legacyCurrent) currentModelId = legacyCurrent;
		for (const item of rawAvailableModels) {
			const m = asRecord(item);
			const id =
				typeof m?.modelId === "string" && m.modelId.trim()
					? m.modelId.trim()
					: typeof m?.id === "string" && m.id.trim()
						? m.id.trim()
						: "";
			if (!id || seen.has(id)) continue;
			seen.add(id);
			models.push({
				id,
				name: typeof m?.name === "string" && m.name.trim() ? m.name.trim() : id,
				...(typeof m?.description === "string" && m.description.trim()
					? { description: m.description.trim() }
					: {}),
				...(id === currentModelId ? { isDefault: true } : {}),
				...(thinkingLevels.length > 0 ? { thinkingLevels: [...thinkingLevels] } : {}),
				...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
				contextWindow,
				input: [...input],
			});
		}
	}

	if (models.length > 0 && !models.some((m) => m.isDefault)) {
		models[0] = { ...models[0], isDefault: true };
		if (!currentModelId) currentModelId = models[0].id;
	}

	return {
		models,
		...(currentModelId ? { currentModelId } : {}),
		...(modelConfigId ? { modelConfigId } : {}),
		...(thoughtConfigId ? { thoughtConfigId } : {}),
		...(defaultThinkingLevel ? { currentThinkingLevel: defaultThinkingLevel } : {}),
		...(thinkingLevels.length > 0 ? { thinkingLevels } : {}),
		...(Object.keys(thoughtValueMap).length > 0 ? { thoughtValueMap } : {}),
		...(modeConfigId ? { modeConfigId } : {}),
		...(modes.length > 0 ? { modes } : {}),
		...(currentModeId ? { currentModeId } : {}),
		...(extraConfigOptions.length > 0 ? { configOptions: extraConfigOptions } : {}),
	};
}

export function parseAcpAuthMethods(initPayload: unknown): AcpAuthMethod[] {
	const rec = asRecord(initPayload);
	const rawList = Array.isArray(rec?.authMethods) ? rec.authMethods : [];
	const out: AcpAuthMethod[] = [];
	const seen = new Set<string>();
	for (const entry of rawList) {
		const m = asRecord(entry);
		const id = typeof m?.id === "string" ? m.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const meta = asRecord(m?._meta);
		const terminalAuth = asRecord(meta?.["terminal-auth"]);
		const rawEnv = asRecord(m?.env);
		const terminalEnv = asRecord(terminalAuth?.env);
		const env: Record<string, string> = {};
		if (terminalEnv) {
			for (const [k, v] of Object.entries(terminalEnv)) {
				if (k.trim() && typeof v === "string") env[k.trim()] = v;
			}
		}
		if (rawEnv) {
			for (const [k, v] of Object.entries(rawEnv)) {
				if (k.trim() && typeof v === "string") env[k.trim()] = v;
			}
		}
		const terminalCommand =
			typeof terminalAuth?.command === "string" && terminalAuth.command.trim()
				? terminalAuth.command.trim()
				: undefined;
		const terminalArgs = Array.isArray(terminalAuth?.args)
			? terminalAuth.args.filter((item): item is string => typeof item === "string")
			: undefined;
		const rawArgs = Array.isArray(m?.args)
			? m.args.filter((item): item is string => typeof item === "string")
			: undefined;
		const resolvedType =
			typeof m?.type === "string" && m.type.trim() ? m.type.trim() : terminalCommand ? "terminal" : undefined;
		const resolvedArgs = rawArgs && rawArgs.length > 0 ? rawArgs : terminalArgs;
		out.push({
			id,
			name:
				typeof m?.name === "string" && m.name.trim()
					? m.name.trim()
					: typeof terminalAuth?.label === "string" && terminalAuth.label.trim()
						? terminalAuth.label.trim()
						: id,
			...(typeof m?.description === "string" && m.description.trim() ? { description: m.description.trim() } : {}),
			...(resolvedType ? { type: resolvedType } : {}),
			...(terminalCommand ? { command: terminalCommand } : {}),
			...(resolvedArgs && resolvedArgs.length > 0 ? { args: resolvedArgs } : {}),
			...(Object.keys(env).length > 0 ? { env } : {}),
		});
	}
	return out;
}

export function parseAcpPromptUsage(rawUsage: unknown): Partial<Usage> | undefined {
	const rec = asRecord(rawUsage);
	if (!rec) return undefined;
	const num = (value: unknown): number | undefined =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
	const inputTokens = num(rec.inputTokens ?? rec.input_tokens);
	const outputTokens = num(rec.outputTokens ?? rec.output_tokens);
	const thoughtTokens = num(rec.thoughtTokens ?? rec.thought_tokens) ?? 0;
	const cacheRead = num(rec.cachedReadTokens ?? rec.cached_read_tokens) ?? 0;
	const cacheWrite = num(rec.cachedWriteTokens ?? rec.cached_write_tokens) ?? 0;
	const totalTokens = num(rec.totalTokens ?? rec.total_tokens);
	if (
		inputTokens === undefined &&
		outputTokens === undefined &&
		thoughtTokens === 0 &&
		cacheRead === 0 &&
		cacheWrite === 0 &&
		totalTokens === undefined
	) {
		return undefined;
	}
	const output = (outputTokens ?? 0) + thoughtTokens;
	const input =
		inputTokens ??
		(output === 0 && cacheRead === 0 && cacheWrite === 0 && totalTokens !== undefined ? totalTokens : 0);
	const total = totalTokens ?? input + output + cacheRead + cacheWrite;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: total,
	};
}

export async function loadAcpMcpServers(
	agentDir: string | undefined,
	cwd: string,
	caps: { http: boolean; sse: boolean },
): Promise<unknown[]> {
	const paths = [
		...(agentDir ? [join(agentDir, "mcp.json")] : []),
		join(cwd, ".pi", "mcp.json"),
		join(cwd, ".hasilan-code", "mcp.json"),
	];
	const merged = new Map<string, Record<string, unknown>>();
	for (const filePath of paths) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
		} catch {
			continue;
		}
		const servers = asRecord(asRecord(parsed)?.mcpServers);
		if (!servers) continue;
		for (const [name, rawConfig] of Object.entries(servers)) {
			const trimmedName = name.trim();
			const cfg = asRecord(rawConfig);
			if (!trimmedName || !cfg) continue;
			const existing = merged.get(trimmedName);
			merged.set(trimmedName, existing ? { ...existing, ...cfg } : { ...cfg });
		}
	}

	const result: unknown[] = [];
	for (const [name, cfg] of merged) {
		if (cfg.enabled === false) continue;
		if (typeof cfg.command === "string" && cfg.command.trim()) {
			const args = Array.isArray(cfg.args)
				? cfg.args.filter((item): item is string => typeof item === "string")
				: [];
			const envRec = asRecord(cfg.env);
			const env = envRec
				? Object.entries(envRec)
						.filter(
							(entry): entry is [string, string] => Boolean(entry[0].trim()) && typeof entry[1] === "string",
						)
						.map(([k, v]) => ({ name: k, value: v }))
				: [];
			result.push({
				name,
				command: cfg.command.trim(),
				args,
				env,
			});
			continue;
		}
		if (typeof cfg.url === "string" && cfg.url.trim()) {
			const rawType = typeof cfg.type === "string" ? cfg.type.trim().toLowerCase() : "http";
			const transportType = rawType === "sse" ? "sse" : "http";
			if (transportType === "sse" && !caps.sse) continue;
			if (transportType === "http" && !caps.http) continue;
			const headersRec = asRecord(cfg.headers);
			const headers = headersRec
				? Object.entries(headersRec)
						.filter(
							(entry): entry is [string, string] => Boolean(entry[0].trim()) && typeof entry[1] === "string",
						)
						.map(([k, v]) => ({ name: k, value: v }))
				: [];
			result.push({
				type: transportType,
				name,
				url: cfg.url.trim(),
				headers,
			});
		}
	}
	return result;
}

export async function loadHostMcpHttpEndpoints(
	agentDir: string | undefined,
	cwd: string,
): Promise<Array<{ name: string; url: string; headers?: Record<string, string> }>> {
	const paths = [
		...(agentDir ? [join(agentDir, "mcp.json")] : []),
		join(cwd, ".pi", "mcp.json"),
		join(cwd, ".hasilan-code", "mcp.json"),
	];
	const merged = new Map<string, Record<string, unknown>>();
	for (const filePath of paths) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
		} catch {
			continue;
		}
		const servers = asRecord(asRecord(parsed)?.mcpServers);
		if (!servers) continue;
		for (const [name, rawConfig] of Object.entries(servers)) {
			const trimmedName = name.trim();
			const cfg = asRecord(rawConfig);
			if (!trimmedName || !cfg) continue;
			const existing = merged.get(trimmedName);
			merged.set(trimmedName, existing ? { ...existing, ...cfg } : { ...cfg });
		}
	}

	const endpoints: Array<{ name: string; url: string; headers?: Record<string, string> }> = [];
	for (const [name, cfg] of merged) {
		if (cfg.enabled === false) continue;
		if (typeof cfg.url !== "string" || !cfg.url.trim()) continue;
		const headersRec = asRecord(cfg.headers);
		const headers: Record<string, string> = {};
		if (headersRec) {
			for (const [k, v] of Object.entries(headersRec)) {
				if (k.trim() && typeof v === "string") headers[k.trim()] = v;
			}
		}
		endpoints.push({
			name,
			url: cfg.url.trim(),
			...(Object.keys(headers).length > 0 ? { headers } : {}),
		});
	}
	return endpoints;
}

export function parseAcpAvailableCommands(update: unknown): ExternalSlashCommand[] {
	const rec = asRecord(update);
	const rawList = Array.isArray(rec?.availableCommands) ? rec.availableCommands : [];
	const commands: ExternalSlashCommand[] = [];
	const seen = new Set<string>();
	for (const entry of rawList) {
		const cmd = asRecord(entry);
		const rawName = typeof cmd?.name === "string" ? cmd.name.trim().replace(/^\/+/, "") : "";
		if (!rawName || seen.has(rawName)) continue;
		seen.add(rawName);
		const inputRec = asRecord(cmd?.input);
		const inputHint = typeof inputRec?.hint === "string" && inputRec.hint.trim() ? inputRec.hint.trim() : undefined;
		commands.push({
			name: rawName,
			description: typeof cmd?.description === "string" ? cmd.description.trim() : "",
			...(inputHint ? { inputHint } : {}),
			source: "acp",
		});
	}
	return commands;
}

export interface ParsedElicitationField {
	question: ExternalApprovalQuestion;
	prop: Record<string, unknown>;
}

/**
 * Converts an MCP / ACP / Codex JSON Schema `requestedSchema` object into
 * ExternalApprovalQuestion entries for the shared approval/input card UI.
 */
export function parseElicitationSchema(requestedSchema: unknown): {
	fields: ParsedElicitationField[];
	required: Set<string>;
} {
	const schema = asRecord(requestedSchema);
	const properties = asRecord(schema?.properties);
	const required = new Set(
		Array.isArray(schema?.required) ? schema.required.filter((item): item is string => typeof item === "string") : [],
	);
	if (!properties) return { fields: [], required };

	const fields: ParsedElicitationField[] = [];
	for (const [key, rawProp] of Object.entries(properties)) {
		const prop = asRecord(rawProp);
		if (!prop) continue;
		const title = typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : key;
		const description =
			typeof prop.description === "string" && prop.description.trim() ? prop.description.trim() : undefined;
		const type = typeof prop.type === "string" ? prop.type : "string";
		const options: Array<{ label: string; description?: string }> = [];

		if (type === "boolean") {
			options.push({ label: "true" }, { label: "false" });
		} else if (Array.isArray(prop.enum)) {
			for (const item of prop.enum) {
				if (
					item !== null &&
					item !== undefined &&
					(typeof item === "string" || typeof item === "number" || typeof item === "boolean")
				) {
					options.push({ label: String(item) });
				}
			}
		} else if (Array.isArray(prop.oneOf)) {
			for (const item of prop.oneOf) {
				const opt = asRecord(item);
				const val = opt?.const ?? opt?.title;
				if (val === undefined || val === null) continue;
				options.push({
					label: String(val),
					...(typeof opt?.title === "string" && opt.title.trim() && opt.title.trim() !== String(val)
						? { description: opt.title.trim() }
						: {}),
				});
			}
		} else if (type === "array") {
			const items = asRecord(prop.items);
			if (Array.isArray(items?.enum)) {
				for (const item of items.enum) {
					if (typeof item === "string" || typeof item === "number") {
						options.push({ label: String(item) });
					}
				}
			}
		}

		const defaultValue =
			typeof prop.default === "string" || typeof prop.default === "number" || typeof prop.default === "boolean"
				? String(prop.default)
				: Array.isArray(prop.default)
					? prop.default.filter((item): item is string => typeof item === "string").join(", ")
					: undefined;

		fields.push({
			prop,
			question: {
				id: key,
				header: title,
				question: description ?? title,
				required: required.has(key),
				...(defaultValue !== undefined ? { defaultValue } : {}),
				...(prop.format === "password" || /secret|password|token|api[_-]?key/i.test(key) ? { isSecret: true } : {}),
				...(options.length > 0 ? { options } : { isOther: true }),
			},
		});
	}
	return { fields, required };
}

/**
 * Coerces UI form answers back into typed JSON values according to the elicitation schema.
 */
export function buildElicitationResponseContent(
	fields: readonly ParsedElicitationField[],
	required: ReadonlySet<string>,
	answers: Record<string, string[]>,
): Record<string, string | number | boolean | string[]> {
	const content: Record<string, string | number | boolean | string[]> = {};
	for (const { question, prop } of fields) {
		const key = question.id;
		const rawValues = answers[key] ?? [];
		const first = rawValues[0];
		if (first === undefined || (first === "" && !required.has(key))) {
			if (
				typeof prop.default === "string" ||
				typeof prop.default === "number" ||
				typeof prop.default === "boolean"
			) {
				content[key] = prop.default;
			} else if (Array.isArray(prop.default)) {
				content[key] = prop.default.filter((item): item is string => typeof item === "string");
			}
			continue;
		}
		const type = typeof prop.type === "string" ? prop.type : "string";
		if (type === "boolean") {
			const normalized = first.trim().toLowerCase();
			content[key] = normalized === "true" || normalized === "1" || normalized === "yes";
		} else if (type === "integer") {
			const trimmed = first.trim();
			if (/^[+-]?\d+$/.test(trimmed)) {
				const parsed = Number(trimmed);
				if (Number.isSafeInteger(parsed)) content[key] = parsed;
			}
		} else if (type === "number") {
			const trimmed = first.trim();
			if (trimmed.length > 0) {
				const parsed = Number(trimmed);
				if (Number.isFinite(parsed)) content[key] = parsed;
			}
		} else if (type === "array") {
			content[key] =
				rawValues.length > 1
					? rawValues
					: first
							.split(",")
							.map((part) => part.trim())
							.filter(Boolean);
		} else {
			content[key] = first;
		}
	}
	return content;
}
