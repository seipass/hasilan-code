import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const ACP_STDERR_TAIL_MAX_CHARS = 4_096;
const PAIRING_URL_PATTERN = /https?:\/\/[^\s]*\/pair#[^\s]*/gi;
const SIGN_IN_URL_PATTERN = /https?:\/\/accounts\.google\.com[^\s]*/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._\-+=/]+/gi;
const BASIC_AUTH_PATTERN = /\bAuthorization:\s*Basic\s+\S+/gi;
const API_KEY_HEADER_PATTERN = /\bx-api-key:\s*\S+/gi;
const SECRET_TOKEN_PATTERN = /\b(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}|ghp_[A-Za-z0-9]+|xox[a-zA-Z]-[A-Za-z0-9-]+)\b/g;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Bounded tail buffer for external agent stderr output. */
export function appendAcpStderrTail(current: string, chunk: string): string {
	const next = `${current}${chunk}`;
	return next.length <= ACP_STDERR_TAIL_MAX_CHARS ? next : next.slice(-ACP_STDERR_TAIL_MAX_CHARS);
}

/** Redact home paths, sign-in/pairing URLs, and auth secrets before surfacing stderr excerpts. */
export function sanitizeAcpStderrExcerpt(
	text: string,
	homeDirectory: string = homedir(),
	environment: NodeJS.ProcessEnv = process.env,
): string {
	let result = text.replaceAll("\0", "");
	const homes = [environment.HOME, environment.USERPROFILE, homeDirectory].filter(
		(value): value is string => typeof value === "string" && value.length > 1,
	);
	for (const home of new Set(homes)) {
		result = result.split(home).join("~");
	}
	result = result
		.replace(PAIRING_URL_PATTERN, "[pairing-url]")
		.replace(SIGN_IN_URL_PATTERN, "[sign-in-url]")
		.replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
		.replace(BASIC_AUTH_PATTERN, "Authorization: Basic [redacted]")
		.replace(API_KEY_HEADER_PATTERN, "x-api-key: [redacted]")
		.replace(SECRET_TOKEN_PATTERN, "[redacted]");
	return result.trim();
}

/**
 * GitHub Copilot ACP keeps failing every prompt with these `-32603` errors until its
 * process is recycled and the session is recreated/resumed.
 */
const COPILOT_LOST_SESSION_MARKERS = [
	"session event delivery failed: session not found: ",
	"session lock unavailable during is_session_generation_current: acquisition timed out",
] as const;

export function isCopilotLostSessionError(error: unknown): boolean {
	const rec = asRecord(error);
	if (!rec || rec.code !== -32603) return false;
	const data = asRecord(rec.data);
	const msg = typeof rec.message === "string" ? rec.message : error instanceof Error ? error.message : undefined;
	const candidates = [msg, typeof data?.details === "string" ? data.details : undefined];
	return candidates.some(
		(text) => typeof text === "string" && COPILOT_LOST_SESSION_MARKERS.some((marker) => text.includes(marker)),
	);
}

/**
 * Devin ACP puts streaming message IDs in `_meta["cognition.ai/streamingMessageId"]`
 * and real tool names in `_meta["cognition.ai/inferenceToolName"]`.
 */
export function resolveAcpMessageId(update: Record<string, unknown>): string {
	if (typeof update.messageId === "string" && update.messageId.trim()) return update.messageId;
	const meta = asRecord(update._meta);
	const devinId = meta?.["cognition.ai/streamingMessageId"];
	if (typeof devinId === "string" && devinId.trim()) return devinId;
	return "main";
}

export function resolveAcpToolTitle(update: Record<string, unknown>): string | undefined {
	const rawTitle = typeof update.title === "string" ? update.title.trim() : "";
	const meta = asRecord(update._meta);
	const inferenceToolName = meta?.["cognition.ai/inferenceToolName"];
	if (typeof inferenceToolName === "string" && inferenceToolName.trim() && (!rawTitle || rawTitle === "Tool")) {
		return inferenceToolName.trim();
	}
	return rawTitle || undefined;
}

/** Devin's plan exit offers `plan_bypass` as an `allow_once` option; never auto-pick it. */
export function filterAutoAnswerablePermissionOptions<T extends { optionId: string }>(options: ReadonlyArray<T>): T[] {
	return options.filter((opt) => opt.optionId.trim() !== "plan_bypass");
}

/**
 * Kimi Code (2.5.x–2.6.x) answers a failed turn with `stopReason: "end_turn"` and no error.
 * Its main agent's `wire.jsonl` records `{ type: "turn.ended", agentId: "main", reason: "failed", error }`.
 */
const KIMI_SESSION_ID_PATTERN = /^[\w-]+$/;

export async function prepareKimiPromptOutcomeWatch(
	agentId: string,
	sessionId: string,
	configuredHome?: string,
): Promise<() => Promise<string | undefined>> {
	const noop = async () => undefined;
	if (!/kimi/i.test(agentId) || !KIMI_SESSION_ID_PATTERN.test(sessionId)) return noop;

	const sessionsDir = join(configuredHome || join(homedir(), ".kimi-code"), "sessions");
	const findWirePath = async (): Promise<string | undefined> => {
		try {
			const workspaces = await readdir(sessionsDir);
			for (const ws of workspaces) {
				const candidate = join(sessionsDir, ws, sessionId, "agents", "main", "wire.jsonl");
				try {
					await stat(candidate);
					return candidate;
				} catch {
					// try next workspace
				}
			}
		} catch {
			// sessionsDir does not exist
		}
		return undefined;
	};

	const beforePath = await findWirePath();
	let startOffset = 0;
	if (beforePath) {
		try {
			startOffset = (await stat(beforePath)).size;
		} catch {
			startOffset = 0;
		}
	}

	return async () => {
		const wirePath = beforePath ?? (await findWirePath());
		if (!wirePath) return undefined;
		let offset = startOffset;
		for (let attempt = 0; attempt < 20; attempt++) {
			try {
				const fh = await open(wirePath, "r");
				try {
					const info = await fh.stat();
					if (info.size > offset) {
						const len = Math.min(info.size - offset, 256 * 1024);
						const buf = Buffer.alloc(len);
						const { bytesRead } = await fh.read(buf, 0, len, offset);
						const slice = buf.subarray(0, bytesRead);
						const lastNl = slice.lastIndexOf(0x0a);
						if (lastNl >= 0) {
							offset += lastNl + 1;
							const lines = slice
								.subarray(0, lastNl + 1)
								.toString("utf8")
								.split("\n");
							for (const line of lines) {
								if (!line.includes('"turn.ended"')) continue;
								try {
									const parsed = asRecord(JSON.parse(line));
									if (parsed?.type === "turn.ended" && parsed.agentId === "main") {
										if (parsed.reason !== "failed") return undefined;
										const err = asRecord(parsed.error);
										return typeof err?.message === "string" && err.message.trim()
											? err.message.trim()
											: "Kimi stopped this turn because of an error.";
									}
								} catch {
									// ignore malformed line
								}
							}
						}
					}
				} finally {
					await fh.close();
				}
			} catch {
				return undefined;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		return undefined;
	};
}
