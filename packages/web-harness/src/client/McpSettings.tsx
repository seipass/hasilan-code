import { type FormEvent, useCallback, useEffect, useState } from "react";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import styles from "./McpSettings.module.css";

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

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

const EXPOSURE_OPTIONS: readonly { value: McpExposure; label: string }[] = [
	{ value: "codemode", label: "codemode（推奨）" },
	{ value: "deferred", label: "deferred（遅延検索）" },
	{ value: "direct", label: "direct（常時公開）" },
	{ value: "hidden", label: "hidden（非公開）" },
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
}: {
	busy: boolean;
	onNotice: (message: string) => void;
	onError: (message: string) => void;
}) {
	const [data, setData] = useState<McpServersResponse>();
	const [loading, setLoading] = useState(true);
	const [localBusy, setLocalBusy] = useState(false);
	const [loadError, setLoadError] = useState<string>();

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
		const controller = new AbortController();
		void loadServers(controller.signal);
		return () => controller.abort();
	}, [loadServers]);

	const disabled = busy || localBusy;

	async function handleToggleEnabled(server: McpServerSummary, nextEnabled: boolean) {
		setLocalBusy(true);
		try {
			const response = await command<McpServersResponse>(`/api/mcp/servers/${encodeURIComponent(server.name)}`, {
				method: "PATCH",
				body: { enabled: nextEnabled },
			});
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
			const response = await command<McpServersResponse>(`/api/mcp/servers/${encodeURIComponent(server.name)}`, {
				method: "PATCH",
				body: { exposure: nextExposure },
			});
			setData(response);
			onNotice(`MCP サーバー "${server.name}" の公開方式を ${nextExposure} に変更しました。`);
		} catch (reason: unknown) {
			onError(`公開方式の変更に失敗しました。詳細: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleDelete(server: McpServerSummary) {
		setLocalBusy(true);
		try {
			const response = await command<McpServersResponse>(`/api/mcp/servers/${encodeURIComponent(server.name)}`, {
				method: "DELETE",
			});
			setData(response);
			onNotice(`MCP サーバー "${server.name}" を削除しました。`);
		} catch (reason: unknown) {
			onError(`MCP サーバーの削除に失敗しました。詳細: ${errorMessage(reason)}`);
		} finally {
			setLocalBusy(false);
		}
	}

	async function handleAdd(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setFormError(undefined);
		const trimmedName = name.trim();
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
				return;
			}
			if (Object.keys(headers).length > 0) payload.headers = headers;
		}

		setLocalBusy(true);
		try {
			const response = await command<McpServersResponse & { replaced?: boolean }>("/api/mcp/servers", {
				method: "POST",
				body: payload,
			});
			setData(response);
			setName("");
			setCommandText("");
			setArgsText("");
			setEnvText("");
			setCwdText("");
			setUrlText("");
			setHeadersText("");
			setDescription("");
			setExposure("codemode");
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
	const configErrors = data?.errors ?? [];

	return (
		<div className={styles.root}>
			<h3>MCP 設定</h3>
			<p className="settings-description">
				<code>mcp.json</code> で管理する MCP サーバーを追加・切り替えします。プロジェクト設定は{" "}
				<code>.hasilan-code/mcp.json</code> が <code>.pi/mcp.json</code> より優先されます。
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
					<h4>登録済みサーバー ({servers.length})</h4>
					<button type="button" disabled={disabled || loading} onClick={() => void loadServers()}>
						<Icon name="refresh" size="inline" /> 再読み込み
					</button>
				</div>

				{data && (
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
				)}

				{loading && !data ? (
					<p className={styles.emptyState} role="status">
						読み込み中…
					</p>
				) : servers.length === 0 ? (
					<p className={styles.emptyState}>登録されている MCP サーバーはありません。</p>
				) : (
					<div className={styles.serverList}>
						{servers.map((server) => (
							<article
								key={server.name}
								className={`${styles.serverCard} ${server.enabled ? "" : styles.serverCardDisabled}`}
							>
								<div className={styles.serverTop}>
									<div className={styles.serverIdentity}>
										<div className={styles.serverTitleRow}>
											<span className={styles.serverName}>{server.name}</span>
											<span
												className={`${styles.badge} ${server.scope === "project" ? styles.badgeProject : ""}`}
											>
												{server.scope === "project" ? "プロジェクト" : "グローバル"}
											</span>
											<span className={styles.badge}>
												{server.transport === "http" ? "HTTP" : "stdio"}
											</span>
											{server.override && <span className={styles.badge}>上書きあり</span>}
										</div>
										<span className={styles.serverTarget}>{server.target}</span>
										{server.description && (
											<p className={styles.serverDescription}>{server.description}</p>
										)}
									</div>
									<div className={styles.serverControls}>
										<label className={styles.toggleLabel}>
											<input
												type="checkbox"
												checked={server.enabled}
												disabled={disabled}
												onChange={(event) =>
													void handleToggleEnabled(server, event.currentTarget.checked)
												}
											/>
											<span>{server.enabled ? "有効" : "無効"}</span>
										</label>
										<select
											className={styles.exposureSelect}
											aria-label={`${server.name} の公開方式`}
											value={server.exposure}
											disabled={disabled}
											onChange={(event) =>
												void handleChangeExposure(server, event.currentTarget.value as McpExposure)
											}
										>
											{EXPOSURE_OPTIONS.map((option) => (
												<option key={option.value} value={option.value}>
													{option.label}
												</option>
											))}
										</select>
										<button
											type="button"
											className="danger"
											disabled={disabled}
											aria-label={`${server.name} を削除`}
											onClick={() => void handleDelete(server)}
										>
											<Icon name="trash" size="inline" /> 削除
										</button>
									</div>
								</div>
							</article>
						))}
					</div>
				)}
			</section>

			<form className="settings-section" onSubmit={(event) => void handleAdd(event)} noValidate>
				<h4>サーバーを追加・更新</h4>
				{formError && (
					<p className={styles.formError} role="alert">
						{formError}
					</p>
				)}
				<div className={styles.formGrid}>
					<label>
						<span>サーバー名</span>
						<input
							type="text"
							value={name}
							onChange={(event) => setName(event.currentTarget.value)}
							placeholder="例: filesystem, docs"
							disabled={disabled}
							required
						/>
					</label>
					<label>
						<span>保存先スコープ</span>
						<select
							value={scope}
							onChange={(event) => setScope(event.currentTarget.value as McpScope)}
							disabled={disabled}
						>
							<option value="global">グローバル (~/.hasilan-code/mcp.json 等)</option>
							<option value="project">プロジェクト (.hasilan-code/mcp.json)</option>
						</select>
					</label>
					<label>
						<span>接続方式</span>
						<select
							value={transport}
							onChange={(event) => setTransport(event.currentTarget.value as McpTransport)}
							disabled={disabled}
						>
							<option value="stdio">stdio（ローカルコマンド）</option>
							<option value="http">HTTP（Streamable HTTP）</option>
						</select>
					</label>
					<label>
						<span>公開方式</span>
						<select
							value={exposure}
							onChange={(event) => setExposure(event.currentTarget.value as McpExposure)}
							disabled={disabled}
						>
							{EXPOSURE_OPTIONS.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					</label>

					{transport === "stdio" ? (
						<>
							<label>
								<span>コマンド</span>
								<input
									type="text"
									value={commandText}
									onChange={(event) => setCommandText(event.currentTarget.value)}
									placeholder="例: npx"
									disabled={disabled}
								/>
							</label>
							<label>
								<span>引数</span>
								<input
									type="text"
									value={argsText}
									onChange={(event) => setArgsText(event.currentTarget.value)}
									placeholder="例: -y @modelcontextprotocol/server-filesystem ."
									disabled={disabled}
								/>
							</label>
							<label className={styles.fullSpan}>
								<span>作業ディレクトリ（任意）</span>
								<input
									type="text"
									value={cwdText}
									onChange={(event) => setCwdText(event.currentTarget.value)}
									placeholder="未指定時はセッションの作業ディレクトリ"
									disabled={disabled}
								/>
							</label>
							<label className={styles.fullSpan}>
								<span>環境変数（任意・1行に KEY=VALUE）</span>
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
						<>
							<label className={styles.fullSpan}>
								<span>URL</span>
								<input
									type="url"
									value={urlText}
									onChange={(event) => setUrlText(event.currentTarget.value)}
									placeholder="https://example.com/mcp"
									disabled={disabled}
								/>
							</label>
							<label className={styles.fullSpan}>
								<span>HTTP ヘッダー（任意・1行に Name: Value）</span>
								<textarea
									rows={2}
									value={headersText}
									onChange={(event) => setHeadersText(event.currentTarget.value)}
									placeholder="Authorization: Bearer ${DOCS_TOKEN}"
									disabled={disabled}
								/>
							</label>
						</>
					)}

					<label className={styles.fullSpan}>
						<span>説明（任意）</span>
						<input
							type="text"
							value={description}
							onChange={(event) => setDescription(event.currentTarget.value)}
							placeholder="サーバーの用途を簡潔に記載"
							disabled={disabled}
						/>
					</label>
				</div>

				<div className={styles.formActions}>
					<button type="submit" disabled={disabled}>
						サーバーを保存
					</button>
				</div>
			</form>
		</div>
	);
}
