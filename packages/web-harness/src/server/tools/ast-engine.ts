import { execFile } from "node:child_process";
import type { Dirent, Stats } from "node:fs";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type Edit, Lang, parse, type Rule, type SgNode } from "@ast-grep/napi";
import type { CommitResult, FileChange, WorkspaceFiles } from "../workspace-files.ts";
import { type LineRange, patchDiff } from "./hashline/applier.ts";

const execFileAsync = promisify(execFile);

export const AST_DEFAULT_LIMIT = 50;
export const AST_MAX_LIMIT = 200;
export const AST_MAX_RESULT_BYTES = 50 * 1024;
const AST_MAX_FILE_BYTES = 2 * 1024 * 1024;
const AST_BINARY_CHECK_BYTES = 8 * 1024;
const AST_MAX_WALK_FILES = 20_000;
const AST_MAX_WALK_DEPTH = 20;

const SKIPPED_DIRS = new Set([".git", "node_modules", "dist", "build", "target", ".venv", "__pycache__"]);

interface AstLanguageEntry {
	readonly lang: Lang;
	readonly extensions: readonly string[];
	readonly aliases: readonly string[];
}

const AST_LANGUAGES: readonly AstLanguageEntry[] = [
	{
		lang: Lang.TypeScript,
		extensions: [".ts", ".mts", ".cts"],
		aliases: ["typescript", "ts", "mts", "cts"],
	},
	{
		lang: Lang.Tsx,
		extensions: [".tsx"],
		aliases: ["tsx"],
	},
	{
		lang: Lang.JavaScript,
		extensions: [".js", ".jsx", ".mjs", ".cjs"],
		aliases: ["javascript", "js", "jsx", "mjs", "cjs"],
	},
	{
		lang: Lang.Html,
		extensions: [".html", ".htm"],
		aliases: ["html", "htm"],
	},
	{
		lang: Lang.Css,
		extensions: [".css"],
		aliases: ["css"],
	},
];

const EXTENSION_TO_LANG = new Map<string, Lang>();
const ALIAS_TO_LANG = new Map<string, Lang>();

for (const entry of AST_LANGUAGES) {
	for (const ext of entry.extensions) EXTENSION_TO_LANG.set(ext, entry.lang);
	for (const alias of entry.aliases) ALIAS_TO_LANG.set(alias, entry.lang);
}

/** Exact file extensions supported by the built-in @ast-grep/napi grammars. */
export const SUPPORTED_AST_EXTENSIONS: readonly string[] = [...EXTENSION_TO_LANG.keys()];

/** Exact language identifiers supported by the built-in @ast-grep/napi grammars. */
export const SUPPORTED_AST_LANGUAGES: readonly string[] = AST_LANGUAGES.map((entry) => entry.lang);

export interface AstGrepParams {
	readonly pattern?: string;
	readonly kind?: string;
	readonly language?: string;
	readonly paths?: readonly string[];
	readonly limit?: number;
}

export interface AstGrepMatch {
	readonly path: string;
	readonly language: string;
	readonly kind: string;
	readonly startLine: number;
	readonly startColumn: number;
	readonly endLine: number;
	readonly endColumn: number;
	readonly text: string;
	readonly captures: Record<string, string>;
}

export interface AstGrepResult {
	readonly matches: AstGrepMatch[];
	readonly totalMatched: number;
	readonly filesScanned: number;
	readonly truncated: boolean;
	readonly truncationReason?: "limit" | "bytes";
}

export interface AstEditOp {
	readonly pattern: string;
	readonly rewrite: string;
	readonly kind?: string;
}

export interface AstEditParams {
	readonly ops: readonly AstEditOp[];
	readonly paths: readonly string[];
	readonly language?: string;
	readonly dryRun?: boolean;
}

export interface AstEditFileDiff {
	readonly path: string;
	readonly language: string;
	readonly replacements: number;
	readonly diff: string;
}

export interface AstEditResult {
	readonly dryRun: boolean;
	readonly applied: boolean;
	readonly filesChanged: number;
	readonly totalReplacements: number;
	readonly diffs: AstEditFileDiff[];
	readonly commit?: CommitResult;
	readonly truncated: boolean;
}

interface IgnoreRule {
	readonly negated: boolean;
	readonly dirOnly: boolean;
	readonly anchored: boolean;
	readonly regex: RegExp;
}

const BLOCK_NODE_KINDS = new Set([
	// CSS
	"rule_set",
	"media_statement",
	"supports_statement",
	"keyframes_statement",
	"keyframe_block",
	"at_rule",
	"nested_declaration",
	"declaration",
	// HTML
	"element",
	"script_element",
	"style_element",
	// TS / TSX / JS
	"function_declaration",
	"generator_function_declaration",
	"class_declaration",
	"abstract_class_declaration",
	"interface_declaration",
	"type_alias_declaration",
	"enum_declaration",
	"module",
	"internal_module",
	"export_statement",
	"import_statement",
	"lexical_declaration",
	"variable_declaration",
	"method_definition",
	"public_field_definition",
	"property_signature",
	"method_signature",
	"object",
	"pair",
	"expression_statement",
	"if_statement",
	"for_statement",
	"for_in_statement",
	"while_statement",
	"do_statement",
	"switch_statement",
	"try_statement",
	"return_statement",
	"throw_statement",
	"block",
]);

const COMMENT_NODE_KINDS = new Set(["comment", "decorator", "attribute_item"]);
const ROOT_NODE_KINDS = new Set(["program", "stylesheet", "document", "source_file", "fragment"]);

const blockCache = new WeakMap<readonly string[], { extension: string; ranges: LineRange[] }>();

/** Resolve an @ast-grep/napi Lang from an explicit language name or a file extension. */
export function resolveAstLanguage(filePath: string, explicitLanguage?: string): Lang | undefined {
	if (explicitLanguage !== undefined && explicitLanguage.trim() !== "") {
		const normalized = explicitLanguage.trim().toLowerCase();
		const byAlias = ALIAS_TO_LANG.get(normalized);
		if (byAlias) return byAlias;
		throw new Error(
			`Unsupported AST language "${explicitLanguage}". Supported languages: ${SUPPORTED_AST_LANGUAGES.join(", ")}`,
		);
	}
	return EXTENSION_TO_LANG.get(path.extname(filePath).toLowerCase());
}

function comparable(value: string): string {
	return process.platform === "win32" ? value.toLowerCase() : value;
}

function isContained(root: string, target: string): boolean {
	const rel = path.relative(comparable(root), comparable(target));
	return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

function normalizeRelativePath(input: string): string {
	const trimmed = input.trim();
	if (!trimmed || trimmed.includes("\0") || trimmed.includes(":") || /^[\\/]/.test(trimmed)) {
		throw new Error(`Invalid workspace-relative path: "${input}"`);
	}
	const normalized = path.posix.normalize(trimmed.replaceAll("\\", "/"));
	if (normalized === ".." || normalized.startsWith("../")) {
		throw new Error(`Path escapes workspace: "${input}"`);
	}
	return normalized === "." ? "" : normalized.replace(/\/$/, "");
}

function extractMetaVars(pattern: string): { single: string[]; multi: string[] } {
	const single = new Set<string>();
	const multi = new Set<string>();
	const rx = /\$\$\$([A-Z_][A-Z0-9_]*)|\$\$([A-Za-z0-9_]*)|\$([A-Z_][A-Z0-9_]*)/g;
	for (const match of pattern.matchAll(rx)) {
		if (match[1]) multi.add(match[1]);
		else if (match[3]) single.add(match[3]);
	}
	return { single: [...single], multi: [...multi] };
}

function sliceMultiMatch(node: SgNode, name: string, source: string): string | undefined {
	const nodes = node.getMultipleMatches(name);
	if (!nodes.length) return undefined;
	const first = nodes[0].range().start.index;
	const last = nodes[nodes.length - 1].range().end.index;
	return source.slice(first, last);
}

function collectCaptures(
	node: SgNode,
	metaVars: { single: string[]; multi: string[] },
	source: string,
): Record<string, string> {
	const captures: Record<string, string> = {};
	for (const name of metaVars.single) {
		const matched = node.getMatch(name);
		if (matched) captures[name] = matched.text();
	}
	for (const name of metaVars.multi) {
		const text = sliceMultiMatch(node, name, source);
		if (text !== undefined) captures[name] = text;
	}
	return captures;
}

function expandRewrite(rewrite: string, node: SgNode, source: string): string {
	return rewrite.replace(
		/\$\$\$([A-Z_][A-Z0-9_]*)|\$\$|\$([A-Z_][A-Z0-9_]*)/g,
		(token: string, multiName: string | undefined, singleName: string | undefined) => {
			if (multiName !== undefined) {
				return sliceMultiMatch(node, multiName, source) ?? "";
			}
			if (singleName !== undefined) {
				const matched = node.getMatch(singleName);
				return matched ? matched.text() : token;
			}
			return token;
		},
	);
}

function buildRule(pattern?: string, kind?: string): Rule {
	const trimmedPattern = pattern?.trim();
	const trimmedKind = kind?.trim();
	if (!trimmedPattern && !trimmedKind) {
		throw new Error("AST query requires at least one of pattern or kind");
	}
	if (trimmedPattern && trimmedKind) {
		return { all: [{ pattern: trimmedPattern }, { kind: trimmedKind }] };
	}
	if (trimmedPattern) return { pattern: trimmedPattern };
	return { kind: trimmedKind };
}

function hasBinaryBytes(bytes: Buffer): boolean {
	const sampleLength = Math.min(bytes.length, AST_BINARY_CHECK_BYTES);
	for (let i = 0; i < sampleLength; i++) {
		if (bytes[i] === 0) return true;
	}
	return false;
}

function compileGitignoreLine(rawLine: string): IgnoreRule | undefined {
	let line = rawLine.trim();
	if (!line || line.startsWith("#")) return undefined;
	let negated = false;
	if (line.startsWith("!")) {
		negated = true;
		line = line.slice(1);
	}
	if (!line) return undefined;
	const dirOnly = line.endsWith("/");
	if (dirOnly) line = line.slice(0, -1);
	const anchored = line.startsWith("/");
	if (anchored) line = line.slice(1);
	if (!line) return undefined;
	const hasSlash = line.includes("/");

	let regexStr = anchored || hasSlash ? "^" : "(?:^|/)";
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === "*") {
			if (line[i + 1] === "*") {
				if (line[i + 2] === "/") {
					regexStr += "(?:.*/)?";
					i += 2;
				} else {
					regexStr += ".*";
					i += 1;
				}
			} else {
				regexStr += "[^/]*";
			}
		} else if (ch === "?") {
			regexStr += "[^/]";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			regexStr += `\\${ch}`;
		} else {
			regexStr += ch;
		}
	}
	regexStr += dirOnly ? "(?:/|$)" : "(?:/.*)?$";
	return { negated, dirOnly, anchored, regex: new RegExp(regexStr) };
}

async function loadIgnoreRules(dir: string): Promise<IgnoreRule[]> {
	try {
		const text = await readFile(path.join(dir, ".gitignore"), "utf8");
		const rules: IgnoreRule[] = [];
		for (const line of text.split(/\r?\n/)) {
			const compiled = compileGitignoreLine(line);
			if (compiled) rules.push(compiled);
		}
		return rules;
	} catch {
		return [];
	}
}

function isIgnored(
	relPath: string,
	isDir: boolean,
	ruleSets: readonly { base: string; rules: readonly IgnoreRule[] }[],
): boolean {
	let ignored = false;
	for (const { base, rules } of ruleSets) {
		const candidate = base ? (relPath.startsWith(`${base}/`) ? relPath.slice(base.length + 1) : "") : relPath;
		if (!candidate) continue;
		for (const rule of rules) {
			if (rule.dirOnly && !isDir && !candidate.includes("/")) continue;
			if (rule.regex.test(candidate)) {
				ignored = !rule.negated;
			}
		}
	}
	return ignored;
}

async function tryGitListFiles(rootDir: string, targets: readonly string[]): Promise<string[] | undefined> {
	try {
		const args = ["ls-files", "--cached", "--others", "--exclude-standard", "-z"];
		if (targets.length) {
			args.push("--", ...targets.map((target) => target || "."));
		}
		const { stdout } = await execFileAsync("git", args, {
			cwd: rootDir,
			maxBuffer: 16 * 1024 * 1024,
			windowsHide: true,
		});
		return stdout
			.split("\0")
			.filter((entry) => entry.length > 0)
			.map((entry) => entry.replaceAll("\\", "/"));
	} catch {
		return undefined;
	}
}

async function collectWorkspaceFiles(
	rootDir: string,
	rawPaths: readonly string[] | undefined,
	explicitLanguage: string | undefined,
	signal?: AbortSignal,
): Promise<string[]> {
	const targets = rawPaths?.length ? rawPaths.map(normalizeRelativePath) : [""];

	// Validate every explicit target path against canonical workspace containment before walking.
	const validatedTargets: { rel: string; info: Stats }[] = [];
	for (const rel of targets) {
		if (signal?.aborted) throw new Error("Operation aborted");
		const absolute = path.resolve(rootDir, rel);
		if (!isContained(rootDir, absolute)) {
			throw new Error(`Path escapes workspace: "${rel}"`);
		}
		let canonical: string;
		try {
			canonical = await realpath(absolute);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") {
				throw new Error(`Path does not exist: "${rel || "."}"`);
			}
			throw error;
		}
		if (!isContained(rootDir, canonical)) {
			throw new Error(`Symlink escapes workspace: "${rel}"`);
		}
		validatedTargets.push({ rel, info: await lstat(canonical) });
	}

	const filterLang = (rel: string): boolean => {
		if (explicitLanguage !== undefined && explicitLanguage.trim() !== "") return true;
		return EXTENSION_TO_LANG.has(path.extname(rel).toLowerCase());
	};

	const gitFiles = await tryGitListFiles(
		rootDir,
		validatedTargets.map((entry) => entry.rel),
	);
	if (gitFiles) {
		const seen = new Set<string>();
		const result: string[] = [];
		for (const rel of gitFiles) {
			if (signal?.aborted) throw new Error("Operation aborted");
			if (seen.has(rel) || !filterLang(rel)) continue;
			seen.add(rel);
			const absolute = path.resolve(rootDir, rel);
			if (!isContained(rootDir, absolute)) continue;
			try {
				const canonical = await realpath(absolute);
				if (!isContained(rootDir, canonical)) continue;
				const info = await lstat(canonical);
				if (!info.isFile()) continue;
				result.push(rel);
			} catch {
				// Skip deleted/dangling paths reported by git index.
			}
			if (result.length >= AST_MAX_WALK_FILES) break;
		}
		return result.sort();
	}

	const seen = new Set<string>();
	const result: string[] = [];
	const walkDir = async (
		dirRel: string,
		depth: number,
		ruleSets: readonly { base: string; rules: readonly IgnoreRule[] }[],
	): Promise<void> => {
		if (signal?.aborted) throw new Error("Operation aborted");
		if (depth > AST_MAX_WALK_DEPTH || result.length >= AST_MAX_WALK_FILES) return;
		const dirAbs = path.resolve(rootDir, dirRel);
		const localRules = await loadIgnoreRules(dirAbs);
		const nextRuleSets = localRules.length ? [...ruleSets, { base: dirRel, rules: localRules }] : ruleSets;
		let entries: Dirent[];
		try {
			entries = await readdir(dirAbs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (signal?.aborted) throw new Error("Operation aborted");
			if (result.length >= AST_MAX_WALK_FILES) return;
			if (SKIPPED_DIRS.has(entry.name)) continue;
			const entryRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
			const entryAbs = path.resolve(rootDir, entryRel);
			if (!isContained(rootDir, entryAbs)) continue;
			let canonical: string;
			try {
				canonical = await realpath(entryAbs);
			} catch {
				continue;
			}
			if (!isContained(rootDir, canonical)) continue;
			let info: Stats;
			try {
				info = await lstat(canonical);
			} catch {
				continue;
			}
			if (info.isDirectory()) {
				if (isIgnored(entryRel, true, nextRuleSets)) continue;
				await walkDir(entryRel, depth + 1, nextRuleSets);
			} else if (info.isFile()) {
				if (isIgnored(entryRel, false, nextRuleSets)) continue;
				if (!filterLang(entryRel) || seen.has(entryRel)) continue;
				seen.add(entryRel);
				result.push(entryRel);
			}
		}
	};

	const rootRules = await loadIgnoreRules(rootDir);
	const initialRuleSets = rootRules.length ? [{ base: "", rules: rootRules }] : [];
	for (const target of validatedTargets) {
		if (target.info.isFile()) {
			if (!seen.has(target.rel) && filterLang(target.rel)) {
				seen.add(target.rel);
				result.push(target.rel);
			}
		} else if (target.info.isDirectory()) {
			const baseRuleSets = target.rel ? initialRuleSets : [];
			await walkDir(target.rel, 0, baseRuleSets);
		}
	}
	return result.sort();
}

async function readTextFile(rootDir: string, relPath: string): Promise<string | undefined> {
	const absolute = path.resolve(rootDir, relPath);
	const handle = await open(absolute, "r");
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > AST_MAX_FILE_BYTES) return undefined;
		const bytes = await handle.readFile();
		if (hasBinaryBytes(bytes)) return undefined;
		return bytes.toString("utf8");
	} finally {
		await handle.close();
	}
}

function selectOutermostNonOverlapping(nodes: readonly SgNode[]): SgNode[] {
	const sorted = [...nodes].sort((a, b) => {
		const ar = a.range();
		const br = b.range();
		if (ar.start.index !== br.start.index) return ar.start.index - br.start.index;
		return br.end.index - ar.end.index;
	});
	const selected: SgNode[] = [];
	let lastEnd = -1;
	for (const node of sorted) {
		const range = node.range();
		if (range.start.index < lastEnd) continue;
		selected.push(node);
		lastEnd = range.end.index;
	}
	return selected;
}

/** Structural AST search across workspace files using @ast-grep/napi. */
export async function astGrep(cwd: string, params: AstGrepParams, signal?: AbortSignal): Promise<AstGrepResult> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const rootDir = await realpath(cwd);
	const rule = buildRule(params.pattern, params.kind);
	const metaVars = params.pattern ? extractMetaVars(params.pattern) : { single: [], multi: [] };
	const rawLimit = params.limit ?? AST_DEFAULT_LIMIT;
	const limit = Math.max(1, Math.min(AST_MAX_LIMIT, Math.trunc(rawLimit)));

	if (params.language !== undefined && params.language.trim() !== "") {
		resolveAstLanguage("", params.language);
	}

	const filePaths = await collectWorkspaceFiles(rootDir, params.paths, params.language, signal);
	const matches: AstGrepMatch[] = [];
	let totalMatched = 0;
	let filesScanned = 0;
	let totalBytes = 2; // "[]"
	let truncated = false;
	let truncationReason: "limit" | "bytes" | undefined;

	for (const relPath of filePaths) {
		if (signal?.aborted) throw new Error("Operation aborted");
		const lang = resolveAstLanguage(relPath, params.language);
		if (!lang) continue;
		const source = await readTextFile(rootDir, relPath);
		if (source === undefined) continue;
		filesScanned++;

		const found = parse(lang, source).root().findAll({ rule });
		totalMatched += found.length;
		if (truncated) continue;

		for (const node of found) {
			if (matches.length >= limit) {
				truncated = true;
				truncationReason = "limit";
				break;
			}
			const range = node.range();
			const match: AstGrepMatch = {
				path: relPath,
				language: lang,
				kind: String(node.kind()),
				startLine: range.start.line + 1,
				startColumn: range.start.column + 1,
				endLine: range.end.line + 1,
				endColumn: range.end.column + 1,
				text: node.text(),
				captures: collectCaptures(node, metaVars, source),
			};
			const entryBytes = Buffer.byteLength(JSON.stringify(match), "utf8") + 1;
			if (matches.length > 0 && totalBytes + entryBytes > AST_MAX_RESULT_BYTES) {
				truncated = true;
				truncationReason = "bytes";
				break;
			}
			totalBytes += entryBytes;
			matches.push(match);
		}
	}

	return {
		matches,
		totalMatched,
		filesScanned,
		truncated,
		...(truncationReason ? { truncationReason } : {}),
	};
}

/** Structural AST rewrite across workspace files with dry-run diff preview or atomic commit. */
export async function astEdit(
	files: WorkspaceFiles,
	workspaceId: string,
	cwd: string,
	params: AstEditParams,
	signal?: AbortSignal,
): Promise<AstEditResult> {
	if (signal?.aborted) throw new Error("Operation aborted");
	if (!params.ops.length) throw new Error("ast_edit requires at least one operation in ops");
	if (!params.paths.length) throw new Error("ast_edit requires at least one target path in paths");

	const rootDir = await realpath(cwd);
	if (params.language !== undefined && params.language.trim() !== "") {
		resolveAstLanguage("", params.language);
	}

	const compiledOps = params.ops.map((op) => {
		if (!op.pattern.trim()) throw new Error("ast_edit operation requires a non-empty pattern");
		return {
			op,
			rule: buildRule(op.pattern, op.kind),
		};
	});

	const filePaths = await collectWorkspaceFiles(rootDir, params.paths, params.language, signal);
	const changes: FileChange[] = [];
	const diffs: AstEditFileDiff[] = [];
	let totalReplacements = 0;
	let diffBytes = 0;
	let truncated = false;

	for (const relPath of filePaths) {
		if (signal?.aborted) throw new Error("Operation aborted");
		const lang = resolveAstLanguage(relPath, params.language);
		if (!lang) continue;

		const snapshot = await files.read(workspaceId, relPath);
		if (snapshot.bytes.length > AST_MAX_FILE_BYTES || hasBinaryBytes(snapshot.bytes)) continue;

		const originalText = snapshot.bytes.toString("utf8");
		let currentText = originalText;
		let fileReplacements = 0;

		for (const { op, rule } of compiledOps) {
			const root = parse(lang, currentText).root();
			const matches = selectOutermostNonOverlapping(root.findAll({ rule }));
			if (!matches.length) continue;
			const edits: Edit[] = matches.map((node) => node.replace(expandRewrite(op.rewrite, node, currentText)));
			currentText = root.commitEdits(edits);
			fileReplacements += matches.length;
		}

		if (currentText === originalText || fileReplacements === 0) continue;

		totalReplacements += fileReplacements;
		const diff = patchDiff(relPath, originalText.split(/\r?\n/), currentText.split(/\r?\n/));
		const nextDiffBytes = Buffer.byteLength(diff, "utf8");
		if (diffs.length === 0 || diffBytes + nextDiffBytes <= AST_MAX_RESULT_BYTES) {
			diffs.push({ path: relPath, language: lang, replacements: fileReplacements, diff });
			diffBytes += nextDiffBytes;
		} else {
			truncated = true;
		}

		changes.push({
			path: relPath,
			expectedRevision: snapshot.revision,
			beforeBytes: snapshot.bytes,
			afterBytes: Buffer.from(currentText, "utf8"),
			operation: "update",
		});
	}

	const dryRun = params.dryRun === true;
	if (dryRun || changes.length === 0) {
		return {
			dryRun,
			applied: false,
			filesChanged: changes.length,
			totalReplacements,
			diffs,
			truncated,
		};
	}

	if (signal?.aborted) throw new Error("Operation aborted");
	const commit = await files.commit(workspaceId, changes);
	const applied = commit.files.every((entry) => entry.status === "applied" && !entry.error);
	return {
		dryRun: false,
		applied,
		filesChanged: commit.files.filter((entry) => entry.status === "applied" && !entry.error).length,
		totalReplacements,
		diffs,
		commit,
		truncated,
	};
}

function isBlockNodeKind(kind: string): boolean {
	if (ROOT_NODE_KINDS.has(kind)) return false;
	if (BLOCK_NODE_KINDS.has(kind)) return true;
	return (
		kind.endsWith("_declaration") ||
		kind.endsWith("_definition") ||
		kind.endsWith("_statement") ||
		kind.endsWith("_item") ||
		kind.endsWith("_block")
	);
}

function findLeadingCommentStartLine(node: SgNode): number | undefined {
	let startLine = node.range().start.line + 1;
	let commentStart: number | undefined;
	let prev = node.prev();
	while (prev && COMMENT_NODE_KINDS.has(String(prev.kind()))) {
		const prevEndLine = prev.range().end.line + 1;
		if (prevEndLine < startLine - 1) break;
		startLine = prev.range().start.line + 1;
		commentStart = startLine;
		prev = prev.prev();
	}
	return commentStart;
}

/** Resolve the outermost multiline AST block starting on `startLine` (1-based inclusive). */
export function resolveAstBlock(filePath: string, lines: readonly string[], startLine: number): LineRange | undefined {
	if (startLine < 1 || startLine > lines.length) return undefined;
	const extension = path.extname(filePath).toLowerCase();
	const lang = EXTENSION_TO_LANG.get(extension);
	if (!lang) return undefined;

	let cached = blockCache.get(lines);
	if (!cached || cached.extension !== extension) {
		const root = parse(lang, lines.join("\n")).root();
		if (root.find({ rule: { kind: "ERROR" } })) return undefined;

		const ranges: LineRange[] = [];
		const visit = (node: SgNode): void => {
			if (node.isNamed() && isBlockNodeKind(String(node.kind()))) {
				const range = node.range();
				const start = range.start.line + 1;
				const end = range.end.line + 1;
				if (end > start) {
					ranges.push({ start, end });
					const commentStart = findLeadingCommentStartLine(node);
					if (commentStart !== undefined && commentStart < start) {
						ranges.push({ start: commentStart, end });
					}
				}
			}
			for (const child of node.namedChildren()) {
				visit(child);
			}
		};
		visit(root);
		cached = { extension, ranges };
		blockCache.set(lines, cached);
	}

	const candidates = cached.ranges.filter((range) => range.start === startLine);
	if (!candidates.length) return undefined;
	return candidates.reduce((outer, entry) => (entry.end > outer.end ? entry : outer));
}
