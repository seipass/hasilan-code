// Client module for sample-fullstack (loaded dynamically via /api/plugin-profile/sample-fullstack/client.js).
export default function activateClient(host) {
	return host.registerClientPlugin({
		id: "sample-fullstack",
		order: 50,
		slashCommands: [
			{
				command: "/fullstack-status",
				description: "sample-fullstack の状態を取得",
				async execute() {
					const status = await host.api("/api/plugins/sample-fullstack/status");
					return { notice: `Fullstack: ${status.greeting} (calls: ${status.toolCallCount})` };
				},
			},
		],
	});
}
