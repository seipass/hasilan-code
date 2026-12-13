import { createRequire } from "node:module";
import type { spawn } from "node-pty";
import { terminalCreateSchema } from "../../shared/contracts.ts";
import { terminalSupportFailure } from "../cli.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { TerminalManager } from "../terminal-manager.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const TERMINAL_META = {
	label: "統合ターミナル",
	description: "右パネル内にインタラクティブなシェル端末を開きます。",
	category: "workspace",
} as const;

export function terminalPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: TERMINAL_META,
		hotReloadable: true,
		activate(ctx) {
			let native: { spawn: typeof spawn } | undefined;
			const failure = terminalSupportFailure(() => {
				const addon = createRequire(import.meta.url)("node-pty") as Partial<{ spawn: typeof spawn }>;
				if (typeof addon.spawn !== "function") throw new Error("node-pty does not export spawn");
				native = { spawn: addon.spawn };
			}, process.platform);
			if (!native) throw failure ?? new Error("Terminal support is unavailable");
			const getWorkspaceRoot = (id: string) => ctx.requireService(CORE_SERVICES.files).getWorkspaceRoot(id);
			const terminals = new TerminalManager({ getWorkspaceRoot, spawn: native.spawn });
			ctx.scope.onDispose(() => terminals.shutdown());
			ctx.registerActivityReporter("terminals", () => terminals.runningCount());
			ctx.registerApi(async (request, response, url, parts) => {
				if (url.pathname === "/api/terminals" && request.method === "GET") {
					const id = url.searchParams.get("workspaceId");
					if (!id) throw new HttpError(400, "workspaceId is required");
					getWorkspaceRoot(id);
					sendJson(response, 200, terminals.list(id));
				} else if (url.pathname === "/api/terminals" && request.method === "POST") {
					sendJson(response, 201, await terminals.create(await readJson(request, terminalCreateSchema)));
				} else if (parts[1] === "terminals" && parts[2] && request.method === "DELETE") {
					await terminals.close(parts[2]);
					sendJson(response, 200, { closed: true });
				} else return false;
				return true;
			});
			ctx.registerWebSocket((url) => {
				const match = /^\/api\/terminals\/([^/]+)\/events$/.exec(url.pathname);
				if (!match) return undefined;
				return (socket) => {
					void terminals
						.attach(decodeURIComponent(match[1]), socket)
						.catch(() => socket.close(1008, "Terminal unavailable"));
				};
			});
		},
	});
}
