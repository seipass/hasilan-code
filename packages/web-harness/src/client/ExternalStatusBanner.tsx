import { useState } from "react";
import type { ExternalCompatibilityInfo } from "../shared/external-agents.ts";
import { Icon } from "./Icon.tsx";
import styles from "./ExternalStatusBanner.module.css";

export interface ExternalStatusBannerProps {
	providerId: string;
	providerName: string;
	authRequired?: boolean;
	compatibility?: ExternalCompatibilityInfo;
	onOpenExternalSettings: () => void;
}

export function ExternalStatusBanner({
	providerId,
	providerName,
	authRequired,
	compatibility,
	onOpenExternalSettings,
}: ExternalStatusBannerProps) {
	const [dismissedKey, setDismissedKey] = useState<string>();

	const isCompatIssue =
		compatibility && (compatibility.status === "unsupported" || compatibility.status === "broken");
	if (!authRequired && !isCompatIssue) return null;

	const bannerKey = `${providerId}:${authRequired ? "auth" : compatibility?.status ?? ""}`;
	if (dismissedKey === bannerKey) return null;

	const toneClass = authRequired || compatibility?.status === "broken" ? styles.danger : styles.warning;
	const message = authRequired
		? `${providerName} を使用するには認証が必要です。`
		: (compatibility?.advisory ?? `${providerName} の CLI バージョン更新を推奨します。`);

	return (
		<div className={`${styles.banner} ${toneClass}`} role="status" aria-live="polite">
			<div className={styles.copy}>
				<Icon name="warning" size="inline" />
				<span className={styles.text} title={message}>
					{message}
				</span>
			</div>
			<div className={styles.actions}>
				<button type="button" className={styles.actionBtn} onClick={onOpenExternalSettings}>
					{authRequired ? "認証設定を開く" : "外部エージェント設定"}
				</button>
				{!authRequired && (
					<button
						type="button"
						className={styles.dismissBtn}
						aria-label="通知を閉じる"
						onClick={() => setDismissedKey(bannerKey)}
					>
						<Icon name="close" size="inline" />
					</button>
				)}
			</div>
		</div>
	);
}
