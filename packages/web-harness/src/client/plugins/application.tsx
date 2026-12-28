import { Component, type ComponentType, lazy, type ReactNode, Suspense, useMemo, useState } from "react";
import { externalPanel } from "./external-panel.tsx";
import { usePluginProfile, useRefreshPluginProfile } from "./profile.tsx";

const applicationModules = import.meta.glob<ComponentType>("../App.tsx", { import: "App" });
const BundledApplication = lazy(() => applicationModules["../App.tsx"]().then((App) => ({ default: App })));
const recoveryModules = import.meta.glob<ComponentType<{ autoReason?: string; onExit?: () => void }>>(
	"./recovery-ui.tsx",
	{
		import: "RecoveryModeView",
	},
);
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
	{ children: ReactNode; onCrash: (message: string) => void },
	{ failed: boolean }
> {
	state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	componentDidCatch(error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		this.props.onCrash(`画面の描画中に致命的なエラーが発生したため、リカバリーモードを自動起動しました: ${message}`);
	}

	render() {
		if (this.state.failed) return loading;
		return this.props.children;
	}
}

export function PluginApplication() {
	const profile = usePluginProfile();
	const refreshProfile = useRefreshPluginProfile();
	const [manualRecovery, setManualRecovery] = useState(isRecoveryUrl);
	const [crashReason, setCrashReason] = useState<string>();
	const selected = profile?.application?.kind === "external" ? profile.application.panel : undefined;
	const View = useMemo(() => (selected ? externalPanel(selected).View : undefined), [selected]);

	const handleCrash = (reason: string) => {
		setCrashReason(reason);
		setManualRecovery(true);
	};
	const exitRecovery = () => {
		if (typeof window !== "undefined") {
			const url = new URL(window.location.href);
			url.searchParams.delete("recovery");
			if (url.pathname === "/recovery") url.pathname = "/";
			if (crashReason) {
				// A failed dynamic import (e.g., transient HMR or chunk load error) is cached
				// in both React.lazy and the browser's ES module map; reload to fetch fresh modules.
				if (url.toString() === window.location.href) {
					window.location.reload();
				} else {
					window.location.assign(url.toString());
				}
				return;
			}
			window.history.replaceState(null, "", url.toString());
		}
		setCrashReason(undefined);
		setManualRecovery(false);
		refreshProfile();
	};

	const missingApplication = profile !== undefined && profile.application === null;
	const autoReason =
		crashReason ??
		(missingApplication && !profile.recoveryMode
			? "表示可能なアプリ画面（workspace-ui 等）が無効または読み込み失敗のため、リカバリーモードを自動起動しました。"
			: undefined);

	if (manualRecovery || profile?.recoveryMode || missingApplication) {
		return (
			<Suspense fallback={loading}>
				<RecoveryApplication autoReason={autoReason} onExit={exitRecovery} />
			</Suspense>
		);
	}
	if (!profile) return loading;
	if (View)
		return (
			<ApplicationBoundary onCrash={handleCrash}>
				<View opened onDraft={() => {}} onDirtyChange={() => {}} />
			</ApplicationBoundary>
		);
	return (
		<ApplicationBoundary onCrash={handleCrash}>
			<Suspense fallback={loading}>
				<BundledApplication />
			</Suspense>
		</ApplicationBoundary>
	);
}
