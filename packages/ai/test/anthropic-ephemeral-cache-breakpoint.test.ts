import { describe, expect, it } from "vitest";
import { stream } from "../src/api/anthropic-messages.ts";
import type { AssistantMessage, Message, Model, ToolResultMessage, UserMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"anthropic-messages"> = {
	id: "claude-test",
	name: "Test Claude",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 100,
};

function sse(): Response {
	const events = [
		{
			type: "message_start",
			message: { id: "msg_1", model: model.id, usage: { input_tokens: 10, output_tokens: 0 } },
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

async function capturePayload(messages: Message[]): Promise<{
	messages: Array<{ role: string; content: unknown }>;
	system?: Array<{ type: string; text: string; cache_control?: unknown }>;
}> {
	let captured: { messages: Array<{ role: string; content: unknown }>; system?: unknown } | undefined;
	const fetch = async (_input: unknown, init?: { body?: unknown }) => {
		captured = JSON.parse(String(init?.body)) as typeof captured;
		return sse();
	};
	const context = normalizeContext({ systemPrompt: "system prompt", messages });
	await stream(model, context, { apiKey: "test-key", fetch, maxRetries: 0 }).result();
	if (!captured) throw new Error("no payload captured");
	return captured as never;
}

const assistantToolCall: AssistantMessage = {
	role: "assistant",
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-test",
	content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }],
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: 2,
};

const toolResult: ToolResultMessage = {
	role: "toolResult",
	toolCallId: "call_1",
	toolName: "bash",
	content: [{ type: "text", text: "TOOL_OUTPUT" }],
	isError: false,
	timestamp: 3,
};

const history: Message[] = [{ role: "user", content: "hi", timestamp: 1 }, assistantToolCall, toolResult];

type Block = { type: string; text?: string; cache_control?: unknown };

function blocksOf(payload: { messages: Array<{ content: unknown }> }): Block[] {
	return payload.messages.flatMap((message): Block[] => {
		if (typeof message.content === "string") return [{ type: "text", text: message.content }];
		return (message.content as Block[]) ?? [];
	});
}

describe("Anthropic cache breakpoints and ephemeral messages", () => {
	it("keeps the cache breakpoint off a trailing runtime meter", async () => {
		const meter: UserMessage = { role: "user", content: "RUNTIME_METER", timestamp: 4, ephemeral: true };
		const payload = await capturePayload([...history, meter]);
		const blocks = blocksOf(payload);
		const meterBlock = blocks.find((block) => block.text === "RUNTIME_METER");
		expect(meterBlock).toBeDefined();
		expect(meterBlock?.cache_control).toBeUndefined();
		// The breakpoint stays on the last durable block so the next request's prefix still matches it.
		const toolBlock = blocks.find((block) => block.type === "tool_result");
		expect(toolBlock?.cache_control).toEqual({ type: "ephemeral" });
	});

	it("still caches a trailing message that is not marked ephemeral", async () => {
		const userText: UserMessage = { role: "user", content: "RUNTIME_METER", timestamp: 4 };
		const payload = await capturePayload([...history, userText]);
		const meterBlock = blocksOf(payload).find((block) => block.text === "RUNTIME_METER");
		expect(meterBlock?.cache_control).toEqual({ type: "ephemeral" });
	});
});
