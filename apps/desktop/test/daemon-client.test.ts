import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discoverRunningDaemon } from "../src/daemon-client.ts";

test("discovers a live loopback daemon, exchanges auth cookie, and loads active plugin IDs", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "hcode-desktop-attach-"));
	const server = createServer((req, res) => {
		if (req.url === "/?token=good-token") {
			res.writeHead(303, {
				Location: "/",
				"Set-Cookie": "pi_web_harness=session-cookie; HttpOnly; SameSite=Strict; Path=/",
			});
			res.end();
			return;
		}
		if (req.url === "/api/plugin-profile" && req.headers.cookie === "pi_web_harness=session-cookie") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ activeIds: ["workspace-ui", "updates", "browser-tools"] }));
			return;
		}
		res.writeHead(401);
		res.end();
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const origin = `http://127.0.0.1:${port}`;

	try {
		await mkdir(join(agentDir, "web-harness"), { recursive: true });
		await writeFile(
			join(agentDir, "web-harness", "daemon-endpoint.json"),
			JSON.stringify({
				version: 1,
				pid: process.pid,
				url: origin,
				launchUrl: `${origin}/?token=good-token`,
				startedAt: new Date().toISOString(),
			}),
		);

		const found = await discoverRunningDaemon({ agentDir, env: {} });
		assert.ok(found);
		assert.equal(found.origin, origin);
		assert.equal(found.launchUrl, `${origin}/?token=good-token`);
		assert.deepEqual(found.activePluginIds, ["workspace-ui", "updates", "browser-tools"]);

		// Respects explicit opt-out via HASILAN_CODE_DESKTOP_NO_ATTACH=1
		const skipped = await discoverRunningDaemon({
			agentDir,
			env: { HASILAN_CODE_DESKTOP_NO_ATTACH: "1" },
		});
		assert.equal(skipped, undefined);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("returns undefined for stale or non-loopback daemon endpoints", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "hcode-desktop-attach-stale-"));
	try {
		await mkdir(join(agentDir, "web-harness"), { recursive: true });
		await writeFile(
			join(agentDir, "web-harness", "daemon-endpoint.json"),
			JSON.stringify({
				version: 1,
				pid: 999999,
				url: "http://evil.example:3080",
				launchUrl: "http://evil.example:3080/?token=bad",
				startedAt: new Date().toISOString(),
			}),
		);
		assert.equal(await discoverRunningDaemon({ agentDir, env: {} }), undefined);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});
