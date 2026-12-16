import { lstatSync, realpathSync } from "node:fs";
import * as path from "node:path";
import type { ExternalApprovalMode } from "../../shared/external-agents.ts";

export type AcpPermissionDisposition = "allow" | "ask" | "deny";
export type AcpChangedPaths = ReadonlyArray<string> | "unknown";

const MAX_ACP_CHANGED_PATHS = 256;
export const ACP_RAW_INPUT_PATH_KEYS = ["path", "filePath", "file_path"] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function resolvePermissionPath(target: string, cwd: string | null): string | undefined {
	if (target.trim().length === 0) return undefined;
	if (path.isAbsolute(target)) return target;
	if (cwd === null || cwd.trim().length === 0) return undefined;
	return `${cwd}${cwd.endsWith(path.sep) ? "" : path.sep}${target}`;
}

function pathIsWithinRoot(target: string, root: string): boolean {
	const relative = path.relative(root, target);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Canonicalize existing ancestors via `realpathSync.native` + `lstatSync` so symlink escapes
 * on not-yet-created files are caught. Fails closed (`undefined`) on any unexpected error.
 */
export function acpCanonicalPathForContainment(target: string): string | undefined {
	let candidate = target;
	const missingSuffix: string[] = [];

	while (true) {
		try {
			return path.resolve(realpathSync.native(candidate), ...missingSuffix);
		} catch (cause) {
			if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
				return undefined;
			}
		}

		try {
			lstatSync(candidate);
			return undefined;
		} catch (cause) {
			if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
				return undefined;
			}
		}

		const parent = path.dirname(candidate);
		if (parent === candidate) return undefined;
		missingSuffix.unshift(path.basename(candidate));
		candidate = parent;
	}
}

function checkablePath(value: unknown): string | undefined {
	if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
		return undefined;
	}
	if (path.isAbsolute(value)) return value;
	if (value.startsWith("~") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return undefined;
	if (path.sep === "/" && value.includes("\\")) return undefined;
	return value;
}

export function mergeAcpChangedPaths(
	left: AcpChangedPaths | undefined,
	right: AcpChangedPaths | undefined,
): AcpChangedPaths {
	if (left === "unknown" || right === "unknown") return "unknown";
	if (!left || left.length === 0) return right ?? [];
	if (!right || right.length === 0) return left;
	const merged = [...new Set([...left, ...right])];
	return merged.length > MAX_ACP_CHANGED_PATHS ? "unknown" : merged;
}

/**
 * Extract every file path a tool call touches (locations, v1/v2 diffs, rawInput path keys).
 * Any malformed or unknown part yields `"unknown"` (fail closed).
 */
export function acpChangedPathsOfToolCall(toolCall: {
	readonly locations?: unknown;
	readonly content?: unknown;
	readonly rawInput?: unknown;
}): AcpChangedPaths {
	const paths = new Set<string>();
	let complete = true;
	const requirePath = (value: unknown) => {
		const checked = checkablePath(value);
		if (checked === undefined) complete = false;
		else paths.add(checked);
	};

	const { locations, content, rawInput } = toolCall;
	if (Array.isArray(locations)) {
		for (const location of locations) {
			requirePath(asRecord(location)?.path);
		}
	} else if (locations !== undefined && locations !== null) {
		complete = false;
	}

	if (Array.isArray(content)) {
		for (const value of content) {
			const entry = asRecord(value);
			if (entry?.type === "content" || entry?.type === "terminal") continue;
			if (entry?.type !== "diff") {
				complete = false;
				continue;
			}
			if (entry.changes === undefined || entry.changes === null) {
				requirePath(entry.path);
				continue;
			}
			if (!Array.isArray(entry.changes)) {
				complete = false;
				continue;
			}
			if (entry.path !== undefined && entry.path !== null) requirePath(entry.path);
			for (const changeVal of entry.changes) {
				const change = asRecord(changeVal);
				switch (change?.operation) {
					case "move":
						requirePath(change.oldPath);
						requirePath(change.path);
						break;
					case "add":
					case "delete":
					case "modify":
					case "copy":
						requirePath(change.path);
						break;
					default:
						complete = false;
				}
			}
		}
	} else if (content !== undefined && content !== null) {
		complete = false;
	}

	const input = asRecord(rawInput);
	if (input !== undefined) {
		for (const key of ACP_RAW_INPUT_PATH_KEYS) {
			const value = input[key];
			if (value !== undefined && value !== null) requirePath(value);
		}
	}

	return complete && paths.size <= MAX_ACP_CHANGED_PATHS ? [...paths] : "unknown";
}

export function acpMutationStaysInWorkspace(
	cwd: string | null,
	changedPaths: AcpChangedPaths,
	extraRoots?: ReadonlyArray<string>,
): boolean {
	if (changedPaths === "unknown" || changedPaths.length === 0) return false;
	const resolvedCwd =
		typeof cwd === "string" && cwd.trim().length > 0 ? (resolvePermissionPath(cwd, process.cwd()) ?? null) : null;
	const roots: string[] = [];
	if (resolvedCwd !== null) {
		const canonicalCwd = acpCanonicalPathForContainment(resolvedCwd);
		if (canonicalCwd !== undefined) roots.push(canonicalCwd);
	}
	for (const extra of extraRoots ?? []) {
		if (typeof extra !== "string" || !extra.trim()) continue;
		const resolved = resolvePermissionPath(extra, resolvedCwd);
		if (!resolved) continue;
		const canonicalRoot = acpCanonicalPathForContainment(resolved);
		if (canonicalRoot !== undefined) roots.push(canonicalRoot);
	}
	if (roots.length === 0) return false;

	for (const changedPath of changedPaths) {
		const resolved = resolvePermissionPath(changedPath, resolvedCwd);
		const canonicalPath = resolved === undefined ? undefined : acpCanonicalPathForContainment(resolved);
		if (canonicalPath === undefined || !roots.some((root) => pathIsWithinRoot(canonicalPath, root))) {
			return false;
		}
	}
	return true;
}

export function isAcpReadKind(toolKind: string): boolean {
	return toolKind === "read" || toolKind === "search" || toolKind === "think";
}

export function isAcpMutationKind(toolKind: string): boolean {
	return toolKind === "edit" || toolKind === "write" || toolKind === "delete" || toolKind === "move";
}

/**
 * Evaluate whether an ACP permission request can be auto-approved under the session's
 * approval mode (`ask` | `auto-edits` | `auto`), enforcing symlink-safe workspace containment
 * for `auto-edits`.
 */
export function acpPermissionDisposition(input: {
	approvalMode: ExternalApprovalMode;
	cwd: string | null;
	toolCall?: Record<string, unknown>;
	subjectType?: string;
	extraRoots?: ReadonlyArray<string>;
}): AcpPermissionDisposition {
	const toolKind =
		input.subjectType === "command"
			? "execute"
			: typeof input.toolCall?.kind === "string"
				? input.toolCall.kind
				: "other";
	if (input.approvalMode === "auto") return "allow";
	if (input.approvalMode === "read-only") {
		return isAcpReadKind(toolKind) ? "allow" : "ask";
	}
	if (input.approvalMode === "auto-edits") {
		if (isAcpReadKind(toolKind)) return "allow";
		if (isAcpMutationKind(toolKind)) {
			const changedPaths = input.toolCall ? acpChangedPathsOfToolCall(input.toolCall) : "unknown";
			return acpMutationStaysInWorkspace(input.cwd, changedPaths, input.extraRoots) ? "allow" : "ask";
		}
		return "ask";
	}
	return "ask";
}
