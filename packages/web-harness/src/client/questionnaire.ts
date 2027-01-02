import type { ChatMessage } from "./types.ts";

export interface QuestionnaireOption {
	key: string;
	label: string;
	description?: string;
}

export interface DetectedQuestionnaire {
	messageId: string;
	prompt: string;
	options: QuestionnaireOption[];
}

/** Stable identity of a questionnaire across re-projections and reloads (messageId is not stable). */
export function questionnaireFingerprint(questionnaire: DetectedQuestionnaire): string {
	const text = [
		questionnaire.prompt,
		...questionnaire.options.map((o) => `${o.key}\u0000${o.label}\u0000${o.description ?? ""}`),
	].join("\n");
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i += 1) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	const part = (hash >>> 0).toString(16).padStart(8, "0");
	return `${part}${part.split("").reverse().join("")}`;
}

function assistantText(message: ChatMessage): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter(
			(part): part is { type: string; text: string } =>
				Boolean(part) &&
				typeof part === "object" &&
				"type" in part &&
				part.type === "text" &&
				"text" in part &&
				typeof part.text === "string",
		)
		.map((part) => part.text)
		.join("\n");
}

const QUESTION_CUE = /[?？]|どれ|どちら|選んで|お選び|いかが|選択|方針|案|option|choose|prefer|which/i;
const OPTION_LINE = /^\s*(?:[-*]\s+)?(?:(\d+)[.)]|([A-F])[.)])\s+(.+)$/;

function findTopLevelColon(text: string): number {
	let depth = 0;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === "(" || ch === "（" || ch === "[" || ch === "「" || ch === "『") {
			depth += 1;
			continue;
		}
		if (ch === ")" || ch === "）" || ch === "]" || ch === "」" || ch === "』") {
			depth = Math.max(0, depth - 1);
			continue;
		}
		if (depth === 0 && (ch === ":" || ch === "：")) {
			const next = text[i + 1];
			if (ch === "：" || next === " " || next === "\t") return i;
		}
	}
	return -1;
}

function splitOptionBody(raw: string): { label: string; description?: string } {
	const cleaned = raw.trim();
	const boldMatch = /^\*\*([^*]+)\*\*\s*(?:[:：—–-]\s*(.+))?$/.exec(cleaned);
	if (boldMatch) {
		return {
			label: boldMatch[1].trim(),
			description: boldMatch[2]?.trim() || undefined,
		};
	}
	const colonIndex = findTopLevelColon(cleaned);
	if (colonIndex > 0 && colonIndex < 48) {
		const head = cleaned.slice(0, colonIndex).trim();
		const rest = cleaned
			.slice(colonIndex)
			.replace(/^\s*[:：]\s*/, "")
			.trim();
		if (head && rest) return { label: head, description: rest };
	}
	return { label: cleaned };
}

/**
 * Detects a concise numbered or lettered choice list in the latest completed
 * assistant message so the composer can surface an inline quick-choice bar.
 */
export function extractQuestionnaire(messages: readonly ChatMessage[]): DetectedQuestionnaire | undefined {
	const last = messages.at(-1);
	if (!last || last.role !== "assistant" || last.partial || last.contextInjection || last.importedContext) {
		return undefined;
	}
	const text = assistantText(last).trim();
	if (!text || !QUESTION_CUE.test(text)) return undefined;

	// Strip fenced code blocks so numbered code comments are never mistaken for options.
	const stripped = text.replace(/```[\s\S]*?```/g, "");
	const lines = stripped.split(/\r?\n/);

	let bestGroup: { promptIndex: number; options: QuestionnaireOption[] } | undefined;
	let current: QuestionnaireOption[] = [];
	let groupStart = -1;

	const flush = () => {
		if (current.length >= 2 && current.length <= 6) {
			bestGroup = { promptIndex: groupStart, options: [...current] };
		}
		current = [];
		groupStart = -1;
	};

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		const match = OPTION_LINE.exec(line);
		if (match) {
			const key = (match[1] ?? match[2] ?? "").toUpperCase();
			const { label, description } = splitOptionBody(match[3]);
			if (label.length > 0 && label.length <= 160) {
				if (current.length === 0) groupStart = i;
				current.push({ key, label, description });
				continue;
			}
		}
		if (line.trim() === "" && current.length > 0) continue;
		flush();
	}
	flush();

	if (!bestGroup) return undefined;

	// Find the nearest non-empty line before the options (or a trailing question line) as the prompt.
	let prompt = "";
	for (let i = bestGroup.promptIndex - 1; i >= 0; i -= 1) {
		const candidate = lines[i]
			.trim()
			.replace(/^#+\s*/, "")
			.replace(/\*\*/g, "");
		if (candidate) {
			prompt = candidate;
			break;
		}
	}
	if (!QUESTION_CUE.test(prompt)) {
		const trailing = [...lines].reverse().find((line) => {
			const trimmed = line.trim();
			return trimmed && !OPTION_LINE.test(trimmed) && QUESTION_CUE.test(trimmed);
		});
		if (trailing)
			prompt = trailing
				.trim()
				.replace(/^#+\s*/, "")
				.replace(/\*\*/g, "");
	}
	if (!prompt) prompt = "選択肢を選んで回答";

	return {
		messageId: last.messageId,
		prompt: prompt.slice(0, 140),
		options: bestGroup.options,
	};
}
