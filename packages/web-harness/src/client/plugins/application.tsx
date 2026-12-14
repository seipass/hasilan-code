import { Component, type ComponentType, lazy, type ReactNode, Suspense, useMemo, useState } from "react";
import { externalPanel } from "./external-panel.tsx";
import styles from "./ExternalPanel.module.css";
import { usePluginProfile, useRefreshPluginProfile } from "./profile.tsx";

const applicationModules = import.meta.glob<ComponentType>("../App.tsx", { import: "App" });
const BundledApplication = lazy(() => applicationModules["../App.tsx"]().then((App) => ({ default: App })));
const recoveryModules = import.meta.glob<ComponentType<{ onExit?: () => void }>>("./recovery-ui.tsx", {
	import: "RecoveryModeView",
});
const RecoveryApplication = lazy(() =>
	recoveryModules["./recovery-ui.tsx"]().then((RecoveryModeView) => ({ default: RecoveryModeView })),
);
const loading = <p role="status">プラグインを読み込んでいます…</p>;

function isRecoveryUrl(): boolean {
	if (typeof window === "undefined") return false;
	const params = new URLSearchParams(window.location.search);
	return params.get("recovery") === "1" || window.location.pathname === "/recovery";
}

class ApplicationBoundary extends Component<
	{ children: ReactNode; onOpenRecovery: () => void },
	{ failed: boolean }
> {
	state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	render() {
		if (this.state.failed)
			return (
				<div className="global-error" role="alert">
					<span>標準画面を読み込めませんでした。</span>
					<button type="button" onClick={() => window.location.reload()}>
						再読み込み
					</button>
					<button
						type="button"
						onClick={() => {
							this.setState({ failed: false });
							this.props.onOpenRecovery();
						}}
					>
						リカバリーモードを開く
					</button>
				</div>
			);
		return this.props.children;
	}
}

export function PluginApplication() {
	const profile = usePluginProfile();
	const refreshProfile = useRefreshPluginProfile();
	const [manualRecovery, setManualRecovery] = useState(isRecoveryUrl);
	const selected = profile?.application?.kind === "external" ? profile.application.panel : undefined;
	const View = useMemo(() => (selected ? externalPanel(selected).View : undefined), [selected]);

	const openRecovery = () => setManualRecovery(true);
	const exitRecovery = () => {
		if (typeof window !== "undefined") {
			const url = new URL(window.location.href);
			url.searchParams.delete("recovery");
			if (url.pathname === "/recovery") url.pathname = "/";
			window.history.replaceState(null, "", url.toString());
		}
		setManualRecovery(false);
		refreshProfile();
	};

	if (manualRecovery || profile?.recoveryMode) {
		return (
			<Suspense fallback={loading}>
				<RecoveryApplication onExit={exitRecovery} />
			</Suspense>
		);
	}
	if (!profile) return loading;
	if (View)
		return (
			<ApplicationBoundary onOpenRecovery={openRecovery}>
				<View opened onDraft={() => {}} onDirtyChange={() => {}} />
			</ApplicationBoundary>
		);
	if (profile.application?.kind === "built-in")
		return (
			<ApplicationBoundary onOpenRecovery={openRecovery}>
				<Suspense fallback={loading}>
					<BundledApplication />
				</Suspense>
			</ApplicationBoundary>
		);
	return (
		<main className={styles.panel}>
			<p>表示する画面がありません。プラグイン設定を確認してください。</p>
			<button type="button" onClick={openRecovery}>
				リカバリーモードを開く
			</button>
		</main>
	);
}
