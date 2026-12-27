import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parsePatch } from "./tools/hashline/parser.ts";

export interface ProjectPermissionPolicy {
	/** Command patterns auto-allowed without prompting (unless matched by denyCommands). */
	allowCommands: string[];
	/** Command patterns always denied, even in auto mode. */
	denyCommands: string[];
	/** File path globs always denied for both read and write, even in auto mode. */
	denyPaths: string[];
	/** File path globs denied for file mutation (write/edit), while still readable. */
	readOnlyPaths: string[];
}

export type PolicyDecision =
	| { decision: "deny"; reason: string }
	| { decision: "allow"; reason: string }
	| { decision: "default" };

function normalizeStringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((s) => s.trim());
}

/**
 * Loads `<cwd>/.hasilan-code/policy.json` if present. Returns undefined when absent or invalid.
 */
export async function loadProjectPolicy(cwd: string): Promise<ProjectPermissionPolicy | undefined> {
	const policyPath = join(cwd, ".hasilan-code", "policy.json");
	let raw: unknown;
	try {
		raw = JSON.parse(await readFile(policyPath, "utf8")) as unknown;
	} catch {
		return undefined;
	}
	if (!raw || typeof raw !== "object") return undefined;
	const rec = raw as Record<string, unknown>;
	const policy: ProjectPermissionPolicy = {
		allowCommands: normalizeStringList(rec.allowCommands),
		denyCommands: normalizeStringList(rec.denyCommands),
		denyPaths: normalizeStringList(rec.denyPaths),
		readOnlyPaths: normalizeStringList(rec.readOnlyPaths),
	};
	if (
		policy.allowCommands.length === 0 &&
		policy.denyCommands.length === 0 &&
		policy.denyPaths.length === 0 &&
		policy.readOnlyPaths.length === 0
	) {
		return undefined;
	}
	return policy;
}

/** Converts a simple glob (`*`, `**`, `?`) into a RegExp. */
export function globToRegExp(pattern: string): RegExp {
	const normalized = pattern.replace(/\\/g, "/");
	let regex = "^";
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i];
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 2;
				} else {
					regex += ".*";
					i += 1;
				}
			} else {
				regex += "[^/]*";
			}
		} else if (ch === "?") {
			regex += "[^/]";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
	}
	regex += "$";
	return new RegExp(regex);
}

/** Matches a command string against a simple wildcard pattern (`*` matches any characters including `/`). */
export function matchCommandPattern(command: string, pattern: string): boolean {
	const trimmedCmd = command.trim();
	const trimmedPat = pattern.trim();
	if (!trimmedCmd || !trimmedPat) return false;
	let regex = "^";
	for (const ch of trimmedPat) {
		if (ch === "*") regex += ".*";
		else if (ch === "?") regex += ".";
		else if (/[.+^${}()|[\]\\]/.test(ch)) regex += `\\${ch}`;
		else regex += ch;
	}
	regex += "$";
	return new RegExp(regex, "s").test(trimmedCmd);
}

function normalizeRelativePath(cwd: string, targetPath: string): string {
	const resolved = isAbsolute(targetPath) ? resolve(targetPath) : resolve(cwd, targetPath);
	const rel = relative(resolve(cwd), resolved);
	const unix = rel.split(sep).join("/");
	return unix.startsWith("./") ? unix.slice(2) : unix;
}

function matchPathPattern(cwd: string, targetPath: string, pattern: string): boolean {
	const rel = normalizeRelativePath(cwd, targetPath);
	const rx = globToRegExp(pattern);
	if (rx.test(rel)) return true;
	const base = rel.split("/").pop();
	if (base && !pattern.includes("/") && rx.test(base)) return true;
	return false;
}

/** Extracts target file paths referenced by a tool call input (including Hashline patches and MV targets). */
export function extractToolTargetPaths(toolName: string, input: unknown): string[] {
	if (!input || typeof input !== "object") return [];
	const rec = input as Record<string, unknown>;
	const paths = new Set<string>();
	const addPath = (value: unknown) => {
		if (typeof value === "string" && value.trim().length > 0) {
			paths.add(value.trim());
		}
	};

	if ((toolName === "edit" || toolName === "hashline_edit") && typeof rec.input === "string") {
		try {
			for (const entry of parsePatch(rec.input)) {
				addPath(entry.path);
				for (const op of entry.operations) {
					if (op.kind === "move") {
						addPath(op.destination);
					}
				}
			}
		} catch {
			// Fall back to header/move scanning so malformed patches cannot bypass path policy.
			const headerRx = /^\[([^\r\n]+)#[A-F0-9]{4}\]$/gm;
			let headerMatch: RegExpExecArray | null = headerRx.exec(rec.input);
			while (headerMatch) {
				addPath(headerMatch[1]);
				headerMatch = headerRx.exec(rec.input);
			}
			const moveRx = /^MV\s+(.+)$/gm;
			let moveMatch: RegExpExecArray | null = moveRx.exec(rec.input);
			while (moveMatch) {
				const rawDest = moveMatch[1].trim();
				if (rawDest.startsWith('"')) {
					try {
						const decoded: unknown = JSON.parse(rawDest);
						addPath(typeof decoded === "string" ? decoded : rawDest);
					} catch {
						addPath(rawDest);
					}
				} else {
					addPath(rawDest);
				}
				moveMatch = moveRx.exec(rec.input);
			}
		}
	}

	addPath(rec.path);
	addPath(rec.file_path);
	addPath(rec.newPath);
	if (Array.isArray(rec.paths)) {
		for (const item of rec.paths) addPath(item);
	}

	return [...paths];
}

export function evaluateProjectPolicy(
	policy: ProjectPermissionPolicy,
	input: {
		toolName: string;
		kind: "read" | "file_change" | "command" | "permission";
		cwd: string;
		command?: string;
		paths?: readonly string[];
	},
): PolicyDecision {
	// 1. Deny commands always win first
	if (input.command) {
		for (const pattern of policy.denyCommands) {
			if (matchCommandPattern(input.command, pattern)) {
				return {
					decision: "deny",
					reason: `プロジェクトポリシー（.hasilan-code/policy.json）の denyCommands "${pattern}" に一致したため、コマンド実行を拒否しました。`,
				};
			}
		}
	}

	// 2. Deny paths always win (for both read and write)
	if (input.paths?.length) {
		for (const filePath of input.paths) {
			for (const pattern of policy.denyPaths) {
				if (matchPathPattern(input.cwd, filePath, pattern)) {
					return {
						decision: "deny",
						reason: `プロジェクトポリシー（.hasilan-code/policy.json）の denyPaths "${pattern}" に一致したため、"${filePath}" へのアクセスを拒否しました。`,
					};
				}
			}
		}
		// 3. Read-only paths block file mutations
		if (input.kind === "file_change") {
			for (const filePath of input.paths) {
				for (const pattern of policy.readOnlyPaths) {
					if (matchPathPattern(input.cwd, filePath, pattern)) {
						return {
							decision: "deny",
							reason: `プロジェクトポリシー（.hasilan-code/policy.json）の readOnlyPaths "${pattern}" に一致したため、"${filePath}" の変更を拒否しました。`,
						};
					}
				}
			}
		}
	}

	// 4. Allow commands skip interactive approval prompts
	if (input.command) {
		for (const pattern of policy.allowCommands) {
			if (matchCommandPattern(input.command, pattern)) {
				return {
					decision: "allow",
					reason: `Matched allowCommands "${pattern}"`,
				};
			}
		}
	}

	return { decision: "default" };
}
