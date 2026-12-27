import type { AgentMessage } from "@hasilan-code/pi-agent-core";
import type { SessionManager } from "@hasilan-code/pi-coding-agent";

const CONTEXT_TYPE = "harness-runtime-context";

/**
 * Runs after SDK request preparation, so compaction and restored branches are already reflected.
 * Injects a single ephemeral snapshot at the tail without persisting entries to the transcript,
 * keeping the JSONL log clean and the conversation prefix 100% cache-stable across turns.
 */
export function appendRuntimeContext(
	_manager: SessionManager,
	messages: AgentMessage[],
	sections: readonly string[],
): AgentMessage[] {
	let filtered = messages;
	if (messages.some((message) => message.role === "custom" && message.customType === CONTEXT_TYPE)) {
		filtered = messages.filter((message) => !(message.role === "custom" && message.customType === CONTEXT_TYPE));
	}
	if (sections.length === 0) return filtered;
	return [
		...filtered,
		{
			role: "custom",
			customType: CONTEXT_TYPE,
			content: sections.join("\n\n"),
			display: false,
			timestamp: 0,
		},
	];
}
