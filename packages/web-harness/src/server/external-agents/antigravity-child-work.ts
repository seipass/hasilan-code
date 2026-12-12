import type { AcpSubagentSessionEvent, AcpSubagentStatus } from "./acp-subagents.ts";

export interface AntigravityChildSessionNode {
	childSessionId: string;
	parentSessionId: string;
	toolCallId: string;
	toolName: string;
	title: string;
	model?: string;
	prompt?: string;
	status: AcpSubagentStatus;
	result?: string;
	startedAt: string;
	updatedAt: string;
}

const SUBAGENT_TOOL_NAMES = new Set([
	"subagent",
	"start_subagent",
	"invoke_subagent",
	"swarm",
	"post_message",
	"read_board",
	"swarm_wait",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function firstString(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
	if (!record) return undefined;
	for (const key of keys) {
		const val = record[key];
		if (typeof val === "string" && val.trim().length > 0) return val.trim();
	}
	return undefined;
}

function extractTextFromContent(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const entry of content) {
		const rec = asRecord(entry);
		const inner = asRecord(rec?.content);
		if (inner?.type === "text" && typeof inner.text === "string" && inner.text.trim()) {
			parts.push(inner.text.trim());
		} else if (rec?.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text.trim());
		}
	}
	return parts.length > 0 ? parts.join("\n") : undefined;
}

function mapToolStatus(status: unknown): AcpSubagentStatus {
	if (status === "completed") return "completed";
	if (status === "failed") return "failed";
	if (status === "cancelled") return "cancelled";
	return "running";
}

/**
 * Tracks live Antigravity subagent and Swarm child-session activity from tool calls,
 * emitting normalized `AcpSubagentSessionEvent` records and maintaining a live child tree.
 */
export class AntigravityChildWorkTracker {
	private readonly childrenById = new Map<string, AntigravityChildSessionNode>();
	private readonly childIdByToolCallId = new Map<string, string>();

	observeToolCall(input: {
		parentSessionId: string;
		toolCallId: string;
		toolName: string;
		update: Record<string, unknown>;
	}): AcpSubagentSessionEvent[] {
		if (!SUBAGENT_TOOL_NAMES.has(input.toolName)) return [];

		const rawInput = asRecord(input.update.rawInput);
		const rawOutput = asRecord(input.update.rawOutput);
		const now = new Date().toISOString();

		const explicitChildId =
			firstString(rawOutput, ["sessionId", "session_id", "childSessionId", "agentId", "workerId", "member_id"]) ??
			firstString(rawInput, [
				"sessionId",
				"session_id",
				"childSessionId",
				"agentId",
				"workerId",
				"member_id",
				"name",
			]);

		const existingChildId = this.childIdByToolCallId.get(input.toolCallId);
		const childSessionId = explicitChildId ?? existingChildId ?? `agy-child:${input.toolCallId}`;
		this.childIdByToolCallId.set(input.toolCallId, childSessionId);

		// If the toolCallId was previously registered under a synthetic ID and now we got the real ID, migrate it.
		if (existingChildId && explicitChildId && existingChildId !== explicitChildId) {
			const prev = this.childrenById.get(existingChildId);
			if (prev) {
				this.childrenById.delete(existingChildId);
				this.childrenById.set(explicitChildId, { ...prev, childSessionId: explicitChildId });
			}
		}

		const prompt = firstString(rawInput, ["prompt", "task", "instruction", "message", "description"]);
		const model = firstString(rawInput, ["model", "modelId"]) ?? firstString(rawOutput, ["model", "modelId"]);
		const title =
			firstString(rawInput, ["title", "name", "role", "agentName"]) ??
			(typeof input.update.title === "string" && input.update.title.trim()
				? input.update.title.trim()
				: input.toolName);
		const status = mapToolStatus(input.update.status);
		const result =
			firstString(rawOutput, ["result", "output", "summary", "combinedOutput", "combined_output", "message"]) ??
			extractTextFromContent(input.update.content);

		const previous = this.childrenById.get(childSessionId);
		const node: AntigravityChildSessionNode = {
			childSessionId,
			parentSessionId: input.parentSessionId,
			toolCallId: input.toolCallId,
			toolName: input.toolName,
			title: previous?.title && title === input.toolName ? previous.title : title,
			...((model ?? previous?.model) ? { model: model ?? previous?.model } : {}),
			...((prompt ?? previous?.prompt) ? { prompt: prompt ?? previous?.prompt } : {}),
			status,
			...((result ?? previous?.result) ? { result: result ?? previous?.result } : {}),
			startedAt: previous?.startedAt ?? now,
			updatedAt: now,
		};
		this.childrenById.set(childSessionId, node);

		const events: AcpSubagentSessionEvent[] = [];
		if (!previous && prompt) {
			events.push({
				type: "delegation",
				childSessionId,
				parentSessionId: input.parentSessionId,
				delegationId: input.toolCallId,
				prompt,
			});
		}
		events.push({
			type: "state",
			childSessionId,
			parentSessionId: input.parentSessionId,
			status,
			result: result ?? null,
			title: node.model ? `${node.title} (${node.model})` : node.title,
		});
		return events;
	}

	getSnapshot(): AntigravityChildSessionNode[] {
		return [...this.childrenById.values()];
	}

	clear(): void {
		this.childrenById.clear();
		this.childIdByToolCallId.clear();
	}
}
