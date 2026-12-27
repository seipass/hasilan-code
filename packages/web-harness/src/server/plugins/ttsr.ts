import type { AssistantMessageEvent } from "@hasilan-code/pi-ai";
import type { ExtensionAPI } from "@hasilan-code/pi-coding-agent";
import { HttpError, sendJson } from "../http-host.ts";
import {
	formatTtsrInjection,
	loadTtsrRules,
	TtsrSessionTracker,
	type TtsrStreamScope,
	toTtsrRuleSummary,
} from "../ttsr-engine.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const TTSR_META = {
	label: "TTSR（ストリーム途中ルール介入）",
	description: "ストリーミング出力中に正規表現ルールへ一致した際、途中中断とルール再注入を行います。",
	category: "tools",
} as const;

export const TTSR_CUSTOM_MESSAGE_TYPE = "harness-ttsr-rule";

function extractStreamDelta(
	assistantEvent: AssistantMessageEvent,
): { scope: TtsrStreamScope; delta: string } | undefined {
	switch (assistantEvent.type) {
		case "text_delta":
			return assistantEvent.delta ? { scope: "text", delta: assistantEvent.delta } : undefined;
		case "thinking_delta":
			return assistantEvent.delta ? { scope: "thinking", delta: assistantEvent.delta } : undefined;
		case "toolcall_delta":
			return assistantEvent.delta ? { scope: "tool_args", delta: assistantEvent.delta } : undefined;
		default:
			return undefined;
	}
}

export function createTtsrExtension(options: { cwd: string; agentDir: string }) {
	return (pi: ExtensionAPI) => {
		const loaded = loadTtsrRules(options);
		const tracker = new TtsrSessionTracker({
			rules: loaded.rules,
			cwd: options.cwd,
		});

		pi.on("session_start", () => {
			const refreshed = loadTtsrRules(options);
			tracker.setRules(refreshed.rules);
		});

		pi.on("turn_start", () => {
			tracker.startTurn();
		});

		pi.on("message_update", (event, extCtx) => {
			const extracted = extractStreamDelta(event.assistantMessageEvent);
			if (!extracted) return;

			const matched = tracker.consumeDelta(extracted.scope, extracted.delta);
			const rewindRules = matched.filter((rule) => rule.interruptMode === "rewind");
			if (rewindRules.length === 0 || !extCtx.rewindStream) return;

			const reason = rewindRules.map((rule) => `ttsr:${rule.name}`).join(",");
			const content = rewindRules.map(formatTtsrInjection).join("\n\n");
			const rewound = extCtx.rewindStream({
				reason,
				injectMessage: {
					customType: TTSR_CUSTOM_MESSAGE_TYPE,
					content,
					display: true,
				},
			});
			if (rewound) {
				tracker.resetBuffers();
			}
		});

		pi.on("turn_end", (event) => {
			const warnings = tracker.drainWarnings();
			if (warnings.length === 0) return;
			const content = warnings.map(formatTtsrInjection).join("\n\n");
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: TTSR_CUSTOM_MESSAGE_TYPE,
						content,
						display: true,
					},
				],
			};
		});

		pi.on("session_shutdown", () => {
			tracker.resetBuffers();
			tracker.drainWarnings();
		});
	};
}

export function ttsrPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: TTSR_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerPiExtension((session) =>
				createTtsrExtension({
					cwd: session.cwd,
					agentDir: ctx.agentDir,
				}),
			);

			ctx.registerApi(async (request, response, url, parts) => {
				if (
					request.method !== "GET" ||
					parts.length !== 3 ||
					parts[0] !== "api" ||
					parts[1] !== "ttsr" ||
					parts[2] !== "rules"
				) {
					return false;
				}
				const workspaceId = url.searchParams.get("workspaceId")?.trim();
				const files = ctx.getService(CORE_SERVICES.files);
				const registry = ctx.getService(CORE_SERVICES.registry);
				let cwd: string | undefined;
				if (workspaceId) {
					if (files) {
						cwd = files.getWorkspaceRoot(workspaceId);
					} else if (registry) {
						cwd = registry.getWorkspaceRoot(workspaceId);
					} else {
						throw new HttpError(503, "Workspace service is unavailable");
					}
				} else {
					cwd = ctx.getService(CORE_SERVICES.cwd);
				}
				if (!cwd) throw new HttpError(400, "workspaceId is required");

				const loaded = loadTtsrRules({ cwd, agentDir: ctx.agentDir });
				sendJson(response, 200, {
					cwd,
					rules: loaded.rules.map(toTtsrRuleSummary),
					diagnostics: loaded.diagnostics,
				});
				return true;
			});
		},
	});
}
