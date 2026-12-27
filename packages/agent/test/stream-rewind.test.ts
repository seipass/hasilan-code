import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getModel,
	type Message,
	type UserMessage,
} from "@hasilan-code/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { Agent, type AgentEvent, MAX_STREAM_REWINDS_PER_TURN, type StreamFn } from "../src/index.ts";

function makeAssistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function makeDeltaStream(chunks: string[], signal?: AbortSignal) {
	const stream = createAssistantMessageEventStream();
	const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
	void (async () => {
		await tick();
		let acc = "";
		stream.push({ type: "start", partial: makeAssistant("") });
		for (const chunk of chunks) {
			await tick();
			if (signal?.aborted) {
				stream.push({
					type: "error",
					reason: "aborted",
					error: makeAssistant(acc, "aborted"),
				});
				return;
			}
			acc += chunk;
			stream.push({
				type: "text_delta",
				contentIndex: 0,
				delta: chunk,
				partial: makeAssistant(acc),
			});
		}
		await tick();
		if (signal?.aborted) {
			stream.push({
				type: "error",
				reason: "aborted",
				error: makeAssistant(acc, "aborted"),
			});
			return;
		}
		const done = makeAssistant(acc, "stop");
		stream.push({ type: "done", reason: "stop", message: done });
	})();
	return stream;
}

describe("stream rewind primitive", () => {
	it("returns false when no run is active", () => {
		const agent = new Agent({
			initialState: { model: getModel("openai", "gpt-4o-mini") },
			streamFn: () => makeDeltaStream(["ok"]),
		});
		expect(agent.requestStreamRewind({ reason: "idle" })).toBe(false);
	});

	it("discards partial output, injects reminder, and retries in the same turn", async () => {
		const calls: Message[][] = [];
		const streamFn: StreamFn = (_model, context, options) => {
			calls.push(context.messages);
			if (calls.length === 1) {
				return makeDeltaStream(["bad ", "output ", "ignored"], options?.signal);
			}
			return makeDeltaStream(["clean ", "response"], options?.signal);
		};

		const events: AgentEvent[] = [];
		const agent = new Agent({
			initialState: { model: getModel("openai", "gpt-4o-mini") },
			streamFn,
		});

		let rewoundOnce = false;
		const reminder: UserMessage = {
			role: "user",
			content: "Reminder: avoid bad output.",
			timestamp: Date.now(),
		};

		agent.subscribe((event, signal) => {
			events.push(event);
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta" && !rewoundOnce) {
				if (event.assistantMessageEvent.delta.includes("bad")) {
					rewoundOnce = agent.requestStreamRewind({
						reason: "rule:no-bad-output",
						injectMessages: [reminder],
					});
					expect(rewoundOnce).toBe(true);
					// External signal MUST remain non-aborted during rewind.
					expect(signal.aborted).toBe(false);
				}
			}
		});

		await agent.prompt("Write something");

		expect(calls.length).toBe(2);
		expect(calls[1].some((m) => m.role === "user" && m.content === "Reminder: avoid bad output.")).toBe(true);

		const rewoundEvents = events.filter((e) => e.type === "stream_rewound");
		expect(rewoundEvents).toEqual([{ type: "stream_rewound", reason: "rule:no-bad-output", attempt: 1 }]);
		expect(events.filter((e) => e.type === "agent_end")).toHaveLength(1);
		expect(events.filter((e) => e.type === "turn_start")).toHaveLength(1);

		const assistantMessages = agent.state.messages.filter((m) => m.role === "assistant");
		expect(assistantMessages).toHaveLength(1);
		expect(assistantMessages[0].stopReason).toBe("stop");
		expect(assistantMessages[0].content).toEqual([{ type: "text", text: "clean response" }]);
		expect(agent.state.streamingMessage).toBeUndefined();
		expect(agent.state.errorMessage).toBeUndefined();
	});

	it("enforces the max-3-rewinds-per-turn circuit breaker", async () => {
		let callCount = 0;
		const streamFn: StreamFn = (_model, _context, options) => {
			callCount++;
			return makeDeltaStream([`violate-${callCount}`], options?.signal);
		};

		const agent = new Agent({
			initialState: { model: getModel("openai", "gpt-4o-mini") },
			streamFn,
		});

		const results: boolean[] = [];
		const events: AgentEvent[] = [];

		agent.subscribe((event) => {
			events.push(event);
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				results.push(agent.requestStreamRewind({ reason: `violation-${callCount}` }));
			}
		});

		await agent.prompt("Trigger violations repeatedly");

		expect(MAX_STREAM_REWINDS_PER_TURN).toBe(3);
		expect(results).toEqual([true, true, true, false]);
		expect(callCount).toBe(4);
		expect(events.filter((e) => e.type === "stream_rewound")).toHaveLength(3);

		const assistantMessages = agent.state.messages.filter((m) => m.role === "assistant");
		expect(assistantMessages).toHaveLength(1);
		expect(assistantMessages[0].stopReason).toBe("stop");
		expect(assistantMessages[0].content).toEqual([{ type: "text", text: "violate-4" }]);
	});

	it("does not rewind when external abort signal is triggered", async () => {
		const streamFn: StreamFn = (_model, _context, options) => {
			return makeDeltaStream(["first", "second"], options?.signal);
		};

		const agent = new Agent({
			initialState: { model: getModel("openai", "gpt-4o-mini") },
			streamFn,
		});

		let rewindResult: boolean | undefined;
		const events: AgentEvent[] = [];

		agent.subscribe((event) => {
			events.push(event);
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				agent.abort();
				rewindResult = agent.requestStreamRewind({ reason: "should-not-rewind" });
			}
		});

		await agent.prompt("Abort me");

		expect(rewindResult).toBe(false);
		expect(events.filter((e) => e.type === "stream_rewound")).toHaveLength(0);
		const assistantMessages = agent.state.messages.filter((m) => m.role === "assistant");
		expect(assistantMessages).toHaveLength(1);
		expect(assistantMessages[0].stopReason).toBe("aborted");
	});
});
