import { type FormEvent, useCallback, useEffect, useState } from "react";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import styles from "./ProjectPolicySettings.module.css";
import type { Workspace } from "./types.ts";

interface ProjectPermissionPolicy {
	allowCommands: string[];
	denyCommands: string[];
	denyPaths: string[];
	readOnlyPaths: string[];
}

interface WorkspacePolicyResponse {
	workspaceId: string;
	path: string;
	exists: boolean;
	policy: ProjectPermissionPolicy;
}

const MAX_ENTRIES = 200;
const MAX_ENTRY_CHARS = 512;

interface PolicyFieldSpec {
	readonly key: keyof ProjectPermissionPolicy;
	readonly label: string;
	readonly hint: string;
	readonly placeholder: string;
}

const POLICY_FIELDS: readonly PolicyFieldSpec[] = [
	{
		key: "denyCommands",
		label: "拒否コマンド（denyCommands）",
		hint: "最優先で実行を拒否するコマンドパターン（* と ? が使用可能）。",
		placeholder: "例:\nrm -rf /*\ngit push --force*",
	},
	{
		key: "denyPaths",
		label: "拒否パス（denyPaths）",
		hint: "読み取り・書き込みの両方を拒否するパス glob パターン。",
		placeholder: "例:\n.env\n.env.*\nsecrets/**",
	},
	{
		key: "readOnlyPaths",
		label: "読み取り専用パス（readOnlyPaths）",
		hint: "参照は許可しつつ変更・作成・削除を拒否するパス glob パターン。",
		placeholder: "例:\npackage-lock.json\ndocs/generated/**",
	},
	{
		key: "allowCommands",
		label: "許可コマンド（allowCommands）",
		hint: "確認プロンプトなしで自動許可するコマンドパターン（拒否ルールが優先）。",
		placeholder: "例:\nnpm test*\ngit status\ngit diff*",
	},
];

function parseLines(raw: string): string[] {
	return raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

function formatLines(values: readonly string[]): string {
	return values.join("\n");
}

function workspaceLabel(workspace: Workspace): string {
	const segments = workspace.path.split(/[/\\]/).filter(Boolean);
	const name = segments[segments.length - 1] ?? workspace.path;
	return `${name} (${workspace.path})`;
}

export function ProjectPolicySettings({
	busy,
	workspaceId: initialWorkspaceId,
	workspaces: providedWorkspaces,
	onNotice,
	onError,
}: {
	busy: boolean;
	workspaceId?: string;
	workspaces?: readonly Workspace[];
	onNotice: (message: string) => void;
	onError: (message: string) => void;
}) {
	const [workspaces, setWorkspaces] = useState<readonly Workspace[]>(providedWorkspaces ?? []);
	const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(
		initialWorkspaceId ?? providedWorkspaces?.[0]?.workspaceId ?? "",
	);
	const [policyPath, setPolicyPath] = useState<string>();
	const [exists, setExists] = useState<boolean>(false);
	const [loading, setLoading] = useState(false);
	const [localBusy, setLocalBusy] = useState(false);
	const [loadError, setLoadError] = useState<string>();
	const [formError, setFormError] = useState<string>();

	const [denyCommandsText, setDenyCommandsText] = useState("");
	const [denyPathsText, setDenyPathsText] = useState("");
	const [readOnlyPathsText, setReadOnlyPathsText] = useState("");
	const [allowCommandsText, setAllowCommandsText] = useState("");

	useEffect(() => {
		if (providedWorkspaces && providedWorkspaces.length > 0) {
			setWorkspaces(providedWorkspaces);
			return;
		}
		const controller = new AbortController();
		void api<Workspace[]>("/api/workspaces", { signal: controller.signal })
			.then((list) => {
				if (controller.signal.aborted) return;
				setWorkspaces(list);
			})
			.catch((reason: unknown) => {
				if (!controller.signal.aborted) setLoadError(errorMessage(reason));
			});
		return () => controller.abort();
	}, [providedWorkspaces]);

	useEffect(() => {
		if (selectedWorkspaceId) return;
		const nextId = initialWorkspaceId ?? workspaces[0]?.workspaceId ?? "";
		if (nextId) setSelectedWorkspaceId(nextId);
	}, [initialWorkspaceId, workspaces, selectedWorkspaceId]);

	const applyPolicy = useCallback((response: WorkspacePolicyResponse) => {
		setPolicyPath(response.path);
		setExists(response.exists);
		setDenyCommandsText(formatLines(response.policy.denyCommands));
		setDenyPathsText(formatLines(response.policy.denyPaths));
		setReadOnlyPathsText(formatLines(response.policy.readOnlyPaths));
		setAllowCommandsText(formatLines(response.policy.allowCommands));
	}, []);

	const loadPolicy = useCallback(
		async (targetId: string, signal?: AbortSignal) => {
			setLoading(true);
			setLoadError(undefined);
			setFormError(undefined);
			try {
				const response = await api<WorkspacePolicyResponse>(
					`/api/workspaces/${encodeURIComponent(targetId)}/policy`,
					{ signal },
				);
				if (signal?.aborted) return;
				applyPolicy(response);
			} catch (reason: unknown) {
				if (signal?.aborted) return;
				setLoadError(errorMessage(reason));
			} finally {
				if (!signal?.aborted) setLoading(false);
			}
		},
		[applyPolicy],
	);

	useEffect(() => {
		setPolicyPath(undefined);
		setExists(false);
		setDenyCommandsText("");
		setDenyPathsText("");
		setReadOnlyPathsText("");
		setAllowCommandsText("");
		if (!selectedWorkspaceId) return;
		const controller = new AbortController();
		void loadPolicy(selectedWorkspaceId, controller.signal);
		return () => controller.abort();
	}, [selectedWorkspaceId, loadPolicy]);

	const textValues: Record<keyof ProjectPermissionPolicy, string> = {
		denyCommands: denyCommandsText,
		denyPaths: denyPathsText,
		readOnlyPaths: readOnlyPathsText,
		allowCommands: allowCommandsText,
	};

	const setters: Record<keyof ProjectPermissionPolicy, (value: string) => void> = {
		denyCommands: setDenyCommandsText,
		denyPaths: setDenyPathsText,
		readOnlyPaths: setReadOnlyPathsText,
		allowCommands: setAllowCommandsText,
	};

	const disabled = busy || localBusy;

	async function handleSave(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!selectedWorkspaceId) return;
		setFormError(undefined);

		const payload: ProjectPermissionPolicy = {
			denyCommands: parseLines(denyCommandsText),
			denyPaths: parseLines(denyPathsText),
			readOnlyPaths: parseLines(readOnlyPathsText),
			allowCommands: parseLines(allowCommandsText),
		};

		for (const spec of POLICY_FIELDS) {
			const list = payload[spec.key];
			if (list.length > MAX_ENTRIES) {
				setFormError(`${spec.label} は最大 ${MAX_ENTRIES} 件まで指定できます。`);
				return;
			}
			const tooLong = list.find((item) => item.length > MAX_ENTRY_CHARS);
			if (tooLong) {
				setFormError(`${spec.label} の各行は ${MAX_ENTRY_CHARS} 文字以内で入力してください。`);
				return;
			}
		}

		setLocalBusy(true);
		try {
			const response = await command<WorkspacePolicyResponse>(
				`/api/workspaces/${encodeURIComponent(selectedWorkspaceId)}/policy`,
				payload,
				"PUT",
			);
			applyPolicy(response);
			onNotice("プロジェクトポリシーを保存しました。");
		} catch (reason: unknown) {
			const msg = errorMessage(reason);
			setFormError(msg);
			onError(`プロジェクトポリシーの保存に失敗しました。詳細: ${msg}`);
		} finally {
			setLocalBusy(false);
		}
	}

	return (
		<div className={styles.root}>
			<h3>プロジェクトポリシー設定</h3>
			<p className="settings-description">
				ワークスペースごとの <code>.hasilan-code/policy.json</code> を編集し、コマンド実行やファイル操作の許可・拒否ルールを管理します。
			</p>

			<section className="settings-section" aria-label="対象ワークスペース">
				<div className={styles.workspaceRow}>
					<label className={styles.fieldLabel}>
						<span className={styles.fieldTitle}>ワークスペース</span>
						<select
							value={selectedWorkspaceId}
							onChange={(event) => setSelectedWorkspaceId(event.currentTarget.value)}
							disabled={disabled || workspaces.length === 0}
						>
							{workspaces.length === 0 ? (
								<option value="">ワークスペースなし</option>
							) : (
								workspaces.map((workspace) => (
									<option key={workspace.workspaceId} value={workspace.workspaceId}>
										{workspaceLabel(workspace)}
									</option>
								))
							)}
						</select>
					</label>
					<button
						type="button"
						disabled={disabled || loading || !selectedWorkspaceId}
						onClick={() => void loadPolicy(selectedWorkspaceId)}
					>
						<Icon name="refresh" size="inline" /> 再読み込み
					</button>
				</div>

				{policyPath && (
					<div className={styles.metaRow}>
						<span className={`${styles.badge} ${exists ? styles.badgeSaved : ""}`}>
							{exists ? "設定済み" : "未作成（既定）"}
						</span>
						<code>{policyPath}</code>
					</div>
				)}
			</section>

			{loadError && (
				<p className={styles.errorBox} role="alert">
					ポリシーの読み込みに失敗しました。詳細: {loadError}
				</p>
			)}

			{!selectedWorkspaceId ? (
				<p className={styles.emptyState}>編集するワークスペースを選択してください。</p>
			) : (
				<form className="settings-section" onSubmit={(event) => void handleSave(event)} noValidate>
					<div className={styles.headerRow}>
						<h4>ルール設定（1行に 1 パターン）</h4>
						{loading && (
							<span className={styles.emptyState} role="status">
								読み込み中…
							</span>
						)}
					</div>

					<p className={styles.precedenceNote}>
						評価優先順: <code>denyCommands</code> &gt; <code>denyPaths</code> &gt; <code>readOnlyPaths</code>{" "}
						&gt; <code>allowCommands</code>
					</p>

					{formError && (
						<p className={styles.errorBox} role="alert">
							{formError}
						</p>
					)}

					<div className={styles.fieldGrid}>
						{POLICY_FIELDS.map((spec) => {
							const count = parseLines(textValues[spec.key]).length;
							return (
								<label key={spec.key} className={styles.fieldLabel}>
									<span className={styles.fieldHeader}>
										<span className={styles.fieldTitle}>{spec.label}</span>
										<span className={styles.fieldCount}>
											{count} 件 / 最大 {MAX_ENTRIES} 件
										</span>
									</span>
									<span className={styles.fieldHint}>{spec.hint}</span>
									<textarea
										className={styles.fieldTextarea}
										rows={3}
										value={textValues[spec.key]}
										onChange={(event) => setters[spec.key](event.currentTarget.value)}
										placeholder={spec.placeholder}
										disabled={disabled || loading}
									/>
								</label>
							);
						})}
					</div>

					<div className={styles.formActions}>
						<button type="submit" disabled={disabled || loading}>
							ポリシーを保存
						</button>
					</div>
				</form>
			)}
		</div>
	);
}
