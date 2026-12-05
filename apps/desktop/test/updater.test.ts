import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type DesktopUpdateState, parseDesktopUpdateAction } from "../src/protocol.ts";
import { type AutoUpdaterLike, DesktopUpdater, type UpdaterLoggerLike } from "../src/updater.ts";

class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
	autoDownload = true;
	autoInstallOnAppQuit = true;
	logger: UpdaterLoggerLike | null = null;
	checkCalls = 0;
	downloadCalls = 0;
	onCheck?: () => Promise<void> | void;
	checkResult: unknown = null;
	onDownload?: () => Promise<void> | void;

	async checkForUpdates(): Promise<unknown> {
		this.checkCalls++;
		this.emit("checking-for-update");
		await this.onCheck?.();
		return this.checkResult;
	}

	async downloadUpdate(): Promise<unknown> {
		this.downloadCalls++;
		await this.onDownload?.();
		return [];
	}
}

test("parseDesktopUpdateAction accepts valid actions and rejects malformed payloads", () => {
	assert.deepEqual(parseDesktopUpdateAction({ action: "sync" }), { action: "sync" });
	assert.deepEqual(parseDesktopUpdateAction({ action: "check" }), { action: "check" });
	assert.deepEqual(parseDesktopUpdateAction({ action: "download" }), { action: "download" });
	assert.deepEqual(parseDesktopUpdateAction({ action: "install" }), { action: "install" });
	assert.deepEqual(parseDesktopUpdateAction({ action: "set-auto-update", enabled: false }), {
		action: "set-auto-update",
		enabled: false,
	});
	assert.equal(parseDesktopUpdateAction({ action: "set-auto-update", enabled: "yes" }), undefined);
	assert.equal(parseDesktopUpdateAction({ action: "unknown" }), undefined);
	assert.equal(parseDesktopUpdateAction(null), undefined);
});

test("DesktopUpdater reports unsupported in development builds", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hasilan-updater-dev-"));
	try {
		const fake = new FakeAutoUpdater();
		const states: DesktopUpdateState[] = [];
		const updater = new DesktopUpdater({
			autoUpdater: fake,
			dataDir,
			currentVersion: "0.3.0",
			isPackaged: false,
			onStateChange: (state) => states.push(state),
		});
		updater.start();
		assert.equal(updater.getState().status, "unsupported");
		assert.equal(updater.getState().canAutoInstall, false);
		await updater.checkForUpdates();
		assert.equal(fake.checkCalls, 0);
		assert.equal(states.at(-1)?.status, "unsupported");
		updater.stop();
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
});

test("DesktopUpdater skips the updater on unsupported packaged distributions", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hasilan-updater-platform-"));
	const fake = new FakeAutoUpdater();
	const unsupportedReason = "AppImage が必要です。";
	const updater = new DesktopUpdater({
		autoUpdater: fake,
		dataDir,
		currentVersion: "0.3.0",
		isPackaged: true,
		autoInstallSupported: false,
		unsupportedReason,
	});
	try {
		updater.start();
		const state = await updater.checkForUpdates();
		assert.equal(state.status, "unsupported");
		assert.equal(state.canAutoInstall, false);
		assert.equal(state.unsupportedReason, unsupportedReason);
		assert.equal(fake.checkCalls, 0);
	} finally {
		updater.stop();
		await rm(dataDir, { recursive: true, force: true });
	}
});

test("DesktopUpdater reports unsupported when electron-updater skips a check", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hasilan-updater-skipped-"));
	try {
		for (const checkResult of [null, undefined]) {
			const fake = new FakeAutoUpdater();
			fake.checkResult = checkResult;
			const updater = new DesktopUpdater({
				autoUpdater: fake,
				dataDir,
				currentVersion: "0.3.0",
				isPackaged: true,
			});
			updater.start();
			try {
				const state = await updater.checkForUpdates();
				assert.equal(state.status, "unsupported");
				assert.equal(state.canAutoInstall, false);
				assert.ok(state.unsupportedReason);
				await updater.checkForUpdates();
				assert.equal(fake.checkCalls, 1);
			} finally {
				updater.stop();
			}
		}
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
});

test("DesktopUpdater auto-downloads when autoUpdate is enabled and installs on request", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hasilan-updater-auto-"));
	try {
		const fake = new FakeAutoUpdater();
		let installRequests = 0;
		const seenStatuses: string[] = [];
		fake.onCheck = () => {
			fake.emit("update-available", { version: "0.4.0", releaseDate: "2026-12-03T00:00:00Z" });
		};
		fake.onDownload = () => {
			fake.emit("download-progress", { percent: 50, transferred: 500, total: 1000, bytesPerSecond: 250 });
			fake.emit("update-downloaded", { version: "0.4.0", releaseDate: "2026-12-03T00:00:00Z" });
		};
		const updater = new DesktopUpdater({
			autoUpdater: fake,
			dataDir,
			currentVersion: "0.3.0",
			isPackaged: true,
			initialDelayMs: 60_000,
			pollIntervalMs: 60_000,
			onStateChange: (state) => seenStatuses.push(state.status),
			onInstallRequested: async () => {
				installRequests++;
			},
		});
		updater.start();
		await updater.checkForUpdates();
		// Wait a microtask for auto-triggered downloadUpdate to settle.
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(fake.checkCalls, 1);
		assert.equal(fake.downloadCalls, 1);
		assert.equal(updater.getState().status, "downloaded");
		assert.equal(updater.getState().latestVersion, "0.4.0");
		assert.equal(
			updater.getState().releaseUrl,
			"https://github.com/seipass/hasilan-code/releases/tag/hasilan-v0.4.0",
		);
		assert.ok(seenStatuses.includes("available"));
		assert.ok(seenStatuses.includes("downloading"));
		assert.ok(seenStatuses.includes("downloaded"));
		await updater.installUpdate();
		assert.equal(installRequests, 1);
		updater.stop();
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
});

test("DesktopUpdater persists autoUpdate=false and logs errors cleanly", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hasilan-updater-manual-"));
	try {
		const fake1 = new FakeAutoUpdater();
		const updater1 = new DesktopUpdater({
			autoUpdater: fake1,
			dataDir,
			currentVersion: "0.3.0",
			isPackaged: true,
			initialDelayMs: 60_000,
			pollIntervalMs: 60_000,
		});
		updater1.start();
		updater1.setAutoUpdate(false);
		updater1.stop();

		// Reloading in a new instance reads the persisted preference.
		const fake2 = new FakeAutoUpdater();
		fake2.onCheck = () => {
			fake2.emit("update-available", { version: "0.5.0" });
		};
		const updater2 = new DesktopUpdater({
			autoUpdater: fake2,
			dataDir,
			currentVersion: "0.3.0",
			isPackaged: true,
			initialDelayMs: 60_000,
			pollIntervalMs: 60_000,
		});
		updater2.start();
		assert.equal(updater2.getState().autoUpdate, false);
		await updater2.checkForUpdates();
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(fake2.downloadCalls, 0);
		assert.equal(updater2.getState().status, "available");

		fake2.emit("error", new Error("net::ERR_INTERNET_DISCONNECTED"));
		assert.equal(updater2.getState().status, "error");
		assert.match(updater2.getState().error ?? "", /ネットワーク/);
		const logContent = await readFile(join(dataDir, "updater.log"), "utf8");
		assert.match(logContent, /ERR_INTERNET_DISCONNECTED/);
		updater2.stop();
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
});
