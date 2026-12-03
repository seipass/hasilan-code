import { Select } from "./Select.tsx";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import { useEffect, useId, useRef, useState } from "react";
import { SESSION_IMPORT_SOURCES, type SessionDiscovery, type SessionImportPreview, type SessionImportSource } from "../shared/session-import.ts";
import { api, command, errorMessage } from "./api.ts";
import { Content } from "./Content.tsx";
import { Icon } from "./Icon.tsx";
import { MotionItems, Presence, useChildrenMotion } from "./Motion.tsx";
import type { Model, SessionSummary, Workspace } from "./types.ts";
import "./SessionImportDialog.css";

function compactPath(raw: string): string {
	const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
	const segments = normalized.split("/").filter(Boolean);
	return segments.length <= 2 ? normalized : segments.slice(-2).join("/");
}

function formatCandidateTime(iso: string): string {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return "";
	return new Date(parsed).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function SessionImportDialog({ workspace, model, thinkingLevel, onClose, onImported, onFile }: {
	workspace: Workspace;
	model?: Model;
	thinkingLevel?: ThinkingLevel;
	onClose: () => void;
	onImported: (session: SessionSummary, workspace: Workspace) => void;
	onFile: (path: string, line?: number) => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	const [source, setSource] = useState<SessionImportSource>("codex");
	const [path, setPath] = useState("");
	const [requestPath, setRequestPath] = useState("");
	const [attempt, setAttempt] = useState(0);
	const [discovery, setDiscovery] = useState<SessionDiscovery>();
	const [candidateId, setCandidateId] = useState<string>();
	const [preview, setPreview] = useState<SessionImportPreview>();
	const [previewAttempt, setPreviewAttempt] = useState(0);
	const [query, setQuery] = useState("");
	const [loading, setLoading] = useState(true);
	const [previewLoading, setPreviewLoading] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [previewError, setPreviewError] = useState<string>();
	const body = useRef<HTMLDivElement>(null);
	useChildrenMotion(body, !!candidateId);
	useEffect(() => {
		const element = dialog.current;
		const previous = document.activeElement;
		element?.showModal();
		return () => { element?.close(); if (previous instanceof HTMLElement) previous.focus(); };
	}, []);
	useEffect(() => {
		const controller = new AbortController();
		setLoading(true); setDiscovery(undefined); setCandidateId(undefined); setError(undefined);
		void api<SessionDiscovery>("/api/session-imports/discover", { method: "POST", body: JSON.stringify({ source, workspaceId: workspace.workspaceId, ...(requestPath ? { path: requestPath } : {}) }), signal: controller.signal })
			.then((result) => { if (!controller.signal.aborted) setDiscovery(result); })
			.catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); })
			.finally(() => { if (!controller.signal.aborted) setLoading(false); });
		return () => controller.abort();
	}, [source, requestPath, attempt, workspace.workspaceId]);
	useEffect(() => {
		setPreview(undefined); setPreviewError(undefined);
		if (!candidateId) { setPreviewLoading(false); return; }
		const controller = new AbortController();
		setPreviewLoading(true);
		void api<SessionImportPreview>("/api/session-imports/preview", { method: "POST", body: JSON.stringify({ candidateId, workspaceId: workspace.workspaceId }), signal: controller.signal })
			.then((result) => { if (!controller.signal.aborted) setPreview(result); })
			.catch((reason: unknown) => { if (!controller.signal.aborted) setPreviewError(errorMessage(reason)); })
			.finally(() => { if (!controller.signal.aborted) setPreviewLoading(false); });
		return () => controller.abort();
	}, [candidateId, previewAttempt, workspace.workspaceId]);
	const candidates = discovery?.candidates.filter((entry) => `${entry.title} ${entry.cwd ?? ""} ${entry.sourceSessionId}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) ?? [];
	const sourceLabel = SESSION_IMPORT_SOURCES.find((entry) => entry.id === source)?.label ?? source;
	async function importSession() {
		if (!preview || busy) return;
		setBusy(true); setPreviewError(undefined);
		try {
			const result = await command<{ session: SessionSummary; workspace: Workspace }>("/api/session-imports", {
				candidateId: preview.candidateId, revision: preview.revision, workspaceId: workspace.workspaceId,
				...(model ? { model: { provider: model.provider, id: model.id } } : {}),
				...(thinkingLevel ? { thinkingLevel } : {}),
			});
			onImported(result.session, result.workspace);
		} catch (reason) { setPreviewError(errorMessage(reason)); }
		finally { setBusy(false); }
	}
	return <dialog ref={dialog} className="session-import-dialog motion-dialog" aria-labelledby={titleId} aria-busy={busy} onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }} onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }} onClick={(event) => {
		if (event.target !== event.currentTarget || busy) return;
		const bounds = event.currentTarget.getBoundingClientRect();
		if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
	}}>
		<header className="session-import-heading">
			<div className="session-import-heading-copy">
				<h2 id={titleId}>セッションを引き継ぐ</h2>
				<span className="session-import-heading-sep" aria-hidden="true">/</span>
				<code title={workspace.path}>{workspace.path}</code>
			</div>
			<div className="session-import-heading-actions">
				<kbd className="session-import-esc" aria-hidden="true">Esc</kbd>
				<button type="button" className="session-import-close" disabled={busy} onClick={onClose} aria-label="セッション引き継ぎを閉じる"><Icon name="close" size="inline" /></button>
			</div>
		</header>
		<div className="session-import-toolbar">
			<form className="session-import-source" onSubmit={(event) => { event.preventDefault(); setRequestPath(path.trim()); setAttempt((value) => value + 1); }}>
				<label><span>ハーネス</span><Select value={source} disabled={busy} onChange={(value) => { setSource(value as SessionImportSource); setPath(""); setRequestPath(""); setQuery(""); }}>{SESSION_IMPORT_SOURCES.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</Select></label>
				<label><span>履歴ファイル</span><input value={path} disabled={busy} onChange={(event) => setPath(event.target.value)} placeholder="自動検出 · フォルダーまたは履歴ファイルの絶対パス" /></label>
				<button type="submit" className="session-import-refresh" disabled={busy || loading}><Icon name="refresh" size="inline" /><span>{loading ? "検索中…" : "再読み込み"}</span></button>
			</form>
			<Presence show={!!discovery}><p className="session-import-paths" title={discovery?.paths.join(" · ")}><Icon name="folder" size="inline" /><span>{discovery?.paths.length ? discovery.paths.join(" · ") : "保存先を指定してください。"}</span></p></Presence>
			<Presence show={!!error}><p className="session-import-error" role="alert">{error}</p></Presence>
			<Presence show={!!discovery?.warnings.length}><details className="session-import-warnings"><summary>読み込みについて（{discovery?.warnings.length}件）</summary>{discovery?.warnings.map((warning) => <p key={warning}>{warning}</p>)}</details></Presence>
		</div>
		<div ref={body} className="session-import-body" data-preview={!!candidateId}>
			<section className="session-import-list" aria-label="引き継ぐセッション">
				<div className="session-import-search">
					<label className="session-import-search-field">
						<span className="sr-only">引き継ぐセッションを検索</span>
						<Icon name="search" size="inline" className="session-import-search-icon" />
						<input type="search" value={query} disabled={busy} placeholder="タイトル・フォルダー・IDで検索" onChange={(event) => setQuery(event.target.value)} />
					</label>
					{!loading && <div className="session-import-list-meta"><span>保存済みセッション</span><span>{candidates.length}件</span></div>}
				</div>
				<div className="session-import-candidates" role="listbox" aria-label="保存済みセッション" aria-busy={loading}>
					<MotionItems items={candidates} itemKey={(entry) => entry.candidateId}>{(entry) => {
						const location = entry.cwd ?? entry.sourceSessionId;
						return <button key={entry.candidateId} type="button" role="option" aria-selected={entry.candidateId === candidateId} disabled={busy} onClick={() => setCandidateId(entry.candidateId)}>
							<strong>{entry.title}</strong>
							<span className="session-import-candidate-meta">
								<span className="session-import-candidate-path" title={location}>{entry.cwd ? compactPath(entry.cwd) : entry.sourceSessionId}</span>
								<time dateTime={entry.updatedAt}>{formatCandidateTime(entry.updatedAt)}</time>
							</span>
						</button>;
					}}</MotionItems>
					<Presence show={loading}><p className="session-import-list-status" role="status">保存された履歴を検索しています…</p></Presence>
					<Presence show={!loading && !error && candidates.length === 0}><p className="session-import-list-status">{query ? "一致するセッションはありません。" : "このワークスペースのセッションはありません。履歴ファイルを指定して再検索できます。"}</p></Presence>
				</div>
			</section>
			<section className="session-import-preview" aria-label="引き継ぐ履歴のプレビュー" aria-busy={previewLoading}>
				<Presence show={previewLoading}><p className="session-import-list-status" role="status">履歴を読み込んでいます…</p></Presence>
				<Presence show={!previewLoading && !candidateId}><div className="session-import-empty"><span className="session-import-empty-icon" aria-hidden="true"><Icon name="copy" size="control" /></span><strong>引き継ぐセッションを選択</strong><p>左の一覧から履歴を選ぶと、会話の内容を確認できます。</p></div></Presence>
				<Presence show={!!preview}>{preview && <div key={preview.candidateId} className="session-import-preview-content">
					<header className="session-import-preview-head">
						<h3>{preview.title}</h3>
						<div className="session-import-preview-meta">
							<span className="session-import-source-badge">{sourceLabel}</span>
							<span>履歴 {preview.messageCount}件（直近 {preview.messages.length}件を表示）</span>
							{preview.cwd && <span className="session-import-preview-cwd" title={preview.cwd}>{compactPath(preview.cwd)}</span>}
						</div>
					</header>
					{preview.warnings.map((warning) => <p className="session-import-warning" key={warning}>{warning}</p>)}
					<div className="session-import-messages">
						{preview.messages.map((message, index) => <article className="session-import-message" data-role={message.role} key={`${preview.candidateId}-${index}`}>
							{message.role === "context" ? <span className="session-import-role-tag">コンテキスト</span> : <span className="sr-only">{message.role === "user" ? "ユーザー" : "AI"}</span>}
							<div className="message-content"><Content value={message.text} onFile={(filePath, line) => { onClose(); onFile(filePath, line); }} /></div>
						</article>)}
					</div>
				</div>}</Presence>
				<Presence show={!!previewError}><div className="session-import-error" role="alert"><p>{previewError}</p>{candidateId && <button type="button" disabled={busy} onClick={() => setPreviewAttempt((value) => value + 1)}>プレビューを再読み込み</button>}</div></Presence>
			</section>
		</div>
		<footer className="session-import-actions">
			<span className="session-import-footer-meta">
				{preview ? `選択中: 履歴 ${preview.messageCount}件` : "引き継ぐセッションを選択してください"}
			</span>
			<div className="session-import-footer-buttons">
				<button type="button" className="session-import-cancel" disabled={busy} onClick={onClose}>キャンセル</button>
				<button type="button" className="session-import-primary" disabled={busy || !preview || previewLoading} onClick={() => { void importSession(); }}>{busy ? "引き継ぎ中…" : "このセッションを引き継ぐ"}</button>
			</div>
		</footer>
	</dialog>;
}
