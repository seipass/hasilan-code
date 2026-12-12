import { fileURLToPath } from "node:url";
import type {
	ImportContent,
	ImportedRecord,
	ImportedTranscript,
	SessionImportMessage,
} from "../../shared/session-import.ts";
import { record, string } from "./common.ts";

interface ProtoField {
	fieldNumber: number;
	wireType: number;
	varint?: bigint;
	bytes?: Uint8Array;
}

function readVarint(buf: Uint8Array, pos: number): [bigint, number] | undefined {
	let val = 0n;
	let shift = 0n;
	while (pos < buf.length) {
		const b = buf[pos++]!;
		val |= BigInt(b & 0x7f) << shift;
		if ((b & 0x80) === 0) return [val, pos];
		shift += 7n;
		if (shift > 63n) return undefined;
	}
	return undefined;
}

export function decodeProtoFields(buf: Uint8Array): ProtoField[] {
	const fields: ProtoField[] = [];
	let pos = 0;
	while (pos < buf.length) {
		const tagRes = readVarint(buf, pos);
		if (!tagRes) break;
		const [tag, p1] = tagRes;
		pos = p1;
		const fieldNumber = Number(tag >> 3n);
		const wireType = Number(tag & 7n);
		if (fieldNumber <= 0) break;
		if (wireType === 0) {
			const valRes = readVarint(buf, pos);
			if (!valRes) break;
			fields.push({ fieldNumber, wireType, varint: valRes[0] });
			pos = valRes[1];
		} else if (wireType === 1) {
			if (pos + 8 > buf.length) break;
			fields.push({ fieldNumber, wireType, bytes: buf.subarray(pos, pos + 8) });
			pos += 8;
		} else if (wireType === 2) {
			const lenRes = readVarint(buf, pos);
			if (!lenRes) break;
			const len = Number(lenRes[0]);
			pos = lenRes[1];
			if (len < 0 || pos + len > buf.length) break;
			fields.push({ fieldNumber, wireType, bytes: buf.subarray(pos, pos + len) });
			pos += len;
		} else if (wireType === 5) {
			if (pos + 4 > buf.length) break;
			fields.push({ fieldNumber, wireType, bytes: buf.subarray(pos, pos + 4) });
			pos += 4;
		} else {
			break;
		}
	}
	return fields;
}

function bytesToUtf8(bytes: Uint8Array | undefined): string | undefined {
	if (!bytes || bytes.length === 0) return undefined;
	return Buffer.from(bytes).toString("utf8");
}

function extractTimestampMs(metadataBytes: Uint8Array | undefined): number | undefined {
	if (!metadataBytes || metadataBytes.length === 0) return undefined;
	const metaFields = decodeProtoFields(metadataBytes);
	const tsField = metaFields.find((f) => f.fieldNumber === 1 && f.wireType === 2 && f.bytes);
	if (!tsField?.bytes) return undefined;
	const tsFields = decodeProtoFields(tsField.bytes);
	const seconds = tsFields.find((f) => f.fieldNumber === 1 && f.wireType === 0)?.varint;
	if (seconds === undefined) return undefined;
	const nanos = tsFields.find((f) => f.fieldNumber === 2 && f.wireType === 0)?.varint ?? 0n;
	const ms = Number(seconds) * 1000 + Math.floor(Number(nanos) / 1_000_000);
	return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * Parses Antigravity `workspace_uris` (JSON array of `file://` URIs) into local paths.
 */
export function parseAntigravityWorkspacePaths(rawWorkspaceUris: unknown): string[] {
	if (typeof rawWorkspaceUris !== "string" || !rawWorkspaceUris.trim()) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawWorkspaceUris);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const paths: string[] = [];
	for (const entry of parsed) {
		if (typeof entry !== "string" || !entry.trim()) continue;
		const trimmed = entry.trim();
		if (/^file:\/\//i.test(trimmed)) {
			try {
				paths.push(fileURLToPath(trimmed));
			} catch {
				// Ignore invalid file URI.
			}
		} else {
			paths.push(trimmed);
		}
	}
	return paths;
}

function decodeUserStep(payloadFields: ProtoField[]): string | undefined {
	const userField = payloadFields.find((f) => f.fieldNumber === 19 && f.wireType === 2 && f.bytes);
	if (!userField?.bytes) return undefined;
	const fields = decodeProtoFields(userField.bytes);
	const direct = bytesToUtf8(fields.find((f) => f.fieldNumber === 2 && f.wireType === 2)?.bytes)?.trim();
	if (direct) return direct;

	const itemTexts: string[] = [];
	for (const item of fields) {
		if (item.fieldNumber !== 3 || item.wireType !== 2 || !item.bytes) continue;
		const sub = decodeProtoFields(item.bytes);
		const text = bytesToUtf8(sub.find((f) => f.fieldNumber === 1 && f.wireType === 2)?.bytes)?.trim();
		if (text) itemTexts.push(text);
	}
	return itemTexts.length > 0 ? itemTexts.join("\n") : undefined;
}

function decodePlannerStep(payloadFields: ProtoField[]):
	| {
			text: string;
			thinking?: string;
			toolCalls: Array<{ id: string; name: string; arguments: unknown }>;
	  }
	| undefined {
	const plannerField = payloadFields.find((f) => f.fieldNumber === 20 && f.wireType === 2 && f.bytes);
	if (!plannerField?.bytes) return undefined;
	const fields = decodeProtoFields(plannerField.bytes);

	const modifiedResponse = bytesToUtf8(fields.find((f) => f.fieldNumber === 8 && f.wireType === 2)?.bytes)?.trim();
	const rawResponse = bytesToUtf8(fields.find((f) => f.fieldNumber === 1 && f.wireType === 2)?.bytes)?.trim();
	const text = modifiedResponse || rawResponse || "";
	const thinking = bytesToUtf8(fields.find((f) => f.fieldNumber === 3 && f.wireType === 2)?.bytes)?.trim();

	const toolCalls: Array<{ id: string; name: string; arguments: unknown }> = [];
	for (const tcField of fields) {
		if (tcField.fieldNumber !== 7 || tcField.wireType !== 2 || !tcField.bytes) continue;
		const sub = decodeProtoFields(tcField.bytes);
		const id = bytesToUtf8(sub.find((f) => f.fieldNumber === 1 && f.wireType === 2)?.bytes)?.trim();
		const name = bytesToUtf8(sub.find((f) => f.fieldNumber === 2 && f.wireType === 2)?.bytes)?.trim();
		const argsRaw = bytesToUtf8(sub.find((f) => f.fieldNumber === 3 && f.wireType === 2)?.bytes)?.trim();
		if (!name) continue;
		let parsedArgs: unknown = {};
		if (argsRaw) {
			try {
				parsedArgs = JSON.parse(argsRaw);
			} catch {
				parsedArgs = { raw: argsRaw };
			}
		}
		toolCalls.push({
			id: id || `agy-call-${toolCalls.length + 1}`,
			name,
			arguments: parsedArgs,
		});
	}

	if (!text && !thinking && toolCalls.length === 0) return undefined;
	return { text, ...(thinking ? { thinking } : {}), toolCalls };
}

export interface AntigravityDbSnapshot {
	summary?: Record<string, unknown>;
	steps: Array<{
		idx: number;
		step_type: number;
		status: number;
		metadataBase64?: string;
		payloadBase64?: string;
	}>;
}

export function parseAntigravityTranscript(
	rawSnapshot: unknown,
	sourceSessionId: string,
	warnings: string[],
): ImportedTranscript {
	const snap = record(rawSnapshot);
	const summary = record(snap.summary);
	const rawSteps = Array.isArray(snap.steps) ? snap.steps : [];
	const workspacePaths = parseAntigravityWorkspacePaths(summary.workspace_uris);
	const cwd = workspacePaths[0];
	const title = string(summary.title) || string(summary.preview) || `Antigravity (${sourceSessionId.slice(0, 8)})`;

	const messages: SessionImportMessage[] = [];
	const records: ImportedRecord[] = [];

	for (const rawStep of rawSteps) {
		const step = record(rawStep);
		const idx = typeof step.idx === "number" ? step.idx : messages.length;
		const stepType = typeof step.step_type === "number" ? step.step_type : 0;
		const payloadB64 = typeof step.payloadBase64 === "string" ? step.payloadBase64 : "";
		if (!payloadB64) continue;

		const payloadBuf = Buffer.from(payloadB64, "base64");
		const payloadFields = decodeProtoFields(payloadBuf);
		const metadataB64 = typeof step.metadataBase64 === "string" ? step.metadataBase64 : "";
		const metaBuf = metadataB64
			? Buffer.from(metadataB64, "base64")
			: payloadFields.find((f) => f.fieldNumber === 5 && f.wireType === 2)?.bytes;
		const timestamp = extractTimestampMs(metaBuf);
		const recordId = `agy-step-${idx}`;

		if (stepType === 14) {
			const text = decodeUserStep(payloadFields);
			if (!text) continue;
			const msg: SessionImportMessage = {
				role: "user",
				text,
				...(timestamp ? { timestamp } : {}),
				content: [{ type: "text", text }],
				origin: { recordId, active: true },
			};
			messages.push(msg);
			records.push({ id: recordId, raw: { idx, stepType, role: "user", text }, messages: [msg] });
		} else if (stepType === 15) {
			const decoded = decodePlannerStep(payloadFields);
			if (!decoded) continue;
			const content: ImportContent[] = [];
			if (decoded.thinking) {
				content.push({ type: "thinking", thinking: decoded.thinking });
			}
			if (decoded.text) {
				content.push({ type: "text", text: decoded.text });
			}
			for (const tc of decoded.toolCalls) {
				content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments });
			}
			const summaryText =
				decoded.text ||
				(decoded.toolCalls.length > 0
					? decoded.toolCalls.map((tc) => `[tool: ${tc.name}]`).join(" ")
					: decoded.thinking?.slice(0, 120) || "");
			const msg: SessionImportMessage = {
				role: "assistant",
				text: summaryText,
				...(timestamp ? { timestamp } : {}),
				content,
				origin: { recordId, active: true },
			};
			messages.push(msg);
			records.push({
				id: recordId,
				raw: { idx, stepType, role: "assistant", text: decoded.text, toolCalls: decoded.toolCalls.length },
				messages: [msg],
			});
		}
	}

	if (messages.length === 0) {
		const preview = string(summary.preview);
		if (preview) {
			warnings.push("会話ステップ本体が見つからなかったため、サマリープレビューから履歴を復元しました。");
			messages.push({
				role: "user",
				text: preview,
				content: [{ type: "text", text: preview }],
				origin: { recordId: "agy-preview", active: true },
			});
		} else {
			warnings.push("Antigravity の会話ステップを読み取れませんでした。");
		}
	}

	return {
		source: "antigravity",
		sourceSessionId,
		title,
		...(cwd ? { cwd } : {}),
		messages,
		warnings,
		records,
	};
}
