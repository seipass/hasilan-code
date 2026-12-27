import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
	SESSION_IMPORT_SOURCES,
	type ImportContent,
	type SessionDiscovery,
	type SessionImportCandidate,
	type SessionImportExisting,
	type SessionImportPreview,
	type SessionImportResult,
	type SessionImportSource,
	type SessionImportSourceSelection,
	type SessionImportWorkspaceMatch,
} from "../shared/session-import.ts";
import { api, errorMessage } from "./api.ts";
import { Content } from "./Content.tsx";
import { Icon } from "./Icon.tsx";
import { Select } from "./Select.tsx";
import type { Model, SessionSummary, Workspace } from "./types.ts";
import "./SessionImportDialog.css";

const SOURCE_STORAGE_KEY = "hcode.session-import.source";
const NOTICE_AUTO_DISMISS_MS = 8000;

export interface SessionImportNotice {
	sessionId: string;
	source: SessionImportSource;
	title: string;
	messageCount?: number;
	deduplicated: boolean;
	warnings: string[];
}

let activeImportNotice: SessionImportNotice | undefined;
const noticeListeners = new Set<() => void>();

function emitNoticeChange() {
	for (const listener of noticeListeners) listener();
}

function subscribeNotice(listener: () => void): () => void {
	noticeListeners.add(listener);
	return () => {
		noticeListeners.delete(listener);
	};
}

function getNoticeSnapshot(): SessionImportNotice | undefined {
	return activeImportNotice;
}

export function recordSessionImportNotice(notice: SessionImportNotice): void {
	activeImportNotice = notice;
	emitNoticeChange();
}

export function dismissSessionImportNotice(): void {
	if (!activeImportNotice) return;
	activeImportNotice = undefined;
	emitNoticeChange();
}

function sourceLabelOf(source: SessionImportSource): string {
	return SESSION_IMPORT_SOURCES.find((entry) => entry.id === source)?.label ?? source;
}

export function SessionImportNoticeBanner({ sessionId }: { sessionId?: string }) {
	const notice = useSyncExternalStore(subscribeNotice, getNoticeSnapshot, () => undefined);
	const visible = !!notice && !!sessionId && notice.sessionId === sessionId;
	useEffect(() => {
		if (!visible || !notice || notice.warnings.length > 0) return;
		const timer = window.setTimeout(() => {
			if (activeImportNotice?.sessionId === notice.sessionId) dismissSessionImportNotice();
		}, NOTICE_AUTO_DISMISS_MS);
		return () => window.clearTimeout(timer);
	}, [visible, notice]);
	if (!visible || !notice) return null;
	const hasWarnings = notice.warnings.length > 0;
	const sourceLabel = sourceLabelOf(notice.source);
	const message = notice.deduplicated
		? `${sourceLabel} からすでに引き継ぎ済みの会話を開きました。`
		: `${sourceLabel} から会話を引き継ぎました${notice.messageCount !== undefined ? `（履歴 ${notice.messageCount}件）` : ""}。`;
	return (
		<aside className={`session-import-notice${hasWarnings ? " has-warnings" : ""}`} role="status" aria-live="polite">
			<div className="session-import-notice-row">
				<span className="session-import-notice-icon" aria-hidden="true">
					<Icon name={hasWarnings ? "warning" : "check"} size="inline" />
				</span>
				<span className="session-import-notice-text">{message}</span>
				<button type="button" className="session-import-notice-close" onClick={dismissSessionImportNotice} aria-label="引き継ぎ通知を閉じる">
					<Icon name="close" size="inline" />
				</button>
			</div>
			{hasWarnings && (
				<details className="session-import-notice-warnings">
					<summary>読み込み時の注意（{notice.warnings.length}件）</summary>
					<ul>
						{notice.warnings.map((warning, index) => (
							<li key={`${index}:${warning}`}>{warning}</li>
						))}
					</ul>
				</details>
			)}
		</aside>
	);
}

function isKnownSource(value: string): value is SessionImportSourceSelection {
	return value === "all" || SESSION_IMPORT_SOURCES.some((entry) => entry.id === value);
}

function loadPreferredSource(): SessionImportSourceSelection {
	try {
		const saved = window.localStorage.getItem(SOURCE_STORAGE_KEY);
		if (saved && isKnownSource(saved)) return saved;
	} catch {
		// Ignore storage access failures in restricted environments.
	}
	return "all";
}

function savePreferredSource(source: SessionImportSourceSelection): void {
	try {
		window.localStorage.setItem(SOURCE_STORAGE_KEY, source);
	} catch {
		// Ignore storage access failures in restricted environments.
	}
}

function compactPath(raw: string): string {
	const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
	const segments = normalized.split("/").filter(Boolean);
	return segments.length <= 2 ? normalized : segments.slice(-2).join("/");
}

function shortId(id: string): string {
	return id.length <= 16 ? id : `${id.slice(0, 8)}…${id.slice(-6)}`;
}

function formatCandidateTime(iso: string): string {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return "";
	return new Date(parsed).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function workspaceMatchLabel(match?: SessionImportWorkspaceMatch): string | undefined {
	if (match === "mismatch") return "別フォルダ";
	if (match === "missing") return "元フォルダなし";
	return undefined;
}

function isEditableElement(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	if (target.isContentEditable) return true;
	const tag = target.tagName;
	return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function collectContentBadges(content: readonly ImportContent[] | undefined): { key: string; label: string; tone: "neutral" | "warning" | "danger" }[] {
	if (!content || content.length === 0) return [];
	const badges: { key: string; label: string; tone: "neutral" | "warning" | "danger" }[] = [];
	for (let index = 0; index < content.length; index++) {
		const item = content[index];
		switch (item.type) {
			case "text":
				break;
			case "thinking":
				badges.push({ key: `th-${index}`, label: item.redacted ? "暗号化思考" : "思考", tone: "neutral" });
				break;
			case "toolCall":
				badges.push({ key: `tc-${index}`, label: `ツール: ${item.name}`, tone: item.status === "error" ? "danger" : "neutral" });
				break;
			case "toolResult":
				badges.push({
					key: `tr-${index}`,
					label: `結果: ${item.name ?? shortId(item.id)}`,
					tone: item.isError ? "danger" : "neutral",
				});
				break;
			case "attachment":
				badges.push({
					key: `at-${index}`,
					label: item.unavailable ? `添付取得不可: ${item.name}` : `添付: ${item.name}`,
					tone: item.unavailable ? "warning" : "neutral",
				});
				break;
			case "sourceBlock":
				badges.push({ key: `sb-${index}`, label: `元記録: ${item.label}`, tone: "neutral" });
				break;
		}
	}
	return badges;
}

function canRestoreFocus(element: HTMLElement | null): element is HTMLElement {
	return !!element && element.isConnected && !element.closest("[inert]");
}

function isAbortError(reason: unknown): boolean {
	return reason instanceof DOMException
		? reason.name === "AbortError"
		: reason instanceof Error && reason.name === "AbortError";
}

function CandidateSkeleton() {
	return (
		<div className="session-import-skeleton" role="status" aria-label="保存された履歴を検索しています">
			<span className="sr-only">保存された履歴を検索しています…</span>
			{[0, 1, 2, 3, 4].map((row) => (
				<div className="session-import-skeleton-row" key={row} aria-hidden="true">
					<span className="shimmer-line" style={{ width: `${68 + ((row * 13) % 24)}%` }} />
					<span className="shimmer-line session-import-skeleton-sub" style={{ width: `${42 + ((row * 17) % 30)}%` }} />
				</div>
			))}
		</div>
	);
}

function PreviewSkeleton() {
	return (
		<div className="session-import-preview-skeleton" role="status" aria-label="履歴を読み込んでいます">
			<span className="sr-only">履歴を読み込んでいます…</span>
			<div className="session-import-preview-skeleton-head" aria-hidden="true">
				<span className="shimmer-line" style={{ width: "62%", height: "18px" }} />
				<span className="shimmer-line" style={{ width: "44%" }} />
			</div>
			<div className="session-import-preview-skeleton-body" aria-hidden="true">
				<div className="shimmer session-import-skeleton-bubble" style={{ width: "78%", height: "54px" }} />
				<span className="shimmer-line" style={{ width: "92%" }} />
				<span className="shimmer-line" style={{ width: "86%" }} />
				<span className="shimmer-line" style={{ width: "54%" }} />
				<div className="shimmer session-import-skeleton-bubble" style={{ width: "64%", height: "42px" }} />
			</div>
		</div>
	);
}

export function SessionImportDialog({
	workspace,
	model,
	thinkingLevel,
	open = true,
	onClose,
	onImported,
	onSelectExisting,
	onFile,
}: {
	workspace: Workspace;
	model?: Model;
	thinkingLevel?: ThinkingLevel;
	open?: boolean;
	onClose: () => void;
	onImported: (session: SessionSummary, workspace: Workspace) => void;
	onSelectExisting?: (sessionId: string, workspaceId: string) => void;
	onFile: (path: string, line?: number) => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	const listId = useId();
	const searchInputRef = useRef<HTMLInputElement>(null);
	const previewPaneRef = useRef<HTMLElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const previousFocusRef = useRef<HTMLElement | null>(null);
	const mountedRef = useRef(true);
	const generationRef = useRef(0);
	const discoverControllerRef = useRef<AbortController | undefined>(undefined);
	const previewControllerRef = useRef<AbortController | undefined>(undefined);
	const importControllerRef = useRef<AbortController | undefined>(undefined);
	const wasOpenRef = useRef(open);
	const prevDiscoverKeyRef = useRef<string | undefined>(undefined);

	const [source, setSource] = useState<SessionImportSourceSelection>(() => loadPreferredSource());
	const [sourceFilter, setSourceFilter] = useState<SessionImportSourceSelection>("all");
	const [includeAllWorkspaces, setIncludeAllWorkspaces] = useState(false);
	const [path, setPath] = useState("");
	const [requestPath, setRequestPath] = useState("");
	const [attempt, setAttempt] = useState(0);
	const [discovery, setDiscovery] = useState<SessionDiscovery>();
	const [candidateId, setCandidateId] = useState<string>();
	const [activeIndex, setActiveIndex] = useState(0);
	const [preview, setPreview] = useState<SessionImportPreview>();
	const [previewAttempt, setPreviewAttempt] = useState(0);
	const [query, setQuery] = useState("");
	const [loading, setLoading] = useState(true);
	const [previewLoading, setPreviewLoading] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [previewError, setPreviewError] = useState<string>();

	useEffect(() => {
		mountedRef.current = true;
		const element = dialog.current;
		previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		if (open && element && !element.open) element.showModal();
		return () => {
			mountedRef.current = false;
			generationRef.current += 1;
			discoverControllerRef.current?.abort();
			previewControllerRef.current?.abort();
			importControllerRef.current?.abort();
			if (element?.open) element.close();
			if (canRestoreFocus(previousFocusRef.current)) previousFocusRef.current.focus();
		};
	}, []);

	// Reset state consistently when reopened before Presence unmounts the dialog (<180ms).
	useEffect(() => {
		const wasOpen = wasOpenRef.current;
		wasOpenRef.current = open;
		if (open && !wasOpen) {
			generationRef.current += 1;
			discoverControllerRef.current?.abort();
			previewControllerRef.current?.abort();
			importControllerRef.current?.abort();
			previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			const nextSource = loadPreferredSource();
			setSource(nextSource);
			setSourceFilter("all");
			setIncludeAllWorkspaces(false);
			setPath("");
			setRequestPath("");
			setQuery("");
			setDiscovery(undefined);
			setCandidateId(undefined);
			setActiveIndex(0);
			setPreview(undefined);
			setError(undefined);
			setPreviewError(undefined);
			setLoading(true);
			setPreviewLoading(false);
			setBusy(false);
			setAttempt((value) => value + 1);
			if (dialog.current && !dialog.current.open) dialog.current.showModal();
		} else if (!open && wasOpen) {
			generationRef.current += 1;
			discoverControllerRef.current?.abort();
			previewControllerRef.current?.abort();
			importControllerRef.current?.abort();
			if (canRestoreFocus(previousFocusRef.current)) previousFocusRef.current.focus();
		}
	}, [open]);

	const activeRequestPath = source === "all" ? "" : requestPath;
	const discoverKey = `${workspace.workspaceId}|${source}|${activeRequestPath}|${includeAllWorkspaces ? "1" : "0"}`;

	useEffect(() => {
		if (!open) return;
		discoverControllerRef.current?.abort();
		const controller = new AbortController();
		discoverControllerRef.current = controller;
		const keyChanged = prevDiscoverKeyRef.current !== undefined && prevDiscoverKeyRef.current !== discoverKey;
		prevDiscoverKeyRef.current = discoverKey;
		setLoading(true);
		setError(undefined);
		if (keyChanged) {
			setDiscovery(undefined);
			setCandidateId(undefined);
			setPreview(undefined);
			setPreviewError(undefined);
			setActiveIndex(0);
		}
		void api<SessionDiscovery>("/api/session-imports/discover", {
			method: "POST",
			body: JSON.stringify({
				source,
				workspaceId: workspace.workspaceId,
				...(activeRequestPath ? { path: activeRequestPath } : {}),
				...(includeAllWorkspaces ? { includeAllWorkspaces: true } : {}),
			}),
			signal: controller.signal,
		})
			.then((result) => {
				if (controller.signal.aborted || !mountedRef.current) return;
				setDiscovery(result);
				setCandidateId((current) =>
					current && result.candidates.some((entry) => entry.candidateId === current) ? current : undefined,
				);
			})
			.catch((reason: unknown) => {
				if (controller.signal.aborted || !mountedRef.current || isAbortError(reason)) return;
				setError(errorMessage(reason));
			})
			.finally(() => {
				if (!controller.signal.aborted && mountedRef.current) setLoading(false);
			});
		return () => {
			controller.abort();
			if (discoverControllerRef.current === controller) discoverControllerRef.current = undefined;
		};
	}, [open, source, activeRequestPath, includeAllWorkspaces, attempt, workspace.workspaceId, discoverKey]);

	const selectedCandidate: SessionImportCandidate | undefined = useMemo(
		() => discovery?.candidates.find((entry) => entry.candidateId === candidateId),
		[discovery, candidateId],
	);
	const allowMismatchForSelected =
		includeAllWorkspaces || (!!selectedCandidate?.workspaceMatch && selectedCandidate.workspaceMatch !== "exact");

	useEffect(() => {
		previewControllerRef.current?.abort();
		setPreview(undefined);
		setPreviewError(undefined);
		if (!open || !candidateId) {
			setPreviewLoading(false);
			return;
		}
		const controller = new AbortController();
		previewControllerRef.current = controller;
		setPreviewLoading(true);
		void api<SessionImportPreview>("/api/session-imports/preview", {
			method: "POST",
			body: JSON.stringify({
				candidateId,
				workspaceId: workspace.workspaceId,
				...(allowMismatchForSelected ? { allowWorkspaceMismatch: true } : {}),
			}),
			signal: controller.signal,
		})
			.then((result) => {
				if (controller.signal.aborted || !mountedRef.current) return;
				setPreview(result);
				if (result.existingImport) {
					setDiscovery((current) =>
						current
							? {
									...current,
									candidates: current.candidates.map((entry) =>
										entry.candidateId === result.candidateId
											? { ...entry, existingImport: result.existingImport }
											: entry,
									),
								}
							: current,
					);
				}
				if (previewPaneRef.current) previewPaneRef.current.scrollTop = 0;
			})
			.catch((reason: unknown) => {
				if (controller.signal.aborted || !mountedRef.current || isAbortError(reason)) return;
				setPreviewError(errorMessage(reason));
			})
			.finally(() => {
				if (!controller.signal.aborted && mountedRef.current) setPreviewLoading(false);
			});
		return () => {
			controller.abort();
			if (previewControllerRef.current === controller) previewControllerRef.current = undefined;
		};
	}, [open, candidateId, previewAttempt, workspace.workspaceId, allowMismatchForSelected]);

	const candidates = useMemo(() => {
		const trimmed = query.trim().toLocaleLowerCase();
		return (discovery?.candidates ?? []).filter((entry) => {
			if (source === "all" && sourceFilter !== "all" && entry.source !== sourceFilter) return false;
			if (!trimmed) return true;
			const haystack = `${entry.title} ${entry.cwd ?? ""} ${entry.sourceSessionId} ${sourceLabelOf(entry.source)}`.toLocaleLowerCase();
			return haystack.includes(trimmed);
		});
	}, [discovery, source, sourceFilter, query]);

	useEffect(() => {
		if (candidates.length === 0) {
			setActiveIndex(0);
			return;
		}
		const selectedIdx = candidateId ? candidates.findIndex((entry) => entry.candidateId === candidateId) : -1;
		if (selectedIdx >= 0) {
			setActiveIndex(selectedIdx);
		} else {
			setActiveIndex((current) => Math.min(current, candidates.length - 1));
		}
	}, [candidates, candidateId]);

	const activeCandidate = candidates[activeIndex];
	const existingImport: SessionImportExisting | undefined = preview?.existingImport ?? selectedCandidate?.existingImport;
	const existingSameWorkspace = !!existingImport && existingImport.workspaceId === workspace.workspaceId;
	const existingSameRevInWorkspace = existingSameWorkspace && existingImport.sameRevision === true;
	const selectedWorkspaceMatch = preview?.workspaceMatch ?? selectedCandidate?.workspaceMatch;
	const previewSource = preview?.source ?? selectedCandidate?.source ?? (source === "all" ? "codex" : source);
	const previewSourceLabel = sourceLabelOf(previewSource);
	const activeTurnCount = preview?.summary
		? preview.summary.userMessageCount + preview.summary.assistantMessageCount
		: preview?.messageCount ?? 0;
	const hiddenEarlierCount = preview ? Math.max(0, activeTurnCount - preview.messages.length) : 0;
	const bodyTruncatedOnly = !!preview?.summary?.previewTruncated && hiddenEarlierCount === 0;
	const rootErrors = discovery?.roots?.filter((root) => root.error || root.truncated || (root.exists && !root.readable)) ?? [];
	const hasDiscoveryIssues = (discovery?.warnings.length ?? 0) > 0 || rootErrors.length > 0 || !!discovery?.truncated;
	const sourceCountsEntries = useMemo(() => {
		if (source !== "all" || !discovery?.sourceCounts) return [];
		return SESSION_IMPORT_SOURCES.map((entry) => ({
			id: entry.id,
			label: entry.label,
			count: discovery.sourceCounts?.[entry.id] ?? 0,
		})).filter((entry) => entry.count > 0);
	}, [source, discovery]);

	function handleSourceChange(value: string) {
		if (!isKnownSource(value) || value === source) return;
		setSource(value);
		savePreferredSource(value);
		setSourceFilter("all");
		setPath("");
		setRequestPath("");
		setQuery("");
	}

	function cancelDiscovery() {
		discoverControllerRef.current?.abort();
		discoverControllerRef.current = undefined;
		setLoading(false);
	}

	function moveFocusToIndex(nextIndex: number) {
		if (candidates.length === 0) return;
		const clamped = Math.max(0, Math.min(candidates.length - 1, nextIndex));
		setActiveIndex(clamped);
		const target = candidates[clamped];
		if (target) setCandidateId(target.candidateId);
		requestAnimationFrame(() => {
			const optionEl = document.getElementById(`${listId}-opt-${clamped}`);
			optionEl?.focus();
			optionEl?.scrollIntoView({ block: "nearest" });
		});
	}

	function handleListKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
		if (busy || candidates.length === 0) return;
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				moveFocusToIndex(activeIndex + 1);
				break;
			case "ArrowUp":
				event.preventDefault();
				moveFocusToIndex(activeIndex - 1);
				break;
			case "Home":
				event.preventDefault();
				moveFocusToIndex(0);
				break;
			case "End":
				event.preventDefault();
				moveFocusToIndex(candidates.length - 1);
				break;
			case "Enter":
			case " ":
				if (activeCandidate) {
					event.preventDefault();
					setCandidateId(activeCandidate.candidateId);
				}
				break;
		}
	}

	function handleJumpToLatest() {
		const container = previewPaneRef.current;
		if (!container) return;
		const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		container.scrollTo({ top: container.scrollHeight, behavior: reduced ? "auto" : "smooth" });
	}

	function openExistingSession(existing: SessionImportExisting) {
		if (busy || !onSelectExisting) return;
		onClose();
		onSelectExisting(existing.sessionId, existing.workspaceId);
	}

	async function importSession(forceReimport = false) {
		if (!preview || busy) return;
		importControllerRef.current?.abort();
		const controller = new AbortController();
		importControllerRef.current = controller;
		const generation = generationRef.current;
		setBusy(true);
		setPreviewError(undefined);
		try {
			const result = await api<SessionImportResult<SessionSummary>>("/api/session-imports", {
				method: "POST",
				body: JSON.stringify({
					candidateId: preview.candidateId,
					revision: preview.revision,
					workspaceId: workspace.workspaceId,
					...(model ? { model: { provider: model.provider, id: model.id } } : {}),
					...(thinkingLevel ? { thinkingLevel } : {}),
					...(selectedWorkspaceMatch && selectedWorkspaceMatch !== "exact" ? { allowWorkspaceMismatch: true } : {}),
					...(forceReimport ? { forceReimport: true } : {}),
				}),
				signal: controller.signal,
			});
			if (controller.signal.aborted || !mountedRef.current || generation !== generationRef.current) return;
			recordSessionImportNotice({
				sessionId: result.session.sessionId,
				source: preview.source,
				title: result.session.title || preview.title,
				messageCount: preview.messageCount,
				deduplicated: result.deduplicated,
				warnings: result.warnings,
			});
			onImported(result.session, result.workspace);
		} catch (reason: unknown) {
			if (controller.signal.aborted || !mountedRef.current || generation !== generationRef.current || isAbortError(reason)) return;
			setPreviewError(errorMessage(reason));
		} finally {
			if (importControllerRef.current === controller) importControllerRef.current = undefined;
			if (mountedRef.current && generation === generationRef.current) setBusy(false);
		}
	}

	const primaryLabel = busy
		? "引き継ぎ中…"
		: existingSameRevInWorkspace
			? "もう一度引き継ぐ"
			: existingSameWorkspace && existingImport?.sameRevision === false
				? "最新版を引き継ぐ"
				: "このセッションを引き継ぐ";

	const previewState: "loading" | "error" | "empty" | "content" = previewLoading
		? "loading"
		: previewError
			? "error"
			: preview
				? "content"
				: "empty";

	return (
		<dialog
			ref={dialog}
			className="session-import-dialog motion-dialog"
			aria-labelledby={titleId}
			aria-busy={busy}
			onCancel={(event) => {
				event.preventDefault();
				if (!busy) onClose();
			}}
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.stopPropagation();
					return;
				}
				if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !isEditableElement(event.target)) {
					event.preventDefault();
					searchInputRef.current?.focus();
				}
			}}
			onClick={(event) => {
				if (event.target !== event.currentTarget || busy) return;
				const bounds = event.currentTarget.getBoundingClientRect();
				if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
			}}
		>
			<header className="session-import-heading">
				<div className="session-import-heading-copy">
					<h2 id={titleId}>セッションを引き継ぐ</h2>
					<span className="session-import-heading-sep" aria-hidden="true">/</span>
					<code title={workspace.path}>{workspace.path}</code>
				</div>
				<div className="session-import-heading-actions">
					<kbd className="session-import-esc" aria-hidden="true">Esc</kbd>
					<button type="button" className="session-import-close" disabled={busy} onClick={onClose} aria-label="セッション引き継ぎを閉じる">
						<Icon name="close" size="inline" />
					</button>
				</div>
			</header>

			<div className="session-import-toolbar">
				<form
					className="session-import-source"
					onSubmit={(event) => {
						event.preventDefault();
						if (busy) return;
						if (loading) {
							cancelDiscovery();
							return;
						}
						if (source !== "all") setRequestPath(path.trim());
						setAttempt((value) => value + 1);
					}}
				>
					<label>
						<span className="session-import-field-label">ハーネス</span>
						<Select value={source} aria-label="ハーネス" disabled={busy} onChange={handleSourceChange}>
							<option value="all">すべてのハーネス</option>
							{SESSION_IMPORT_SOURCES.map((entry) => (
								<option key={entry.id} value={entry.id}>{entry.label}</option>
							))}
						</Select>
					</label>
					<label>
						<span className="session-import-path-label">
							<span className="session-import-field-label">履歴ファイル</span>
							{activeRequestPath && <span className="session-import-chip is-info">カスタムパス検索中</span>}
						</span>
						<div className="session-import-path-field">
							<input
								value={path}
								disabled={busy || source === "all"}
								onChange={(event) => setPath(event.target.value)}
								placeholder={
									source === "all"
										? "個別ハーネスを選択すると指定できます"
										: "自動検出 · フォルダーまたは履歴ファイルの絶対パス"
								}
							/>
							{path && source !== "all" && (
								<button
									type="button"
									className="session-import-input-clear"
									disabled={busy}
									aria-label="履歴ファイルの指定をクリア"
									onClick={() => {
										setPath("");
										setRequestPath("");
									}}
								>
									<Icon name="close" size="inline" />
								</button>
							)}
						</div>
					</label>
					<button
						type="submit"
						className={`session-import-refresh${loading ? " is-loading" : ""}`}
						disabled={busy}
					>
						<Icon name={loading ? "close" : "refresh"} size="inline" />
						<span>{loading ? "キャンセル" : "再読み込み"}</span>
					</button>
				</form>

				<div className="session-import-options-row">
					<label className="session-import-toggle">
						<input
							type="checkbox"
							checked={includeAllWorkspaces}
							disabled={busy}
							onChange={(event) => setIncludeAllWorkspaces(event.target.checked)}
						/>
						<span>他のワークスペースも含める</span>
					</label>
					{discovery && discovery.paths.length > 0 && (
						<details className="session-import-roots">
							<summary>
								<Icon name="folder" size="inline" />
								<span>検索先 {discovery.roots?.length ?? discovery.paths.length}件</span>
							</summary>
							<ul className="session-import-roots-list">
								{discovery.roots?.length
									? discovery.roots.map((root, index) => (
										<li key={`${index}:${root.source}:${root.path}`} data-error={!!root.error || (root.exists && !root.readable) || undefined}>
											<span className="session-import-source-badge">{sourceLabelOf(root.source)}</span>
											<code title={root.path}>{root.path}</code>
											<span className="session-import-root-stat">
												{root.error
													? root.error
													: !root.exists
														? "なし"
														: !root.readable
															? "読み取り不可"
															: `${root.scannedFiles}件${root.truncated ? "（上限）" : ""}`}
											</span>
										</li>
									))
									: discovery.paths.map((entry, index) => (
										<li key={`${index}:${entry}`}><code>{entry}</code></li>
									))}
							</ul>
						</details>
					)}
				</div>

				{error && (
					<div className="session-import-error session-import-error-bar" role="alert">
						<p>{error}</p>
						<button type="button" disabled={busy || loading} onClick={() => setAttempt((value) => value + 1)}>
							再試行
						</button>
					</div>
				)}
				{discovery?.truncated && (
					<p className="session-import-warning session-import-toolbar-note">
						候補数が上限に達したため、更新日時の新しい履歴を優先して表示しています。
					</p>
				)}
				{!!discovery?.warnings.length && candidates.length > 0 && (
					<details className="session-import-warnings">
						<summary>読み込みについて（{discovery.warnings.length}件）</summary>
						{discovery.warnings.map((warning, index) => (
							<p key={`${index}:${warning}`}>{warning}</p>
						))}
					</details>
				)}
			</div>

			<div className="session-import-body" data-preview={!!candidateId}>
				<section className="session-import-list" aria-label="引き継ぐセッション">
					<div className="session-import-search">
						<label className="session-import-search-field">
							<span className="sr-only">引き継ぐセッションを検索</span>
							<Icon name="search" size="inline" className="session-import-search-icon" />
							<input
								ref={searchInputRef}
								type="search"
								value={query}
								disabled={busy}
								placeholder="タイトル・フォルダー・IDで検索（/）"
								onChange={(event) => setQuery(event.target.value)}
							/>
							{query && (
								<button
									type="button"
									className="session-import-input-clear"
									disabled={busy}
									aria-label="検索をクリア"
									onClick={() => {
										setQuery("");
										searchInputRef.current?.focus();
									}}
								>
									<Icon name="close" size="inline" />
								</button>
							)}
						</label>
						{sourceCountsEntries.length > 1 && (
							<div className="session-import-source-chips" role="group" aria-label="ハーネスで絞り込み">
								<button
									type="button"
									aria-pressed={sourceFilter === "all"}
									onClick={() => setSourceFilter("all")}
								>
									すべて <span>{discovery?.candidates.length ?? 0}</span>
								</button>
								{sourceCountsEntries.map((entry) => (
									<button
										key={entry.id}
										type="button"
										aria-pressed={sourceFilter === entry.id}
										onClick={() => setSourceFilter(sourceFilter === entry.id ? "all" : entry.id)}
									>
										{entry.label} <span>{entry.count}</span>
									</button>
								))}
							</div>
						)}
						{discovery && (
							<div className="session-import-list-meta">
								<span>保存済みセッション{loading ? "（更新中…）" : ""}</span>
								<span>{candidates.length}件</span>
							</div>
						)}
					</div>

					<div
						ref={listRef}
						id={listId}
						className="session-import-candidates"
						role="listbox"
						aria-label="保存済みセッション"
						aria-busy={loading}
						aria-activedescendant={activeCandidate ? `${listId}-opt-${activeIndex}` : undefined}
						onKeyDown={handleListKeyDown}
					>
						{loading && !discovery && <CandidateSkeleton />}
						{candidates.map((entry, index) => {
							const location = entry.cwd ?? entry.sourceSessionId;
							const matchLabel = workspaceMatchLabel(entry.workspaceMatch);
							const existing = entry.existingImport;
							return (
								<button
									key={entry.candidateId}
									id={`${listId}-opt-${index}`}
									type="button"
									role="option"
									tabIndex={index === activeIndex ? 0 : -1}
									aria-selected={entry.candidateId === candidateId}
									disabled={busy}
									onFocus={() => setActiveIndex(index)}
									onClick={() => {
										setActiveIndex(index);
										setCandidateId(entry.candidateId);
									}}
								>
									<strong>{entry.title}</strong>
									{(source === "all" || matchLabel || existing) && (
										<span className="session-import-candidate-badges">
											{source === "all" && <span className="session-import-source-badge">{sourceLabelOf(entry.source)}</span>}
											{matchLabel && <span className={`session-import-chip ${entry.workspaceMatch === "missing" ? "is-warning" : "is-info"}`}>{matchLabel}</span>}
											{existing && (
												<span
													className={`session-import-chip ${
														existing.sameRevision === false
															? "is-warning"
															: existing.sameRevision === true
																? "is-done"
																: ""
													}`}
												>
													{existing.sameRevision === false ? "更新あり" : "引き継ぎ済み"}
												</span>
											)}
										</span>
									)}
									<span className="session-import-candidate-meta">
										<span className="session-import-candidate-path" title={location}>
											{entry.cwd ? compactPath(entry.cwd) : shortId(entry.sourceSessionId)}
										</span>
										<time dateTime={entry.updatedAt}>{formatCandidateTime(entry.updatedAt)}</time>
									</span>
								</button>
							);
						})}
						{!loading && !error && candidates.length === 0 && (
							<div className="session-import-list-empty">
								{query.trim() || sourceFilter !== "all" ? (
									<>
										<p className="session-import-list-status">条件に一致するセッションはありません。</p>
										<button
											type="button"
											className="session-import-link-btn"
											onClick={() => {
												setQuery("");
												setSourceFilter("all");
												searchInputRef.current?.focus();
											}}
										>
											絞り込みをクリア
										</button>
									</>
								) : hasDiscoveryIssues ? (
									<>
										<p className="session-import-list-status">履歴の検索中に問題が発生しました。内容を確認してください。</p>
										{discovery?.warnings.map((warning, index) => (
											<p className="session-import-warning" key={`${index}:${warning}`}>{warning}</p>
										))}
										{rootErrors.map((root, index) => (
											<p className="session-import-warning" key={`root-${index}:${root.path}`}>
												{sourceLabelOf(root.source)}: {root.path} — {root.error ?? (!root.readable ? "読み取り不可" : "上限に到達")}
											</p>
										))}
									</>
								) : (
									<p className="session-import-list-status">
										{includeAllWorkspaces
											? "保存済みのセッションが見つかりませんでした。履歴ファイルを指定して再検索できます。"
											: "このワークスペースのセッションはありません。「他のワークスペースも含める」を有効にするか、履歴ファイルを指定して再検索できます。"}
									</p>
								)}
							</div>
						)}
					</div>
				</section>

				<section ref={previewPaneRef} className="session-import-preview" aria-label="引き継ぐ履歴のプレビュー" aria-busy={previewLoading}>
					{previewState === "loading" && (
						<div className="session-import-preview-state">
							{candidateId && (
								<button type="button" className="session-import-mobile-back" onClick={() => setCandidateId(undefined)}>
									<Icon name="chevronLeft" size="inline" />
									<span>一覧に戻る</span>
								</button>
							)}
							<PreviewSkeleton />
						</div>
					)}
					{previewState === "empty" && (
						<div className="session-import-empty-wrap">
							<div className="session-import-empty">
								<span className="session-import-empty-icon" aria-hidden="true">
									<Icon name="copy" size="control" />
								</span>
								<strong>引き継ぐセッションを選択</strong>
								<p>左の一覧から履歴を選ぶと、会話の内容や含まれるツール・添付ファイルを確認できます。</p>
							</div>
						</div>
					)}
					{previewState === "error" && (
						<div className="session-import-preview-state">
							{candidateId && (
								<button type="button" className="session-import-mobile-back" onClick={() => setCandidateId(undefined)}>
									<Icon name="chevronLeft" size="inline" />
									<span>一覧に戻る</span>
								</button>
							)}
							<div className="session-import-error" role="alert">
								<p>{previewError}</p>
								{candidateId && (
									<button type="button" disabled={busy} onClick={() => setPreviewAttempt((value) => value + 1)}>
										プレビューを再読み込み
									</button>
								)}
							</div>
						</div>
					)}
					{previewState === "content" && preview && (
						<div key={preview.candidateId} className="session-import-preview-content">
							<button type="button" className="session-import-mobile-back" disabled={busy} onClick={() => setCandidateId(undefined)}>
								<Icon name="chevronLeft" size="inline" />
								<span>一覧に戻る</span>
							</button>
							<header className="session-import-preview-head">
								<h3>{preview.title}</h3>
								<div className="session-import-preview-meta">
									<span className="session-import-source-badge">{previewSourceLabel}</span>
									<time dateTime={preview.updatedAt}>{formatCandidateTime(preview.updatedAt)}</time>
									<span className="session-import-preview-id" title={preview.sourceSessionId}>{shortId(preview.sourceSessionId)}</span>
									{preview.cwd && (
										<span className="session-import-preview-cwd" title={preview.cwd}>
											{compactPath(preview.cwd)}
										</span>
									)}
									{workspaceMatchLabel(selectedWorkspaceMatch) && (
										<span className={`session-import-chip ${selectedWorkspaceMatch === "missing" ? "is-warning" : "is-info"}`}>
											{workspaceMatchLabel(selectedWorkspaceMatch)}
										</span>
									)}
								</div>
								{preview.summary && (
									<div className="session-import-summary-chips" aria-label="引き継ぎ内容の内訳">
										<span className="session-import-chip">有効 {preview.summary.activeMessageCount}件</span>
										{preview.summary.archivedMessageCount > 0 && (
											<span className="session-import-chip">アーカイブ {preview.summary.archivedMessageCount}件</span>
										)}
										{preview.summary.userMessageCount > 0 && (
											<span className="session-import-chip">ユーザー {preview.summary.userMessageCount}</span>
										)}
										{preview.summary.assistantMessageCount > 0 && (
											<span className="session-import-chip">AI {preview.summary.assistantMessageCount}</span>
										)}
										{preview.summary.contextMessageCount > 0 && (
											<span className="session-import-chip">コンテキスト {preview.summary.contextMessageCount}</span>
										)}
										{preview.summary.toolCallCount > 0 && (
											<span className="session-import-chip">ツール {preview.summary.toolCallCount}件</span>
										)}
										{preview.summary.attachmentCount > 0 && (
											<span className="session-import-chip">添付 {preview.summary.attachmentCount}件</span>
										)}
										{preview.summary.unavailableAttachmentCount > 0 && (
											<span className="session-import-chip is-warning">
												取得不可の添付 {preview.summary.unavailableAttachmentCount}件
											</span>
										)}
									</div>
								)}
							</header>

							{existingImport && (
								<div
									className={`session-import-banner ${
										existingSameWorkspace && existingImport.sameRevision === false ? "is-warning" : "is-info"
									}`}
								>
									<span>
										{!existingSameWorkspace
											? "別ワークスペースに引き継ぎ済みの会話があります。"
											: existingImport.sameRevision === false
												? "以前の引き継ぎ以降に元の履歴が更新されています。"
												: "この履歴はすでに引き継ぎ済みです。"}
									</span>
									{onSelectExisting && (
										<button type="button" disabled={busy} onClick={() => openExistingSession(existingImport)}>
											既存の会話を開く
										</button>
									)}
								</div>
							)}

							{selectedWorkspaceMatch && selectedWorkspaceMatch !== "exact" && (
								<p className="session-import-banner is-info">
									{selectedWorkspaceMatch === "missing"
										? `元の作業フォルダーが見つかりません。現在のワークスペース（${compactPath(workspace.path)}）に引き継ぎます。`
										: `元の作業フォルダーと異なります。現在のワークスペース（${compactPath(workspace.path)}）に引き継ぎます。`}
								</p>
							)}

							{preview.warnings.map((warning, index) => (
								<p className="session-import-warning" key={`${index}:${warning}`}>{warning}</p>
							))}

							{(preview.summary?.previewTruncated || hiddenEarlierCount > 0) && (
								<div className="session-import-truncation-bar">
									<span>
										{bodyTruncatedOnly
											? `長文メッセージを一部省略して表示中（全 ${preview.messages.length}件）`
											: `先頭 ${hiddenEarlierCount}件を省略し、直近 ${preview.messages.length}件を表示中（全 ${activeTurnCount}件）${preview.summary?.previewTruncated ? " · 長文メッセージは一部省略" : ""}`}
									</span>
									<button type="button" onClick={handleJumpToLatest}>
										最新へ移動
									</button>
								</div>
							)}

							<div className="session-import-messages">
								{preview.messages.map((message, index) => {
									const contentBadges = collectContentBadges(message.content);
									return (
										<article className="session-import-message" data-role={message.role} key={`${preview.candidateId}-${index}`}>
											{message.role === "context" ? (
												<span className="session-import-role-tag">コンテキスト</span>
											) : (
												<span className="sr-only">{message.role === "user" ? "ユーザー" : "AI"}</span>
											)}
											{message.text.trim() && (
												<div className="message-content">
													<Content
														value={message.text}
														onFile={(filePath, line) => {
															if (busy) return;
															onClose();
															onFile(filePath, line);
														}}
													/>
												</div>
											)}
											{contentBadges.length > 0 && (
												<div className="session-import-content-badges">
													{contentBadges.map((badge) => (
														<span
															key={badge.key}
															className={`session-import-chip${badge.tone !== "neutral" ? ` is-${badge.tone}` : ""}`}
														>
															{badge.label}
														</span>
													))}
												</div>
											)}
										</article>
									);
								})}
							</div>
						</div>
					)}
				</section>
			</div>

			<footer className="session-import-actions">
				<span className="session-import-footer-meta">
					{preview
						? `選択中: 履歴 ${preview.messageCount}件${selectedWorkspaceMatch && selectedWorkspaceMatch !== "exact" ? ` · ${compactPath(workspace.path)} へ取り込み` : ""}`
						: "引き継ぐセッションを選択してください"}
				</span>
				<div className="session-import-footer-buttons">
					<button type="button" className="session-import-cancel" disabled={busy} onClick={onClose}>キャンセル</button>
					{existingSameRevInWorkspace && onSelectExisting && (
						<button type="button" className="session-import-cancel" disabled={busy} onClick={() => openExistingSession(existingImport)}>
							既存の会話を開く
						</button>
					)}
					<button
						type="button"
						className="session-import-primary"
						disabled={busy || !preview || previewLoading}
						onClick={() => {
							void importSession(existingSameRevInWorkspace);
						}}
					>
						{primaryLabel}
					</button>
				</div>
			</footer>
		</dialog>
	);
}
