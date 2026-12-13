// Full-stack ESM sample plugin for hCode (apiVersion 2).
// Demonstrates: API route, configStore handler, beforeToolCall hook, Pi tool, and client module.
export const apiVersion = 2;
export const hotReloadable = true;
export const meta = {
	label: "Sample Fullstack",
	description: "API ルート・設定ストア・ツールフック・クライアント拡張をまとめたフルスタックサンプル。",
	category: "tools",
};

export function activate(ctx) {
	let toolCallCount = 0;

	ctx.registerConfigHandler({
		validate(patch) {
			if (patch.greeting !== undefined && typeof patch.greeting !== "string") {
				throw new Error("greeting must be a string");
			}
			return {
				...(patch.greeting !== undefined ? { greeting: patch.greeting.slice(0, 120) } : {}),
			};
		},
		transformGet(stored) {
			return {
				greeting: typeof stored.greeting === "string" ? stored.greeting : "Hello from sample-fullstack",
				toolCallCount,
			};
		},
	});

	ctx.registerHooks({
		beforeToolCall() {
			toolCallCount += 1;
		},
	});

	ctx.registerClientModule("client.mjs");

	ctx.registerApi(async (request, response, url) => {
		if (url.pathname === "/api/plugins/sample-fullstack/status" && request.method === "GET") {
			const stored = (await ctx.config.get()) ?? {};
			const greeting = typeof stored.greeting === "string" ? stored.greeting : "Hello from sample-fullstack";
			response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
			response.end(JSON.stringify({ ok: true, greeting, toolCallCount }));
			return true;
		}
		return false;
	});

	ctx.registerTools((session) => [
		{
			name: "sample_fullstack_ping",
			label: "Sample Fullstack Ping",
			description: "Returns the current greeting and observed tool call count.",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			async execute() {
				const stored = (await ctx.config.get()) ?? {};
				const greeting = typeof stored.greeting === "string" ? stored.greeting : "Hello from sample-fullstack";
				return {
					content: [
						{
							type: "text",
							text: `${greeting} (workspace=${session.workspaceId}, toolCalls=${toolCallCount})`,
						},
					],
					details: { workspaceId: session.workspaceId, toolCallCount, greeting },
				};
			},
		},
	]);
}
