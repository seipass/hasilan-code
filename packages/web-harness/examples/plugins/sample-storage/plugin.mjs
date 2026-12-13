// Custom session storage sample plugin for hCode (apiVersion 2).
// Replace the built-in session-storage plugin via plugins.json:
// { "session-storage": "./examples/plugins/sample-storage/plugin.mjs" }
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const apiVersion = 2;
export const meta = {
	label: "Sample Custom Storage",
	description: "独自の保存先ディレクトリにセッション状態を永続化するサンプルストレージプラグイン。",
	category: "sessions",
};

export function activate(ctx) {
	const root = join(ctx.agentDir, "sample-storage");
	const statePath = join(root, "state.json");
	const sessionsDirectory = join(root, "sessions");
	const importAssetsDirectory = join(root, "import-assets");

	ctx.registerSessionStorage({
		sessionsDirectory,
		importAssetsDirectory,
		async readState() {
			try {
				return JSON.parse(await readFile(statePath, "utf8"));
			} catch (error) {
				if (error && typeof error === "object" && error.code === "ENOENT") return undefined;
				throw error;
			}
		},
		async writeState(snapshot) {
			await mkdir(root, { recursive: true });
			await writeFile(statePath, snapshot, "utf8");
		},
	});
}
