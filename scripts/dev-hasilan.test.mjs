import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import {
	parseDevArgs,
	rewriteLoopbackOrigin,
	shouldRestartForPath,
	startDevServer,
} from "./dev-hasilan.mjs";

test("parseDevArgs extracts public port and forwards backend flags", () => {
	assert.deepEqual(parseDevArgs([]), { port: 3080, help: false, backendArgs: [] });
	assert.deepEqual(parseDevArgs(["--port", "4010", "--cwd", "/tmp/ws", "--dev"]), {
		port: 4010,
		help: false,
		backendArgs: ["--cwd", "/tmp/ws"],
	});
	assert.deepEqual(parseDevArgs(["--port=0", "--no-open"]), {
		port: 0,
		help: false,
		backendArgs: ["--no-open"],
	});
	assert.deepEqual(parseDevArgs(["--help"]), { port: 3080, help: true, backendArgs: [] });
	assert.throws(() => parseDevArgs(["--lan"]), /cannot be combined/);
	assert.throws(() => parseDevArgs(["--port", "99999"]), /0 to 65535/);
});

test("shouldRestartForPath matches server source files and ignores tests and editor temp files", () => {
	assert.equal(shouldRestartForPath("main.ts"), true);
	assert.equal(shouldRestartForPath("external-agents/store.ts"), true);
	assert.equal(shouldRestartForPath("config.json"), true);
	assert.equal(shouldRestartForPath("main.test.ts"), false);
	assert.equal(shouldRestartForPath("types.d.ts"), false);
	assert.equal(shouldRestartForPath("styles.css"), false);
	assert.equal(shouldRestartForPath(".main.ts.swp"), false);
	assert.equal(shouldRestartForPath(null), false);
});

test("rewriteLoopbackOrigin only rewrites allowed loopback origins", () => {
	const allowed = new Set(["http://127.0.0.1:3080", "http://localhost:3080"]);
	assert.equal(
		rewriteLoopbackOrigin("http://127.0.0.1:3080", allowed, "http://127.0.0.1:41234"),
		"http://127.0.0.1:41234",
	);
	assert.equal(
		rewriteLoopbackOrigin("http://localhost:3080", allowed, "http://127.0.0.1:41234"),
		"http://127.0.0.1:41234",
	);
	assert.equal(rewriteLoopbackOrigin("https://evil.example", allowed, "http://127.0.0.1:41234"), undefined);
	assert.equal(rewriteLoopbackOrigin(undefined, allowed, "http://127.0.0.1:41234"), undefined);
});

test("startDevServer serves Vite HMR, proxies HTTP + WebSocket with loopback origin checks, and auto-restarts backend on file change", async () => {
	const root = await mkdtemp(join(tmpdir(), "dev-hasilan-test-"));
	const agentDir = join(root, "agent");
	const workspaceDir = join(root, "ws");
	const watchDir = join(root, "watched");
	await mkdir(agentDir, { recursive: true });
	await mkdir(workspaceDir, { recursive: true });
	await mkdir(watchDir, { recursive: true });

	const logs = [];
	let devServer;
	try {
		devServer = await startDevServer({
			port: 0,
			backendArgs: ["--cwd", workspaceDir],
			cwd: workspaceDir,
			env: { ...process.env, HASILAN_CODE_AGENT_DIR: agentDir },
			watchDirs: [watchDir],
			onLog: (line) => logs.push(line),
		});

		// 1. Vite dev server serves HMR-enabled shell and client routes.
		const indexRes = await fetch(`${devServer.publicOrigin}/`);
		assert.equal(indexRes.status, 200);
		const indexHtml = await indexRes.text();
		assert.match(indexHtml, /\/@vite\/client/);

		const sessionRouteRes = await fetch(`${devServer.publicOrigin}/s/test-session-123`);
		assert.equal(sessionRouteRes.status, 200);
		assert.match(await sessionRouteRes.text(), /\/@vite\/client/);

		// 2. GET /api/* proxies to the internal backend.
		const workspacesRes = await fetch(`${devServer.publicOrigin}/api/workspaces`);
		assert.equal(workspacesRes.status, 200);
		const workspaces = await workspacesRes.json();
		assert.ok(Array.isArray(workspaces) && workspaces.length >= 1);
		const workspaceId = workspaces[0].workspaceId;

		// 3. Mutating API accepts same loopback Origin and rejects external Origin.
		const badOriginRes = await fetch(`${devServer.publicOrigin}/api/sessions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "https://evil.example",
			},
			body: JSON.stringify({ workspaceId }),
		});
		assert.equal(badOriginRes.status, 403);

		const okOriginRes = await fetch(`${devServer.publicOrigin}/api/sessions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: devServer.publicOrigin,
			},
			body: JSON.stringify({ workspaceId }),
		});
		assert.equal(okOriginRes.status, 201);

		// 4. WebSocket upgrade proxies cleanly with loopback Origin rewrite.
		const snapshot = await new Promise((resolveMessage, rejectMessage) => {
			const ws = new WebSocket(`ws://127.0.0.1:${devServer.publicPort}/api/events`, {
				headers: { Origin: devServer.publicOrigin },
			});
			const timer = setTimeout(() => {
				ws.terminate();
				rejectMessage(new Error("Timed out waiting for WebSocket snapshot"));
			}, 5_000);
			ws.once("error", (error) => {
				clearTimeout(timer);
				rejectMessage(error);
			});
			ws.once("open", () => {
				ws.send(JSON.stringify({ type: "subscribe", subscriptionId: "sub-1", channel: "workspace", id: workspaceId }));
			});
			ws.on("message", (raw) => {
				const payload = JSON.parse(String(raw));
				if (payload.type === "snapshot") {
					clearTimeout(timer);
					ws.close();
					resolveMessage(payload);
				}
			});
		});
		assert.equal(snapshot.channel, "workspace");
		assert.equal(snapshot.id, workspaceId);

		// 5. Editing a watched .ts file triggers graceful backend restart and recovers cleanly.
		const beforeCount = logs.filter((line) => line.includes("Backend ready")).length;
		await writeFile(join(watchDir, "touch.ts"), "export const touched = 1;\n", "utf8");
		const deadline = Date.now() + 15_000;
		while (logs.filter((line) => line.includes("Backend ready")).length <= beforeCount) {
			if (Date.now() > deadline) {
				throw new Error(`Timed out waiting for backend auto-restart. Logs:\n${logs.join("\n")}`);
			}
			await new Promise((resolveWait) => setTimeout(resolveWait, 100));
		}

		const afterRestartRes = await fetch(`${devServer.publicOrigin}/api/workspaces`);
		assert.equal(afterRestartRes.status, 200);
	} finally {
		await devServer?.close();
		await rm(root, { recursive: true, force: true });
	}
});
