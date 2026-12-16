import { Icon } from "./Icon.tsx";
import styles from "./OnboardingCard.module.css";

const STARTER_PROMPTS = [
	{ label: "構成を把握", prompt: "このプロジェクトのディレクトリ構成と主要なエントリーポイントを要約して。" },
	{ label: "テストを実行", prompt: "このプロジェクトのテストを実行して、現在の状態を確認して。" },
	{ label: "最近の変更を確認", prompt: "直近の git 履歴と未コミットの差分を確認して、次に着手すべき項目を提案して。" },
] as const;

export interface OnboardingCardProps {
	modelReady: boolean;
	modelLabel?: string;
	workspaceLabel?: string;
	hasSession: boolean;
	onOpenProviders: () => void;
	onPickWorkspace?: () => void;
	onInsertStarter: (prompt: string) => void;
}

export function OnboardingCard({
	modelReady,
	modelLabel,
	workspaceLabel,
	hasSession,
	onOpenProviders,
	onPickWorkspace,
	onInsertStarter,
}: OnboardingCardProps) {
	const workspaceReady = Boolean(workspaceLabel);
	if (modelReady && hasSession) return null;

	const completed = (modelReady ? 1 : 0) + (workspaceReady ? 1 : 0) + (hasSession ? 1 : 0);

	return (
		<section className={styles.card} aria-label="初回セットアップ">
			<header className={styles.header}>
				<div className={styles.heading}>
					<h2 className={styles.title}>はじめてのセットアップ</h2>
					<p className={styles.subtitle}>認証・ワークスペース・最初の依頼の3ステップで作業を始められます。</p>
				</div>
				<span className={styles.progress}>{completed} / 3 完了</span>
			</header>
			<div className={styles.steps}>
				<div className={`${styles.step}${modelReady ? ` ${styles.stepDone}` : ""}`}>
					<div className={styles.stepTop}>
						<span className={`${styles.badge}${modelReady ? ` ${styles.badgeDone}` : ""}`}>
							{modelReady ? <Icon name="check" size="inline" /> : "1"}
						</span>
						<div className={styles.stepText}>
							<span className={styles.stepTitle}>モデル認証</span>
							<span className={styles.stepDesc}>
								{modelReady ? (modelLabel ?? "認証済みモデルを利用可能") : "API キーまたは OAuth を設定"}
							</span>
						</div>
					</div>
					{!modelReady && (
						<button type="button" className={styles.actionBtn} onClick={onOpenProviders}>
							プロバイダー設定を開く
						</button>
					)}
				</div>

				<div className={`${styles.step}${workspaceReady ? ` ${styles.stepDone}` : ""}`}>
					<div className={styles.stepTop}>
						<span className={`${styles.badge}${workspaceReady ? ` ${styles.badgeDone}` : ""}`}>
							{workspaceReady ? <Icon name="check" size="inline" /> : "2"}
						</span>
						<div className={styles.stepText}>
							<span className={styles.stepTitle}>ワークスペース選択</span>
							<span className={styles.stepDesc} title={workspaceLabel}>
								{workspaceReady ? workspaceLabel : "作業対象のフォルダーを選択"}
							</span>
						</div>
					</div>
					{onPickWorkspace && (
						<button
							type="button"
							className={`${styles.actionBtn}${workspaceReady ? ` ${styles.actionSecondary}` : ""}`}
							onClick={onPickWorkspace}
						>
							{workspaceReady ? "別のフォルダーを追加" : "フォルダーを追加"}
						</button>
					)}
				</div>

				<div className={`${styles.step}${hasSession ? ` ${styles.stepDone}` : ""}`}>
					<div className={styles.stepTop}>
						<span className={`${styles.badge}${hasSession ? ` ${styles.badgeDone}` : ""}`}>
							{hasSession ? <Icon name="check" size="inline" /> : "3"}
						</span>
						<div className={styles.stepText}>
							<span className={styles.stepTitle}>最初のタスクを実行</span>
							<span className={styles.stepDesc}>定型プロンプトを入力欄へセット</span>
						</div>
					</div>
					<div className={styles.starters}>
						{STARTER_PROMPTS.map((item) => (
							<button
								key={item.label}
								type="button"
								className={styles.starterChip}
								onClick={() => onInsertStarter(item.prompt)}
							>
								{item.label}
							</button>
						))}
					</div>
				</div>
			</div>
		</section>
	);
}
