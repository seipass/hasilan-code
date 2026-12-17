import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readDaemonEndpoint, removeDaemonEndpoint, writeDaemonEndpoint } from "../src/server/daemon-endpoint.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("daemon endpoint discovery file", () => {
	it("writes, reads, and PID-guards removal of loopback daemon endpoints", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-daemon-ep-"));
		tempDirs.push(agentDir);

		expect(await readDaemonEndpoint(agentDir)).toBeUndefined();

		await writeDaemonEndpoint(agentDir, {
			pid: 4242,
			url: "http://127.0.0.1:3080",
			launchUrl: "http://127.0.0.1:3080/?token=secret-token",
		});

		const read = await readDaemonEndpoint(agentDir);
		expect(read).toMatchObject({
			version: 1,
			pid: 4242,
			url: "http://127.0.0.1:3080",
			launchUrl: "http://127.0.0.1:3080/?token=secret-token",
		});

		// Removing with a different PID must not clobber the active daemon's endpoint file.
		await removeDaemonEndpoint(agentDir, 9999);
		expect(await readDaemonEndpoint(agentDir)).toBeDefined();

		// Removing with the owning PID deletes the endpoint file cleanly.
		await removeDaemonEndpoint(agentDir, 4242);
		expect(await readDaemonEndpoint(agentDir)).toBeUndefined();
	});

	it("rejects non-loopback or mismatched launch URLs", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-daemon-ep-"));
		tempDirs.push(agentDir);

		await expect(
			writeDaemonEndpoint(agentDir, {
				url: "http://0.0.0.0:3080",
				launchUrl: "http://0.0.0.0:3080/?token=abc",
			}),
		).rejects.toThrow("non-loopback");

		await expect(
			writeDaemonEndpoint(agentDir, {
				url: "http://127.0.0.1:3080",
				launchUrl: "http://127.0.0.1:3081/?token=abc",
			}),
		).rejects.toThrow("non-loopback");
	});
});
