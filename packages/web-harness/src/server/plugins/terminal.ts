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

export interface TerminalPluginOptions {
	loadPty?: () => Partial<{ spawn: typeof spawn }>;
	platform?: NodeJS.Platform;
	warn?: (message: string) => void;
}

export function terminalPlugin(options?: TerminalPluginOptions): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: TERMINAL_META,
		hotReloadable: true,
		activate(ctx) {
			const loadPty =
				options?.loadPty ?? (() => createRequire(import.meta.url)("node-pty") as Partial<{ spawn: typeof spawn }>);
			const platform = options?.platform ?? process.platform;
			const warn = options?.warn ?? ((message: string) => console.warn(message));
			let native: { spawn: typeof spawn } | undefined;
			const failure = terminalSupportFailure(() => {
				const addon = loadPty();
				if (typeof addon.spawn !== "function") throw new Error("node-pty does not export spawn");
				native = { spawn: addon.spawn };
			}, platform);
			const getWorkspaceRoot = (id: string) => ctx.requireService(CORE_SERVICES.files).getWorkspaceRoot(id);
			if (!native) {
				const reason = failure?.message ?? "Terminal support is unavailable";
				warn(
					`[terminal] node-pty is unavailable; starting without integrated terminal. ${reason.split("\n")[1] ?? ""}`.trim(),
				);
				ctx.registerApi(async (request, response, url, parts) => {
					if (url.pathname === "/api/terminals" && request.method === "GET") {
						const id = url.searchParams.get("workspaceId");
						if (!id) throw new HttpError(400, "workspaceId is required");
						getWorkspaceRoot(id);
						sendJson(response, 200, []);
					} else if (url.pathname === "/api/terminals" && request.method === "POST") {
						throw new HttpError(503, reason);
					} else if (parts[1] === "terminals" && parts[2] && request.method === "DELETE") {
						sendJson(response, 200, { closed: true });
					} else return false;
					return true;
				});
				return;
			}
			const terminals = new TerminalManager({ getWorkspaceRoot, spawn: native.spawn });
			ctx.provideService(CORE_SERVICES.terminals, terminals);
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
