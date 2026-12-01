export interface DiffStats {
	additions: number;
	deletions: number;
}

/** Counts added and deleted lines in a unified diff snippet, ignoring file headers. */
export function countDiffStats(diff: string): DiffStats {
	let additions = 0;
	let deletions = 0;
	for (const line of diff.split(/\r?\n/)) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) additions += 1;
		else if (line.startsWith("-")) deletions += 1;
	}
	return { additions, deletions };
}
