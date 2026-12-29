import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const vitest = join(root, "node_modules/vitest/dist/cli.js");
const web = join(root, "packages/web-harness");
// Exercise Mistral Vibe's AuthContext, model discovery, and inference stream
// with offline HTTP fixtures on every CI platform.
execFileSync(process.execPath, [vitest, "--run", "test/mistral-vibe-provider.test.ts"], {
	cwd: join(root, "packages/ai"),
	stdio: "inherit",
	env: { ...process.env, PI_OFFLINE: "1", PI_NO_LOCAL_LLM: "1" },
});
const files = readdirSync(join(web, "test"))
	.filter(
		(name) =>
			name.endsWith(".test.ts") &&
			!name.endsWith("-e2e.test.ts") &&
			name !== "browser.test.ts" &&
			!name.endsWith(".browser.test.ts"),
	)
	.map((name) => `test/${name}`);
execFileSync(
	process.execPath,
	[
		"--test",
		"scripts/hasilan-release.test.mjs",
		"scripts/check-runtime-deps.test.mjs",
		"scripts/generate-aur-pkgbuild.test.mjs",
		"scripts/generate-apt-repo.test.mjs",
	],
	{
		cwd: root,
		stdio: "inherit",
	},
);
execFileSync(
	process.execPath,
	[vitest, "--run", "--maxWorkers=2", ...(process.platform === "win32" ? ["--testTimeout=30000"] : []), ...files],
	{
		cwd: web,
		stdio: "inherit",
		env: { ...process.env, PI_OFFLINE: "1", PI_NO_LOCAL_LLM: "1" },
	},
);
// Real Chromium launch and navigation are integration operations, not five-second unit work.
execFileSync(
	process.execPath,
	[
		vitest,
		"--run",
		"--maxWorkers=1",
		"--testTimeout=30000",
		"--hookTimeout=30000",
		"test/browser.test.ts",
		"test/composer-mention.browser.test.ts",
		"test/model-picker.browser.test.ts",
		"test/team-focus.browser.test.ts",
		"test/settings-search.browser.test.ts",
		"test/editor-picker.browser.test.ts",
	],
	{
		cwd: web,
		stdio: "inherit",
		env: { ...process.env, PI_OFFLINE: "1", PI_NO_LOCAL_LLM: "1" },
	},
);
execFileSync(
	process.execPath,
	[
		vitest,
		"--run",
		"--maxWorkers=2",
		"test/http-dispatcher.test.ts",
		"test/suite/agent-session-context-injection.test.ts",
		"test/suite/agent-session-queue.test.ts",
	],
	{
		cwd: join(root, "packages/coding-agent"),
		stdio: "inherit",
		env: { ...process.env, PI_OFFLINE: "1", PI_NO_LOCAL_LLM: "1" },
	},
);
