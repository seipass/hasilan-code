// Sample external theme plugin for hCode (apiVersion 2).
// Register in plugins.json: { "sample-dusk": "./examples/plugins/sample-theme/plugin.cjs" }
exports.apiVersion = 2;
exports.meta = {
	label: "Dusk (Sample)",
	description: "独自のダーク・ライト配色を提供するサンプルテーマ。",
	category: "core",
};

exports.activate = (ctx) => {
	ctx.registerTheme({
		title: "Dusk (Sample)",
		dark: { background: "#102030", foreground: "#e9eef4", accent: "#9bc4ff", contrast: 55 },
		light: { background: "#faf3e8", foreground: "#23283d", accent: "#2f57a8", contrast: 50 },
	});
};
