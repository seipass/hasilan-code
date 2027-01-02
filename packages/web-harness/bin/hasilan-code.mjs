#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_HELP, parseCliArgs, terminalSupportFailure } from "../dist/server/cli.js";
import { runMcpCommand } from "../dist/server/mcp-server/cli.js";
import { runSelfUpdate } from "../dist/server/self-update.js";
import { runServiceCommand } from "../dist/server/service-manager.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const args = process.argv.slice(2);

/** Setup reports whether the terminal plugin can load its native addon. */
function terminalModuleFailure() {
	return terminalSupportFailure(() => createRequire(import.meta.url)("node-pty"), process.platform);
}

try {
	if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
		console.log(`hCode ${manifest.version} (Pi ${manifest.hasilanCode.piVersion})`);
	} else if (args[0] === "update") {
		await runSelfUpdate({
			packageRoot: root,
			currentVersion: manifest.version,
			args: args.slice(1),
		});
	} else if (args[0] === "service") {
		await runServiceCommand({
			packageRoot: root,
			args: args.slice(1),
		});
	} else if (args[0] === "mcp") {
		await runMcpCommand({
			packageRoot: root,
			args: args.slice(1),
		});
	} else if (args[0] === "setup") {
		for (const option of args.slice(1)) {
			if (option !== "--build-pty" && option !== "--skip-browser")
				throw new Error(`Unknown setup option: ${option}`);
		}
		const require = createRequire(import.meta.url);
		let ptyRoot;
		try {
			ptyRoot = dirname(require.resolve("node-pty/package.json"));
		} catch {
			ptyRoot = undefined;
		}
		if (args.includes("--build-pty")) {
			if (!ptyRoot) {
				throw new Error(
					"Optional dependency 'node-pty' is not installed. Reinstall without --omit=optional before running setup --build-pty.",
				);
			}
			console.log("Building node-pty only; this explicitly runs its reviewed install scripts.");
			const command = process.platform === "win32" ? "cmd.exe" : "npm";
			const prefix = process.platform === "win32" ? ["/d", "/s", "/c", "npm"] : [];
			const result = spawnSync(
				command,
				[...prefix, "rebuild", "--prefix", ".", "--ignore-scripts=false", "--foreground-scripts"],
				{ cwd: ptyRoot, stdio: "inherit" },
			);
			if (result.error) throw result.error;
			if (result.status !== 0)
				throw new Error(
					"node-pty build failed. Install your platform's C++ build tools and Python before retrying.",
				);
		}
		if (ptyRoot && process.platform === "darwin") {
			for (const directory of [`prebuilds/darwin-${process.arch}`, "build/Release"]) {
				const helper = join(ptyRoot, directory, "spawn-helper");
				if (existsSync(helper)) chmodSync(helper, 0o755);
			}
		}
		if (args.includes("--build-pty")) {
			const failure = terminalModuleFailure();
			if (failure) throw failure;
		}
		if (!args.includes("--skip-browser")) {
			let playwright;
			try {
				playwright = require("playwright");
			} catch {
				playwright = undefined;
			}
			if (!playwright) {
				console.log(
					"Optional dependency 'playwright' is not installed; skipping Chromium setup (install without --omit=optional to enable browser tools).",
				);
			} else if (existsSync(playwright.chromium.executablePath()))
				console.log("Compatible Chromium is already installed; skipping download.");
			else {
				const cli = join(dirname(require.resolve("playwright/package.json")), "cli.js");
				const result = spawnSync(process.execPath, [cli, "install", "--no-shell", "chromium"], {
					cwd: root,
					stdio: "inherit",
				});
				if (result.error) throw result.error;
				if (result.status !== 0)
					throw new Error("Chromium installation failed. Check the Playwright platform dependencies.");
			}
		}
		console.log("hCode setup completed.");
		if (process.platform === "linux" && !args.includes("--build-pty") && terminalModuleFailure())
			console.log(
				"Terminal support is not built yet. hCode will still start without the integrated terminal; run 'hsc setup --build-pty' (needs C++ compiler, make, Python) whenever you want terminal support.",
			);
	} else {
		const options = parseCliArgs(args);
		if (options.help) console.log(CLI_HELP);
		else {
			const child = spawn(process.execPath, [join(root, "dist/server/main.js"), ...args], { stdio: "inherit" });
			child.once("error", (error) => {
				console.error(error.message);
				process.exitCode = 1;
			});
			for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
			child.once("exit", (code, signal) => {
				process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
			});
		}
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
