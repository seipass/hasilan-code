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

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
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

	private ensureAssistantStarted(): void {
		if (this.assistantStarted) return;
		this.assistantStarted = true;
		this.emit({ type: "message_start", message: structuredClone(this.assistant) });
	}

	appendTextDelta(key: string, delta: string): void {
		if (!delta) return;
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

	appendThinkingDelta(key: string, delta: string): void {
		if (!delta) return;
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
		if (!fullText) return;
		const index = this.blockIndexByKey.get(key);
		if (index !== undefined) {
			const block = this.assistant.content[index];
			if (block && block.type === "thinking") {
				if (block.thinking.trim() === fullText.trim() || block.thinking.length >= fullText.length) return;
				const delta = fullText.slice(block.thinking.length);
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

	startTool(callId: string, toolName: string, rawArgs: unknown): void {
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
			const callBlock: ToolCall = { type: "toolCall", id: callId, name: toolName, arguments: args };
			this.assistant.content.push(callBlock);
			this.emit({
				type: "tool_execution_start",
				toolCallId: callId,
				toolName,
				args: structuredClone(args),
			});
			return;
		}
		entry.name = toolName;
		if (Object.keys(args).length > 0) entry.args = args;
		const part = this.assistant.content.find(
			(item): item is ToolCall => item.type === "toolCall" && item.id === callId,
		);
		if (part) {
			part.name = toolName;
			part.arguments = entry.args;
		}
	}

	updateTool(callId: string, toolName: string | undefined, partialResult: unknown, argsOverride?: unknown): void {
		const existing = this.toolsById.get(callId);
		if (!existing) {
			this.startTool(callId, toolName ?? "tool", argsOverride);
		}
		const entry = this.toolsById.get(callId);
		if (!entry) return;
		if (toolName) entry.name = toolName;
		if (argsOverride !== undefined) {
			const nextArgs = asJsonObject(argsOverride);
			if (Object.keys(nextArgs).length > 0) entry.args = nextArgs;
		}
		entry.result = partialResult;
		this.emit({
			type: "tool_execution_update",
			toolCallId: callId,
			toolName: entry.name,
			args: structuredClone(entry.args),
			partialResult: structuredClone(partialResult),
		});
	}

	endTool(callId: string, toolName: string | undefined, result: unknown, isError: boolean): void {
		let entry = this.toolsById.get(callId);
		if (!entry) {
			this.startTool(callId, toolName ?? "tool", {});
			entry = this.toolsById.get(callId);
		}
		if (!entry) return;
		if (toolName) entry.name = toolName;
		entry.result = result;
		entry.isError = isError;
		entry.settled = true;
		entry.durationMs = Math.max(0, Date.now() - entry.startedAtMs);
		this.emit({
			type: "tool_execution_end",
			toolCallId: callId,
			toolName: entry.name,
			result: structuredClone(result),
			isError,
			durationMs: entry.durationMs,
		});
	}

	updateUsage(usage: Partial<Usage>): void {
		this.assistant.usage = {
			...this.assistant.usage,
			...usage,
			cost: {
				...this.assistant.usage.cost,
				...(usage.cost ?? {}),
			},
		};
	}

	settle(options: { aborted: boolean; errorMessage?: string }): void {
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
			this.assistant.stopReason = "stop";
		}

		// Close out any tools that remained running when turn stopped.
		for (const tool of this.toolsById.values()) {
			if (!tool.settled) {
				this.endTool(
					tool.id,
					tool.name,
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
