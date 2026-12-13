// Custom ExecutionRuntimePlugin sample for hCode (apiVersion 2).
// Registers a lightweight echo runtime for provider "sample-echo".
export const apiVersion = 2;
export const hotReloadable = true;
export const meta = {
	label: "Sample Echo Runtime",
	description: "ExecutionRuntimePlugin を使って独自ランタイムを差し込むサンプル。",
	category: "core",
};

export function activate(ctx) {
	ctx.onServiceAvailable("core:executionRuntimes", (runtimes) =>
		runtimes.register({
			id: "sample-echo-runtime",
			priority: 50,
			matches: (provider) => provider === "sample-echo",
			async createAdapter(context) {
				const listeners = new Set();
				const messages = [];
				const emit = (event) => {
					for (const listener of listeners) listener(event);
				};
				return {
					runtimeKind: "sample-echo",
					getMessages: () => [...messages],
					subscribe(listener) {
						listeners.add(listener);
						return () => listeners.delete(listener);
					},
					async prompt(text) {
						const now = new Date().toISOString();
						messages.push({ role: "user", content: text, timestamp: now });
						emit({ type: "turn_start" });
						const reply = {
							role: "assistant",
							content: [{ type: "text", text: `[sample-echo:${context.descriptor.sessionId}] ${text}` }],
							timestamp: new Date().toISOString(),
						};
						messages.push(reply);
						emit({ type: "message_end", message: reply });
						emit({ type: "agent_end", messages: [reply] });
					},
					async steer(text) {
						await this.prompt(text);
					},
					async followUp(text) {
						await this.prompt(text);
					},
					async abort() {},
					async setModel() {},
					async setThinkingLevel() {},
					dispose() {
						listeners.clear();
					},
				};
			},
		}),
	);
}
