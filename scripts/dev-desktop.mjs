import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import sharp from "sharp";
import { appDirectory, provision } from "../apps/desktop/scripts/provision.mjs";
import { parseDevArgs, startDevServer } from "./dev-hasilan.mjs";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const WEB_HARNESS_DIR = resolve(REPO_ROOT, "packages/web-harness");
const DESKTOP_WATCH_DIRS = [resolve(appDirectory, "src"), resolve(appDirectory, "assets")];
const DESKTOP_WATCH_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs", ".cjs", ".css", ".html", ".svg", ".json"]);

export function shouldRestartDesktopForPath(filename) {
	if (typeof filename !== "string" || !filename) return false;
	const normalized = filename.replaceAll("\\", "/");
	if (normalized.endsWith(".d.ts") || /\.test\.[cm]?[jt]sx?$/.test(normalized)) return false;
	return DESKTOP_WATCH_EXTENSIONS.has(extname(normalized).toLowerCase());
}

async function needsIconBuild(sourcePath, targetPath) {
	try {
		const [srcStat, dstStat] = await Promise.all([stat(sourcePath), stat(targetPath)]);
		return srcStat.mtimeMs > dstStat.mtimeMs;
	} catch {
		return true;
	}
}

export async function compileDesktopShell() {
	const startedAt = Date.now();
	const distDir = resolve(appDirectory, "dist");
	await mkdir(distDir, { recursive: true });
	await Promise.all([
		build({
			entryPoints: [resolve(appDirectory, "src/main.ts")],
			outfile: resolve(distDir, "main.cjs"),
			bundle: true,
			platform: "node",
			format: "cjs",
			target: "node22",
			sourcemap: true,
			external: ["electron", "electron-updater"],
		}),
		build({
			entryPoints: [resolve(appDirectory, "src/preload.ts")],
			outfile: resolve(distDir, "preload.cjs"),
			bundle: true,
			platform: "node",
			format: "cjs",
			target: "node22",
			sourcemap: true,
			loader: { ".css": "text", ".svg": "text" },
			external: ["electron"],
		}),
		build({
			entryPoints: [resolve(appDirectory, "src/browser-preload.ts")],
			outfile: resolve(distDir, "browser-preload.cjs"),
			bundle: true,
			platform: "node",
			format: "cjs",
			target: "node22",
			sourcemap: true,
			external: ["electron"],
		}),
	]);
	const html = await readFile(resolve(appDirectory, "assets/startup.html"), "utf8");
	const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
	const hash = createHash("sha256").update(script).digest("base64");
	const iconSource = resolve(WEB_HARNESS_DIR, "public/icon.svg");
	const iconTarget = resolve(distDir, "icon.png");
	await Promise.all([
		writeFile(resolve(distDir, "startup.html"), html.replace("sha256-REPLACE", `sha256-${hash}`)),
		copyFile(resolve(appDirectory, "assets/THIRD_PARTY_NOTICES.txt"), resolve(distDir, "THIRD_PARTY_NOTICES.txt")),
		copyFile(resolve(appDirectory, "assets/codicons/LICENSE.txt"), resolve(distDir, "CODICONS-LICENSE.txt")),
		(async () => {
			if (await needsIconBuild(iconSource, iconTarget)) {
				await sharp(iconSource).resize(512, 512).png().toFile(iconTarget);
			}
		})(),
	]);
	return Date.now() - startedAt;
}

function waitForExit(child, timeoutMs) {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolveExit) => {
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// Process already exited.
			}
		}, timeoutMs);
		child.once("exit", () => {
			clearTimeout(timer);
			resolveExit();
		});
	});
}

async function main() {
	const rawArgs = process.argv.slice(2);
	const hasExplicitPort = rawArgs.some((arg) => arg === "--port" || arg.startsWith("--port="));
	const parsed = parseDevArgs(rawArgs);
	if (parsed.help) {
		console.log("Usage: npm run desktop:dev -- [--port <port>] [backend options]");
		console.log("Starts Vite HMR + auto-restarting backend + Electron shell with live rebuild.");
		return;
	}

	const [shellMs, executable, server] = await Promise.all([
		compileDesktopShell(),
		provision(),
		startDevServer({
			port: hasExplicitPort ? parsed.port : 0,
			backendArgs: parsed.backendArgs,
			cwd: process.env.INIT_CWD ?? process.cwd(),
		}),
	]);

	console.log(`[desktop:dev] Shell ready (${shellMs}ms); launching Electron -> ${server.publicOrigin}/`);
	console.log("[desktop:dev] Desktop shell watch active (apps/desktop/src, apps/desktop/assets)");

	let electronChild = null;
	let shuttingDown = false;
	let restartingElectron = false;
	let pendingShellReason = null;
	let debounceTimer = null;
	let changedShellFile = null;
	const watchers = [];

	const shutdown = async (signal, exitCode) => {
		if (shuttingDown) return;
		shuttingDown = true;
		if (debounceTimer) {
			clearTimeout(debounceTimer);
			debounceTimer = null;
		}
		for (const watcher of watchers) watcher.close();
		const child = electronChild;
		electronChild = null;
		if (child && child.exitCode === null && child.signalCode === null) {
			try {
				child.kill("SIGTERM");
			} catch {
				// Already exited.
			}
			await waitForExit(child, 5_000);
		}
		await server.close();
		process.exitCode = exitCode ?? (signal === "SIGINT" ? 130 : 0);
	};

	const launchElectron = () => {
		if (shuttingDown) return;
		const env = {
			...process.env,
			HASILAN_CODE_DESKTOP_DEV_URL: server.publicOrigin,
		};
		delete env.ELECTRON_RUN_AS_NODE;
		const child = spawn(executable, [appDirectory], {
			stdio: "inherit",
			windowsHide: false,
			env,
		});
		electronChild = child;
		child.once("error", (error) => {
			console.error(`[desktop:dev] Electron failed to start: ${error.message}`);
			void shutdown(undefined, 1);
		});
		child.once("exit", (code) => {
			if (electronChild === child) electronChild = null;
			if (shuttingDown || restartingElectron) return;
			void shutdown(undefined, code ?? 0);
		});
	};

	const restartElectron = async (reason) => {
		if (shuttingDown) return;
		if (restartingElectron) {
			pendingShellReason = reason;
			return;
		}
		restartingElectron = true;
		try {
			let nextReason = reason;
			while (nextReason !== null && !shuttingDown) {
				pendingShellReason = null;
				console.log(`[desktop:dev] Desktop shell change detected (${nextReason}); rebuilding...`);
				try {
					const elapsed = await compileDesktopShell();
					console.log(`[desktop:dev] Shell rebuilt (${elapsed}ms); restarting Electron...`);
				} catch (error) {
					console.error(
						`[desktop:dev] Shell rebuild failed: ${error instanceof Error ? error.message : String(error)}`,
					);
					nextReason = pendingShellReason;
					continue;
				}
				const previous = electronChild;
				electronChild = null;
				if (previous && previous.exitCode === null && previous.signalCode === null) {
					try {
						previous.kill("SIGTERM");
					} catch {
						// Already exited.
					}
					await waitForExit(previous, 5_000);
				}
				if (!shuttingDown) launchElectron();
				nextReason = pendingShellReason;
			}
		} finally {
			restartingElectron = false;
		}
	};

	for (const directory of DESKTOP_WATCH_DIRS) {
		const watcher = watch(directory, { recursive: true }, (_eventType, filename) => {
			if (!shouldRestartDesktopForPath(filename)) return;
			changedShellFile = String(filename);
			if (debounceTimer) clearTimeout(debounceTimer);
			debounceTimer = setTimeout(() => {
				const reason = changedShellFile ?? directory;
				debounceTimer = null;
				changedShellFile = null;
				void restartElectron(reason);
			}, 150);
		});
		watchers.push(watcher);
	}

	launchElectron();
	process.once("SIGINT", () => void shutdown("SIGINT"));
	process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
