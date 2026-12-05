import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { detectInstallPrefix, parseUpdateArgs, runSelfUpdate } from "../src/server/self-update.ts";
import { UpdateChecker } from "../src/server/updates.ts";
import { compareVersions, isNewerVersion, parseUpdateState, releaseUrlForVersion } from "../src/shared/updates.ts";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

const tarball = "hasilan-code-0.4.0.tgz";
const checksum = `${"a".repeat(64)}  ${tarball}\n`;
function updateWithAssets(asset: typeof fetch, args: string[] = []) {
	const base = "https://github.com/seipass/hasilan-code/releases/download/hasilan-v0.4.0/";
	return runSelfUpdate({
		packageRoot: "/temporary/lib/node_modules/hasilan-code",
		currentVersion: "0.3.0",
		args,
		platform: "linux",
		log: () => {},
		fetchImpl: async (input, init) =>
			String(input).startsWith("https://api.github.com/")
				? jsonResponse({
						tag_name: "hasilan-v0.4.0",
						assets: [tarball, "SHA256SUMS"].map((name) => ({ name, browser_download_url: base + name })),
					})
				: asset(input, init),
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

	it("caps streamed checksums and rejects an oversized tarball before reading it", async () => {
		await expect(updateWithAssets(async () => new Response("x".repeat(1024 * 1024 + 1)))).rejects.toThrow(
			"Checksum download exceeds the 1 MiB limit",
		);
		await expect(
			updateWithAssets(async (input) =>
				String(input).endsWith("SHA256SUMS")
					? new Response(checksum)
					: new Response("oversized", { headers: { "content-length": String(250 * 1024 * 1024 + 1) } }),
			),
		).rejects.toThrow("Package download exceeds the 250 MiB limit");
	});

	it.each([
		["SHA256SUMS", [15_000]],
		[tarball, [15_000, 300_000]],
	] as const)("applies the download deadline to a stalled %s body", async (stalledAsset, deadlines) => {
		const controller = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		const started = Promise.withResolvers<void>();
		const cancel = vi.fn();
		try {
			const update = updateWithAssets(async (input, init) => {
				expect(init?.signal).toBe(controller.signal);
				if (!String(input).endsWith(stalledAsset)) return new Response(checksum);
				return new Response(new ReadableStream({ pull: () => started.resolve(), cancel }));
			});
			const failed = expect(update).rejects.toMatchObject({ name: "AbortError" });
			await started.promise;
			controller.abort();
			await failed;
			expect(timeout.mock.calls.map(([milliseconds]) => milliseconds)).toEqual(deadlines);
			expect(cancel).toHaveBeenCalledOnce();
		} finally {
			timeout.mockRestore();
		}
	});

	it("sets subprocess deadlines for npm install and setup", async () => {
		const subprocess = vi.mocked(spawnSync);
		subprocess.mockReturnValue({
			pid: 1,
			output: [],
			stdout: "Hasilan Code 0.4.0 (pi)",
			stderr: "",
			status: 0,
			signal: null,
		});
		const body = Buffer.from("package");
		const digest = createHash("sha256").update(body).digest("hex");
		try {
			await updateWithAssets(
				async (input) =>
					String(input).endsWith("SHA256SUMS") ? new Response(`${digest}  ${tarball}\n`) : new Response(body),
				["--build-pty"],
			);
			expect(subprocess).toHaveBeenNthCalledWith(
				1,
				"npm",
				expect.arrayContaining(["install", "--global"]),
				expect.objectContaining({ timeout: 300_000 }),
			);
			expect(subprocess).toHaveBeenNthCalledWith(
				3,
				process.execPath,
				expect.arrayContaining(["setup", "--build-pty"]),
				expect.objectContaining({ timeout: 600_000 }),
			);
		} finally {
			subprocess.mockReset();
		}
	});
});
