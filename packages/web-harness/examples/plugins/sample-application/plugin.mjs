// Standalone application shell plugin for hCode (apiVersion 2).
// Works even when every built-in plugin (including workspace-ui) is disabled.
export const apiVersion = 2;
export const hotReloadable = true;
export const meta = {
	label: "Sample Standalone Application",
	description: "標準 UI なしで Pi セッションを実行できる最小構成のアプリケーションサンプル。",
	category: "workspace",
};

export function activate(ctx) {
	ctx.registerPanel({
		title: "Sample Application",
		script: "app.js",
		scope: "application",
	});
}
