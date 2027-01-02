import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { AgentMessage } from "@hasilan-code/pi-agent-core";
import type { AssistantMessage, ImageContent, TextContent, ToolCall, ToolResultMessage } from "@hasilan-code/pi-ai";

export const FREEHAND_METER_CUSTOM_TYPE = "freehand-runtime-meter";
export const FREEHAND_VIEW_CUSTOM_TYPE = "freehand-viewed-images";
export const RUNTIME_CONTEXT_CUSTOM_TYPE = "harness-runtime-context";

const TRANSCRIPT_VERSION = 1;
const TRANSCRIPT_NOTE =
	"Editable conversation context for the next LLM turn. Edit, prune, summarize, or drop entries directly, or use `fh context ...`. Run `fh context reset` to restore the original session history. Orphaned toolCall/toolResult pairs are repaired automatically.";

export interface EditableToolCall {
	id: string;
	name: string;
	command?: string;
}

export interface EditableTranscriptEntry {
	index: number;
	role: "user" | "assistant" | "toolResult";
	content: string;
	toolCalls?: EditableToolCall[];
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	pruned?: boolean;
}

export interface EditableTranscriptFile {
	version: 1;
	sessionId: string;
	note: string;
	entries: EditableTranscriptEntry[];
}

export interface TranscriptFeedback {
	applied?: boolean;
	charsDelta?: number;
	entriesBefore?: number;
	entriesAfter?: number;
	error?: string;
	/** Human-readable notes describing toolCall/toolResult pairs that had to be repaired. */
	repairs?: string[];
	/** First edited entry whose content changed, or null when the edit only touched the tail (prefix cache intact). */
	invalidatedFrom?: number | null;
	/** Rough number of tokens the next request has to re-prefill because of `invalidatedFrom`. */
	rePrefillTokens?: number;
}

export interface PrepareTranscriptResult {
	messages: AgentMessage[];
	entryCount: number;
	feedback?: TranscriptFeedback;
}

export interface TranscriptInfo {
	path: string;
	entryCount: number;
	/** Inclusive index range the model can pass to `fh context drop`, or null when the file is empty. */
	indexRange: [number, number] | null;
	totalChars: number;
	edited: boolean;
	/** Largest entries by character count so the model can pick what to compact without reading the file. */
	heaviestEntries: TranscriptEntrySummary[];
	lastError?: string;
}

export interface TranscriptEntrySummary {
	index: number;
	role: EditableTranscriptEntry["role"];
	chars: number;
	preview: string;
}

export interface PruneResult {
	prunedCount: number;
	bytesSaved: number;
}

export interface DropResult {
	removedCount: number;
	remainingCount: number;
}

export interface ResetResult {
	entryCount: number;
	totalChars: number;
}

interface SessionTranscriptState {
	readonly sessionId: string;
	readonly safeId: string;
	readonly dir: string;
	readonly path: string;
	lastWrittenHash?: string;
	rawBaseline: AgentMessage[];
	rawBaselineCount: number;
	baselineSystem: AgentMessage[];
	baselineEditable: EditableTranscriptEntry[];
	baselineOriginals: (AgentMessage | undefined)[];
	effectiveBaseline?: AgentMessage[];
	edited: boolean;
	lastError?: string;
}

function isErrnoCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function isWithin(base: string, target: string): boolean {
	const rel = relative(base, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Derive a safe, collision-resistant directory name strictly free of path separators or traversal. */
export function safeFreehandSessionId(sessionId: string): string {
	const trimmed = sessionId.trim();
	if (!trimmed) throw new Error("Freehand session ID must not be empty");
	if (/^[A-Za-z0-9_-]{1,100}$/.test(trimmed)) return trimmed;
	const slug = trimmed
		.replace(/[^A-Za-z0-9_-]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 48);
	const digest = sha256(trimmed).slice(0, 16);
	return `${slug || "session"}_${digest}`;
}

function isEphemeralMessage(message: AgentMessage): boolean {
	return (
		message.role === "custom" &&
		(message.customType === FREEHAND_METER_CUSTOM_TYPE ||
			message.customType === RUNTIME_CONTEXT_CUSTOM_TYPE ||
			message.customType === FREEHAND_VIEW_CUSTOM_TYPE)
	);
}

function extractTextFromContent(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const part of content) {
		if (part.type === "text" && typeof part.text === "string") {
			parts.push(part.text);
		}
	}
	return parts.join("\n");
}

function extractEditableToolCalls(message: AssistantMessage): EditableToolCall[] {
	const calls: EditableToolCall[] = [];
	for (const part of message.content) {
		if (part.type !== "toolCall") continue;
		const cmd =
			part.arguments && typeof part.arguments === "object" && typeof part.arguments.command === "string"
				? part.arguments.command
				: undefined;
		calls.push({
			id: part.id,
			name: part.name,
			...(cmd !== undefined ? { command: cmd } : {}),
		});
	}
	return calls;
}

function messageToEditable(message: AgentMessage, index: number): EditableTranscriptEntry | undefined {
	switch (message.role) {
		case "system":
			return undefined;
		case "user":
			return {
				index,
				role: "user",
				content: extractTextFromContent(message.content),
			};
		case "assistant": {
			const toolCalls = extractEditableToolCalls(message);
			return {
				index,
				role: "assistant",
				content: extractTextFromContent(message.content),
				...(toolCalls.length > 0 ? { toolCalls } : {}),
			};
		}
		case "toolResult":
			return {
				index,
				role: "toolResult",
				content: extractTextFromContent(message.content),
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				isError: message.isError,
			};
		case "custom":
			return {
				index,
				role: "user",
				content: extractTextFromContent(message.content),
			};
		default:
			return {
				index,
				role: "user",
				content: "",
			};
	}
}

function serializeMessages(messages: readonly AgentMessage[]): {
	systemMessages: AgentMessage[];
	entries: EditableTranscriptEntry[];
	originals: AgentMessage[];
} {
	const systemMessages: AgentMessage[] = [];
	const entries: EditableTranscriptEntry[] = [];
	const originals: AgentMessage[] = [];
	for (const message of messages) {
		if (isEphemeralMessage(message)) continue;
		if (message.role === "system") {
			systemMessages.push(message);
			continue;
		}
		const entry = messageToEditable(message, entries.length);
		if (!entry) continue;
		entries.push(entry);
		originals.push(message);
	}
	return { systemMessages, entries, originals };
}

function entryChars(entry: EditableTranscriptEntry): number {
	let total = entry.content.length;
	if (entry.toolCalls) {
		for (const tc of entry.toolCalls) total += tc.name.length + (tc.command?.length ?? 0);
	}
	return total;
}

function summarizeEntries(entries: readonly EditableTranscriptEntry[], limit = 5): TranscriptEntrySummary[] {
	return entries
		.map((entry) => ({
			index: entry.index,
			role: entry.role,
			chars: entryChars(entry),
			preview: entry.content.replace(/\s+/g, " ").trim().slice(0, 60),
		}))
		.sort((a, b) => b.chars - a.chars || a.index - b.index)
		.slice(0, limit);
}

/** Index of the first entry whose content differs, or null when only the tail changed (prefix cache intact). */
function firstPrefixDivergence(
	before: readonly EditableTranscriptEntry[],
	after: readonly EditableTranscriptEntry[],
): number | null {
	const shared = Math.min(before.length, after.length);
	for (let i = 0; i < shared; i++) {
		if (!entryContentEqual(before[i]!, after[i]!)) return i;
	}
	return null;
}

function countEntryChars(entries: readonly EditableTranscriptEntry[]): number {
	let total = 0;
	for (const entry of entries) {
		total += entry.content.length;
		if (entry.toolCalls) {
			for (const tc of entry.toolCalls) {
				total += tc.name.length + (tc.command?.length ?? 0);
			}
		}
	}
	return total;
}

function toolCallsEqual(
	a: readonly EditableToolCall[] | undefined,
	b: readonly EditableToolCall[] | undefined,
): boolean {
	if (a === b) return true;
	const left = a ?? [];
	const right = b ?? [];
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		const l = left[i]!;
		const r = right[i]!;
		if (l.id !== r.id || l.name !== r.name || l.command !== r.command) return false;
	}
	return true;
}

function entryContentEqual(a: EditableTranscriptEntry, b: EditableTranscriptEntry): boolean {
	return (
		a.role === b.role &&
		a.content === b.content &&
		toolCallsEqual(a.toolCalls, b.toolCalls) &&
		a.toolCallId === b.toolCallId &&
		a.toolName === b.toolName &&
		a.isError === b.isError &&
		Boolean(a.pruned) === Boolean(b.pruned)
	);
}

function parseTranscriptFile(raw: string): EditableTranscriptFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch (error) {
		throw new Error(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Transcript root must be a JSON object");
	}
	const record = parsed as Record<string, unknown>;
	if (record.version !== TRANSCRIPT_VERSION) {
		throw new Error(`Unsupported transcript version: expected ${TRANSCRIPT_VERSION}`);
	}
	if (typeof record.sessionId !== "string") {
		throw new Error("Transcript sessionId must be a string");
	}
	if (!Array.isArray(record.entries)) {
		throw new Error("Transcript entries must be an array");
	}
	const entries: EditableTranscriptEntry[] = [];
	for (let i = 0; i < record.entries.length; i++) {
		const item = record.entries[i];
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			throw new Error(`entries[${i}] must be an object`);
		}
		const rec = item as Record<string, unknown>;
		const role = rec.role;
		if (role !== "user" && role !== "assistant" && role !== "toolResult") {
			throw new Error(`entries[${i}].role must be "user", "assistant", or "toolResult"`);
		}
		if (typeof rec.content !== "string") {
			throw new Error(`entries[${i}].content must be a string`);
		}
		const index = typeof rec.index === "number" && Number.isInteger(rec.index) && rec.index >= 0 ? rec.index : i;
		let toolCalls: EditableToolCall[] | undefined;
		if (rec.toolCalls !== undefined) {
			if (!Array.isArray(rec.toolCalls)) {
				throw new Error(`entries[${i}].toolCalls must be an array`);
			}
			toolCalls = [];
			for (let j = 0; j < rec.toolCalls.length; j++) {
				const rawCall = rec.toolCalls[j];
				if (!rawCall || typeof rawCall !== "object" || Array.isArray(rawCall)) {
					throw new Error(`entries[${i}].toolCalls[${j}] must be an object`);
				}
				const callRec = rawCall as Record<string, unknown>;
				if (typeof callRec.id !== "string" || !callRec.id) {
					throw new Error(`entries[${i}].toolCalls[${j}].id must be a non-empty string`);
				}
				if (typeof callRec.name !== "string" || !callRec.name) {
					throw new Error(`entries[${i}].toolCalls[${j}].name must be a non-empty string`);
				}
				if (callRec.command !== undefined && typeof callRec.command !== "string") {
					throw new Error(`entries[${i}].toolCalls[${j}].command must be a string`);
				}
				toolCalls.push({
					id: callRec.id,
					name: callRec.name,
					...(callRec.command !== undefined ? { command: callRec.command } : {}),
				});
			}
		}
		if (rec.toolCallId !== undefined && typeof rec.toolCallId !== "string") {
			throw new Error(`entries[${i}].toolCallId must be a string`);
		}
		if (rec.toolName !== undefined && typeof rec.toolName !== "string") {
			throw new Error(`entries[${i}].toolName must be a string`);
		}
		if (rec.isError !== undefined && typeof rec.isError !== "boolean") {
			throw new Error(`entries[${i}].isError must be a boolean`);
		}
		if (rec.pruned !== undefined && typeof rec.pruned !== "boolean") {
			throw new Error(`entries[${i}].pruned must be a boolean`);
		}
		entries.push({
			index,
			role,
			content: rec.content,
			...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
			...(rec.toolCallId !== undefined ? { toolCallId: rec.toolCallId } : {}),
			...(rec.toolName !== undefined ? { toolName: rec.toolName } : {}),
			...(rec.isError !== undefined ? { isError: rec.isError } : {}),
			...(rec.pruned !== undefined ? { pruned: rec.pruned } : {}),
		});
	}
	return {
		version: TRANSCRIPT_VERSION,
		sessionId: record.sessionId,
		note: typeof record.note === "string" ? record.note : TRANSCRIPT_NOTE,
		entries,
	};
}

function makeSyntheticAssistant(content: string, template: AssistantMessage | undefined): AssistantMessage {
	const textBlock: TextContent = { type: "text", text: content };
	return {
		role: "assistant",
		content: content ? [textBlock] : [],
		api: template?.api ?? "openai-responses",
		provider: template?.provider ?? "freehand",
		model: template?.model ?? "freehand",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function updateAssistantFromEditable(
	original: AssistantMessage,
	entry: EditableTranscriptEntry,
	textChanged: boolean,
	callsChanged: boolean,
): AssistantMessage {
	const keptCallIds = new Set((entry.toolCalls ?? []).map((call) => call.id));
	const updatedContent: (TextContent | { type: "thinking"; thinking: string } | ToolCall)[] = [];
	let replacedText = false;
	for (const part of original.content) {
		if (part.type === "text") {
			if (!textChanged) {
				updatedContent.push(part);
			} else if (!replacedText) {
				if (entry.content) updatedContent.push({ type: "text", text: entry.content });
				replacedText = true;
			}
			continue;
		}
		if (part.type === "thinking") {
			updatedContent.push(part);
			continue;
		}
		if (part.type === "toolCall") {
			if (!callsChanged) {
				updatedContent.push(part);
			} else if (keptCallIds.has(part.id)) {
				const editedCall = entry.toolCalls?.find((call) => call.id === part.id);
				if (editedCall?.command !== undefined && part.arguments.command !== editedCall.command) {
					updatedContent.push({
						...part,
						arguments: { ...part.arguments, command: editedCall.command },
					});
				} else {
					updatedContent.push(part);
				}
			}
		}
	}
	if (textChanged && !replacedText && entry.content) {
		updatedContent.unshift({ type: "text", text: entry.content });
	}
	return {
		...original,
		content: updatedContent as AssistantMessage["content"],
	};
}

function updateToolResultFromEditable(original: ToolResultMessage, entry: EditableTranscriptEntry): ToolResultMessage {
	const images: ImageContent[] = original.content.filter((part): part is ImageContent => part.type === "image");
	const nextContent: (TextContent | ImageContent)[] = entry.pruned
		? [{ type: "text", text: entry.content }]
		: [{ type: "text", text: entry.content }, ...images];
	return {
		...original,
		content: nextContent,
		...(entry.toolName !== undefined ? { toolName: entry.toolName } : {}),
		...(entry.isError !== undefined ? { isError: entry.isError } : {}),
	};
}

function applyEditedEntries(
	entries: readonly EditableTranscriptEntry[],
	baselineEditable: readonly EditableTranscriptEntry[],
	baselineOriginals: readonly (AgentMessage | undefined)[],
): AgentMessage[] {
	const byIndex = new Map<number, { entry: EditableTranscriptEntry; original: AgentMessage | undefined }>();
	const byToolCallResultId = new Map<string, { entry: EditableTranscriptEntry; original: AgentMessage | undefined }>();
	const byAssistantCallId = new Map<string, { entry: EditableTranscriptEntry; original: AgentMessage | undefined }>();
	for (let i = 0; i < baselineEditable.length; i++) {
		const entry = baselineEditable[i]!;
		const record = { entry, original: baselineOriginals[i] };
		byIndex.set(entry.index, record);
		if (entry.role === "toolResult" && entry.toolCallId) {
			byToolCallResultId.set(entry.toolCallId, record);
		}
		if (entry.role === "assistant" && entry.toolCalls) {
			for (const call of entry.toolCalls) {
				byAssistantCallId.set(call.id, record);
			}
		}
	}
	let assistantTemplate: AssistantMessage | undefined;
	for (const original of baselineOriginals) {
		if (original?.role === "assistant") {
			assistantTemplate = original;
			break;
		}
	}
	const usedIndices = new Set<number>();
	const mapped: AgentMessage[] = [];
	for (const entry of entries) {
		const candidate = !usedIndices.has(entry.index) ? byIndex.get(entry.index) : undefined;
		let matched =
			candidate &&
			candidate.entry.role === entry.role &&
			(entry.role !== "toolResult" || candidate.entry.toolCallId === entry.toolCallId)
				? candidate
				: undefined;
		if (!matched && entry.role === "toolResult" && entry.toolCallId) {
			const fallback = byToolCallResultId.get(entry.toolCallId);
			if (fallback && !usedIndices.has(fallback.entry.index)) matched = fallback;
		}
		if (!matched && entry.role === "assistant" && entry.toolCalls?.length) {
			for (const call of entry.toolCalls) {
				const fallback = byAssistantCallId.get(call.id);
				if (fallback && !usedIndices.has(fallback.entry.index)) {
					matched = fallback;
					break;
				}
			}
		}
		if (matched?.original) {
			usedIndices.add(matched.entry.index);
			if (entryContentEqual(entry, matched.entry)) {
				mapped.push(matched.original);
				continue;
			}
			const original = matched.original;
			switch (original.role) {
				case "user":
					mapped.push({
						...original,
						content: entry.content,
					});
					break;
				case "custom":
					mapped.push({
						...original,
						content: entry.content,
					});
					break;
				case "assistant": {
					const textChanged = entry.content !== matched.entry.content;
					const callsChanged = !toolCallsEqual(entry.toolCalls, matched.entry.toolCalls);
					mapped.push(updateAssistantFromEditable(original, entry, textChanged, callsChanged));
					break;
				}
				case "toolResult":
					mapped.push(updateToolResultFromEditable(original, entry));
					break;
				case "system":
					mapped.push(original);
					break;
			}
			continue;
		}
		// Newly inserted summary/note entry.
		if (entry.role === "assistant") {
			if (entry.content.trim()) {
				mapped.push(makeSyntheticAssistant(entry.content, assistantTemplate));
			}
		} else if (entry.role === "toolResult") {
			// Unmatched inserted toolResult cannot be paired with a real toolCall; turn it into a user note.
			if (entry.content.trim()) {
				mapped.push({
					role: "user",
					content: `[Tool result (${entry.toolName ?? "tool"}): ${entry.content}]`,
					timestamp: Date.now(),
				});
			}
		} else {
			mapped.push({
				role: "user",
				content: entry.content,
				timestamp: Date.now(),
			});
		}
	}
	return mapped;
}

function orphanToolResultToUser(message: ToolResultMessage): AgentMessage | undefined {
	const text = extractTextFromContent(message.content).trim();
	if (!text) return undefined;
	return {
		role: "user",
		content: `[Tool result (${message.toolName || "tool"}): ${text}]`,
		timestamp: message.timestamp,
	};
}

/**
 * Guarantees every assistant `toolCall` is immediately followed by a matching `toolResult`
 * and no orphaned `toolResult` remains, preventing provider 400 errors after transcript edits.
 */
export interface ToolPairRepairResult {
	messages: AgentMessage[];
	/** One note per repaired structure, e.g. `dropped orphan toolResult for unknown call`. */
	repairs: string[];
}

export function repairToolPairs(messages: readonly AgentMessage[]): AgentMessage[] {
	return repairToolPairsWithReport(messages).messages;
}

export function repairToolPairsWithReport(messages: readonly AgentMessage[]): ToolPairRepairResult {
	const repairs: string[] = [];
	const repaired: AgentMessage[] = [];
	let i = 0;
	while (i < messages.length) {
		const current = messages[i]!;
		if (current.role === "toolResult") {
			const note = orphanToolResultToUser(current);
			if (note) repaired.push(note);
			repairs.push(`orphaned toolResult (${current.toolName || "unknown"}) converted to a user note`);
			i++;
			continue;
		}
		if (current.role === "assistant") {
			const toolCalls = current.content.filter((part): part is ToolCall => part.type === "toolCall");
			if (toolCalls.length === 0) {
				if (current.content.length > 0) {
					repaired.push(current);
				}
				i++;
				continue;
			}
			// Collect contiguous toolResult run immediately following this assistant turn.
			const runStart = i + 1;
			let runEnd = runStart;
			while (runEnd < messages.length && messages[runEnd]!.role === "toolResult") {
				runEnd++;
			}
			const toolCallIds = new Set(toolCalls.map((call) => call.id));
			const matchedResults = new Map<string, ToolResultMessage>();
			const orphanResults: ToolResultMessage[] = [];
			for (let j = runStart; j < runEnd; j++) {
				const tr = messages[j] as ToolResultMessage;
				if (toolCallIds.has(tr.toolCallId) && !matchedResults.has(tr.toolCallId)) {
					matchedResults.set(tr.toolCallId, tr);
				} else {
					orphanResults.push(tr);
				}
			}
			const seenCallIds = new Set<string>();
			let droppedDuplicate = 0;
			let droppedUnmatched = 0;
			const keptContent = current.content.filter((part) => {
				if (part.type !== "toolCall") return true;
				if (seenCallIds.has(part.id)) {
					droppedDuplicate++;
					return false;
				}
				if (!matchedResults.has(part.id)) {
					droppedUnmatched++;
					return false;
				}
				seenCallIds.add(part.id);
				return true;
			});
			if (droppedDuplicate > 0) repairs.push(`${droppedDuplicate} duplicate toolCall id(s) removed`);
			if (droppedUnmatched > 0) repairs.push(`${droppedUnmatched} toolCall(s) without a toolResult removed`);
			const stripped = keptContent.length !== current.content.length;
			const finalAssistant = stripped ? { ...current, content: keptContent } : current;
			if (finalAssistant.content.length > 0) {
				repaired.push(finalAssistant);
				for (const part of finalAssistant.content) {
					if (part.type !== "toolCall") continue;
					const result = matchedResults.get(part.id);
					if (result) repaired.push(result);
				}
			}
			for (const orphan of orphanResults) {
				const note = orphanToolResultToUser(orphan);
				if (note) repaired.push(note);
			}
			if (orphanResults.length > 0) {
				repairs.push(`${orphanResults.length} unmatched toolResult(s) converted to user notes`);
			}
			i = runEnd;
			continue;
		}
		repaired.push(current);
		i++;
	}
	return { messages: repaired, repairs };
}

async function assertNoSymlinkComponent(targetPath: string, label: string): Promise<boolean> {
	try {
		const info = await lstat(targetPath);
		if (info.isSymbolicLink()) {
			throw new Error(`Freehand ${label} must not be a symlink: ${targetPath}`);
		}
		return true;
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) return false;
		throw error;
	}
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
	const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
	try {
		await rename(tmpPath, filePath);
	} catch (error) {
		await rm(tmpPath, { force: true }).catch(() => undefined);
		throw error;
	}
}

async function appendEditLog(dir: string, line: string): Promise<void> {
	try {
		await appendFile(join(dir, "edits.log"), `${new Date().toISOString()} ${line}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
	} catch {
		// The audit log is diagnostic only; never fail a request because it could not be written.
	}
}

export class FreehandTranscriptManager {
	private readonly agentDir: string;
	private readonly baseDir: string;
	private readonly sessionsDir: string;
	private readonly sessions = new Map<string, SessionTranscriptState>();

	constructor(agentDir: string) {
		this.agentDir = resolve(agentDir);
		this.baseDir = join(this.agentDir, "freehand");
		this.sessionsDir = join(this.baseDir, "sessions");
	}

	getTranscriptPath(sessionId: string): string {
		return this.getOrCreateState(sessionId).path;
	}

	private getOrCreateState(sessionId: string): SessionTranscriptState {
		const existing = this.sessions.get(sessionId);
		if (existing) return existing;
		const safeId = safeFreehandSessionId(sessionId);
		const dir = join(this.sessionsDir, safeId);
		const path = join(dir, "transcript.json");
		const state: SessionTranscriptState = {
			sessionId,
			safeId,
			dir,
			path,
			rawBaseline: [],
			rawBaselineCount: 0,
			baselineSystem: [],
			baselineEditable: [],
			baselineOriginals: [],
			edited: false,
		};
		this.sessions.set(sessionId, state);
		return state;
	}

	private async ensureSafeSessionDir(state: SessionTranscriptState): Promise<void> {
		await assertNoSymlinkComponent(this.baseDir, "directory");
		await assertNoSymlinkComponent(this.sessionsDir, "sessions directory");
		await assertNoSymlinkComponent(state.dir, "session directory");
		await mkdir(state.dir, { recursive: true, mode: 0o700 });
		const canonicalAgent = await realpath(this.agentDir);
		const canonicalDir = await realpath(state.dir);
		if (!isWithin(canonicalAgent, canonicalDir)) {
			throw new Error("Freehand session directory escaped agentDir");
		}
		await assertNoSymlinkComponent(state.path, "transcript file");
	}

	private formatFile(sessionId: string, entries: readonly EditableTranscriptEntry[], preserveIndices = false): string {
		const formattedEntries: EditableTranscriptEntry[] = preserveIndices
			? [...entries]
			: entries.map((entry, idx) => ({
					...entry,
					index: idx,
				}));
		const payload: EditableTranscriptFile = {
			version: TRANSCRIPT_VERSION,
			sessionId,
			note: TRANSCRIPT_NOTE,
			entries: formattedEntries,
		};
		return `${JSON.stringify(payload, null, 2)}\n`;
	}

	private async writeSnapshot(
		state: SessionTranscriptState,
		messages: readonly AgentMessage[],
	): Promise<{ entryCount: number; serialized: string }> {
		await this.ensureSafeSessionDir(state);
		const { systemMessages, entries, originals } = serializeMessages(messages);
		const serialized = this.formatFile(state.sessionId, entries);
		await atomicWriteFile(state.path, serialized);
		state.lastWrittenHash = sha256(serialized);
		state.baselineSystem = systemMessages;
		state.baselineEditable = entries;
		state.baselineOriginals = originals;
		return { entryCount: entries.length, serialized };
	}

	async prepareRequest(sessionId: string, rawMessages: readonly AgentMessage[]): Promise<PrepareTranscriptResult> {
		const state = this.getOrCreateState(sessionId);
		const filteredRaw = rawMessages.filter((message) => !isEphemeralMessage(message));
		await this.ensureSafeSessionDir(state);

		let feedback: TranscriptFeedback | undefined;
		let preserveBrokenFile = false;

		// Detect session rewind/branching (fewer raw messages than previous baseline).
		const rewound = filteredRaw.length < state.rawBaselineCount;
		if (rewound) {
			state.effectiveBaseline = undefined;
			state.edited = false;
			state.lastError = undefined;
			state.rawBaselineCount = 0;
		}

		// Fresh process (e.g. after a harness restart): rebuild the baseline from the raw messages so that
		// edits already sitting in transcript.json are still applied instead of being overwritten.
		if (
			state.lastWrittenHash === undefined &&
			state.effectiveBaseline === undefined &&
			state.rawBaselineCount === 0
		) {
			const fresh = serializeMessages(filteredRaw);
			state.baselineSystem = fresh.systemMessages;
			state.baselineEditable = fresh.entries;
			state.baselineOriginals = fresh.originals;
			state.rawBaselineCount = filteredRaw.length;
			state.lastWrittenHash = sha256(this.formatFile(state.sessionId, fresh.entries));
		}

		const newRaw = filteredRaw.slice(state.rawBaselineCount);
		let effectiveMessages: AgentMessage[];

		let diskContent: string | undefined;
		if (await assertNoSymlinkComponent(state.path, "transcript file")) {
			diskContent = await readFile(state.path, "utf8");
		}
		const diskHash = diskContent !== undefined ? sha256(diskContent) : undefined;
		const modifiedOnDisk =
			!rewound &&
			diskContent !== undefined &&
			state.lastWrittenHash !== undefined &&
			diskHash !== state.lastWrittenHash;

		if (modifiedOnDisk && diskContent !== undefined) {
			try {
				const parsed = parseTranscriptFile(diskContent);
				const entriesBefore = state.baselineEditable.length;
				const charsBefore = countEntryChars(state.baselineEditable);
				const mapped = applyEditedEntries(parsed.entries, state.baselineEditable, state.baselineOriginals);
				const combined = [...state.baselineSystem, ...mapped, ...newRaw];
				const repair = repairToolPairsWithReport(combined);
				effectiveMessages = repair.messages;
				const afterSerialized = serializeMessages(effectiveMessages);
				const entriesAfter = afterSerialized.entries.length;
				const charsAfter = countEntryChars(afterSerialized.entries);
				const invalidatedFrom = firstPrefixDivergence(state.baselineEditable, afterSerialized.entries);
				const rePrefillTokens =
					invalidatedFrom === null
						? 0
						: Math.ceil(countEntryChars(afterSerialized.entries.slice(invalidatedFrom)) / 4);
				state.effectiveBaseline = effectiveMessages;
				state.edited = true;
				state.lastError = undefined;
				feedback = {
					applied: true,
					charsDelta: charsAfter - charsBefore,
					entriesBefore,
					entriesAfter,
					invalidatedFrom,
					rePrefillTokens,
					...(repair.repairs.length > 0 ? { repairs: repair.repairs } : {}),
				};
				void appendEditLog(
					state.dir,
					`edit applied: ${entriesBefore} -> ${entriesAfter} entries, ${charsAfter - charsBefore} chars, ${
						invalidatedFrom === null
							? "prefix cache intact"
							: `prefix cache invalidated from entry ${invalidatedFrom} (~${rePrefillTokens} tokens)`
					}${repair.repairs.length > 0 ? `, repairs: ${repair.repairs.join("; ")}` : ""}`,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				state.lastError = message;
				preserveBrokenFile = true;
				feedback = { error: message };
				const fallbackBase = state.effectiveBaseline ?? state.rawBaseline;
				const fallbackRepair = repairToolPairsWithReport(
					fallbackBase.length > 0 ? [...fallbackBase, ...newRaw] : [...filteredRaw],
				);
				effectiveMessages = fallbackRepair.messages;
				if (fallbackRepair.repairs.length > 0) feedback = { ...feedback, repairs: fallbackRepair.repairs };
				void appendEditLog(state.dir, `edit rejected: ${message}`);
			}
		} else if (state.effectiveBaseline !== undefined) {
			effectiveMessages = repairToolPairs([...state.effectiveBaseline, ...newRaw]);
			state.effectiveBaseline = effectiveMessages;
			state.lastError = undefined;
		} else {
			effectiveMessages = [...filteredRaw];
			state.lastError = undefined;
		}

		state.rawBaseline = [...filteredRaw];
		state.rawBaselineCount = filteredRaw.length;

		if (!preserveBrokenFile) {
			const { entryCount } = await this.writeSnapshot(state, effectiveMessages);
			return { messages: effectiveMessages, entryCount, ...(feedback ? { feedback } : {}) };
		}
		const fallbackCount = serializeMessages(effectiveMessages).entries.length;
		return { messages: effectiveMessages, entryCount: fallbackCount, ...(feedback ? { feedback } : {}) };
	}

	private async assertSafeSessionDirReadOnly(state: SessionTranscriptState): Promise<boolean> {
		const hasBase = await assertNoSymlinkComponent(this.baseDir, "directory");
		if (!hasBase) return false;
		const hasSessions = await assertNoSymlinkComponent(this.sessionsDir, "sessions directory");
		if (!hasSessions) return false;
		const hasDir = await assertNoSymlinkComponent(state.dir, "session directory");
		if (!hasDir) return false;
		const canonicalAgent = await realpath(this.agentDir);
		const canonicalDir = await realpath(state.dir);
		if (!isWithin(canonicalAgent, canonicalDir)) {
			throw new Error("Freehand session directory escaped agentDir");
		}
		const hasFile = await assertNoSymlinkComponent(state.path, "transcript file");
		if (!hasFile) return false;
		const canonicalFile = await realpath(state.path);
		if (!isWithin(canonicalAgent, canonicalFile)) {
			throw new Error("Freehand transcript file escaped agentDir");
		}
		return true;
	}

	async getInfo(sessionId: string): Promise<TranscriptInfo> {
		const state = this.getOrCreateState(sessionId);
		const fileExists = await this.assertSafeSessionDirReadOnly(state);
		if (!fileExists) {
			return {
				path: state.path,
				entryCount: 0,
				indexRange: null,
				totalChars: 0,
				edited: state.edited,
				heaviestEntries: [],
				...(state.lastError ? { lastError: state.lastError } : {}),
			};
		}
		const content = await readFile(state.path, "utf8");
		const hash = sha256(content);
		const diskEdited = state.lastWrittenHash !== undefined && hash !== state.lastWrittenHash;
		try {
			const parsed = parseTranscriptFile(content);
			return {
				path: state.path,
				entryCount: parsed.entries.length,
				indexRange: parsed.entries.length > 0 ? [0, parsed.entries.length - 1] : null,
				totalChars: countEntryChars(parsed.entries),
				edited: state.edited || diskEdited,
				heaviestEntries: summarizeEntries(parsed.entries),
				...(state.lastError ? { lastError: state.lastError } : {}),
			};
		} catch (error) {
			return {
				path: state.path,
				entryCount: state.baselineEditable.length,
				indexRange: state.baselineEditable.length > 0 ? [0, state.baselineEditable.length - 1] : null,
				totalChars: countEntryChars(state.baselineEditable),
				edited: true,
				heaviestEntries: summarizeEntries(state.baselineEditable),
				lastError: error instanceof Error ? error.message : String(error),
			};
		}
	}

	async prune(sessionId: string, keepLast: number): Promise<PruneResult> {
		if (!Number.isInteger(keepLast) || keepLast < 0) {
			throw new Error("keepLast must be a non-negative integer");
		}
		const state = this.getOrCreateState(sessionId);
		await this.ensureSafeSessionDir(state);
		if (!(await assertNoSymlinkComponent(state.path, "transcript file"))) {
			throw new Error("Transcript file does not exist yet");
		}
		const raw = await readFile(state.path, "utf8");
		const parsed = parseTranscriptFile(raw);
		const cutoff = Math.max(0, parsed.entries.length - keepLast);
		let prunedCount = 0;
		let bytesSaved = 0;
		const updated = parsed.entries.map((entry, idx) => {
			if (idx >= cutoff || entry.role !== "toolResult" || entry.pruned) return entry;
			const stub = `[pruned: ${entry.content.length} chars]`;
			if (entry.content.length <= stub.length) return entry;
			bytesSaved += Buffer.byteLength(entry.content, "utf8") - Buffer.byteLength(stub, "utf8");
			prunedCount++;
			return {
				...entry,
				content: stub,
				pruned: true,
			};
		});
		if (prunedCount > 0) {
			// Intentionally do NOT update lastWrittenHash so the next prepareRequest applies and reports it.
			await atomicWriteFile(state.path, this.formatFile(state.sessionId, updated));
		}
		return { prunedCount, bytesSaved };
	}

	async drop(sessionId: string, from: number, to: number, summary?: string): Promise<DropResult> {
		if (!Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < from) {
			throw new Error("Invalid range: require integers 0 <= from <= to");
		}
		const state = this.getOrCreateState(sessionId);
		await this.ensureSafeSessionDir(state);
		if (!(await assertNoSymlinkComponent(state.path, "transcript file"))) {
			throw new Error("Transcript file does not exist yet");
		}
		const raw = await readFile(state.path, "utf8");
		const parsed = parseTranscriptFile(raw);
		if (from >= parsed.entries.length) {
			const valid = parsed.entries.length > 0 ? `0..${parsed.entries.length - 1}` : "none (transcript is empty)";
			throw new Error(
				`Range ${from}..${to} is out of bounds: transcript has ${parsed.entries.length} entries (valid: ${valid})`,
			);
		}
		const clampedTo = Math.min(to, parsed.entries.length - 1);
		const before = parsed.entries.slice(0, from);
		const after = parsed.entries.slice(clampedTo + 1);
		const removedCount = clampedTo - from + 1;
		const nextIndex = parsed.entries.reduce((max, entry) => Math.max(max, entry.index), -1) + 1;
		const summaryEntry: EditableTranscriptEntry[] = summary?.trim()
			? [{ index: nextIndex, role: "user", content: summary.trim() }]
			: [];
		const updated = [...before, ...summaryEntry, ...after];
		// Preserve surviving original indices so prepareRequest matches rich objects cleanly before renumbering.
		// Intentionally do NOT update lastWrittenHash so the next prepareRequest applies and reports it.
		await atomicWriteFile(state.path, this.formatFile(state.sessionId, updated, true));
		return { removedCount, remainingCount: updated.length };
	}

	async reset(sessionId: string): Promise<ResetResult> {
		const state = this.getOrCreateState(sessionId);
		state.effectiveBaseline = undefined;
		state.edited = false;
		state.lastError = undefined;
		await this.ensureSafeSessionDir(state);
		if (state.rawBaseline.length > 0) {
			const { entryCount } = await this.writeSnapshot(state, state.rawBaseline);
			return { entryCount, totalChars: countEntryChars(state.baselineEditable) };
		}
		if (await assertNoSymlinkComponent(state.path, "transcript file")) {
			await rm(state.path, { force: true });
		}
		state.lastWrittenHash = undefined;
		state.baselineEditable = [];
		state.baselineOriginals = [];
		return { entryCount: 0, totalChars: 0 };
	}

	/** Synchronously read current transcript path existence (for tests/diagnostics). */
	readRawSync(sessionId: string): string | undefined {
		const state = this.sessions.get(sessionId);
		if (!state || !existsSync(state.path)) return undefined;
		return readFileSync(state.path, "utf8");
	}

	/** Drop in-memory state only; transcript.json and edits.log stay on disk so edits survive a restart. */
	closeSession(sessionId: string): void {
		this.sessions.delete(sessionId);
	}

	/** Remove the session's transcript directory (only when the session itself is deleted). */
	async cleanupSession(sessionId: string): Promise<void> {
		const state = this.sessions.get(sessionId);
		this.sessions.delete(sessionId);
		const safeId = state?.safeId ?? safeFreehandSessionId(sessionId);
		const dir = join(this.sessionsDir, safeId);
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}
