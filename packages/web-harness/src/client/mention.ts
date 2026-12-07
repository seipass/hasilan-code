export interface ActiveMention {
	start: number;
	end: number;
	query: string;
}

export interface MentionFileEntry {
	name: string;
	path: string;
	kind: "file" | "directory" | "symlink";
	size?: number;
}

/**
 * Finds an active `@query` token immediately before the caret.
 * Requires `@` to sit at the start of the text or after whitespace so emails
 * like `user@example.com` do not open the mention picker.
 */
export function findActiveMention(text: string, caret: number): ActiveMention | undefined {
	const clamped = Math.max(0, Math.min(caret, text.length));
	let start = clamped;
	while (start > 0 && !/\s/.test(text[start - 1])) start -= 1;
	if (text[start] !== "@") return undefined;
	if (start > 0 && !/\s/.test(text[start - 1])) return undefined;
	const query = text.slice(start + 1, clamped);
	if (query.includes("@")) return undefined;
	return { start, end: clamped, query };
}

/** Replaces the active `@query` token with `@<path> ` and returns the updated caret position. */
export function applyMention(
	text: string,
	mention: Pick<ActiveMention, "start" | "end">,
	path: string,
): { text: string; caret: number } {
	const inserted = `@${path} `;
	const nextText = text.slice(0, mention.start) + inserted + text.slice(mention.end);
	return { text: nextText, caret: mention.start + inserted.length };
}

/** Splits a relative path into its filename and muted parent directory prefix. */
export function splitRelativePath(path: string): { name: string; dir: string } {
	const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
	const slash = normalized.lastIndexOf("/");
	if (slash < 0) return { name: normalized, dir: "" };
	return { name: normalized.slice(slash + 1), dir: normalized.slice(0, slash) };
}

function isHiddenEntry(entry: MentionFileEntry): boolean {
	return entry.name.startsWith(".") || entry.path.split("/").some((segment) => segment.startsWith("."));
}

/** Pushes dotfiles/dotdirs below regular entries unless the user explicitly queries a dot-prefixed name. */
export function sortMentionEntries(entries: readonly MentionFileEntry[], query: string): MentionFileEntry[] {
	if (query.trim().startsWith(".")) return [...entries];
	const visible: MentionFileEntry[] = [];
	const hidden: MentionFileEntry[] = [];
	for (const entry of entries) {
		if (isHiddenEntry(entry)) hidden.push(entry);
		else visible.push(entry);
	}
	return [...visible, ...hidden];
}
