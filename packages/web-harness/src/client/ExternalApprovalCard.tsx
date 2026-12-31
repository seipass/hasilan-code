import { type ReactNode, useEffect, useState } from "react";
import type { ExternalApprovalQuestion, ExternalApprovalSurface, SurfaceAction } from "../shared/surfaces.ts";
import { errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import "./ExternalApprovalCard.css";

const DIFF_COLLAPSED_LINES = 24;
const URL_SPLIT_PATTERN = /(https?:\/\/[^\s<>"'`]+)/g;

function buildInitialDraftAnswers(
	questions?: readonly ExternalApprovalQuestion[],
): Record<string, { selected: string; custom: string }> {
	const initial: Record<string, { selected: string; custom: string }> = {};
	for (const q of questions ?? []) {
		if (q.options && q.options.length > 0) {
			const defaultOption =
				q.defaultValue !== undefined ? q.options.find((opt) => opt.label === q.defaultValue)?.label : undefined;
			const selected = defaultOption ?? (q.required === false ? "" : (q.options[0]?.label ?? ""));
			const custom =
				defaultOption === undefined && q.defaultValue !== undefined && q.isOther ? q.defaultValue : "";
			initial[q.id] = { selected, custom };
		} else {
			initial[q.id] = { selected: "", custom: q.defaultValue ?? "" };
		}
	}
	return initial;
}

function parseDiffLines(patch: string): { kind: "add" | "remove" | "meta" | "context"; text: string }[] {
	const result: { kind: "add" | "remove" | "meta" | "context"; text: string }[] = [];
	for (const line of patch.split(/\r?\n/)) {
		if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("@@ ")) {
			result.push({ kind: "meta", text: line });
		} else if (line.startsWith("+")) {
			result.push({ kind: "add", text: line });
		} else if (line.startsWith("-")) {
			result.push({ kind: "remove", text: line });
		} else {
			result.push({ kind: "context", text: line });
		}
	}
	return result;
}

function renderLinkedReason(reason: string): ReactNode {
	const parts = reason.split(URL_SPLIT_PATTERN);
	if (parts.length <= 1) return reason;
	return parts.map((segment, index) => {
		if (index % 2 === 1 && /^https?:\/\//i.test(segment)) {
			const cleaned = segment.replace(/[.,;!?。，、）」』)\]}]+$/u, "");
			const trailing = segment.slice(cleaned.length);
			return (
				<span key={index}>
					<a
						className="ext-approval-link"
						href={cleaned}
						target="_blank"
						rel="noopener noreferrer"
					>
						{cleaned}
					</a>
					{trailing}
				</span>
			);
		}
		return segment;
	});
}

function runtimeBadge(runtime: ExternalApprovalSurface["runtime"]): string {
	if (runtime === "native") return "hCode";
	return runtime === "codex-app-server" ? "Codex App Server" : "ACP";
}

function kindBadge(kind: ExternalApprovalSurface["requestKind"]): string {
	switch (kind) {
		case "command":
			return "コマンド実行";
		case "file_change":
			return "ファイル変更";
		case "user_input":
			return "追加入力";
		default:
			return "操作許可";
	}
}

export function ExternalApprovalCard({
	surface,
	onAction,
	onFile,
}: {
	surface: ExternalApprovalSurface;
	onAction: (surfaceId: string, action: SurfaceAction) => Promise<void>;
	onFile?: (path: string) => void;
}) {
	const [submitting, setSubmitting] = useState(false);
	const [copiedCommand, setCopiedCommand] = useState(false);
	const [diffExpanded, setDiffExpanded] = useState(false);
	const [error, setError] = useState<string>();
	const [draftAnswers, setDraftAnswers] = useState<Record<string, { selected: string; custom: string }>>(() =>
		buildInitialDraftAnswers(surface.questions),
	);

	useEffect(() => {
		setDraftAnswers(buildInitialDraftAnswers(surface.questions));
		setDiffExpanded(false);
		setError(undefined);
	}, [surface.surfaceId]);

	async function sendChoice(choiceId: string) {
		if (submitting || surface.status !== "pending") return;
		setSubmitting(true);
		setError(undefined);
		try {
			await onAction(surface.surfaceId, { type: "respond_external_approval", choiceId });
		} catch (reason) {
			setError(errorMessage(reason));
		} finally {
			setSubmitting(false);
		}
	}

	async function cancelCard() {
		if (submitting || surface.status !== "pending") return;
		setSubmitting(true);
		setError(undefined);
		try {
			await onAction(surface.surfaceId, { type: "cancel_external_approval" });
		} catch (reason) {
			setError(errorMessage(reason));
		} finally {
			setSubmitting(false);
		}
	}

	async function submitAnswers(event: React.FormEvent) {
		event.preventDefault();
		if (submitting || surface.status !== "pending") return;
		const answers: Record<string, string[]> = {};
		for (const q of surface.questions ?? []) {
			const entry = draftAnswers[q.id] ?? { selected: "", custom: "" };
			const value = entry.custom.trim() || entry.selected.trim();
			if (q.required !== false && !value) {
				setError(`「${q.header}」を入力または選択してください。`);
				return;
			}
			answers[q.id] = value ? [value] : [];
		}
		setSubmitting(true);
		setError(undefined);
		try {
			await onAction(surface.surfaceId, { type: "submit_external_input", answers });
		} catch (reason) {
			setError(errorMessage(reason));
		} finally {
			setSubmitting(false);
		}
	}

	const allDiffLines = surface.diffPreview ? parseDiffLines(surface.diffPreview) : [];
	const hasHiddenDiffLines = allDiffLines.length > DIFF_COLLAPSED_LINES;
	const diffLines = diffExpanded ? allDiffLines : allDiffLines.slice(0, DIFF_COLLAPSED_LINES);
	const isPending = surface.status === "pending";

	return (
		<section
			className={`ext-approval-card is-${surface.status}`}
			aria-label={surface.title}
			aria-live={isPending ? "polite" : undefined}
			onKeyDown={(event) => {
				if (!isPending || submitting || event.nativeEvent.isComposing) return;
				if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					void cancelCard();
				}
			}}
		>
			<header className="ext-approval-header">
				<div className="ext-approval-title-group">
					<span className="ext-approval-badge is-runtime">{runtimeBadge(surface.runtime)}</span>
					<span className="ext-approval-badge is-kind">{kindBadge(surface.requestKind)}</span>
					<strong className="ext-approval-title">{surface.title}</strong>
				</div>
				<span className={`ext-approval-status is-${surface.status}`}>
					{surface.status === "pending"
						? "確認待ち"
						: surface.status === "cancelled"
							? "中断"
							: (surface.selectedChoiceLabel ?? "完了")}
				</span>
			</header>

			{surface.reason && <p className="ext-approval-reason">{renderLinkedReason(surface.reason)}</p>}

			{(surface.command || surface.cwd) && (
				<div className="ext-approval-command-wrap">
					{(surface.cwd || surface.command) && (
						<div className="ext-approval-cwd">
							<span className="ext-approval-cwd-text">{surface.cwd || "Command"}</span>
							{surface.command && (
								<button
									type="button"
									className={`ext-approval-copy-btn${copiedCommand ? " is-copied" : ""}`}
									onClick={() => {
										if (!surface.command) return;
										void navigator.clipboard?.writeText(surface.command).then(() => {
											setCopiedCommand(true);
											window.setTimeout(() => setCopiedCommand(false), 1600);
										});
									}}
								>
									<Icon name={copiedCommand ? "check" : "copy"} size="inline" />
									<span>{copiedCommand ? "コピー済み" : "コピー"}</span>
								</button>
							)}
						</div>
					)}
					{surface.command && (
						<pre className="ext-approval-command">
							<code>{surface.command}</code>
						</pre>
					)}
				</div>
			)}

			{surface.paths && surface.paths.length > 0 && (
				<div className="ext-approval-paths">
					{surface.paths.map((filePath) =>
						onFile ? (
							<button
								type="button"
								key={filePath}
								className="ext-approval-path-chip"
								onClick={() => onFile(filePath)}
							>
								{filePath}
							</button>
						) : (
							<span key={filePath} className="ext-approval-path-chip">
								{filePath}
							</span>
						),
					)}
				</div>
			)}

			{diffLines.length > 0 && (
				<div className="ext-approval-diff-wrap">
					<pre className="ext-approval-diff" aria-label="変更内容のプレビュー">
						{diffLines.map((line, index) => (
							<span key={index} className={`ext-approval-diff-line is-${line.kind}`}>
								{line.text || " "}
							</span>
						))}
					</pre>
					{hasHiddenDiffLines && (
						<button
							type="button"
							className="ext-approval-diff-toggle"
							onClick={() => setDiffExpanded((prev) => !prev)}
						>
							{diffExpanded
								? "差分を折りたたむ"
								: `すべて表示 (+${allDiffLines.length - DIFF_COLLAPSED_LINES} 行)`}
						</button>
					)}
				</div>
			)}

			{surface.requestKind === "user_input" && surface.questions && surface.questions.length > 0 && (
				<form className="ext-approval-questions" onSubmit={submitAnswers}>
					{surface.questions.map((q) => {
						const state = draftAnswers[q.id] ?? { selected: "", custom: "" };
						const answered = surface.answers?.[q.id];
						return (
							<div key={q.id} className="ext-approval-question">
								<div className="ext-approval-question-header">
									<span>{q.header}</span>
									{q.required === false && <span className="ext-approval-optional-tag">任意</span>}
								</div>
								<p className="ext-approval-question-text">{q.question}</p>
								{isPending ? (
									<>
										{q.options && q.options.length > 0 && (
											<div className="ext-approval-options" role="radiogroup" aria-label={q.header}>
												{q.options.map((opt) => (
													<button
														key={opt.label}
														type="button"
														className={`ext-approval-option-pill${state.selected === opt.label && !state.custom ? " is-selected" : ""}`}
														aria-checked={state.selected === opt.label && !state.custom}
														role="radio"
														disabled={submitting}
														onClick={() =>
															setDraftAnswers((prev) => {
																const current = prev[q.id] ?? { selected: "", custom: "" };
																const nextSelected =
																	q.required === false && current.selected === opt.label && !current.custom
																		? ""
																		: opt.label;
																return {
																	...prev,
																	[q.id]: { selected: nextSelected, custom: "" },
																};
															})
														}
													>
														<span>{opt.label}</span>
														{opt.description && <small>{opt.description}</small>}
													</button>
												))}
											</div>
										)}
										{(!q.options || q.options.length === 0 || q.isOther) && (
											<input
												className="ext-approval-input"
												type={q.isSecret ? "password" : "text"}
												placeholder={q.options?.length ? "その他の回答を入力…" : "回答を入力…"}
												value={state.custom}
												disabled={submitting}
												onChange={(event) => {
													const nextValue = event.currentTarget.value;
													setDraftAnswers((prev) => ({
														...prev,
														[q.id]: { ...(prev[q.id] ?? { selected: "", custom: "" }), custom: nextValue },
													}));
												}}
											/>
										)}
									</>
								) : (
									<div className="ext-approval-answered">
										回答:{" "}
										{answered?.length
											? q.isSecret
												? "••••••••"
												: answered.join(", ")
											: "（未入力）"}
									</div>
								)}
							</div>
						);
					})}
					{isPending && (
						<div className="ext-approval-footer">
							<button type="submit" className="ext-approval-btn is-primary" disabled={submitting}>
								<Icon name="check" size="inline" />
								<span>回答を送信</span>
							</button>
							<button
								type="button"
								className="ext-approval-btn is-quiet"
								disabled={submitting}
								onClick={() => void cancelCard()}
							>
								キャンセル
							</button>
						</div>
					)}
				</form>
			)}

			{isPending && surface.requestKind !== "user_input" && surface.choices && surface.choices.length > 0 && (
				<div className="ext-approval-footer" role="group" aria-label="承認の選択">
					{surface.choices.map((choice) => {
						const roleClass =
							choice.kind === "allow_once"
								? "is-primary"
								: choice.kind === "allow_always"
									? "is-secondary"
									: choice.kind === "reject_always"
										? "is-danger"
										: "is-quiet";
						return (
							<button
								key={choice.id}
								type="button"
								className={`ext-approval-btn ${roleClass}`}
								disabled={submitting}
								onClick={() => void sendChoice(choice.id)}
							>
								{choice.label}
							</button>
						);
					})}
				</div>
			)}

			{error && (
				<p className="ext-approval-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}
