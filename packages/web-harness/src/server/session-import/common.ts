import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type {
	ImportedTranscript,
	SessionImportMessage,
	SessionImportSource,
	SessionImportWorkspaceMatch,
} from "../../shared/session-import.ts";

export type JsonRecord = Record<string, unknown>;
/** Parser-local associations disappear once the completed transcript is released. */
export const messageOrigins = new WeakMap<
	SessionImportMessage,
	{ entry: JsonRecord; content?: unknown; related?: JsonRecord[] }
>();
export function record(value: unknown): JsonRecord {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}
export function string(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}
function normalizeFsPath(path: string): string {
	return process.platform === "win32"
		? path
				.replace(/^\\\\\?\\UNC\\/i, "\\\\")
				.replace(/^\\\\\?\\/, "")
				.toLowerCase()
		: path;
}
/** Classifies whether a session's cwd matches, differs from, or no longer exists relative to a workspace. */
export async function workspaceMatch(
	cwd: string | undefined,
	workspacePath: string,
	resolvedWorkspace?: string,
): Promise<SessionImportWorkspaceMatch> {
	if (!cwd || !isAbsolute(cwd)) return "missing";
	let resolvedCwd: string;
	try {
		resolvedCwd = await realpath(cwd);
	} catch {
		return "missing";
	}
	let resolvedTarget: string;
	try {
		resolvedTarget = resolvedWorkspace ?? (await realpath(workspacePath));
	} catch {
		return "mismatch";
	}
	return normalizeFsPath(resolvedCwd) === normalizeFsPath(resolvedTarget) ? "exact" : "mismatch";
}
/** realpath is expensive per candidate; discovery reuses one resolved workspace path. */
export async function sameWorkspace(
	cwd: string | undefined,
	workspacePath: string,
	resolvedWorkspace?: string,
): Promise<boolean> {
	return (await workspaceMatch(cwd, workspacePath, resolvedWorkspace)) === "exact";
}
export function timestamp(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
		const ms =
			value < 1e11
				? value * 1000
				: value < 1e14
					? value
					: value < 1e17
						? Math.floor(value / 1000)
						: value < 1e20
							? Math.floor(value / 1_000_000)
							: Number.NaN;
		return Number.isFinite(ms) && ms <= 8_640_000_000_000_000 ? ms : undefined;
	}
	if (typeof value !== "string") return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) && Math.abs(parsed) <= 8_640_000_000_000_000 ? parsed : undefined;
}
/** Codex writes harness setup in user-role records separately from the user's request. */
export function codexUserText(text: string): string | undefined {
	let request = text.trim();
	if (request.startsWith("# AGENTS.md instructions for ")) {
		const end = request.indexOf("</INSTRUCTIONS>");
		if (end >= 0) request = request.slice(end + "</INSTRUCTIONS>".length).trim();
	}
	for (;;) {
		const setup =
			/^<(environment_context|recommended_plugins|turn_aborted|subagent_notification|in-app-browser-context)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/.exec(
				request,
			);
		if (!setup) break;
		request = request.slice(setup[0].length).trim();
	}
	return string(request.replace(/^## My request:\s*/, ""));
}
export function jsonLines(text: string, warnings: string[], partial = false): JsonRecord[] {
	const source = text.replace(/^\uFEFF/, "");
	const result: JsonRecord[] = [];
	let start = 0;
	let index = 0;
	for (;;) {
		const end = source.indexOf("\n", start);
		let line = source.slice(start, end < 0 ? undefined : end);
		if (end >= 0 && line.endsWith("\r")) line = line.slice(0, -1);
		if (line.trim()) {
			try {
				const value = record(JSON.parse(line));
				if (!Object.keys(value).length) throw new Error("Expected a record");
				result.push(value);
			} catch {
				if (end < 0 && (partial || !text.endsWith("\n"))) {
					if (!partial)
						warnings.push(
							"書き込み途中の最終行を除外しました。元のハーネスで保存を終えてから再読み込みできます。",
						);
					break;
				}
				throw new Error(`履歴の ${index + 1} 行目が不正な JSON です。`);
			}
		}
		if (end < 0) break;
		start = end + 1;
		index++;
	}
	return result;
}

/** Plain-text preview and portable fallback; structured blocks are retained separately. */
export function contentText(value: unknown, warnings: string[]): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) {
		const item = record(value);
		return typeof item.text === "string" ? item.text : "";
	}
	return value
		.map((raw): string => {
			const part = record(raw);
			if (["text", "input_text", "output_text"].includes(String(part.type))) return string(part.text) ?? "";
			if (["thinking", "reasoning"].includes(String(part.type)))
				return string(part.thinking) ?? string(part.text) ?? string(part.reasoning) ?? "";
			if (["tool_use", "toolCall", "tool-call", "function_call"].includes(String(part.type)))
				return `[ツール呼び出し: ${string(part.name) ?? "tool"}]\n${typeof part.arguments === "string" ? part.arguments : JSON.stringify(part.input ?? part.arguments ?? {})}`;
			if (["tool_result", "toolResult", "function_call_output"].includes(String(part.type)))
				return `[ツール結果: ${string(part.tool_use_id) ?? string(part.toolCallId) ?? string(part.call_id) ?? "tool"}]\n${contentText(part.content ?? part.output, warnings)}`;
			if (
				[
					"image",
					"image_url",
					"input_image",
					"input_file",
					"file",
					"document",
					"audio",
					"input_audio",
					"video",
					"resource",
					"resource_link",
				].includes(String(part.type))
			) {
				return `[添付: ${string(part.filename) ?? string(part.name) ?? String(part.type)}]`;
			}
			if (string(part.type)) {
				warnings.push(`内容形式 ${String(part.type)} は原記録に保持します。`);
				return `[元の内容: ${String(part.type)}]`;
			}
			return "";
		})
		.filter(Boolean)
		.join("\n");
}
export function addMessage(
	messages: SessionImportMessage[],
	role: SessionImportMessage["role"],
	text: string,
	time?: unknown,
	entry?: JsonRecord,
	content?: unknown,
): void {
	if (text.trim()) {
		const message = { role, text, ...(timestamp(time) === undefined ? {} : { timestamp: timestamp(time) }) };
		messages.push(message);
		if (entry) messageOrigins.set(message, { entry, content });
	}
}
export function transcript(
	source: SessionImportSource,
	id: string,
	cwd: unknown,
	title: unknown,
	messages: SessionImportMessage[],
	warnings: string[],
): ImportedTranscript {
	return {
		source,
		sourceSessionId: id,
		title: (string(title) ?? messages.find((message) => message.role === "user")?.text ?? id)
			.replace(/\s+/g, " ")
			.slice(0, 200),
		...(string(cwd) ? { cwd: string(cwd) } : {}),
		messages,
		warnings: [...new Set(warnings)],
	};
}

/** The latest physical entry is the current leaf in append-only Pi/Claude logs. */
export function activeBranch(entries: JsonRecord[], idKey: string, parentKey: string): JsonRecord[] {
	const nodes = entries.filter((entry) => string(entry[idKey]));
	if (!nodes.length) return entries;
	const byId = new Map(nodes.map((entry) => [entry[idKey], entry]));
	const branch: JsonRecord[] = [];
	const seen = new Set<unknown>();
	let node: JsonRecord | undefined = nodes.at(-1);
	while (node) {
		const id = node[idKey];
		if (seen.has(id)) throw new Error("履歴の親子関係が循環しています。");
		seen.add(id);
		branch.push(node);
		const parent = node[parentKey];
		if (parent == null) break;
		node = byId.get(parent);
		if (!node) throw new Error("履歴の親メッセージが見つかりません。完全なセッションファイルを指定してください。");
	}
	return branch.reverse();
}
