import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, command, errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import styles from "./ProjectPolicySettings.module.css";
import { Select } from "./Select.tsx";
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

type PolicyKey = keyof ProjectPermissionPolicy;
type PolicyTone = "danger" | "warning" | "primary" | "success";

const MAX_ENTRIES = 200;
const MAX_ENTRY_CHARS = 512;

interface PolicyFieldSpec {
	readonly key: PolicyKey;
	readonly step: number;
	readonly title: string;
	readonly shortTitle: string;
	readonly tone: PolicyTone;
	readonly hint: string;
	readonly placeholder: string;
	readonly presets: readonly string[];
}

const POLICY_FIELDS: readonly PolicyFieldSpec[] = [
	{
		key: "denyCommands",
		step: 1,
		title: "拒否コマンド",
		shortTitle: "拒否コマンド",
		tone: "danger",
		hint: "最優先で実行を拒否するコマンドパターン（* と ? が使用可能）。",
		placeholder: "例:\nrm -rf /*\ngit push --force*",
		presets: ["rm -rf /*", "git push --force*", "git reset --hard*", "sudo *"],
	},
	{
		key: "denyPaths",
		step: 2,
		title: "拒否パス",
		shortTitle: "拒否パス",
		tone: "warning",
		hint: "読み取り・書き込みの両方を拒否するパス glob パターン。",
		placeholder: "例:\n.env\n.env.*\nsecrets/**",
		presets: [".env", ".env.*", "secrets/**", "*.pem"],
	},
	{
		key: "readOnlyPaths",
		step: 3,
		title: "読み取り専用パス",
		shortTitle: "読み取り専用",
		tone: "primary",
		hint: "参照は許可しつつ変更・作成・削除を拒否するパス glob パターン。",
		placeholder: "例:\npackage-lock.json\ndocs/generated/**",
		presets: ["package-lock.json", "pnpm-lock.yaml", "docs/generated/**"],
	},
	{
		key: "allowCommands",
		step: 4,
		title: "許可コマンド",
		shortTitle: "許可コマンド",
		tone: "success",
		hint: "確認プロンプトなしで自動許可するコマンドパターン（拒否ルールが優先）。",
		placeholder: "例:\nnpm test*\ngit status\ngit diff*",
		presets: ["git status", "git diff*", "npm test*", "npm run lint*"],
	},
];

function emptyPolicy(): ProjectPermissionPolicy {
	return {
		denyCommands: [],
		denyPaths: [],
		readOnlyPaths: [],
		allowCommands: [],
	};
}

function parseLines(raw: string): string[] {
	return raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

function formatLines(values: readonly string[]): string {
	return values.join("\n");
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function toneDotClass(tone: PolicyTone): string {
	switch (tone) {
		case "danger":
			return styles.dotDanger;
		case "warning":
			return styles.dotWarning;
		case "primary":
			return styles.dotPrimary;
		case "success":
			return styles.dotSuccess;
	}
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
	const baseId = useId();
	const [workspaces, setWorkspaces] = useState<readonly Workspace[]>(providedWorkspaces ?? []);
	const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(
		initialWorkspaceId ?? providedWorkspaces?.[0]?.workspaceId ?? "",
	);
	const [policyPath, setPolicyPath] = useState<string>();
	const [exists, setExists] = useState<boolean>(false);
	const [savedPolicy, setSavedPolicy] = useState<ProjectPermissionPolicy>(emptyPolicy);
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

	const applyPolicyTexts = useCallback((policy: ProjectPermissionPolicy) => {
		setDenyCommandsText(formatLines(policy.denyCommands));
		setDenyPathsText(formatLines(policy.denyPaths));
		setReadOnlyPathsText(formatLines(policy.readOnlyPaths));
		setAllowCommandsText(formatLines(policy.allowCommands));
	}, []);

	const applyPolicy = useCallback(
		(response: WorkspacePolicyResponse) => {
			const normalized: ProjectPermissionPolicy = {
				denyCommands: [...response.policy.denyCommands],
				denyPaths: [...response.policy.denyPaths],
				readOnlyPaths: [...response.policy.readOnlyPaths],
				allowCommands: [...response.policy.allowCommands],
			};
			setPolicyPath(response.path);
			setExists(response.exists);
			setSavedPolicy(normalized);
			applyPolicyTexts(normalized);
		},
		[applyPolicyTexts],
	);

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
		const empty = emptyPolicy();
		setPolicyPath(undefined);
		setExists(false);
		setSavedPolicy(empty);
		applyPolicyTexts(empty);
		if (!selectedWorkspaceId) return;
		const controller = new AbortController();
		void loadPolicy(selectedWorkspaceId, controller.signal);
		return () => controller.abort();
	}, [selectedWorkspaceId, loadPolicy, applyPolicyTexts]);

	const textValues: Record<PolicyKey, string> = {
		denyCommands: denyCommandsText,
		denyPaths: denyPathsText,
		readOnlyPaths: readOnlyPathsText,
		allowCommands: allowCommandsText,
	};

	const setters: Record<PolicyKey, (value: string) => void> = {
		denyCommands: setDenyCommandsText,
		denyPaths: setDenyPathsText,
		readOnlyPaths: setReadOnlyPathsText,
		allowCommands: setAllowCommandsText,
	};

	const currentPolicy: ProjectPermissionPolicy = {
		denyCommands: parseLines(denyCommandsText),
		denyPaths: parseLines(denyPathsText),
		readOnlyPaths: parseLines(readOnlyPathsText),
		allowCommands: parseLines(allowCommandsText),
	};

	const dirty =
		!stringArraysEqual(currentPolicy.denyCommands, savedPolicy.denyCommands) ||
		!stringArraysEqual(currentPolicy.denyPaths, savedPolicy.denyPaths) ||
		!stringArraysEqual(currentPolicy.readOnlyPaths, savedPolicy.readOnlyPaths) ||
		!stringArraysEqual(currentPolicy.allowCommands, savedPolicy.allowCommands);

	const totalRules =
		currentPolicy.denyCommands.length +
		currentPolicy.denyPaths.length +
		currentPolicy.readOnlyPaths.length +
		currentPolicy.allowCommands.length;

	const disabled = busy || localBusy;

	function appendPreset(key: PolicyKey, pattern: string) {
		const existing = currentPolicy[key];
		if (existing.includes(pattern)) return;
		const currentText = textValues[key].trimEnd();
		setters[key](currentText ? `${currentText}\n${pattern}` : pattern);
		setFormError(undefined);
	}

	function handleRevert() {
		applyPolicyTexts(savedPolicy);
		setFormError(undefined);
	}

	async function handleSave(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!selectedWorkspaceId || !dirty) return;
		setFormError(undefined);

		for (const spec of POLICY_FIELDS) {
			const list = currentPolicy[spec.key];
			if (list.length > MAX_ENTRIES) {
				setFormError(`${spec.title} は最大 ${MAX_ENTRIES} 件まで指定できます。`);
				return;
			}
			const tooLong = list.find((item) => item.length > MAX_ENTRY_CHARS);
			if (tooLong) {
				setFormError(`${spec.title} の各行は ${MAX_ENTRY_CHARS} 文字以内で入力してください。`);
				return;
			}
		}

		setLocalBusy(true);
		try {
			const response = await command<WorkspacePolicyResponse>(
				`/api/workspaces/${encodeURIComponent(selectedWorkspaceId)}/policy`,
				currentPolicy,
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
		<>
			<h3>プロジェクトポリシー設定</h3>
			<p className="settings-description">
				ワークスペースごとの <code>.hasilan-code/policy.json</code> を編集し、コマンド実行やファイル操作の許可・拒否ルールを管理します。
			</p>
			<p className="settings-state">
				{selectedWorkspaceId
					? `${exists ? "設定済み" : "未作成（既定）"} · ルール合計 ${totalRules} 件`
					: "ワークスペース未選択"}
			</p>

			<section className="settings-section" aria-label="対象ワークスペース">
				<div className={styles.workspaceRow}>
					<label>
						ワークスペース
						<Select
							aria-label="対象ワークスペース"
							value={selectedWorkspaceId}
							disabled={disabled || workspaces.length === 0}
							onChange={(value) => setSelectedWorkspaceId(value)}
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
						</Select>
					</label>
					<button
						type="button"
						className={styles.iconButton}
						disabled={disabled || loading || !selectedWorkspaceId}
						aria-label="ポリシーを再読み込み"
						title="再読み込み"
						onClick={() => void loadPolicy(selectedWorkspaceId)}
					>
						<Icon name="refresh" size="inline" />
					</button>
				</div>

				{policyPath && (
					<details className="settings-reconnect">
						<summary>ポリシーファイルの場所</summary>
						<code className={styles.policyPath}>{policyPath}</code>
					</details>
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

					<ol className={styles.precedenceStrip} aria-label="ルールの評価優先順">
						{POLICY_FIELDS.map((spec, index) => (
							<li key={spec.key} className={styles.precedenceStep}>
								<span className={styles.precedencePill}>
									<span className={`${styles.accentDot} ${toneDotClass(spec.tone)}`} aria-hidden="true" />
									<span className={styles.stepNum}>{spec.step}</span>
									<span>{spec.shortTitle}</span>
								</span>
								{index < POLICY_FIELDS.length - 1 && (
									<Icon name="chevronRight" size="inline" className={styles.precedenceArrow} />
								)}
							</li>
						))}
					</ol>

					{formError && (
						<p className={styles.errorBox} role="alert">
							{formError}
						</p>
					)}

					<div className={styles.ruleList}>
						{POLICY_FIELDS.map((spec) => {
							const lines = currentPolicy[spec.key];
							const fieldId = `${baseId}-${spec.key}`;
							return (
								<div key={spec.key} className={styles.ruleCard}>
									<div className={styles.fieldHeader}>
										<div className={styles.fieldTitleGroup}>
											<span className={`${styles.accentDot} ${toneDotClass(spec.tone)}`} aria-hidden="true" />
											<label htmlFor={fieldId} className={styles.fieldTitle}>
												{spec.title}
											</label>
											<code className={styles.fieldKey}>{spec.key}</code>
										</div>
										<span className={styles.fieldCount}>{lines.length} 件</span>
									</div>
									<p className={styles.fieldHint}>{spec.hint}</p>
									<div className={styles.presetRow} aria-label={`${spec.title}のプリセット`}>
										{spec.presets.map((pattern) => {
											const added = lines.includes(pattern);
											return (
												<button
													key={pattern}
													type="button"
													className={`${styles.presetChip} ${added ? styles.presetChipAdded : ""}`}
													disabled={disabled || loading || added}
													aria-pressed={added}
													onClick={() => appendPreset(spec.key, pattern)}
												>
													{added ? <Icon name="check" size="inline" /> : <Icon name="plus" size="inline" />}
													<span>{pattern}</span>
												</button>
											);
										})}
									</div>
									<textarea
										id={fieldId}
										className={styles.fieldTextarea}
										rows={3}
										value={textValues[spec.key]}
										onChange={(event) => {
											setters[spec.key](event.currentTarget.value);
											setFormError(undefined);
										}}
										placeholder={spec.placeholder}
										disabled={disabled || loading}
									/>
								</div>
							);
						})}
					</div>

					<div className="settings-form-footer">
						<p className="settings-inline-status" role="status">
							{loading ? "読み込み中…" : dirty ? "未保存の変更があります" : "保存済み"}
						</p>
						<div className="settings-actions">
							{dirty && (
								<button type="button" disabled={disabled || loading} onClick={handleRevert}>
									変更を戻す
								</button>
							)}
							<button type="submit" disabled={disabled || loading || !dirty}>
								ポリシーを保存
							</button>
						</div>
					</div>
				</form>
			)}
		</>
	);
}
