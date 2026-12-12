export interface CodexRpcRequester {
	request<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface CodexTurnSummary {
	readonly id: string;
}

export interface CodexRevertResult {
	readonly revertedTurns: number;
	readonly keptTurnId: string;
}

const MAX_TURN_LIST_PAGES = 100;

function extractTurnsPage(raw: unknown): { turns: CodexTurnSummary[]; nextCursor?: string } {
	if (!raw || typeof raw !== "object") return { turns: [] };
	const rec = raw as Record<string, unknown>;
	const list = Array.isArray(rec.turns) ? rec.turns : Array.isArray(rec.data) ? rec.data : [];
	const turns: CodexTurnSummary[] = [];
	for (const item of list) {
		if (item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string") {
			turns.push({ id: (item as Record<string, unknown>).id as string });
		}
	}
	const cursor =
		typeof rec.nextCursor === "string" && rec.nextCursor.length > 0
			? rec.nextCursor
			: typeof rec.next_cursor === "string" && rec.next_cursor.length > 0
				? rec.next_cursor
				: undefined;
	return { turns, nextCursor: cursor };
}

/**
 * Lists all turns in a Codex thread using cursor pagination with repeated-cursor loop detection.
 */
export async function listCodexThreadTurns(rpc: CodexRpcRequester, threadId: string): Promise<CodexTurnSummary[]> {
	const turns: CodexTurnSummary[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | undefined;

	for (let page = 0; page < MAX_TURN_LIST_PAGES; page++) {
		const params: Record<string, unknown> = { threadId };
		if (cursor) params.cursor = cursor;
		const response = await rpc.request("thread/turns/list", params);
		const parsed = extractTurnsPage(response);
		turns.push(...parsed.turns);
		if (!parsed.nextCursor) break;
		if (seenCursors.has(parsed.nextCursor)) {
			throw new Error(`Codex thread/turns/list returned a repeated pagination cursor: ${parsed.nextCursor}`);
		}
		seenCursors.add(parsed.nextCursor);
		cursor = parsed.nextCursor;
	}
	return turns;
}

/**
 * Computes how many trailing turns follow `keptTurnId` from a known chronological turn list
 * and reverts them via `thread/revert`. Idempotent: 0 trailing turns is a safe no-op.
 */
export async function revertCodexThreadFromKnownTurns(
	rpc: CodexRpcRequester,
	threadId: string,
	turns: readonly CodexTurnSummary[],
	keptTurnId: string,
): Promise<CodexRevertResult> {
	const keptIndex = turns.findIndex((turn) => turn.id === keptTurnId);
	if (keptIndex === -1) {
		throw new Error(`Turn "${keptTurnId}" not found in Codex thread "${threadId}".`);
	}
	const numTurns = turns.length - 1 - keptIndex;
	if (numTurns <= 0) {
		return { revertedTurns: 0, keptTurnId };
	}
	await rpc.request("thread/revert", { threadId, numTurns });
	return { revertedTurns: numTurns, keptTurnId };
}

/**
 * Idempotently rewinds a Codex thread back to `keptTurnId` by paginating `thread/turns/list`
 * and invoking `thread/revert` for any trailing turns.
 */
export async function revertCodexThreadAfterTurn(
	rpc: CodexRpcRequester,
	threadId: string,
	keptTurnId: string,
): Promise<CodexRevertResult> {
	const turns = await listCodexThreadTurns(rpc, threadId);
	return revertCodexThreadFromKnownTurns(rpc, threadId, turns, keptTurnId);
}
