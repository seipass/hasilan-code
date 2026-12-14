import { BROWSER_TOOLS_ID, COMPUTER_TOOLS_ID } from "../../../shared/plugin-profile.ts";
import type { PluginSettingsTabContext } from "../registry.tsx";

export function EnvironmentSettingsTab({ context }: { context: PluginSettingsTabContext }) {
	const { settings, hasPlugin } = context;
	if (!settings) return null;

	const checkPlugin = (id: string) => (hasPlugin ? hasPlugin(id) : true);
	const browserToolsEnabled = checkPlugin(BROWSER_TOOLS_ID);
	const computerToolsEnabled = checkPlugin(COMPUTER_TOOLS_ID);

	return (
		<>
			<h3>実行環境</h3>
			<p className="settings-description">ブラウザー操作およびデスクトップ操作ツールの準備状況を確認できます。</p>
			{browserToolsEnabled && (
				<section className="settings-section">
					<div className="settings-env-header">
						<h4>Browser use · Playwright</h4>
						<p className="credential-status" data-configured={settings.browser?.ready}>
							{settings.browser?.ready ? "Chromium を利用できます。" : "Chromium の準備が必要です。"}
						</p>
					</div>
					{settings.browser?.error && <p className="error">{settings.browser.error}</p>}
					{!settings.browser?.ready && (
						<>
							<p>サーバーを起動する環境で、次のコマンドを実行してください。</p>
							<p>
								<code className="settings-cmd-block">npx playwright install --no-shell chromium</code>
							</p>
							<p className="fine-print">インストール後、この設定を開き直して状態を確認してください。</p>
						</>
					)}
				</section>
			)}
			{computerToolsEnabled && (
				<section className="settings-section">
					<div className="settings-env-header">
						<h4>Computer use · デスクトップ操作</h4>
						<p className="credential-status" data-configured={settings.computer?.ready}>
							{settings.computer?.ready ? "デスクトップを操作できます。" : "デスクトップ操作の準備が必要です。"}
						</p>
					</div>
					<p>
						画面取得・クリック・ドラッグ・スクロール・文字入力・キー操作に対応します。操作対象はサーバーを実行しているPCです。
					</p>
					{settings.computer?.error && <p className="error">{settings.computer.error}</p>}
					{!settings.computer?.ready &&
						settings.computer?.setup.map((instruction) => (
							<p key={instruction}>
								<code className="settings-cmd-block">{instruction}</code>
							</p>
						))}
					<p className="fine-print">
						macOSは画面収録・アクセシビリティの許可が必要です。LinuxはX11に対応し、Waylandには対応していません。準備後、設定を開き直してください。
					</p>
				</section>
			)}
		</>
	);
}
