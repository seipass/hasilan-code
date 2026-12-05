import { useState } from "react";
import { Icon } from "./Icon.tsx";
import type { UpdateController } from "./updates.ts";

function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCheckedAt(iso?: string): string | undefined {
	if (!iso) return undefined;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return undefined;
	return date.toLocaleString("ja-JP", {
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function statusBadge(status: NonNullable<UpdateController["state"]>["status"]): {
	label: string;
	configured: boolean | undefined;
} {
	switch (status) {
		case "up-to-date":
			return { label: "最新", configured: true };
		case "downloaded":
			return { label: "再起動で適用可能", configured: true };
		case "available":
			return { label: "更新あり", configured: undefined };
		case "downloading":
			return { label: "ダウンロード中", configured: undefined };
		case "checking":
			return { label: "確認中…", configured: undefined };
		case "error":
			return { label: "確認エラー", configured: false };
		case "unsupported":
			return { label: "開発実行", configured: undefined };
		default:
			return { label: "未確認", configured: undefined };
	}
}

export function UpdateSettings({ updater }: { updater: UpdateController }) {
	const [copied, setCopied] = useState(false);
	const state = updater.state;
	const badge = state
		? statusBadge(state.status)
		: updater.loading
			? { label: "読み込み中…", configured: undefined }
			: statusBadge("error");
	const checkedAt = formatCheckedAt(state?.lastCheckedAt);
	const percent = state?.progress ? Math.round(state.progress.percent) : 0;
	const busy = state?.status === "checking" || state?.status === "downloading";

	const copyUpdateCommand = () => {
		void navigator.clipboard?.writeText("hsc update").then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 2000);
		});
	};

	return (
		<>
			<h3>アップデート</h3>
			<p className="settings-description">
				Hasilan Code のバージョン確認、自動アップデート設定、および最新リリースの適用を行えます。
			</p>
			<section className="settings-section update-status-card">
				<div className="settings-env-header">
					<div className="update-version-meta">
						<h4>Hasilan Code {state ? `v${state.currentVersion}` : "—"}</h4>
						<p className="fine-print">
							{state?.runtime === "desktop" ? "デスクトップアプリ" : "Web / CLI"}
							{state?.piVersion ? ` · Pi v${state.piVersion}` : ""}
							{checkedAt ? ` · 最終確認 ${checkedAt}` : ""}
						</p>
					</div>
					<p
						className="credential-status"
						data-configured={badge.configured}
						data-status={state?.status ?? (updater.loadError ? "error" : "loading")}
					>
						{badge.label}
					</p>
				</div>

				{!state && !updater.loading && (
					<p className="error" role="alert">更新情報を取得できませんでした{updater.loadError && `。詳細: ${updater.loadError}`}</p>
				)}
				{state?.status === "up-to-date" && <p>お使いの Hasilan Code は最新のバージョンです。</p>}
				{state?.status === "checking" && <p role="status">新しいバージョンを確認しています…</p>}
				{state?.status === "unsupported" && (
					<p className="fine-print">
						{state.unsupportedReason ?? "この実行環境では自動更新を使用できません。"}
					</p>
				)}
				{state?.status === "error" && (
					<p className="error" role="alert">
						{state.error ?? "更新の確認に失敗しました。"}
					</p>
				)}

				{state?.status === "available" && (
					<div className="update-available-block">
						<p>
							<strong>Hasilan Code v{state.latestVersion}</strong> が公開されています。
						</p>
						{!state.canAutoInstall && (
							<div className="update-cli-command">
								<p className="fine-print">ターミナルで次のコマンドを実行してアップデートできます。</p>
								<div className="update-cmd-row">
									<code className="settings-cmd-block">hsc update</code>
									<button type="button" onClick={copyUpdateCommand}>
										<Icon name={copied ? "check" : "copy"} size="inline" />
										<span>{copied ? "コピー済み" : "コピー"}</span>
									</button>
								</div>
							</div>
						)}
					</div>
				)}

				{state?.status === "downloading" && (
					<div className="update-progress-block" role="status">
						<div className="update-progress-header">
							<span>
								{state.latestVersion ? `v${state.latestVersion} をダウンロード中…` : "ダウンロード中…"}
							</span>
							<span className="update-progress-percent">{percent}%</span>
						</div>
						<div
							className="update-progress-track"
							role="progressbar"
							aria-valuenow={percent}
							aria-valuemin={0}
							aria-valuemax={100}
						>
							<div className="update-progress-fill" style={{ width: `${percent}%` }} />
						</div>
						{state.progress && state.progress.total > 0 && (
							<p className="fine-print">
								{formatBytes(state.progress.transferred)} / {formatBytes(state.progress.total)}
								{state.progress.bytesPerSecond > 0
									? ` · ${formatBytes(state.progress.bytesPerSecond)}/s`
									: ""}
							</p>
						)}
					</div>
				)}

				{state?.status === "downloaded" && (
					<div className="update-ready-block" role="status">
						<p>
							<strong>Hasilan Code v{state.latestVersion}</strong>{" "}
							のダウンロードが完了しました。アプリを再起動して更新を適用できます。
						</p>
						<p className="fine-print">実行中の AI 作業や端末がある場合は、終了前に確認ダイアログを表示します。</p>
					</div>
				)}

				<div className="settings-form-footer">
					<div className="update-links">
						{state?.releaseUrl && (
							<a href={state.releaseUrl} target="_blank" rel="noreferrer" className="update-release-link">
								<Icon name="external" size="inline" />
								<span>リリースノートを見る</span>
							</a>
						)}
					</div>
					<div className="settings-actions">
						{!state && !updater.loading && (
							<button type="button" onClick={() => { void updater.check(); }}>再試行</button>
						)}
						{state?.status === "downloaded" ? (
							<button type="button" className="update-primary-button" onClick={updater.install}>
								再起動して更新
							</button>
						) : state?.status === "available" && state.canAutoInstall ? (
							<button type="button" className="update-primary-button" onClick={updater.download}>
								ダウンロード
							</button>
						) : null}
						{state && state.status !== "unsupported" && state.status !== "downloaded" && (
							<button
								type="button"
								disabled={busy}
								onClick={() => {
									void updater.check();
								}}
							>
								<Icon name="refresh" size="inline" />
								<span>{state.status === "error" ? "再試行" : "今すぐ確認"}</span>
							</button>
						)}
					</div>
				</div>
			</section>

			<section className="settings-section">
				<label className="settings-toggle appearance-toggle-row">
					<span className="appearance-toggle-copy">
						<strong>
							{state?.runtime === "desktop"
								? "自動で更新を確認してダウンロードする"
								: "起動時に新しいバージョンを自動確認する"}
						</strong>
						<span>
							{state?.runtime === "desktop"
								? "起動時と定期的に最新リリースを確認し、バックグラウンドでダウンロードします。再起動は手動で行えます。"
								: "起動時と定期的に GitHub Releases を確認し、新しいバージョンがあれば上バーと設定画面に通知します。"}
						</span>
					</span>
					<input
						type="checkbox"
						checked={state?.autoUpdate ?? true}
						disabled={!state}
						onChange={(event) => updater.setAutoUpdate(event.currentTarget.checked)}
					/>
				</label>
			</section>
		</>
	);
}
