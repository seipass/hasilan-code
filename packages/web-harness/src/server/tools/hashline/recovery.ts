import path from "node:path";
import type { AstBlockResolver } from "../../plugins/core-services.ts";
import { type LineRange, resolveBlock } from "./blocks.ts";
import type { PatchFile } from "./parser.ts";
import type { HashlineSnapshot } from "./snapshots.ts";

type RemapAttempt = { ok: true; mapped: LineRange[] } | { ok: false; kind: "inconsistent" | "error"; reason: string };

const STRUCTURAL_EXTENSIONS = new Set([
	".md",
	".markdown",
	".ts",
	".tsx",
	".js",
	".jsx",
	".mts",
	".cts",
	".mjs",
	".cjs",
]);

function enclosingConstructs(
	snapshot: HashlineSnapshot,
	target: LineRange,
	astResolver?: AstBlockResolver,
): LineRange[] {
	const ancestors: LineRange[] = [];
	for (let line = 1; line <= target.start; line++) {
		let block: LineRange;
		try {
			block = resolveBlock(snapshot.path, snapshot.lines, line, astResolver);
		} catch {
			// A non-opener is normal. No provable enclosing construct fails closed below.
			continue;
		}
		if (block.end >= target.end) ancestors.push(block);
	}
	return ancestors;
}

function validateRecoveredOrder(sourceRanges: LineRange[], mappedRanges: LineRange[]): boolean {
	for (let left = 0; left < sourceRanges.length; left++) {
		const sourceLeft = sourceRanges[left];
		const mappedLeft = mappedRanges[left];
		for (let right = left + 1; right < sourceRanges.length; right++) {
			const sourceRight = sourceRanges[right];
			const mappedRight = mappedRanges[right];
			if (sourceLeft.end < sourceRight.start) {
				if (mappedLeft.end >= mappedRight.start) return false;
			} else if (sourceLeft.start > sourceRight.end) {
				if (mappedLeft.start <= mappedRight.end) return false;
			} else if (sourceLeft.start === sourceRight.start && sourceLeft.end === sourceRight.end) {
				if (mappedLeft.start !== mappedRight.start || mappedLeft.end !== mappedRight.end) return false;
			} else if (mappedLeft.start - sourceLeft.start !== mappedRight.start - sourceRight.start) {
				return false;
			}
		}
	}
	return true;
}

/** Recover only exact, unique target spans with unchanged adjacent context, never fuzzy text. */
export function recoverPatch(
	file: PatchFile,
	source: HashlineSnapshot,
	current: HashlineSnapshot,
	astResolver?: AstBlockResolver,
): PatchFile {
	if (
		source.tag === current.tag ||
		source.bom !== current.bom ||
		source.eol !== current.eol ||
		source.trailingNewline !== current.trailingNewline ||
		source.mixedEol !== current.mixedEol ||
		file.operations.some((operation) => operation.kind === "remove" || operation.kind === "move")
	)
		throw new Error("Stale snapshot: raw drift or whole-file operation; read the file again");

	const structural = STRUCTURAL_EXTENSIONS.has(path.extname(source.path).toLowerCase());
	const sourceRanges: LineRange[] = file.operations.map((operation) => {
		if (operation.kind === "remove" || operation.kind === "move") throw new Error("Stale whole-file operation");
		const locator = operation.locator;
		let range: LineRange;
		if (locator.kind === "range") range = { start: locator.start, end: locator.end };
		else if (locator.kind === "block" || (locator.kind === "gap" && locator.block))
			range = resolveBlock(source.path, source.lines, locator.line, astResolver);
		else if (locator.kind === "gap") range = { start: locator.line, end: locator.line };
		else {
			if (!source.lines.length)
				throw new Error("Stale snapshot: empty tail cannot be recovered; read the file again");
			range = { start: source.lines.length, end: source.lines.length };
		}
		// Validate the source, not merely the fresh mapped lines: recovery cannot bypass unread protection.
		for (let line = range.start; line <= range.end; line++)
			if (!source.seenLines.has(line)) throw new Error(`Unread line ${line}; read the file again`);
		return range;
	});

	const attemptRemap = (contextRadius: number, requireUniform: boolean): RemapAttempt => {
		let uniformOffset: number | undefined;
		const mapped: LineRange[] = [];
		for (const range of sourceRanges) {
			const first = Math.max(1, range.start - contextRadius);
			const last = Math.min(source.lines.length, range.end + contextRadius);
			const context = source.lines.slice(first - 1, last);
			const matches: number[] = [];
			for (const lines of [source.lines, current.lines]) {
				let found = -1;
				for (let index = 0; index <= lines.length - context.length; index++) {
					if (range.start === 1 && index !== 0) continue;
					if (range.end === source.lines.length && index + context.length !== lines.length) continue;
					if (!context.every((line, offset) => line === lines[index + offset])) continue;
					if (found !== -1) return { ok: false, kind: "error", reason: "ambiguous target context" };
					found = index;
				}
				if (found === -1) return { ok: false, kind: "error", reason: "target or context changed" };
				matches.push(found);
			}
			const start = matches[1] + 1 + range.start - first;
			const end = start + range.end - range.start;
			if (start < 1 || end > current.lines.length)
				return { ok: false, kind: "error", reason: "recovered range out of bounds" };
			const offset = start - range.start;
			if (requireUniform) {
				if (uniformOffset !== undefined && uniformOffset !== offset)
					return { ok: false, kind: "inconsistent", reason: "inconsistent target shifts" };
				uniformOffset = offset;
			}
			if (structural || astResolver) {
				const before = enclosingConstructs(source, range, astResolver);
				if (structural || before.length > 0) {
					const after = enclosingConstructs(current, { start, end }, astResolver);
					if (
						!before.length ||
						before.length !== after.length ||
						before.some((block, index) => {
							const shifted = after[index];
							if (block.start + offset !== shifted.start) return true;
							// Keep the enclosing header, including decorators/doc comments, and its prefix exact.
							// This intentionally rejects changes within the prefix instead of guessing identity.
							for (let line = block.start; line <= range.start; line++)
								if (source.lines[line - 1] !== current.lines[line + offset - 1]) return true;
							return false;
						})
					)
						return { ok: false, kind: "error", reason: "enclosing construct changed or unproven" };
				}
			}
			mapped.push({ start, end });
		}
		if (!validateRecoveredOrder(sourceRanges, mapped))
			return { ok: false, kind: "error", reason: "recovered hunks overlap or reorder" };
		return { ok: true, mapped };
	};

	let result = attemptRemap(1, true);
	if (!result.ok && result.kind === "inconsistent") {
		// When external edits shifted hunks by different offsets, allow independent remap only with
		// stricter 2-line unchanged context around each hunk plus enclosing construct and order checks.
		const independent = attemptRemap(2, false);
		if (!independent.ok)
			throw new Error(`Stale snapshot: inconsistent target shifts (${independent.reason}); read the file again`);
		result = independent;
	} else if (!result.ok) {
		throw new Error(`Stale snapshot: ${result.reason}; read the file again`);
	}

	// Only unchanged, unshifted seen lines retain their old numbered provenance.
	for (const line of source.seenLines)
		if (source.lines[line - 1] === current.lines[line - 1]) current.seenLines.add(line);
	for (const range of result.mapped)
		for (let line = range.start; line <= range.end; line++) current.seenLines.add(line);

	const operations = file.operations.map((operation, index) => {
		if (operation.kind === "remove" || operation.kind === "move") throw new Error("Stale whole-file operation");
		const locator = operation.locator;
		const mapped = result.mapped[index];
		if (locator.kind === "gap")
			return {
				...operation,
				locator: {
					kind: "gap" as const,
					side: locator.side,
					line: locator.block ? mapped.end : mapped.start,
					block: false,
				},
			};
		if (locator.kind === "tail") return operation;
		return { ...operation, locator: { kind: "range" as const, ...mapped } };
	});
	return { ...file, tag: current.tag, operations };
}
