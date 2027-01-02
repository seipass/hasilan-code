import { type FormEvent, useCallback, useEffect, useState } from "react";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import { McpServerSection } from "./McpServerSection.tsx";
import styles from "./McpSettings.module.css";
import { Select } from "./Select.tsx";

type McpExposure = "codemode" | "deferred" | "direct" | "hidden";
type McpScope = "global" | "project";
type McpTransport = "stdio" | "http";

interface McpServerSummary {
	name: string;
	scope: McpScope;
	source: string;
	override?: string;
	enabled: boolean;
	exposure: McpExposure;
	transport: McpTransport;
	target: string;
	description?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	headers?: Record<string, string>;
	timeout?: number;
}

interface McpServersResponse {
	servers: McpServerSummary[];
	errors: string[];
	globalConfigPath: string;
	projectConfigPath: string;
	projectConfigPaths: string[];
}

interface McpPreset {
	readonly id: string;
	readonly label: string;
	readonly description: string;
	readonly transport: McpTransport;
	readonly command: string;
	readonly args: string;
	readonly env: string;
	readonly exposure: McpExposure;
}

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

const EXPOSURE_OPTIONS: readonly { value: McpExposure; label: string }[] = [
	{ value: "codemode", label: "CodeMode（推奨）" },
	{ value: "deferred", label: "遅延検索" },
	{ value: "direct", label: "常時公開" },
	{ value: "hidden", label: "非公開" },
];

const MCP_PRESETS: readonly McpPreset[] = [
	{
		id: "filesystem",
		label: "filesystem",
		description: "ローカルファイルの参照・編集",
		transport: "stdio",
		command: "npx",
		args: "-y @modelcontextprotocol/server-filesystem .",
		env: "",
		exposure: "codemode",
	},
	{
		id: "github",
		label: "github",
		description: "GitHub の Issue・PR・コード操作",
		transport: "stdio",
		command: "npx",
		args: "-y @modelcontextprotocol/server-github",
		env: "GITHUB_PERSONAL_ACCESS_TOKEN=${GITHUB_TOKEN}",
		exposure: "codemode",
	},
	{
		id: "fetch",
		label: "fetch",
		description: "Web ページの取得と Markdown 変換",
		transport: "stdio",
		command: "uvx",
		args: "mcp-server-fetch",
		env: "",
		exposure: "codemode",
	},
];

function splitArgs(argsText: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	for (;;) {
		const match = re.exec(argsText);
		if (!match) break;
		out.push(match[1] ?? match[2] ?? match[3] ?? "");
	}
	return out;
}

function formatArgs(args: readonly string[]): string {
	return args.map((item) => (/\s/.test(item) ? `"${item}"` : item)).join(" ");
}

function formatKeyValueLines(record: Record<string, string> | undefined, separator: "=" | ": "): string {
	if (!record) return "";
	return Object.entries(record)
		.map(([key, value]) => `${key}${separator}${value}`)
		.join("\n");
}

function extractStdioCommand(server: McpServerSummary): string {
	if (!server.args || server.args.length === 0) return server.target;
	const suffix = ` ${server.args.join(" ")}`;
	if (server.target.endsWith(suffix)) {
		return server.target.slice(0, server.target.length - suffix.length);
	}
	return server.target.split(/\s+/)[0] ?? server.target;
}

function parseKeyValueLines(text: string, separator: "=" | ":"): Record<string, string> | string {
	const result: Record<string, string> = {};
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const index = line.indexOf(separator);
		if (index <= 0) {
			return `"${line}" は "KEY${separator}VALUE" 形式で入力してください。`;
		}
		const key = line.slice(0, index).trim();
		const value = line.slice(index + 1).trim();
		if (!key) {
			return `"${line}" のキー名が空です。`;
		}
		result[key] = value;
	}
	return result;
}

export function McpSettings({
	busy,
	onNotice,
	onError,
	showServerSection = false,
	showClientSection = true,
	onOpenRemoteSettings,
}: {
	busy: boolean;
	onNotice: (message: string) => void;
	onError: (message: string) => void;
	showServerSection?: boolean;
	showClientSection?: boolean;
	onOpenRemoteSettings?: () => void;
}) {
	const [activeTab, setActiveTab] = useState<"server" | "client">(showServerSection ? "server" : "client");
	const [data, setData] = useState<McpServersResponse>();
	const [loading, setLoading] = useState(true);
	const [localBusy, setLocalBusy] = useState(false);
	const [loadError, setLoadError] = useState<string>();

	const [formOpen, setFormOpen] = useState(false);
	const [advancedOpen, setAdvancedOpen] = useState(false);
	const [editingName, setEditingName] = useState<string>();
	const [editingEnabled, setEditingEnabled] = useState<boolean>(true);
	const [editingTimeout, setEditingTimeout] = useState<number | undefined>(undefined);
	const [confirmDeleteName, setConfirmDeleteName] = useState<string>();

	const [name, setName] = useState("");
	const [scope, setScope] = useState<McpScope>("global");
	const [transport, setTransport] = useState<McpTransport>("stdio");
	const [commandText, setCommandText] = useState("");
	const [argsText, setArgsText] = useState("");
	const [envText, setEnvText] = useState("");
	const [cwdText, setCwdText] = useState("");
	const [urlText, setUrlText] = useState("");
	const [headersText, setHeadersText] = useState("");
	const [exposure, setExposure] = useState<McpExposure>("codemode");
	const [description, setDescription] = useState("");
	const [formError, setFormError] = useState<string>();

	const loadServers = useCallback(async (signal?: AbortSignal) => {
		setLoading(true);
		setLoadError(undefined);
		try {
			const response = await api<McpServersResponse>("/api/mcp/servers", { signal });
			if (signal?.aborted) return;
			setData(response);
		} catch (reason: unknown) {
			if (signal?.aborted) return;
			setLoadError(errorMessage(reason));
		} finally {
			if (!signal?.aborted) setLoading(false);
		}
	}, []);

	useEffect(() => {
		if (!showClientSection) {
			setLoading(false);
			return;
		}
		const controller = new AbortController();
		void loadServers(controller.signal);
		return () => controller.abort();
	}, [loadServers, showClientSection]);

	const disabled = busy || localBusy;

	function resetForm() {
		setEditingName(undefined);
		setEditingEnabled(true);
		setEditingTimeout(undefined);
		setName("");
		setScope("global");
		setTransport("stdio");
		setCommandText("");
		setArgsText("");
		setEnvText("");
		setCwdText("");
		setUrlText("");
		setHeadersText("");
		setExposure("codemode");
		setDescription("");
		setFormError(undefined);
		setAdvancedOpen(false);
	}

	function openAddForm(preset?: McpPreset) {
		resetForm();
		if (preset) {
			setName(preset.id);
			setTransport(preset.transport);
			setCommandText(preset.command);
			setArgsText(preset.args);
			setEnvText(preset.env);
			setExposure(preset.exposure);
			setDescription(preset.description);
			if (preset.env) setAdvancedOpen(true);
		}
		setFormOpen(true);
	}

	function openEditForm(server: McpServerSummary) {
		setEditingName(server.name);
		setEditingEnabled(server.enabled);
		setEditingTimeout(server.timeout);
		setName(server.name);
		setScope(server.scope);
		setTransport(server.transport);
		setExposure(server.exposure);
		setDescription(server.description ?? "");
		setFormError(undefined);
		if (server.transport === "stdio") {
			setCommandText(extractStdioCommand(server));
			setArgsText(formatArgs(server.args ?? []));
			setEnvText(formatKeyValueLines(server.env, "="));
			setCwdText(server.cwd ?? "");
			setUrlText("");
			setHeadersText("");
		} else {
			setUrlText(server.target);
			setHeadersText(formatKeyValueLines(server.headers, ": "));
			setCommandText("");
			setArgsText("");
			setEnvText("");
			setCwdText("");
		}
		const hasAdvanced =
			server.scope !== "global" ||
			server.exposure !== "codemode" ||
			Boolean(server.description) ||
			Boolean(server.cwd) ||
			Boolean(server.env && Object.keys(server.env).length > 0) ||
			Boolean(server.headers && Object.keys(server.headers).length > 0);
		setAdvancedOpen(hasAdvanced);
		setConfirmDeleteName(undefined);
		setFormOpen(true);
	}

	function closeForm() {
		setFormOpen(false);
		resetForm();
	}

	async function handleToggleEnabled(server: McpServerSummary, nextEnabled: boolean) {
		setLocalBusy(true);
		try {
			const response = await command<McpServersResponse>(
				`/api/mcp/servers/${encodeURIComponent(server.name)}`,
				{ enabled: nextEnabled },
				"PATCH",
			);
			setData(response);
			onNotice(`MCP サーバー "${server.name}" を${nextEnabled ? "有効" : "無効"}にしました。`);
		} catch (reason: unknown) {
			onError(`MCP サーバーの更新に失敗しました。詳細: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleChangeExposure(server: McpServerSummary, nextExposure: McpExposure) {
		setLocalBusy(true);
		try {
			const response = await command<McpServersResponse>(
				`/api/mcp/servers/${encodeURIComponent(server.name)}`,
				{ exposure: nextExposure },
				"PATCH",
			);
			setData(response);
			const label = EXPOSURE_OPTIONS.find((item) => item.value === nextExposure)?.label ?? nextExposure;
			onNotice(`MCP サーバー "${server.name}" の公開方式を ${label} に変更しました。`);
		} catch (reason: unknown) {
			onError(`公開方式の変更に失敗しました。詳細: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleDelete(server: McpServerSummary) {
		setLocalBusy(true);
		try {
			const response = await api<McpServersResponse>(`/api/mcp/servers/${encodeURIComponent(server.name)}`, {
				method: "DELETE",
			});
			setData(response);
			setConfirmDeleteName(undefined);
			if (editingName === server.name) closeForm();
			onNotice(`MCP サーバー "${server.name}" を削除しました。`);
		} catch (reason: unknown) {
			onError(`MCP サーバーの削除に失敗しました。詳細: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setFormError(undefined);
		const trimmedName = (editingName ?? name).trim();
		if (!SERVER_NAME_PATTERN.test(trimmedName)) {
			setFormError('サーバー名は英数字、"_"、"-" のみ使用できます。');
			return;
		}
		const payload: Record<string, unknown> = {
			name: trimmedName,
			scope,
			transport,
			exposure,
		};
		if (editingName !== undefined && !editingEnabled) payload.enabled = false;
		if (editingName !== undefined && editingTimeout !== undefined) payload.timeout = editingTimeout;
		if (description.trim()) payload.description = description.trim();
		if (transport === "stdio") {
			const cmd = commandText.trim();
			if (!cmd) {
				setFormError("stdio サーバーにはコマンド名が必要です。");
				return;
			}
			payload.command = cmd;
			const args = splitArgs(argsText);
			if (args.length > 0) payload.args = args;
			const env = parseKeyValueLines(envText, "=");
			if (typeof env === "string") {
				setFormError(`環境変数: ${env}`);
				setAdvancedOpen(true);
				return;
			}
			if (Object.keys(env).length > 0) payload.env = env;
			if (cwdText.trim()) payload.cwd = cwdText.trim();
		} else {
			const rawUrl = urlText.trim();
			if (!URL.canParse(rawUrl) || !/^https?:$/.test(new URL(rawUrl).protocol)) {
				setFormError("有効な http または https の URL を入力してください。");
				return;
			}
			payload.url = rawUrl;
			const headers = parseKeyValueLines(headersText, ":");
			if (typeof headers === "string") {
				setFormError(`ヘッダー: ${headers}`);
				setAdvancedOpen(true);
				return;
			}
			if (Object.keys(headers).length > 0) payload.headers = headers;
		}

		setLocalBusy(true);
		try {
			const response = await command<McpServersResponse & { replaced?: boolean }>("/api/mcp/servers", payload, "POST");
			setData(response);
			closeForm();
			onNotice(
				response.replaced
					? `MCP サーバー "${trimmedName}" を更新しました。`
					: `MCP サーバー "${trimmedName}" を追加しました。`,
			);
		} catch (reason: unknown) {
			const msg = errorMessage(reason);
			setFormError(msg);
			onError(`MCP サーバーの保存に失敗しました。詳細: ${msg}`);
		} finally {
			setLocalBusy(false);
		}
	}

	const servers = data?.servers ?? [];
	const enabledCount = servers.filter((server) => server.enabled).length;
	const configErrors = data?.errors ?? [];
	const showSwitcher = showServerSection && showClientSection;
	const effectiveTab = !showServerSection ? "client" : !showClientSection ? "server" : activeTab;

	return (
		<>
			<h3>MCP 設定</h3>
			{showSwitcher && (
				<div className={styles.modeSwitchBar} role="tablist" aria-label="MCP 設定カテゴリ">
					<button
						type="button"
						role="tab"
						aria-selected={effectiveTab === "server"}
						className={`${styles.modeSwitchTab} ${effectiveTab === "server" ? styles.modeSwitchTabActive : ""}`}
						onClick={() => setActiveTab("server")}
					>
						<span className={styles.modeSwitchTitle}>hCode を公開</span>
						<span className={styles.modeSwitchDesc}>他の AI・ChatGPT・Gemini から hCode を操作</span>
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={effectiveTab === "client"}
						className={`${styles.modeSwitchTab} ${effectiveTab === "client" ? styles.modeSwitchTabActive : ""}`}
						onClick={() => setActiveTab("client")}
					>
						<span className={styles.modeSwitchTitle}>
							外部 MCP ツール
							{data && (
								<span className={styles.badge}>
									{enabledCount} / {servers.length}
								</span>
							)}
						</span>
						<span className={styles.modeSwitchDesc}>hCode が使う外部サーバー（mcp.json）</span>
					</button>
				</div>
			)}
			{showServerSection && effectiveTab === "server" && (
				<McpServerSection
					busy={busy}
					onNotice={onNotice}
					onError={onError}
					onOpenRemoteSettings={onOpenRemoteSettings}
				/>
			)}
			{showClientSection && effectiveTab === "client" && (
				<>
					<p className="settings-description">
						<code>mcp.json</code> で管理する外部 MCP サーバーを追加・切り替えします。プロジェクト設定は{" "}
						<code>.hasilan-code/mcp.json</code> が <code>.pi/mcp.json</code> より優先されます。
					</p>
					<p className="settings-state">
						有効 {enabledCount} / {servers.length} 件
					</p>

			{(loadError || configErrors.length > 0) && (
				<ul className={styles.errorList} role="alert">
					{loadError && <li>{loadError}</li>}
					{configErrors.map((err, index) => (
						<li key={`${index}:${err}`}>{err}</li>
					))}
				</ul>
			)}

			<section className="settings-section" aria-label="登録済み MCP サーバー">
				<div className={styles.headerRow}>
					<h4>登録済みサーバー</h4>
					<div className={styles.headerActions}>
						<button
							type="button"
							className={styles.iconButton}
							disabled={disabled || loading}
							aria-label="MCP サーバー一覧を再読み込み"
							title="再読み込み"
							onClick={() => void loadServers()}
						>
							<Icon name="refresh" size="inline" />
						</button>
						<button
							type="button"
							disabled={disabled}
							aria-expanded={formOpen && !editingName}
							onClick={() => {
								if (formOpen && !editingName) {
									closeForm();
								} else {
									openAddForm();
								}
							}}
						>
							<Icon name="plus" size="inline" /> サーバーを追加
						</button>
					</div>
				</div>

				{loading && !data ? (
					<p className={styles.emptyState} role="status">
						読み込み中…
					</p>
				) : servers.length === 0 ? (
					<div className={styles.emptyCard}>
						<p className={styles.emptyTitle}>登録されている MCP サーバーはありません。</p>
						<p className={styles.emptyState}>よく使われるテンプレートからすぐに追加できます。</p>
						<div className={styles.emptyActions}>
							<button type="button" className="appearance-primary-btn" disabled={disabled} onClick={() => openAddForm()}>
								<Icon name="plus" size="inline" /> サーバーを追加
							</button>
						</div>
						<div className={styles.presetRow} aria-label="テンプレートから追加">
							{MCP_PRESETS.map((preset) => (
								<button
									key={preset.id}
									type="button"
									className={styles.presetChip}
									disabled={disabled}
									onClick={() => openAddForm(preset)}
								>
									<Icon name="plus" size="inline" /> {preset.label}
								</button>
							))}
						</div>
					</div>
				) : (
					<div className={styles.serverList}>
						{servers.map((server) => {
							const confirmingDelete = confirmDeleteName === server.name;
							return (
								<article
									key={server.name}
									className={`${styles.serverCard} ${server.enabled ? "" : styles.serverCardDisabled}`}
								>
									<div className={styles.serverTopRow}>
										<div className={styles.serverTitleRow}>
											<span className={styles.serverName}>{server.name}</span>
											<span className={`${styles.badge} ${server.scope === "project" ? styles.badgeProject : ""}`}>
												{server.scope === "project" ? "プロジェクト" : "グローバル"}
											</span>
											<span className={styles.badge}>{server.transport === "http" ? "HTTP" : "stdio"}</span>
											{server.override && <span className={styles.badge}>上書きあり</span>}
										</div>
										<label className="settings-toggle">
											<span className={styles.toggleText}>{server.enabled ? "有効" : "無効"}</span>
											<input
												type="checkbox"
												aria-label={`${server.name} を有効化`}
												checked={server.enabled}
												disabled={disabled}
												onChange={(event) => void handleToggleEnabled(server, event.currentTarget.checked)}
											/>
										</label>
									</div>

									<div className={styles.serverBottomRow}>
										<div className={styles.serverTargetBlock}>
											<span className={styles.serverTarget}>{server.target}</span>
											{server.description && <p className={styles.serverDescription}>{server.description}</p>}
										</div>
										<div className={styles.serverControls}>
											<div className={styles.exposurePicker}>
												<Select
													aria-label={`${server.name} の公開方式`}
													value={server.exposure}
													disabled={disabled}
													onChange={(value) => void handleChangeExposure(server, value as McpExposure)}
												>
													{EXPOSURE_OPTIONS.map((option) => (
														<option key={option.value} value={option.value}>
															{option.label}
														</option>
													))}
												</Select>
											</div>
											<button
												type="button"
												disabled={disabled}
												aria-label={`${server.name} を編集`}
												onClick={() => openEditForm(server)}
											>
												<Icon name="pencil" size="inline" /> 編集
											</button>
											{confirmingDelete ? (
												<span className={styles.confirmGroup}>
													<button
														type="button"
														className={styles.confirmDangerButton}
														disabled={disabled}
														aria-label={`${server.name} を本当に削除`}
														onClick={() => void handleDelete(server)}
													>
														本当に削除
													</button>
													<button
														type="button"
														disabled={disabled}
														onClick={() => setConfirmDeleteName(undefined)}
													>
														キャンセル
													</button>
												</span>
											) : (
												<button
													type="button"
													className="danger"
													disabled={disabled}
													aria-label={`${server.name} を削除`}
													onClick={() => setConfirmDeleteName(server.name)}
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

				{data && (
					<details className="settings-reconnect">
						<summary>設定ファイルの場所</summary>
						<div className={styles.configPaths}>
							<span className={styles.configPathLine}>
								<span>グローバル:</span>
								<code>{data.globalConfigPath}</code>
							</span>
							<span className={styles.configPathLine}>
								<span>プロジェクト:</span>
								<code>{data.projectConfigPath}</code>
							</span>
						</div>
					</details>
				)}
			</section>

			{formOpen && (
				<form className="settings-section" onSubmit={(event) => void handleSubmit(event)} noValidate>
					<div className={styles.headerRow}>
						<h4>{editingName ? `サーバーを編集: ${editingName}` : "サーバーを追加"}</h4>
						<button type="button" className={styles.iconButton} aria-label="フォームを閉じる" onClick={closeForm}>
							<Icon name="close" size="inline" />
						</button>
					</div>

					{!editingName && (
						<div className={styles.presetRow} aria-label="テンプレートを適用">
							<span className={styles.presetLabel}>テンプレート:</span>
							{MCP_PRESETS.map((preset) => (
								<button
									key={preset.id}
									type="button"
									className={styles.presetChip}
									disabled={disabled}
									onClick={() => openAddForm(preset)}
								>
									{preset.label}
								</button>
							))}
						</div>
					)}

					<div className="settings-field-grid">
						<label>
							サーバー名
							<input
								type="text"
								value={name}
								onChange={(event) => setName(event.currentTarget.value)}
								placeholder="例: filesystem, docs"
								disabled={disabled || editingName !== undefined}
								required
							/>
						</label>
						<label>
							接続方式
							<Select
								aria-label="接続方式"
								value={transport}
								disabled={disabled}
								onChange={(value) => setTransport(value as McpTransport)}
							>
								<option value="stdio">stdio（ローカルコマンド）</option>
								<option value="http">HTTP（Streamable HTTP）</option>
							</Select>
						</label>

						{transport === "stdio" ? (
							<>
								<label>
									コマンド
									<input
										type="text"
										value={commandText}
										onChange={(event) => setCommandText(event.currentTarget.value)}
										placeholder="例: npx"
										disabled={disabled}
									/>
								</label>
								<label>
									引数
									<input
										type="text"
										value={argsText}
										onChange={(event) => setArgsText(event.currentTarget.value)}
										placeholder="例: -y @modelcontextprotocol/server-filesystem ."
										disabled={disabled}
									/>
								</label>
							</>
						) : (
							<label className={styles.fullSpan}>
								URL
								<input
									type="url"
									value={urlText}
									onChange={(event) => setUrlText(event.currentTarget.value)}
									placeholder="https://example.com/mcp"
									disabled={disabled}
								/>
							</label>
						)}
					</div>

					<details
						className="settings-reconnect"
						open={advancedOpen}
						onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
					>
						<summary>詳細オプション</summary>
						<div className="settings-field-grid">
							<label>
								保存先スコープ
								<Select
									aria-label="保存先スコープ"
									value={scope}
									disabled={disabled}
									onChange={(value) => setScope(value as McpScope)}
								>
									<option value="global">グローバル</option>
									<option value="project">プロジェクト</option>
								</Select>
							</label>
							<label>
								公開方式
								<Select
									aria-label="公開方式"
									value={exposure}
									disabled={disabled}
									onChange={(value) => setExposure(value as McpExposure)}
								>
									{EXPOSURE_OPTIONS.map((option) => (
										<option key={option.value} value={option.value}>
											{option.label}
										</option>
									))}
								</Select>
							</label>

							{transport === "stdio" ? (
								<>
									<label className={styles.fullSpan}>
										作業ディレクトリ（任意）
										<input
											type="text"
											value={cwdText}
											onChange={(event) => setCwdText(event.currentTarget.value)}
											placeholder="未指定時はセッションの作業ディレクトリ"
											disabled={disabled}
										/>
									</label>
									<label className={styles.fullSpan}>
										環境変数（任意・1行に KEY=VALUE）
										<textarea
											rows={2}
											value={envText}
											onChange={(event) => setEnvText(event.currentTarget.value)}
											placeholder="API_TOKEN=${API_TOKEN}"
											disabled={disabled}
										/>
									</label>
								</>
							) : (
								<label className={styles.fullSpan}>
									HTTP ヘッダー（任意・1行に Name: Value）
									<textarea
										rows={2}
										value={headersText}
										onChange={(event) => setHeadersText(event.currentTarget.value)}
										placeholder="Authorization: Bearer ${DOCS_TOKEN}"
										disabled={disabled}
									/>
								</label>
							)}

							<label className={styles.fullSpan}>
								説明（任意）
								<input
									type="text"
									value={description}
									onChange={(event) => setDescription(event.currentTarget.value)}
									placeholder="サーバーの用途を簡潔に記載"
									disabled={disabled}
								/>
							</label>
						</div>
					</details>

					{formError && (
						<p className={styles.formError} role="alert">
							{formError}
						</p>
					)}

					<div className="settings-form-footer">
						<p className="settings-inline-status">
							{editingName ? `"${editingName}" の設定を上書き保存します。` : "追加するとすぐに一覧へ反映されます。"}
						</p>
						<div className="settings-actions">
							<button type="button" disabled={disabled} onClick={closeForm}>
								キャンセル
							</button>
							<button type="submit" disabled={disabled}>
								{editingName ? "変更を保存" : "サーバーを追加"}
							</button>
						</div>
					</div>
				</form>
			)}
				</>
			)}
		</>
	);
}
