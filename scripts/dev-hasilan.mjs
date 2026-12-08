import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { extname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer as createViteServer } from "vite";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const WEB_HARNESS_DIR = resolve(REPO_ROOT, "packages/web-harness");
const BACKEND_ENTRY = resolve(WEB_HARNESS_DIR, "src/server/main.ts");
const VITE_CONFIG_FILE = resolve(WEB_HARNESS_DIR, "vite.config.ts");
const WATCH_DIRS = [resolve(WEB_HARNESS_DIR, "src/server"), resolve(WEB_HARNESS_DIR, "src/shared")];
const WATCH_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs", ".cjs", ".json"]);

export function parseDevArgs(argv) {
	let port = 3080;
	let help = false;
	const backendArgs = [];

	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		if (argument === "--help" || argument === "-h") {
			help = true;
			continue;
		}
		if (argument === "--dev") {
			continue;
		}
		if (argument === "--lan") {
			throw new Error("--dev cannot be combined with --lan");
		}
		const equals = argument.indexOf("=");
		const name = equals === -1 ? argument : argument.slice(0, equals);
		if (name === "--port") {
			const value = equals === -1 ? argv[++index] : argument.slice(equals + 1);
			if (value === undefined || !/^\d+$/.test(value) || Number(value) > 65535) {
				throw new Error("--port must be an integer from 0 to 65535");
			}
			port = Number(value);
			continue;
		}
		backendArgs.push(argument);
	}

	return { port, help, backendArgs };
}

export function shouldRestartForPath(filename) {
	if (typeof filename !== "string" || !filename) return false;
	const normalized = filename.replaceAll("\\", "/");
	if (normalized.endsWith(".d.ts") || /\.test\.[cm]?[jt]sx?$/.test(normalized)) return false;
	return WATCH_EXTENSIONS.has(extname(normalized).toLowerCase());
}

export function rewriteLoopbackOrigin(origin, allowedPublicOrigins, backendOrigin) {
	if (typeof origin !== "string" || !allowedPublicOrigins.has(origin)) return undefined;
	return backendOrigin;
}

export async function allocateLoopbackPort(excludePort) {
	for (let attempt = 0; attempt < 10; attempt++) {
		const port = await new Promise((resolvePort, rejectPort) => {
			const probe = createNetServer();
			probe.once("error", rejectPort);
			probe.listen(0, "127.0.0.1", () => {
				const address = probe.address();
				const assigned = typeof address === "object" && address ? address.port : 0;
				probe.close((closeError) => {
					if (closeError) rejectPort(closeError);
					else resolvePort(assigned);
				});
			});
		});
		if (port > 0 && port !== excludePort) return port;
	}
	throw new Error("Could not allocate an internal loopback port for the development backend");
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

export function createBackendSupervisor({
	entry = BACKEND_ENTRY,
	port,
	backendArgs = [],
	env = process.env,
	cwd = process.cwd(),
	onLog = (message) => console.log(message),
}) {
	let current = null;
	let stopping = false;
	let restarting = false;
	let pendingReason = null;

	async function stopCurrent() {
		const child = current;
		if (!child) return;
		current = null;
		if (child.exitCode === null && child.signalCode === null) {
			try {
				child.kill("SIGTERM");
			} catch {
				// Ignore kill error if already exited.
			}
			await waitForExit(child, 8_000);
		}
	}

	async function startCurrent() {
		if (stopping) return false;
		const startedAt = Date.now();
		const child = spawn(process.execPath, [entry, "--dev", "--port", String(port), ...backendArgs], {
			cwd,
			env: { ...env, NODE_ENV: "development" },
			stdio: ["ignore", "pipe", "inherit"],
			windowsHide: true,
		});
		current = child;

		const ready = await new Promise((resolveReady) => {
			let settled = false;
			const finish = (ok) => {
				if (settled) return;
				settled = true;
				clearTimeout(startupTimer);
				resolveReady(ok);
			};

			const startupTimer = setTimeout(() => finish(true), 15_000);
			const lines = createInterface({ input: child.stdout });
			lines.on("line", (line) => {
				if (line.startsWith("hCode: http://127.0.0.1:") || line.startsWith("Hasilan Code: http://127.0.0.1:")) {
					finish(true);
					return;
				}
				if (line.startsWith("Open development URL: http://127.0.0.1:")) {
					return;
				}
				process.stdout.write(`${line}\n`);
			});

			child.once("error", (error) => {
				console.error(`[web:dev] Backend failed to start: ${error.message}`);
				finish(false);
			});
			child.once("exit", (code, signal) => {
				if (current === child) current = null;
				if (!settled) {
					if (!stopping) {
						console.error(
							`[web:dev] Backend exited during startup (${signal ? `signal ${signal}` : `code ${code ?? 1}`}). Waiting for file changes...`,
						);
					}
					finish(false);
				} else if (!stopping && !restarting) {
					console.error(
						`[web:dev] Backend exited unexpectedly (${signal ? `signal ${signal}` : `code ${code ?? 1}`}). Save a server file to restart.`,
					);
				}
			});
		});

		return ready ? Date.now() - startedAt : false;
	}

	async function restart(reason) {
		if (stopping) return;
		if (restarting) {
			pendingReason = reason;
			return;
		}
		restarting = true;
		try {
			let nextReason = reason;
			while (nextReason !== null && !stopping) {
				pendingReason = null;
				onLog(`[web:dev] Server change detected (${nextReason}); restarting backend...`);
				await stopCurrent();
				if (stopping) break;
				const elapsed = await startCurrent();
				if (elapsed !== false) {
					onLog(`[web:dev] Backend ready (${elapsed}ms)`);
				}
				nextReason = pendingReason;
			}
		} finally {
			restarting = false;
		}
	}

	async function stop() {
		stopping = true;
		pendingReason = null;
		await stopCurrent();
	}

	return {
		start: startCurrent,
		restart,
		stop,
	};
}

export async function startDevServer({
	port = 3080,
	backendArgs = [],
	cwd = process.cwd(),
	env = process.env,
	watchDirs = WATCH_DIRS,
	onLog = (message) => console.log(message),
} = {}) {
	const backendPort = await allocateLoopbackPort(port);
	const backendOrigin = `http://127.0.0.1:${backendPort}`;
	const allowedPublicOrigins = new Set();

	const supervisor = createBackendSupervisor({
		port: backendPort,
		backendArgs,
		cwd,
		env,
		onLog,
	});

	const startedMs = await supervisor.start();
	if (startedMs === false) {
		await supervisor.stop();
		throw new Error("Development backend failed to start");
	}

	const vite = await createViteServer({
		configFile: VITE_CONFIG_FILE,
		server: {
			host: "127.0.0.1",
			port,
			strictPort: port !== 0,
			proxy: {
				"/api": {
					target: backendOrigin,
					changeOrigin: true,
					ws: true,
					configure: (proxy) => {
						const applyOriginRewrite = (proxyReq, req) => {
							const rewritten = rewriteLoopbackOrigin(req.headers.origin, allowedPublicOrigins, backendOrigin);
							if (rewritten) proxyReq.setHeader("origin", rewritten);
						};
						proxy.on("proxyReq", applyOriginRewrite);
						proxy.on("proxyReqWs", applyOriginRewrite);
						proxy.on("error", (_error, _req, resOrSocket) => {
							if (resOrSocket && typeof resOrSocket.writeHead === "function") {
								if (!resOrSocket.headersSent) {
									resOrSocket.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
									resOrSocket.end(
										JSON.stringify({
											error: "開発サーバーを再起動しています。数秒後に自動で再接続します。",
										}),
									);
								}
							} else if (resOrSocket && typeof resOrSocket.destroy === "function") {
								resOrSocket.destroy();
							}
						});
					},
				},
			},
		},
	});

	try {
		await vite.listen();
	} catch (error) {
		await vite.close().catch(() => undefined);
		await supervisor.stop();
		throw error;
	}

	const address = vite.httpServer?.address();
	const actualPort = typeof address === "object" && address ? address.port : port;
	const publicOrigin = `http://127.0.0.1:${actualPort}`;
	allowedPublicOrigins.add(publicOrigin);
	allowedPublicOrigins.add(`http://localhost:${actualPort}`);

	let debounceTimer = null;
	let changedFile = null;
	const watchers = [];

	for (const directory of watchDirs) {
		const watcher = watch(directory, { recursive: true }, (_eventType, filename) => {
			if (!shouldRestartForPath(filename)) return;
			changedFile = String(filename);
			if (debounceTimer) clearTimeout(debounceTimer);
			debounceTimer = setTimeout(() => {
				const reason = changedFile ?? directory;
				debounceTimer = null;
				changedFile = null;
				void supervisor.restart(reason);
			}, 150);
		});
		watchers.push(watcher);
	}

	onLog(`hCode (dev auto-reload): ${publicOrigin}/`);
	onLog("[web:dev] Frontend: Vite HMR active (src/client, src/shared)");
	onLog(`[web:dev] Backend:  auto-restart active (src/server, src/shared) -> ${backendOrigin}`);

	let closing = null;
	const close = () => {
		closing ??= (async () => {
			if (debounceTimer) {
				clearTimeout(debounceTimer);
				debounceTimer = null;
			}
			for (const watcher of watchers) watcher.close();
			await Promise.allSettled([vite.close(), supervisor.stop()]);
		})();
		return closing;
	};

	return {
		publicOrigin,
		publicPort: actualPort,
		backendOrigin,
		backendPort,
		restartBackend: (reason = "manual") => supervisor.restart(reason),
		close,
	};
}

async function main() {
	const parsed = parseDevArgs(process.argv.slice(2));
	if (parsed.help) {
		const child = spawn(process.execPath, [BACKEND_ENTRY, "--help"], { stdio: "inherit", windowsHide: true });
		child.once("exit", (code) => {
			process.exitCode = code ?? 0;
		});
		return;
	}

	const server = await startDevServer({
		port: parsed.port,
		backendArgs: parsed.backendArgs,
		cwd: process.env.INIT_CWD ?? process.cwd(),
	});

	let shuttingDown = false;
	const shutdown = (signal) => {
		if (shuttingDown) return;
		shuttingDown = true;
		void server.close().finally(() => {
			process.exitCode = signal === "SIGINT" ? 130 : 0;
		});
	};

	process.once("SIGINT", () => shutdown("SIGINT"));
	process.once("SIGTERM", () => shutdown("SIGTERM"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
