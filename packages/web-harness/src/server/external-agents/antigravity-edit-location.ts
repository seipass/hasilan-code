import { readFileSync, statSync } from "node:fs";

const PRE_EDIT_FILE_LIMIT = 1024 * 1024;
const EDIT_TEXT_BUDGET = 256 * 1024;
const SNIPPET_LABEL = " snippet, line unknown";

export const ANTIGRAVITY_EDIT_DIFF_OMITTED = Symbol("AntigravityEditDiffOmitted");

export function isAntigravitySnippetPatch(patch: string): boolean {
	return /^@@ .* @@.*$/m.exec(patch)?.[0].endsWith(SNIPPET_LABEL) === true;
}

interface ReplacementChunk {
	TargetContent: string;
	ReplacementContent: string;
	StartLine?: number;
	EndLine?: number;
}

const PASCAL_KEYS: Readonly<Record<string, string>> = {
	replacement_chunks: "ReplacementChunks",
	target_content: "TargetContent",
	replacement_content: "ReplacementContent",
	start_line: "StartLine",
	end_line: "EndLine",
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function pascalKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(pascalKeys);
	const fields = asRecord(value);
	if (!fields) return value;
	const result: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(fields)) {
		const pascal = PASCAL_KEYS[key];
		if (pascal === undefined) {
			if (result[key] === undefined) result[key] = pascalKeys(entry);
		} else if (fields[pascal] == null) {
			result[pascal] = pascalKeys(entry);
		}
	}
	return result;
}

function decodeChunk(raw: unknown): ReplacementChunk | undefined {
	const rec = asRecord(raw);
	if (!rec || typeof rec.TargetContent !== "string" || typeof rec.ReplacementContent !== "string") {
		return undefined;
	}
	return {
		TargetContent: rec.TargetContent,
		ReplacementContent: rec.ReplacementContent,
		StartLine: positiveInt(rec.StartLine),
		EndLine: positiveInt(rec.EndLine),
	};
}

function decodeEditChunks(rawInput: unknown, locations?: unknown): ReplacementChunk[] | undefined {
	const normalized = asRecord(pascalKeys(rawInput));
	if (!normalized) return undefined;

	let announcedLine: number | undefined;
	if (Array.isArray(locations) && locations.length > 0) {
		announcedLine = positiveInt(asRecord(locations[0])?.line);
	}

	if (Array.isArray(normalized.ReplacementChunks) && normalized.ReplacementChunks.length > 0) {
		const chunks: ReplacementChunk[] = [];
		for (const raw of normalized.ReplacementChunks) {
			const chunk = decodeChunk(raw);
			if (!chunk) return undefined;
			chunks.push(chunk);
		}
		return chunks;
	}

	const single = decodeChunk(normalized);
	if (!single) return undefined;
	return [
		{
			...single,
			StartLine: single.StartLine ?? announcedLine,
		},
	];
}

/**
 * Synchronously reads a pre-edit file for snippet line-number placement.
 * Files larger than 1 MB or unreadable paths stay unlocated.
 */
export function readAntigravityPreEditFile(filePath: string): string | undefined {
	try {
		const info = statSync(filePath);
		return info.isFile() && info.size <= PRE_EDIT_FILE_LIMIT ? readFileSync(filePath, "utf8") : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Finds the 1-based starting line of `snippet`'s unique whole-line match within `[from, to]`.
 */
export function uniqueStartLine(
	fileText: string | undefined,
	snippet: string,
	from = 1,
	to = Number.POSITIVE_INFINITY,
): number | undefined {
	if (fileText === undefined || snippet === "") return undefined;
	let found: { line: number; whole: boolean } | undefined;
	let line = 1;
	let lineStart = 0;
	let nextBreak = fileText.indexOf("\n");

	for (let index = fileText.indexOf(snippet); index !== -1; index = fileText.indexOf(snippet, index + 1)) {
		while (nextBreak !== -1 && nextBreak < index) {
			line++;
			lineStart = nextBreak + 1;
			nextBreak = fileText.indexOf("\n", lineStart);
		}
		if (line > to) break;
		if (line < from) continue;
		if (found !== undefined) return undefined; // Ambiguous match
		const end = index + snippet.length;
		const whole =
			index === lineStart && (end === fileText.length || snippet.endsWith("\n") || fileText[end] === "\n");
		found = { line, whole };
	}

	return found?.whole === true ? found.line : undefined;
}

function splitSnippetLines(text: string): string[] {
	const normalized = text.replaceAll("\r\n", "\n");
	if (normalized === "") return [];
	const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
	return trimmed.split("\n");
}

interface UnifiedHunk {
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	lines: string[];
}

function buildChunkHunk(oldText: string, newText: string): UnifiedHunk | undefined {
	const oldLines = splitSnippetLines(oldText);
	const newLines = splitSnippetLines(newText);

	let prefix = 0;
	const minLen = Math.min(oldLines.length, newLines.length);
	while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
		prefix++;
	}

	let suffix = 0;
	while (
		suffix < oldLines.length - prefix &&
		suffix < newLines.length - prefix &&
		oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
	) {
		suffix++;
	}

	const removed = oldLines.slice(prefix, oldLines.length - suffix);
	const added = newLines.slice(prefix, newLines.length - suffix);
	if (removed.length === 0 && added.length === 0) return undefined;

	const contextBefore = oldLines.slice(Math.max(0, prefix - 3), prefix);
	const contextAfter = oldLines.slice(
		oldLines.length - suffix,
		Math.min(oldLines.length, oldLines.length - suffix + 3),
	);

	const hunkStart = Math.max(0, prefix - 3) + 1;
	const lines: string[] = [
		...contextBefore.map((l) => ` ${l}`),
		...removed.map((l) => `-${l}`),
		...added.map((l) => `+${l}`),
		...contextAfter.map((l) => ` ${l}`),
	];

	return {
		oldStart: hunkStart,
		oldLines: contextBefore.length + removed.length + contextAfter.length,
		newStart: hunkStart,
		newLines: contextBefore.length + added.length + contextAfter.length,
		lines,
	};
}

function formatHunks(filePath: string, hunks: UnifiedHunk[], suffixLabel = ""): string {
	if (hunks.length === 0) return "";
	const out: string[] = [`--- ${filePath}`, `+++ ${filePath}`];
	for (const hunk of hunks) {
		out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${suffixLabel}`);
		out.push(...hunk.lines);
	}
	return out.join("\n");
}

/**
 * Builds a unified diff patch for Antigravity `replace_file_content` / `multi_replace_file_content`
 * edits, placing hunks at their exact line numbers using the pre-edit file snapshot when available.
 */
export function buildAntigravityEditPatch(input: {
	readonly path: string;
	readonly rawInput: unknown;
	readonly locations?: unknown;
	readonly readPreEditFile?: ((path: string) => string | undefined) | undefined;
}): string | typeof ANTIGRAVITY_EDIT_DIFF_OMITTED | undefined {
	const chunks = decodeEditChunks(input.rawInput, input.locations);
	if (!chunks || chunks.length === 0) return undefined;

	const totalSize = chunks.reduce(
		(acc, chunk) => acc + chunk.TargetContent.length + chunk.ReplacementContent.length,
		0,
	);
	if (totalSize > EDIT_TEXT_BUDGET) return ANTIGRAVITY_EDIT_DIFF_OMITTED;

	let fileText: string | undefined;
	let fileLoaded = false;

	const placed: Array<{ start: number; hunk: UnifiedHunk }> = [];
	const unplaced: UnifiedHunk[] = [];

	for (const chunk of chunks) {
		const targetEndsLine = chunk.TargetContent.endsWith("\n");
		if (
			chunk.ReplacementContent === "" ? !targetEndsLine : targetEndsLine !== chunk.ReplacementContent.endsWith("\n")
		) {
			return ANTIGRAVITY_EDIT_DIFF_OMITTED;
		}
		const hunk = buildChunkHunk(chunk.TargetContent, chunk.ReplacementContent);
		if (!hunk) {
			if (chunk.TargetContent !== chunk.ReplacementContent) {
				return ANTIGRAVITY_EDIT_DIFF_OMITTED;
			}
			continue;
		}
		let start: number | undefined;
		if (input.readPreEditFile) {
			if (!fileLoaded) {
				fileText = input.readPreEditFile(input.path)?.replaceAll("\r\n", "\n");
				fileLoaded = true;
			}
			start = uniqueStartLine(
				fileText,
				chunk.TargetContent.replaceAll("\r\n", "\n"),
				chunk.StartLine,
				chunk.EndLine,
			);
		}
		if (start === undefined) {
			unplaced.push(hunk);
		} else {
			placed.push({ start, hunk });
		}
	}

	// Never mix placed and unplaced hunks in the same patch.
	if (placed.length > 0 && unplaced.length > 0) {
		return ANTIGRAVITY_EDIT_DIFF_OMITTED;
	}

	if (placed.length > 0) {
		placed.sort((a, b) => a.start - b.start);
		let shift = 0;
		const shiftedHunks: UnifiedHunk[] = placed.map(({ start, hunk }) => {
			const shifted: UnifiedHunk = {
				...hunk,
				oldStart: hunk.oldStart + start - 1,
				newStart: hunk.newStart + start - 1 + shift,
			};
			shift += hunk.newLines - hunk.oldLines;
			return shifted;
		});
		return formatHunks(input.path, shiftedHunks);
	}

	if (unplaced.length > 0) {
		return formatHunks(input.path, unplaced, SNIPPET_LABEL);
	}

	return undefined;
}
