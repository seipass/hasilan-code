import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { errorMessage } from "./api.ts";
import { PluginApplication } from "./plugins/application.tsx";
import { PluginProfileProvider } from "./plugins/profile.tsx";
import { preferences } from "./preferences.ts";
import { trackVisualViewport } from "./visual-viewport.ts";

const root = document.getElementById("root");
if (!root) throw new Error("Application root is missing");
const application = createRoot(root);
async function start(): Promise<void> {
	application.render(<p role="status">設定を読み込んでいます…</p>);
	try {
		let legacy: Storage | undefined;
		try {
			legacy = window.localStorage;
		} catch {
			/* Browser storage is optional. */
		}
		await preferences.initialize(legacy);
		application.render(
			<StrictMode>
				<PluginProfileProvider>
					<PluginApplication />
				</PluginProfileProvider>
			</StrictMode>,
		);
	} catch (reason) {
		const isRecovery =
			new URLSearchParams(window.location.search).get("recovery") === "1" || window.location.pathname === "/recovery";
		if (isRecovery) {
			application.render(
				<StrictMode>
					<PluginProfileProvider>
						<PluginApplication />
					</PluginProfileProvider>
				</StrictMode>,
			);
			return;
		}
		application.render(
			<div className="global-error" role="alert">
				<span>設定を読み込めません: {errorMessage(reason)}</span>
				<button
					type="button"
					onClick={() => {
						void start();
					}}
				>
					再試行
				</button>
				<button
					type="button"
					onClick={() => {
						window.location.assign("/?recovery=1");
					}}
				>
					リカバリーモードを開く
				</button>
			</div>,
		);
	}
}
window.hasilanFlushPreferences = () => preferences.flush();
window.addEventListener("pagehide", () => {
	void preferences.flush().catch(() => undefined);
});
window.addEventListener("focus", () => {
	void preferences.sync().catch(() => undefined);
});
document.addEventListener("visibilitychange", () => {
	if (document.hidden) void preferences.flush().catch(() => undefined);
});
window.setInterval(() => {
	if (!document.hidden) void preferences.sync().catch(() => undefined);
}, 3000);
void start();
trackVisualViewport();

declare global {
	interface Window {
		hasilanFlushPreferences?: () => Promise<void>;
	}
}
