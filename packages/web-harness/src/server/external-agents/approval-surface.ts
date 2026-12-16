import { randomUUID } from "node:crypto";
import type {
	ExternalApprovalChoice,
	ExternalApprovalQuestion,
	ExternalApprovalSurface,
} from "../../shared/surfaces.ts";
import { HarnessError } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";

export interface ExternalApprovalDraft {
	runtime: "native" | "codex-app-server" | "acp";
	requestKind: "command" | "file_change" | "permission" | "user_input";
	title: string;
	reason?: string;
	command?: string;
	cwd?: string;
	paths?: string[];
	diffPreview?: string;
	choices?: ExternalApprovalChoice[];
	questions?: ExternalApprovalQuestion[];
}

export type ExternalApprovalOutcome =
	| { status: "choice"; choiceId: string }
	| { status: "answers"; answers: Record<string, string[]> }
	| { status: "cancelled"; reason?: string };

export function requestExternalDecision(
	surfaces: SurfaceManager,
	sessionId: string,
	draft: ExternalApprovalDraft,
	signal?: AbortSignal,
): Promise<ExternalApprovalOutcome> {
	const surfaceId = `ext-${randomUUID()}`;
	const now = new Date().toISOString();
	const surface: ExternalApprovalSurface = {
		kind: "external_approval",
		surfaceId,
		sessionId,
		runId: surfaces.getRunId(sessionId),
		runtime: draft.runtime,
		requestKind: draft.requestKind,
		title: draft.title,
		...(draft.reason ? { reason: draft.reason } : {}),
		...(draft.command ? { command: draft.command } : {}),
		...(draft.cwd ? { cwd: draft.cwd } : {}),
		...(draft.paths?.length ? { paths: [...draft.paths] } : {}),
		...(draft.diffPreview ? { diffPreview: draft.diffPreview } : {}),
		status: "pending",
		...(draft.choices?.length ? { choices: structuredClone(draft.choices) } : {}),
		...(draft.questions?.length ? { questions: structuredClone(draft.questions) } : {}),
		createdAt: now,
		updatedAt: now,
	};
	surfaces.upsert(sessionId, surface, false);

	return surfaces.waitForDecision<ExternalApprovalOutcome>(sessionId, surfaceId, {
		signal,
		onCancel: (reason) => {
			if (surface.status === "pending") {
				surface.status = "cancelled";
				surface.completedAt = new Date().toISOString();
				surfaces.upsert(sessionId, surface, true);
			}
			return { status: "cancelled", reason: reason ?? "Aborted" };
		},
	});
}

export function registerExternalApprovalSurfaceHandler(surfaces: SurfaceManager): () => void {
	return surfaces.registerHandler<ExternalApprovalSurface>("external_approval", {
		onRestore(surface) {
			if (surface.status === "pending") {
				surface.status = "cancelled";
			}
			return surface;
		},
		handleAction({ sessionId, surface, action, store }) {
			if (surface.status !== "pending") {
				throw new HarnessError("この確認はすでに処理されています。", 409);
			}
			if (action.type === "respond_external_approval") {
				if (surface.requestKind === "user_input") {
					throw new HarnessError("この確認は回答の送信が必要です。", 400);
				}
				const choice = surface.choices?.find((entry) => entry.id === action.choiceId);
				if (!choice) {
					throw new HarnessError("選択された応答オプションが見つかりません。", 400);
				}
				surface.status = "resolved";
				surface.selectedChoiceId = choice.id;
				surface.selectedChoiceLabel = choice.label;
				surface.completedAt = new Date().toISOString();
				const saved = store.upsert(sessionId, surface, true);
				store.resolveDecision<ExternalApprovalOutcome>(sessionId, surface.surfaceId, {
					status: "choice",
					choiceId: choice.id,
				});
				return saved;
			}
			if (action.type === "submit_external_input") {
				if (surface.requestKind !== "user_input") {
					throw new HarnessError("この確認は承認操作のみに対応しています。", 400);
				}
				const secretIds = new Set((surface.questions ?? []).filter((q) => q.isSecret).map((q) => q.id));
				const sanitized: Record<string, string[]> = {};
				for (const [qId, vals] of Object.entries(action.answers)) {
					sanitized[qId] = secretIds.has(qId)
						? vals.some((v) => String(v).length > 0)
							? ["***"]
							: []
						: vals.map((v) => String(v));
				}
				surface.status = "resolved";
				surface.answers = sanitized;
				surface.completedAt = new Date().toISOString();
				const saved = store.upsert(sessionId, surface, true);
				store.resolveDecision<ExternalApprovalOutcome>(sessionId, surface.surfaceId, {
					status: "answers",
					answers: structuredClone(action.answers),
				});
				return saved;
			}
			if (action.type === "cancel_external_approval") {
				surface.status = "cancelled";
				surface.completedAt = new Date().toISOString();
				const saved = store.upsert(sessionId, surface, true);
				store.resolveDecision<ExternalApprovalOutcome>(sessionId, surface.surfaceId, {
					status: "cancelled",
					reason: action.reason ?? "Cancelled by user",
				});
				return saved;
			}
			throw new HarnessError("この操作には対応していません。", 400);
		},
		onAbort(sessionId, surface, store) {
			if (surface.status === "pending") {
				surface.status = "cancelled";
				surface.completedAt = new Date().toISOString();
				store.upsert(sessionId, surface, true);
			}
		},
	});
}
