import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { MemoryConfig, MemoryEntry, MemoryKind, MemoryScope } from "../shared/memory.ts";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import styles from "./MemorySettings.module.css";
import { Select } from "./Select.tsx";
import type { Workspace } from "./types.ts";

interface MemoriesResponse {
	memories: MemoryEntry[];
}

interface MemoryCreateResponse {
	memory: MemoryEntry;
}

const KIND_LABELS: Record<MemoryKind, string> = {
	preference: "好み",
	architecture: "設計方針",
	pitfall: "落とし穴",
	workflow: "手順",
};

const SCOPE_LABELS: Record<MemoryScope, string> = {
	global: "グローバル",
	workspace: "ワークスペース",
};

function formatDate(iso: string): string {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return iso;
	return new Date(ms).toLocaleString("ja-JP", {
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function parsePathsInput(raw: string): string[] | undefined {
	const entries = raw
		.split(/[,\r\n]+/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	return entries.length > 0 ? entries : undefined;
}

function isLongMemoryBody(body: string): boolean {
	return body.length > 160 || body.split(/\r?\n/).length > 3;
}

function workspaceOptionLabel(workspace: Workspace): string {
	const segments = workspace.path.split(/[/\\]/).filter(Boolean);
	const name = segments[segments.length - 1] ?? workspace.path;
	return `${name} (${workspace.path})`;
}

export function MemorySettings({
	busy,
	workspaceId,
	workspaces,
	onNotice,
	onError,
}: {
	busy: boolean;
	workspaceId?: string;
	workspaces?: readonly Workspace[];
	onNotice: (message: string) => void;
	onError: (message: string) => void;
}) {
	const [memories, setMemories] = useState<MemoryEntry[]>([]);
	const [autoRecall, setAutoRecall] = useState(true);
	const [loading, setLoading] = useState(true);
	const [localBusy, setLocalBusy] = useState(false);
	const [loadError, setLoadError] = useState<string>();

	const [queryInput, setQueryInput] = useState("");
	const [debouncedQuery, setDebouncedQuery] = useState("");
	const [scopeFilter, setScopeFilter] = useState<"all" | MemoryScope>("all");
	const [kindFilter, setKindFilter] = useState<"all" | MemoryKind>("all");

	const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
	const [confirmDeleteId, setConfirmDeleteId] = useState<string>();
	const [formOpen, setFormOpen] = useState(false);

	const defaultWorkspaceId =
		workspaceId && workspaces?.some((ws) => ws.workspaceId === workspaceId)
			? workspaceId
			: (workspaces?.[0]?.workspaceId ?? "");

	const [title, setTitle] = useState("");
	const [body, setBody] = useState("");
	const [kind, setKind] = useState<MemoryKind>("preference");
	const [scope, setScope] = useState<MemoryScope>("global");
	const [selectedWorkspaceId, setSelectedWorkspaceId] = useState(defaultWorkspaceId);
	const [workspacePath, setWorkspacePath] = useState("");
	const [pathsText, setPathsText] = useState("");
	const [formError, setFormError] = useState<string>();

	useEffect(() => {
		const trimmed = queryInput.trim();
		if (trimmed === debouncedQuery) return;
		const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 200);
		return () => window.clearTimeout(timer);
	}, [queryInput, debouncedQuery]);

	useEffect(() => {
		if (!workspaces || workspaces.length === 0) return;
		if (selectedWorkspaceId && workspaces.some((ws) => ws.workspaceId === selectedWorkspaceId)) return;
		setSelectedWorkspaceId(defaultWorkspaceId);
	}, [workspaces, selectedWorkspaceId, defaultWorkspaceId]);

	const loadConfig = useCallback(async (signal?: AbortSignal) => {
		try {
			const response = await api<Partial<MemoryConfig>>("/api/plugin-config/memory", { signal });
			if (signal?.aborted) return;
			setAutoRecall(response.autoRecall !== false);
		} catch (reason: unknown) {
			if (signal?.aborted) return;
			setLoadError(errorMessage(reason));
		}
	}, []);

	const loadMemories = useCallback(
		async (signal?: AbortSignal) => {
			setLoading(true);
			setLoadError(undefined);
			try {
				const params = new URLSearchParams();
				if (debouncedQuery) params.set("q", debouncedQuery);
				if (scopeFilter !== "all") params.set("scope", scopeFilter);
				if (kindFilter !== "all") params.set("kind", kindFilter);
				const qs = params.toString();
				const response = await api<MemoriesResponse>(`/api/memories${qs ? `?${qs}` : ""}`, { signal });
				if (signal?.aborted) return;
				setMemories(response.memories);
			} catch (reason: unknown) {
				if (signal?.aborted) return;
				setLoadError(errorMessage(reason));
			} finally {
				if (!signal?.aborted) setLoading(false);
			}
		},
		[debouncedQuery, scopeFilter, kindFilter],
	);

	useEffect(() => {
		const controller = new AbortController();
		void loadConfig(controller.signal);
		return () => controller.abort();
	}, [loadConfig]);

	useEffect(() => {
		const controller = new AbortController();
		void loadMemories(controller.signal);
		return () => controller.abort();
	}, [loadMemories]);

	const disabled = busy || localBusy;
	const hasActiveFilters = Boolean(queryInput.trim()) || scopeFilter !== "all" || kindFilter !== "all";
	const hasWorkspaces = Boolean(workspaces && workspaces.length > 0);

	function resetForm() {
		setTitle("");
		setBody("");
		setKind("preference");
		setScope("global");
		setSelectedWorkspaceId(defaultWorkspaceId);
		setWorkspacePath("");
		setPathsText("");
		setFormError(undefined);
	}

	function closeForm() {
		setFormOpen(false);
		resetForm();
	}

	function toggleExpanded(id: string) {
		setExpandedIds((current) => {
			const next = new Set(current);
			if (next.has(id)) {
				next.delete(id);
			} else {
				next.add(id);
			}
			return next;
		});
	}

	function clearFilters() {
		setQueryInput("");
		setDebouncedQuery("");
		setScopeFilter("all");
		setKindFilter("all");
	}

	async function handleToggleAutoRecall(next: boolean) {
		setLocalBusy(true);
		try {
			const updated = await command<Partial<MemoryConfig>>("/api/plugin-config/memory", { autoRecall: next }, "PATCH");
			setAutoRecall(updated.autoRecall !== false);
			onNotice(`自動想起を${next ? "有効" : "無効"}にしました。`);
		} catch (reason: unknown) {
			onError(`メモリ設定の更新に失敗しました。詳細: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleDelete(memory: MemoryEntry) {
		setLocalBusy(true);
		try {
			await api(`/api/memories/${encodeURIComponent(memory.id)}`, { method: "DELETE" });
			setMemories((current) => current.filter((item) => item.id !== memory.id));
			setConfirmDeleteId(undefined);
			onNotice(`メモリ「${memory.title}」を削除しました。`);
		} catch (reason: unknown) {
			onError(`メモリの削除に失敗しました。詳細: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleCreate(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setFormError(undefined);
		const trimmedTitle = title.trim();
		const trimmedBody = body.trim();
		if (!trimmedTitle) {
			setFormError("タイトルを入力してください。");
			return;
		}
		if (!trimmedBody) {
			setFormError("本文を入力してください。");
			return;
		}
		const selectedWorkspace = hasWorkspaces
			? workspaces?.find((ws) => ws.workspaceId === selectedWorkspaceId)
			: undefined;
		const resolvedWorkspacePath =
			scope === "workspace"
				? selectedWorkspace
					? selectedWorkspace.path
					: workspacePath.trim() || undefined
				: undefined;
		const paths = parsePathsInput(pathsText);
		const payload: Record<string, unknown> = {
			title: trimmedTitle,
			body: trimmedBody,
			kind,
			scope,
			...(scope === "workspace" && resolvedWorkspacePath ? { workspacePath: resolvedWorkspacePath } : {}),
			...(scope === "workspace" && selectedWorkspace ? { workspaceId: selectedWorkspace.workspaceId } : {}),
			...(paths ? { paths } : {}),
		};

		setLocalBusy(true);
		try {
			await command<MemoryCreateResponse>("/api/memories", payload, "POST");
			closeForm();
			onNotice(`メモリ「${trimmedTitle}」を追加しました。`);
			await loadMemories();
		} catch (reason: unknown) {
			const msg = errorMessage(reason);
			setFormError(msg);
			onError(`メモリの追加に失敗しました。詳細: ${msg}`);
		} finally {
			setLocalBusy(false);
		}
	}

	return (
		<>
			<h3>メモリ設定</h3>
			<p className="settings-description">
				セッション横断で共有する長期メモリ（好み・設計方針・落とし穴・手順）を管理します。データは Markdown ファイルと
				SQLite FTS5 インデックスで保存されます。
			</p>
			<p className="settings-state">
				自動想起: {autoRecall ? "有効" : "無効"} · {hasActiveFilters ? "表示中" : "保存済み"} {memories.length} 件
			</p>

			<fieldset className="settings-section" disabled={disabled}>
				<legend>自動想起の設定</legend>
				<label className="settings-toggle appearance-toggle-row">
					<span className="appearance-toggle-copy">
						<strong>会話開始時の自動想起（autoRecall）</strong>
						<span>関連するメモリ上位 5 件を各ターンのコンテキストへ自動で差し込みます。</span>
					</span>
					<input
						type="checkbox"
						checked={autoRecall}
						disabled={disabled}
						onChange={(event) => void handleToggleAutoRecall(event.currentTarget.checked)}
					/>
				</label>
				<p className="fine-print">最大 6,000 文字まで差し込まれます。オフにしても検索やツール呼び出しは利用できます。</p>
			</fieldset>

			{loadError && (
				<p className={styles.errorBanner} role="alert">
					{loadError}
				</p>
			)}

			<section className="settings-section" aria-label="保存済みメモリ一覧">
				<div className={styles.headerRow}>
					<h4>保存済みメモリ</h4>
					<div className={styles.headerActions}>
						<button
							type="button"
							className={styles.iconButton}
							disabled={disabled || loading}
							aria-label="メモリ一覧を再読み込み"
							title="再読み込み"
							onClick={() => void loadMemories()}
						>
							<Icon name="refresh" size="inline" />
						</button>
						<button
							type="button"
							disabled={disabled}
							aria-expanded={formOpen}
							onClick={() => (formOpen ? closeForm() : setFormOpen(true))}
						>
							<Icon name="plus" size="inline" /> メモリを追加
						</button>
					</div>
				</div>

				<div className={styles.filterRow}>
					<div className={styles.searchBox}>
						<Icon name="search" size="inline" className={styles.searchIcon} />
						<input
							type="search"
							className={styles.searchInput}
							value={queryInput}
							onChange={(event) => setQueryInput(event.currentTarget.value)}
							placeholder="キーワードで検索（日本語・英語）"
							aria-label="メモリを検索"
						/>
						{queryInput && (
							<button
								type="button"
								className={styles.clearButton}
								aria-label="検索をクリア"
								onClick={() => {
									setQueryInput("");
									setDebouncedQuery("");
								}}
							>
								<Icon name="close" size="inline" />
							</button>
						)}
					</div>
					<div className={styles.filterSelect}>
						<Select
							aria-label="スコープで絞り込み"
							value={scopeFilter}
							onChange={(value) => setScopeFilter(value as "all" | MemoryScope)}
						>
							<option value="all">すべてのスコープ</option>
							<option value="global">グローバル</option>
							<option value="workspace">ワークスペース</option>
						</Select>
					</div>
					<div className={styles.filterSelect}>
						<Select
							aria-label="種別で絞り込み"
							value={kindFilter}
							onChange={(value) => setKindFilter(value as "all" | MemoryKind)}
						>
							<option value="all">すべての種別</option>
							<option value="preference">好み</option>
							<option value="architecture">設計方針</option>
							<option value="pitfall">落とし穴</option>
							<option value="workflow">手順</option>
						</Select>
					</div>
				</div>

				{loading && memories.length === 0 ? (
					<p className={styles.emptyState} role="status">
						読み込み中…
					</p>
				) : memories.length === 0 ? (
					<div className={styles.emptyCard}>
						<p className={styles.emptyTitle}>
							{hasActiveFilters ? "条件に一致するメモリはありません。" : "保存済みのメモリはありません。"}
						</p>
						<p className={styles.emptyState}>
							{hasActiveFilters
								? "検索キーワードや絞り込み条件を見直してください。"
								: "好み・設計方針・落とし穴などを登録するとセッション横断で活用できます。"}
						</p>
						{hasActiveFilters ? (
							<button type="button" onClick={clearFilters}>
								条件をクリア
							</button>
						) : (
							<button type="button" className="appearance-primary-btn" disabled={disabled} onClick={() => setFormOpen(true)}>
								<Icon name="plus" size="inline" /> メモリを追加
							</button>
						)}
					</div>
				) : (
					<div className={styles.memoryList}>
						{memories.map((memory) => {
							const longBody = isLongMemoryBody(memory.body);
							const expanded = expandedIds.has(memory.id);
							const confirmingDelete = confirmDeleteId === memory.id;
							return (
								<article key={memory.id} className={styles.memoryCard}>
									<div className={styles.memoryTop}>
										<div className={styles.memoryIdentity}>
											<div className={styles.titleRow}>
												<span className={styles.memoryTitle}>{memory.title}</span>
												<span className={`${styles.badge} ${memory.scope === "workspace" ? styles.badgeWorkspace : ""}`}>
													{SCOPE_LABELS[memory.scope]}
												</span>
												<span className={`${styles.badge} ${memory.kind === "pitfall" ? styles.badgePitfall : ""}`}>
													{KIND_LABELS[memory.kind]}
												</span>
											</div>
											<p className={`${styles.memoryBody} ${longBody && !expanded ? styles.memoryBodyClamped : ""}`}>
												{memory.body}
											</p>
											{longBody && (
												<button
													type="button"
													className={styles.expandButton}
													aria-expanded={expanded}
													onClick={() => toggleExpanded(memory.id)}
												>
													{expanded ? "折りたたむ" : "全文を表示"}
												</button>
											)}
											<div className={styles.metaRow}>
												<time dateTime={memory.updatedAt}>{formatDate(memory.updatedAt)}</time>
												{memory.workspacePath && <span>{memory.workspacePath}</span>}
												{memory.paths?.map((pathItem) => (
													<code key={pathItem} className={styles.pathChip}>
														{pathItem}
													</code>
												))}
											</div>
										</div>
										<div className={styles.cardActions}>
											{confirmingDelete ? (
												<span className={styles.confirmGroup}>
													<button
														type="button"
														className={styles.confirmDangerButton}
														disabled={disabled}
														aria-label={`メモリ「${memory.title}」を本当に削除`}
														onClick={() => void handleDelete(memory)}
													>
														本当に削除
													</button>
													<button type="button" disabled={disabled} onClick={() => setConfirmDeleteId(undefined)}>
														キャンセル
													</button>
												</span>
											) : (
												<button
													type="button"
													className="danger"
													disabled={disabled}
													aria-label={`メモリ「${memory.title}」を削除`}
													onClick={() => setConfirmDeleteId(memory.id)}
												>
													<Icon name="trash" size="inline" /> 削除
												</button>
											)}
										</div>
									</div>
								</article>
							);
						})}
					</div>
				)}
			</section>

			{formOpen && (
				<form className="settings-section" onSubmit={(event) => void handleCreate(event)} noValidate>
					<div className={styles.headerRow}>
						<h4>メモリを追加</h4>
						<button type="button" className={styles.iconButton} aria-label="フォームを閉じる" onClick={closeForm}>
							<Icon name="close" size="inline" />
						</button>
					</div>

					<div className="settings-field-grid">
						<label className={styles.fullSpan}>
							タイトル
							<input
								type="text"
								value={title}
								onChange={(event) => setTitle(event.currentTarget.value)}
								placeholder="例: テストはオフラインフィクスチャで実行する"
								disabled={disabled}
								required
							/>
						</label>
						<label>
							スコープ
							<Select
								aria-label="保存スコープ"
								value={scope}
								disabled={disabled}
								onChange={(value) => {
									const nextScope = value as MemoryScope;
									setScope(nextScope);
									if (nextScope === "workspace" && !selectedWorkspaceId && defaultWorkspaceId) {
										setSelectedWorkspaceId(defaultWorkspaceId);
									}
								}}
							>
								<option value="global">グローバル</option>
								<option value="workspace">ワークスペース</option>
							</Select>
						</label>
						<label>
							種別
							<Select aria-label="メモリ種別" value={kind} disabled={disabled} onChange={(value) => setKind(value as MemoryKind)}>
								<option value="preference">好み</option>
								<option value="architecture">設計方針</option>
								<option value="pitfall">落とし穴</option>
								<option value="workflow">手順</option>
							</Select>
						</label>
						{scope === "workspace" &&
							(hasWorkspaces && workspaces ? (
								<label className={styles.fullSpan}>
									対象ワークスペース
									<Select
										aria-label="対象ワークスペース"
										value={selectedWorkspaceId}
										disabled={disabled}
										onChange={(value) => setSelectedWorkspaceId(value)}
									>
										{workspaces.map((ws) => (
											<option key={ws.workspaceId} value={ws.workspaceId}>
												{workspaceOptionLabel(ws)}
											</option>
										))}
									</Select>
								</label>
							) : (
								<label className={styles.fullSpan}>
									ワークスペースパス（省略時は現在の作業ディレクトリ）
									<input
										type="text"
										value={workspacePath}
										onChange={(event) => setWorkspacePath(event.currentTarget.value)}
										placeholder="/path/to/repo"
										disabled={disabled}
									/>
								</label>
							))}
						<label className={styles.fullSpan}>
							内容
							<textarea
								rows={3}
								value={body}
								onChange={(event) => setBody(event.currentTarget.value)}
								placeholder="セッション間で覚えておくべき事実・制約・手順を簡潔に記載"
								disabled={disabled}
								required
							/>
						</label>
					</div>

					<details className="settings-reconnect">
						<summary>詳細オプション</summary>
						<label>
							関連パス（任意・カンマまたは改行区切り）
							<input
								type="text"
								value={pathsText}
								onChange={(event) => setPathsText(event.currentTarget.value)}
								placeholder="packages/web-harness/src/server/memory-store.ts"
								disabled={disabled}
							/>
						</label>
					</details>

					{formError && (
						<p className={styles.errorBanner} role="alert">
							{formError}
						</p>
					)}

					<div className="settings-form-footer">
						<p className="settings-inline-status">
							{scope === "global" ? "すべてのワークスペースで参照されます。" : "選択したワークスペース内で参照されます。"}
						</p>
						<div className="settings-actions">
							<button type="button" disabled={disabled} onClick={closeForm}>
								キャンセル
							</button>
							<button type="submit" disabled={disabled}>
								メモリを保存
							</button>
						</div>
					</div>
				</form>
			)}
		</>
	);
}
