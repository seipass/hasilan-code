import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { MemoryConfig, MemoryEntry, MemoryKind, MemoryScope } from "../shared/memory.ts";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import styles from "./MemorySettings.module.css";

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

export function MemorySettings({
	busy,
	onNotice,
	onError,
}: {
	busy: boolean;
	onNotice: (message: string) => void;
	onError: (message: string) => void;
}) {
	const [memories, setMemories] = useState<MemoryEntry[]>([]);
	const [autoRecall, setAutoRecall] = useState(true);
	const [loading, setLoading] = useState(true);
	const [localBusy, setLocalBusy] = useState(false);
	const [loadError, setLoadError] = useState<string>();

	const [query, setQuery] = useState("");
	const [scopeFilter, setScopeFilter] = useState<"all" | MemoryScope>("all");
	const [kindFilter, setKindFilter] = useState<"all" | MemoryKind>("all");

	const [title, setTitle] = useState("");
	const [body, setBody] = useState("");
	const [kind, setKind] = useState<MemoryKind>("preference");
	const [scope, setScope] = useState<MemoryScope>("global");
	const [workspacePath, setWorkspacePath] = useState("");
	const [pathsText, setPathsText] = useState("");
	const [formError, setFormError] = useState<string>();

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
				if (query.trim()) params.set("q", query.trim());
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
		[query, scopeFilter, kindFilter],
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

	async function handleToggleAutoRecall(next: boolean) {
		setLocalBusy(true);
		try {
			const updated = await command<Partial<MemoryConfig>>(
				"/api/plugin-config/memory",
				{ autoRecall: next },
				"PATCH",
			);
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
		const trimmedWorkspace = workspacePath.trim();
		const paths = parsePathsInput(pathsText);
		const payload: Record<string, unknown> = {
			title: trimmedTitle,
			body: trimmedBody,
			kind,
			scope,
			...(scope === "workspace" && trimmedWorkspace ? { workspacePath: trimmedWorkspace } : {}),
			...(paths ? { paths } : {}),
		};

		setLocalBusy(true);
		try {
			await command<MemoryCreateResponse>("/api/memories", payload, "POST");
			setTitle("");
			setBody("");
			setWorkspacePath("");
			setPathsText("");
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
		<div className={styles.root}>
			<h3>メモリ設定</h3>
			<p className="settings-description">
				セッション横断で共有する長期メモリ（好み・設計方針・落とし穴・手順）を管理します。データは Markdown ファイルと
				SQLite FTS5 インデックスで保存されます。
			</p>

			<section className="settings-section" aria-label="自動想起の設定">
				<div className={styles.toggleRow}>
					<div>
						<label className={styles.toggleLabel}>
							<input
								type="checkbox"
								checked={autoRecall}
								disabled={disabled}
								onChange={(event) => void handleToggleAutoRecall(event.currentTarget.checked)}
							/>
							<span>会話開始時の自動想起（autoRecall）</span>
						</label>
						<p className={styles.toggleHint}>
							有効にすると、関連するメモリ上位 5 件（最大 6,000 文字）を各ターンのコンテキストへ差し込みます。
						</p>
					</div>
				</div>
			</section>

			{loadError && (
				<p className={styles.errorBanner} role="alert">
					{loadError}
				</p>
			)}

			<section className="settings-section" aria-label="保存済みメモリ一覧">
				<div className={styles.headerRow}>
					<h4>保存済みメモリ ({memories.length})</h4>
					<button type="button" disabled={disabled || loading} onClick={() => void loadMemories()}>
						<Icon name="refresh" size="inline" /> 再読み込み
					</button>
				</div>

				<div className={styles.filterRow}>
					<input
						type="search"
						className={styles.searchInput}
						value={query}
						onChange={(event) => setQuery(event.currentTarget.value)}
						placeholder="キーワードで検索（日本語・英語）"
						aria-label="メモリを検索"
					/>
					<select
						className={styles.filterSelect}
						value={scopeFilter}
						aria-label="スコープで絞り込み"
						onChange={(event) => setScopeFilter(event.currentTarget.value as "all" | MemoryScope)}
					>
						<option value="all">すべてのスコープ</option>
						<option value="global">グローバル</option>
						<option value="workspace">ワークスペース</option>
					</select>
					<select
						className={styles.filterSelect}
						value={kindFilter}
						aria-label="種別で絞り込み"
						onChange={(event) => setKindFilter(event.currentTarget.value as "all" | MemoryKind)}
					>
						<option value="all">すべての種別</option>
						<option value="preference">好み</option>
						<option value="architecture">設計方針</option>
						<option value="pitfall">落とし穴</option>
						<option value="workflow">手順</option>
					</select>
				</div>

				{loading && memories.length === 0 ? (
					<p className={styles.emptyState} role="status">
						読み込み中…
					</p>
				) : memories.length === 0 ? (
					<p className={styles.emptyState}>該当するメモリはありません。</p>
				) : (
					<div className={styles.memoryList}>
						{memories.map((memory) => (
							<article key={memory.id} className={styles.memoryCard}>
								<div className={styles.memoryTop}>
									<div className={styles.memoryIdentity}>
										<div className={styles.titleRow}>
											<span className={styles.memoryTitle}>{memory.title}</span>
											<span
												className={`${styles.badge} ${memory.scope === "workspace" ? styles.badgeWorkspace : ""}`}
											>
												{SCOPE_LABELS[memory.scope]}
											</span>
											<span
												className={`${styles.badge} ${memory.kind === "pitfall" ? styles.badgePitfall : ""}`}
											>
												{KIND_LABELS[memory.kind]}
											</span>
										</div>
										<p className={styles.memoryBody}>{memory.body}</p>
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
									<button
										type="button"
										className="danger"
										disabled={disabled}
										aria-label={`メモリ「${memory.title}」を削除`}
										onClick={() => void handleDelete(memory)}
									>
										<Icon name="trash" size="inline" /> 削除
									</button>
								</div>
							</article>
						))}
					</div>
				)}
			</section>

			<form className="settings-section" onSubmit={(event) => void handleCreate(event)} noValidate>
				<h4>メモリを追加</h4>
				{formError && (
					<p className={styles.errorBanner} role="alert">
						{formError}
					</p>
				)}
				<div className={styles.formGrid}>
					<label className={styles.fullSpan}>
						<span>タイトル</span>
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
						<span>スコープ</span>
						<select
							value={scope}
							onChange={(event) => setScope(event.currentTarget.value as MemoryScope)}
							disabled={disabled}
						>
							<option value="global">グローバル</option>
							<option value="workspace">ワークスペース</option>
						</select>
					</label>
					<label>
						<span>種別</span>
						<select
							value={kind}
							onChange={(event) => setKind(event.currentTarget.value as MemoryKind)}
							disabled={disabled}
						>
							<option value="preference">好み</option>
							<option value="architecture">設計方針</option>
							<option value="pitfall">落とし穴</option>
							<option value="workflow">手順</option>
						</select>
					</label>
					{scope === "workspace" && (
						<label className={styles.fullSpan}>
							<span>ワークスペースパス（省略時は現在の作業ディレクトリ）</span>
							<input
								type="text"
								value={workspacePath}
								onChange={(event) => setWorkspacePath(event.currentTarget.value)}
								placeholder="/path/to/repo"
								disabled={disabled}
							/>
						</label>
					)}
					<label className={styles.fullSpan}>
						<span>関連パス（任意・カンマまたは改行区切り）</span>
						<input
							type="text"
							value={pathsText}
							onChange={(event) => setPathsText(event.currentTarget.value)}
							placeholder="packages/web-harness/src/server/memory-store.ts"
							disabled={disabled}
						/>
					</label>
					<label className={styles.fullSpan}>
						<span>内容</span>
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
				<div className={styles.formActions}>
					<button type="submit" disabled={disabled}>
						メモリを保存
					</button>
				</div>
			</form>
		</div>
	);
}
