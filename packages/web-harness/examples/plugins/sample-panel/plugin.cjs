// Sample external sidebar panel plugin for hCode (apiVersion 2).
// Register in plugins.json: { "sample-panel": "./examples/plugins/sample-panel/plugin.cjs" }
exports.apiVersion = 2;
exports.meta = {
	label: "サンプルメモ",
	description: "サイドバーに独自メモ画面を追加するサンプルプラグイン。",
	category: "workspace",
};

exports.activate = (ctx) => {
	ctx.registerPanel({
		title: "サンプルメモ",
		script: "panel.js",
	});
};
