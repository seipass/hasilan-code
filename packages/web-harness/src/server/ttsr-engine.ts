import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, join, sep } from "node:path";

export const TTSR_MAX_RULE_FILE_BYTES = 64 * 1024;
export const TTSR_MAX_BUFFER_CHARS = 32 * 1024;
export const TTSR_DEFAULT_COOLDOWN_TURNS = 3;

export type TtsrRuleScope = "text" | "thinking" | "tool_args" | "all";
export type TtsrInterruptMode = "rewind" | "warn_after_turn";
export type TtsrRepeatMode = "once" | "cooldown";
export type TtsrStreamScope = Exclude<TtsrRuleScope, "all">;

export interface TtsrRule {
	id: string;
	name: string;
	filePath: string;
	source: "project" | "global";
	condition: string;
	regex: RegExp;
	scope: TtsrRuleScope;
	interruptMode: TtsrInterruptMode;
	repeatMode: TtsrRepeatMode;
	cooldownTurns: number;
	paths?: string[];
	body: string;
}

export interface TtsrRuleSummary {
	id: string;
	name: string;
	filePath: string;
	source: "project" | "global";
	condition: string;
	scope: TtsrRuleScope;
	interruptMode: TtsrInterruptMode;
	repeatMode: TtsrRepeatMode;
	cooldownTurns: number;
	paths?: string[];
	body: string;
}

export interface TtsrDiagnostic {
	filePath: string;
	message: string;
}

export interface TtsrLoadResult {
	rules: TtsrRule[];
	diagnostics: TtsrDiagnostic[];
}

export function toTtsrRuleSummary(rule: TtsrRule): TtsrRuleSummary {
	return {
		id: rule.id,
		name: rule.name,
		filePath: rule.filePath,
		source: rule.source,
		condition: rule.condition,
		scope: rule.scope,
		interruptMode: rule.interruptMode,
		repeatMode: rule.repeatMode,
		cooldownTurns: rule.cooldownTurns,
		...(rule.paths ? { paths: rule.paths } : {}),
		body: rule.body,
	};
}

export function formatTtsrInjection(rule: TtsrRule): string {
	const header = `[TTSR Rule: ${rule.name}]`;
	return rule.body ? `${header}\n${rule.body}` : `${header}\nMatched condition: ${rule.condition}`;
}

interface ParsedFrontmatter {
	fields: Record<string, string | string[]>;
	body: string;
}

function unquoteYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function parseFrontmatter(content: string): ParsedFrontmatter | undefined {
	const normalized = content.replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---\n")) return undefined;
	const endIndex = normalized.indexOf("\n---", 4);
	if (endIndex === -1) return undefined;
	const afterClosing = endIndex + 4;
	if (afterClosing < normalized.length && normalized[afterClosing] !== "\n") return undefined;

	const header = normalized.slice(4, endIndex);
	const body = normalized.slice(afterClosing).trim();
	const fields: Record<string, string | string[]> = {};
	let activeListKey: string | undefined;

	for (const line of header.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		if (activeListKey && trimmed.startsWith("- ")) {
			const existing = fields[activeListKey];
			const item = unquoteYamlScalar(trimmed.slice(2));
			if (Array.isArray(existing)) {
				existing.push(item);
			} else {
				fields[activeListKey] = [item];
			}
			continue;
		}

		const colonIndex = line.indexOf(":");
		if (colonIndex <= 0) {
			activeListKey = undefined;
			continue;
		}

		const key = line.slice(0, colonIndex).trim();
		const rawValue = line.slice(colonIndex + 1).trim();
		if (!key) {
			activeListKey = undefined;
			continue;
		}

		if (rawValue === "") {
			fields[key] = [];
			activeListKey = key;
			continue;
		}

		activeListKey = undefined;
		if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
			const inner = rawValue.slice(1, -1).trim();
			fields[key] = inner ? inner.split(",").map((part) => unquoteYamlScalar(part)) : [];
		} else {
			fields[key] = unquoteYamlScalar(rawValue);
		}
	}

	return { fields, body };
}

function parseRegex(raw: string): RegExp {
	const literalMatch = /^\/(.+)\/([a-z]*)$/i.exec(raw);
	if (literalMatch) {
		// Strip global/sticky flags so repeated .test() calls remain stateless.
		const flags = literalMatch[2].replace(/[gy]/g, "");
		return new RegExp(literalMatch[1], flags);
	}
	return new RegExp(raw);
}

function parseScope(value: string | string[] | undefined): TtsrRuleScope | undefined {
	if (value === undefined) return "all";
	if (typeof value !== "string") return undefined;
	if (value === "text" || value === "thinking" || value === "tool_args" || value === "all") return value;
	return undefined;
}

function parseInterruptMode(value: string | string[] | undefined): TtsrInterruptMode | undefined {
	if (value === undefined) return "rewind";
	if (typeof value !== "string") return undefined;
	if (value === "rewind" || value === "warn_after_turn") return value;
	return undefined;
}

function parseRepeatMode(value: string | string[] | undefined): TtsrRepeatMode | undefined {
	if (value === undefined) return "once";
	if (typeof value !== "string") return undefined;
	if (value === "once" || value === "cooldown") return value;
	return undefined;
}

function parseCooldownTurns(value: string | string[] | undefined): number {
	if (typeof value !== "string") return TTSR_DEFAULT_COOLDOWN_TURNS;
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed) || parsed < 1) return TTSR_DEFAULT_COOLDOWN_TURNS;
	return parsed;
}

function parsePaths(value: string | string[] | undefined): string[] | undefined {
	if (value === undefined) return undefined;
	if (Array.isArray(value)) {
		const cleaned = value.map((item) => item.trim()).filter((item) => item.length > 0);
		return cleaned.length > 0 ? cleaned : undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? [trimmed] : undefined;
}

function globToRegExp(glob: string): RegExp {
	const normalized = glob.replace(/\\/g, "/");
	let pattern = "^";
	let i = 0;
	while (i < normalized.length) {
		const char = normalized[i];
		if (char === "*") {
			if (normalized[i + 1] === "*") {
				pattern += ".*";
				i += 2;
				if (normalized[i] === "/") {
					i++;
				}
				continue;
			}
			pattern += "[^/]*";
			i++;
			continue;
		}
		if (char === "?") {
			pattern += "[^/]";
			i++;
			continue;
		}
		pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		i++;
	}
	pattern += "$";
	return new RegExp(pattern);
}

export function matchesTtsrGlob(target: string, glob: string): boolean {
	const normalizedTarget = target.replace(/\\/g, "/");
	const regex = globToRegExp(glob);
	if (regex.test(normalizedTarget)) return true;
	// Also allow glob without leading "**/" to match trailing path suffixes.
	if (!glob.startsWith("**/") && !glob.startsWith("/")) {
		return globToRegExp(`**/${glob}`).test(normalizedTarget);
	}
	return false;
}

export function parseTtsrRuleContent(
	content: string,
	options: { filePath: string; source: "project" | "global" },
): { rule?: TtsrRule; diagnostic?: TtsrDiagnostic } {
	const parsed = parseFrontmatter(content);
	if (!parsed) return {};

	const rawCondition = parsed.fields.condition;
	if (rawCondition === undefined || rawCondition === "") {
		// Rules without a condition are regular instruction files, not TTSR rules.
		return {};
	}
	if (typeof rawCondition !== "string") {
		return { diagnostic: { filePath: options.filePath, message: "Invalid TTSR condition: expected string" } };
	}

	let regex: RegExp;
	try {
		regex = parseRegex(rawCondition);
	} catch (error) {
		return {
			diagnostic: {
				filePath: options.filePath,
				message: `Invalid TTSR condition regex: ${error instanceof Error ? error.message : String(error)}`,
			},
		};
	}

	const scope = parseScope(parsed.fields.scope);
	if (!scope) {
		return { diagnostic: { filePath: options.filePath, message: "Invalid TTSR scope" } };
	}

	const interruptMode = parseInterruptMode(parsed.fields.interruptMode);
	if (!interruptMode) {
		return { diagnostic: { filePath: options.filePath, message: "Invalid TTSR interruptMode" } };
	}

	const repeatMode = parseRepeatMode(parsed.fields.repeatMode);
	if (!repeatMode) {
		return { diagnostic: { filePath: options.filePath, message: "Invalid TTSR repeatMode" } };
	}

	const rawName = parsed.fields.name;
	const stem = basename(options.filePath, extname(options.filePath));
	const name = typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : stem;

	return {
		rule: {
			id: `${options.source}:${name}`,
			name,
			filePath: options.filePath,
			source: options.source,
			condition: rawCondition,
			regex,
			scope,
			interruptMode,
			repeatMode,
			cooldownTurns: parseCooldownTurns(parsed.fields.cooldownTurns),
			paths: parsePaths(parsed.fields.paths),
			body: parsed.body,
		},
	};
}

function listRuleDirectories(options: {
	cwd: string;
	agentDir?: string;
}): Array<{ dir: string; source: "project" | "global" }> {
	const dirs: Array<{ dir: string; source: "project" | "global" }> = [
		{ dir: join(options.cwd, ".hasilan-code", "rules"), source: "project" },
		{ dir: join(options.cwd, ".claude", "rules"), source: "project" },
		{ dir: join(options.cwd, ".omp", "rules"), source: "project" },
	];
	if (options.agentDir) {
		dirs.push({ dir: join(options.agentDir, "rules"), source: "global" });
	}
	return dirs;
}

export function loadTtsrRules(options: { cwd: string; agentDir?: string }): TtsrLoadResult {
	const rules: TtsrRule[] = [];
	const diagnostics: TtsrDiagnostic[] = [];
	const seenIds = new Set<string>();

	for (const { dir, source } of listRuleDirectories(options)) {
		if (!existsSync(dir)) continue;

		let realDir: string;
		try {
			realDir = realpathSync(dir);
		} catch (error) {
			diagnostics.push({
				filePath: dir,
				message: `Failed to resolve rules directory: ${error instanceof Error ? error.message : String(error)}`,
			});
			continue;
		}

		let entries: string[];
		try {
			entries = readdirSync(dir).sort();
		} catch (error) {
			diagnostics.push({
				filePath: dir,
				message: `Failed to read rules directory: ${error instanceof Error ? error.message : String(error)}`,
			});
			continue;
		}

		for (const entry of entries) {
			if (!entry.endsWith(".md")) continue;
			const candidatePath = join(dir, entry);
			let realFilePath: string;
			try {
				realFilePath = realpathSync(candidatePath);
			} catch (error) {
				diagnostics.push({
					filePath: candidatePath,
					message: `Failed to resolve rule file: ${error instanceof Error ? error.message : String(error)}`,
				});
				continue;
			}

			// Canonical path confinement: reject symlinks escaping the rule directory.
			if (!realFilePath.startsWith(`${realDir}${sep}`)) {
				diagnostics.push({
					filePath: candidatePath,
					message: "Skipped rule file outside canonical rules directory",
				});
				continue;
			}

			let stat: ReturnType<typeof lstatSync>;
			try {
				stat = lstatSync(realFilePath);
			} catch (error) {
				diagnostics.push({
					filePath: realFilePath,
					message: `Failed to stat rule file: ${error instanceof Error ? error.message : String(error)}`,
				});
				continue;
			}
			if (!stat.isFile()) continue;
			if (stat.size > TTSR_MAX_RULE_FILE_BYTES) {
				diagnostics.push({
					filePath: realFilePath,
					message: `Skipped rule file exceeding ${TTSR_MAX_RULE_FILE_BYTES} bytes`,
				});
				continue;
			}

			let content: string;
			try {
				content = readFileSync(realFilePath, "utf8");
			} catch (error) {
				diagnostics.push({
					filePath: realFilePath,
					message: `Failed to read rule file: ${error instanceof Error ? error.message : String(error)}`,
				});
				continue;
			}

			const { rule, diagnostic } = parseTtsrRuleContent(content, { filePath: realFilePath, source });
			if (diagnostic) {
				diagnostics.push(diagnostic);
			}
			if (rule && !seenIds.has(rule.id)) {
				seenIds.add(rule.id);
				rules.push(rule);
			}
		}
	}

	return { rules, diagnostics };
}

function extractToolArgPathCandidates(buffer: string): string[] {
	const paths: string[] = [];
	const pattern = /"(?:path|filePath|file_path|file|target|filename)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g;
	for (const match of buffer.matchAll(pattern)) {
		if (match[1]) paths.push(match[1]);
	}
	return paths;
}

export class TtsrSessionTracker {
	private rules: readonly TtsrRule[];
	private readonly cwd: string;
	private readonly maxBufferChars: number;
	private turn = 0;
	private buffers: Record<TtsrStreamScope, string> = {
		text: "",
		thinking: "",
		tool_args: "",
	};
	private readonly firedOnce = new Set<string>();
	private readonly cooldownUntilTurn = new Map<string, number>();
	private pendingWarnings: TtsrRule[] = [];
	private readonly pendingWarningIds = new Set<string>();

	constructor(options: { rules: readonly TtsrRule[]; cwd: string; maxBufferChars?: number }) {
		this.rules = options.rules;
		this.cwd = options.cwd;
		this.maxBufferChars = options.maxBufferChars ?? TTSR_MAX_BUFFER_CHARS;
	}

	setRules(rules: readonly TtsrRule[]): void {
		this.rules = rules;
	}

	getTurn(): number {
		return this.turn;
	}

	startTurn(): void {
		this.turn++;
		this.resetBuffers();
		this.pendingWarnings = [];
		this.pendingWarningIds.clear();
	}

	resetBuffers(): void {
		this.buffers.text = "";
		this.buffers.thinking = "";
		this.buffers.tool_args = "";
	}

	private isEligible(rule: TtsrRule, scope: TtsrStreamScope, buffer: string): boolean {
		if (rule.scope !== "all" && rule.scope !== scope) return false;
		if (rule.repeatMode === "once" && this.firedOnce.has(rule.id)) return false;
		if (rule.repeatMode === "cooldown") {
			const cooldownUntil = this.cooldownUntilTurn.get(rule.id);
			if (cooldownUntil !== undefined && this.turn < cooldownUntil) return false;
		}
		if (rule.paths && rule.paths.length > 0) {
			const candidates = [this.cwd];
			if (scope === "tool_args") {
				candidates.push(...extractToolArgPathCandidates(buffer));
			}
			const matchesAnyPath = rule.paths.some((glob) =>
				candidates.some((candidate) => matchesTtsrGlob(candidate, glob)),
			);
			if (!matchesAnyPath) return false;
		}
		return true;
	}

	consumeDelta(scope: TtsrStreamScope, delta: string): TtsrRule[] {
		if (!delta) return [];
		const combined = this.buffers[scope] + delta;
		const buffer =
			combined.length > this.maxBufferChars ? combined.slice(combined.length - this.maxBufferChars) : combined;
		this.buffers[scope] = buffer;

		const matched: TtsrRule[] = [];
		for (const rule of this.rules) {
			if (!this.isEligible(rule, scope, buffer)) continue;
			rule.regex.lastIndex = 0;
			if (!rule.regex.test(buffer)) continue;

			if (rule.repeatMode === "once") {
				this.firedOnce.add(rule.id);
			} else {
				this.cooldownUntilTurn.set(rule.id, this.turn + rule.cooldownTurns);
			}
			if (rule.interruptMode === "warn_after_turn" && !this.pendingWarningIds.has(rule.id)) {
				this.pendingWarningIds.add(rule.id);
				this.pendingWarnings.push(rule);
			}
			matched.push(rule);
		}

		return matched;
	}

	drainWarnings(): TtsrRule[] {
		if (this.pendingWarnings.length === 0) return [];
		const drained = this.pendingWarnings;
		this.pendingWarnings = [];
		this.pendingWarningIds.clear();
		return drained;
	}
}
