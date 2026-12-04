import { describe, expect, it } from "vitest";
import { detectInstallPrefix, parseUpdateArgs, runSelfUpdate } from "../src/server/self-update.ts";
import { UpdateChecker } from "../src/server/updates.ts";
import { compareVersions, isNewerVersion, parseUpdateState, releaseUrlForVersion } from "../src/shared/updates.ts";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("update version helpers", () => {
	it("compares semantic versions including multi-digit and prerelease tags", () => {
		expect(compareVersions("0.3.0", "0.3.0")).toBe(0);
		expect(compareVersions("0.10.0", "0.3.0")).toBe(1);
		expect(compareVersions("0.3.0", "0.3.1")).toBe(-1);
		expect(compareVersions("0.3.0", "0.3.0-beta.1")).toBe(1);
		expect(compareVersions("0.3.0-beta.2", "0.3.0-beta.10")).toBe(-1);
		expect(isNewerVersion("0.3.0", "0.3.1")).toBe(true);
		expect(isNewerVersion("0.3.0", "0.3.0")).toBe(false);
		expect(isNewerVersion("0.3.1", "0.3.0")).toBe(false);
		expect(isNewerVersion("0.3.0", "invalid")).toBe(false);
		expect(releaseUrlForVersion("0.4.0")).toBe("https://github.com/seipass/hasilan-code/releases/tag/hasilan-v0.4.0");
	});

	it("validates UpdateState payloads", () => {
		const valid = parseUpdateState({
			runtime: "desktop",
			currentVersion: "0.3.0",
			status: "downloading",
			autoUpdate: true,
			canAutoInstall: true,
			latestVersion: "0.4.0",
			progress: { percent: 42, transferred: 420, total: 1000, bytesPerSecond: 100 },
		});
		expect(valid?.status).toBe("downloading");
		expect(valid?.progress?.percent).toBe(42);
		expect(parseUpdateState({ runtime: "other", currentVersion: "0.3.0", status: "idle" })).toBeUndefined();
		expect(
			parseUpdateState({
				runtime: "desktop",
				currentVersion: "0.3.0",
				status: "downloading",
				autoUpdate: true,
				canAutoInstall: true,
				progress: { percent: -1, transferred: 0, total: 0, bytesPerSecond: 0 },
			}),
		).toBeUndefined();
	});
});

describe("UpdateChecker", () => {
	it("detects newer releases, caches within TTL, and refreshes on force", async () => {
		let calls = 0;
		let now = 1_700_000_000_000;
		const checker = new UpdateChecker({
			currentVersion: "0.3.0",
			piVersion: "0.68.0",
			now: () => now,
			offline: () => false,
			fetchImpl: async () => {
				calls++;
				return jsonResponse({
					tag_name: calls === 1 ? "hasilan-v0.3.1" : "hasilan-v0.4.0",
					draft: false,
					published_at: "2026-12-03T00:00:00Z",
					html_url: "https://github.com/seipass/hasilan-code/releases/tag/hasilan-v0.3.1",
					assets: [],
				});
			},
		});

		const first = await checker.check();
		expect(first.status).toBe("available");
		expect(first.latestVersion).toBe("0.3.1");
		expect(calls).toBe(1);

		// Within 1h TTL, cached response is returned without fetching again.
		now += 5 * 60 * 1000;
		const cached = await checker.check();
		expect(cached.latestVersion).toBe("0.3.1");
		expect(calls).toBe(1);

		// Force bypasses TTL.
		const forced = await checker.check({ force: true });
		expect(forced.latestVersion).toBe("0.4.0");
		expect(calls).toBe(2);
	});

	it("reports up-to-date and handles offline mode cleanly", async () => {
		const upToDate = new UpdateChecker({
			currentVersion: "0.3.0",
			offline: () => false,
			fetchImpl: async () =>
				jsonResponse({
					tag_name: "hasilan-v0.3.0",
					draft: false,
					assets: [],
				}),
		});
		expect((await upToDate.check()).status).toBe("up-to-date");

		const offline = new UpdateChecker({
			currentVersion: "0.3.0",
			offline: () => true,
		});
		const state = await offline.check();
		expect(state.status).toBe("error");
		expect(state.error).toContain("PI_OFFLINE=1");
	});
});

describe("CLI self-update helpers", () => {
	it("parses update flags and rejects unknown options", () => {
		expect(parseUpdateArgs(["--check"])).toMatchObject({ checkOnly: true, force: false, setup: false });
		expect(parseUpdateArgs(["--version=0.4.0", "--build-pty"])).toMatchObject({
			version: "0.4.0",
			setup: true,
			buildPty: true,
		});
		expect(() => parseUpdateArgs(["--version", "not-a-version"])).toThrow("Invalid version");
		expect(() => parseUpdateArgs(["--bogus"])).toThrow("Unknown update option");
	});

	it("detects installed npm prefixes and refuses source checkouts", () => {
		expect(detectInstallPrefix("/home/user/.local/share/hasilan-code/lib/node_modules/hasilan-code", "linux")).toBe(
			"/home/user/.local/share/hasilan-code",
		);
		expect(detectInstallPrefix("/home/user/Projects/hasilan-code/packages/web-harness", "linux")).toBeUndefined();
		expect(
			detectInstallPrefix("C:\\Users\\u\\AppData\\Local\\hasilan-code\\node_modules\\hasilan-code", "win32"),
		).toBe("C:\\Users\\u\\AppData\\Local\\hasilan-code");
	});

	it("supports --check and blocks in-place self-update on source checkouts", async () => {
		const lines: string[] = [];
		const fetchImpl = async () =>
			jsonResponse({
				tag_name: "hasilan-v0.4.0",
				draft: false,
				html_url: "https://github.com/seipass/hasilan-code/releases/tag/hasilan-v0.4.0",
				assets: [],
			});
		await runSelfUpdate({
			packageRoot: "/home/user/Projects/hasilan-code/packages/web-harness",
			currentVersion: "0.3.0",
			args: ["--check"],
			platform: "linux",
			fetchImpl,
			log: (line) => lines.push(line),
		});
		expect(lines.join("\n")).toContain("0.3.0 -> 0.4.0");

		await expect(
			runSelfUpdate({
				packageRoot: "/home/user/Projects/hasilan-code/packages/web-harness",
				currentVersion: "0.3.0",
				args: [],
				platform: "linux",
				fetchImpl,
				log: () => undefined,
			}),
		).rejects.toThrow("Source checkout detected");
	});
});
