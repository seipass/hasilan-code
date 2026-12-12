export type AcpSubagentStatus = "running" | "completed" | "failed" | "cancelled";

export type AcpSubagentSessionEvent =
	| {
			readonly type: "state";
			readonly childSessionId: string;
			readonly parentSessionId: string;
			readonly status?: AcpSubagentStatus;
			readonly result: string | null;
			readonly title?: string | null;
	  }
	| {
			readonly type: "delegation";
			readonly childSessionId: string;
			readonly parentSessionId: string | null;
			readonly delegationId: string;
			readonly prompt: string;
	  };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decodes ACP v2 `subagent_update` and `session_message` notifications into normalized
 * subagent lifecycle and delegation events.
 */
export function extractAcpSubagentSessionEvent(
	parentSessionId: string,
	update: unknown,
): AcpSubagentSessionEvent | undefined {
	if (!isRecord(update)) return undefined;
	const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

	if (kind === "subagent_update") {
		const childSessionId = typeof update.sessionId === "string" ? update.sessionId : "";
		if (!childSessionId) return undefined;
		const title = typeof update.title === "string" ? update.title : undefined;
		const description = typeof update.description === "string" ? update.description : undefined;
		const rawState = isRecord(update.state) ? update.state : null;
		let status: AcpSubagentStatus | undefined;
		let result: string | null = null;
		if (rawState) {
			const stateStr = typeof rawState.state === "string" ? rawState.state : "";
			const stopReason = typeof rawState.stopReason === "string" ? rawState.stopReason : "";
			const errorObj = isRecord(rawState.error) ? rawState.error : undefined;
			const errorMsg = typeof errorObj?.message === "string" ? errorObj.message : null;
			if (stateStr === "running" || stateStr === "requires_action") {
				status = "running";
			} else if (stopReason === "error" || errorMsg) {
				status = "failed";
			} else if (stopReason === "cancelled" || stateStr === "unknown") {
				status = "cancelled";
			} else {
				status = "completed";
			}
			result = errorMsg;
		}
		return {
			type: "state",
			childSessionId,
			parentSessionId,
			...(status ? { status } : {}),
			result,
			...(title !== undefined || description !== undefined ? { title: title ?? description ?? null } : {}),
		};
	}

	if (kind === "session_message") {
		const messageId = typeof update.messageId === "string" ? update.messageId : "";
		if (!messageId) return undefined;
		const senderSessionId = typeof update.senderSessionId === "string" ? update.senderSessionId : undefined;
		const recipientSessionId = typeof update.recipientSessionId === "string" ? update.recipientSessionId : undefined;
		// Only messages received by the child represent a delegation to it.
		if (
			senderSessionId === parentSessionId ||
			(recipientSessionId !== undefined && recipientSessionId !== parentSessionId)
		) {
			return undefined;
		}
		const content = Array.isArray(update.content) ? update.content : [];
		const prompt = content
			.flatMap((block) =>
				isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
			)
			.join("\n");
		return {
			type: "delegation",
			childSessionId: parentSessionId,
			parentSessionId: senderSessionId ?? null,
			delegationId: messageId,
			prompt,
		};
	}

	return undefined;
}
