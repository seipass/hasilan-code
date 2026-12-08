export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export function stringRecordsEqual(a?: Record<string, string>, b?: Record<string, string>): boolean {
	if (a === b) return true;
	const entriesA = a ? Object.entries(a) : [];
	const entriesB = b ? Object.entries(b) : [];
	if (entriesA.length !== entriesB.length) return false;
	for (const [key, value] of entriesA) {
		if (b?.[key] !== value) return false;
	}
	return true;
}

export function sameKeySet(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
	if (a === b) return true;
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) {
		if (!Object.hasOwn(b, key)) return false;
	}
	return true;
}

const MODEL_KEY_SEPARATOR = "::";

export function encodeModelKey(provider: string, id: string): string {
	return `${encodeURIComponent(provider)}${MODEL_KEY_SEPARATOR}${encodeURIComponent(id)}`;
}

export function parseModelKey(key: string): { provider: string; id: string } | undefined {
	const splitAt = key.indexOf(MODEL_KEY_SEPARATOR);
	if (splitAt <= 0 || splitAt + MODEL_KEY_SEPARATOR.length >= key.length) return undefined;
	try {
		return {
			provider: decodeURIComponent(key.slice(0, splitAt)),
			id: decodeURIComponent(key.slice(splitAt + MODEL_KEY_SEPARATOR.length)),
		};
	} catch {
		return undefined;
	}
}
