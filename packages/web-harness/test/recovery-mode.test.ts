import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseCliArgs } from "../src/server/cli.ts";
import { startHarness } from "../src/server/main.ts";
import { SessionRegistry } from "../src/server/session-registry.ts";
import {
	PLUGIN_MANAGER_ID,
	type PluginManagementEntry,
	type PluginProfile,
	RECOVERY_MODE_ID,
	WORKSPACE_UI_ID,
} from "../src/shared/plugin-profile.ts";
import type { RecoveryActionResult, RecoveryStatus } from "../src/shared/recovery.ts";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "hasilan-recovery-"));
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function authClient(launchUrl: string, origin: string) {
	const login = await fetch(launchUrl, { redirect: "manual" });
	const cookie = login.headers.getSetCookie()[0].split(";")[0];
	return (path: string, method = "GET", body?: unknown) =>
		fetch(origin + path, {
			method,
			headers: { cookie, origin, "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
}

it("parses --recovery CLI flag", () => {
	expect(parseCliArgs([]).recovery).toBe(false);
	expect(parseCliArgs(["--recovery"]).recovery).toBe(true);
});

it("keeps recovery-mode locked and active even if plugins.json disables it, and rejects disabling via plugin-management", async () => {
	vi.stubEnv("HASILAN_CODE_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	await writeFile(join(dir, "plugins.json"), JSON.stringify({ [RECOVERY_MODE_ID]: false }, null, 2));

	const harness = await startHarness({
		cwd: dir,
		port: 0,
		noOpen: true,
		help: false,
		lan: false,
		development: false,
	});
	try {
		const request = await authClient(harness.launch.launchUrl, harness.launch.origin);
		expect((await request("/api/ui-preferences")).status).toBe(200);
		const profile = (await (await request("/api/plugin-profile")).json()) as PluginProfile;
		expect(profile.activeIds).toContain(RECOVERY_MODE_ID);
		expect(profile.recoveryMode).toBeUndefined();
		const recoveryStatus = profile.plugins.find((p) => p.id === RECOVERY_MODE_ID);
		expect(recoveryStatus?.status).toBe("enabled");
		expect(recoveryStatus?.locked).toBe(true);

		const management = (await (await request("/api/plugin-management")).json()) as PluginManagementEntry[];
		const entry = management.find((p) => p.id === RECOVERY_MODE_ID);
		expect(entry).toMatchObject({
			id: RECOVERY_MODE_ID,
			enabled: true,
			canEnable: false,
			locked: true,
			pending: false,
		});

		const disableRes = await request("/api/plugin-management", "PATCH", {
			op: "enable",
			id: RECOVERY_MODE_ID,
			enabled: false,
		});
		expect(disableRes.status).toBe(400);

		const toggleRecoveryRes = await request("/api/recovery/action", "POST", {
			op: "toggle",
			id: RECOVERY_MODE_ID,
			enabled: false,
		});
		expect(toggleRecoveryRes.status).toBe(400);
	} finally {
		await harness.shutdown();
	}
});

it("boots cleanly into Recovery Mode with --recovery, pausing non-locked plugins", async () => {
	vi.stubEnv("HASILAN_CODE_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");

	const harness = await startHarness({
		cwd: dir,
		port: 0,
		noOpen: true,
		help: false,
		lan: false,
		development: false,
		recovery: true,
	});
	try {
		const request = await authClient(harness.launch.launchUrl, harness.launch.origin);
		expect((await request("/api/ui-preferences")).status).toBe(200);
		const profile = (await (await request("/api/plugin-profile")).json()) as PluginProfile;
		expect(profile.recoveryMode).toBe(true);
		expect(profile.activeIds).toEqual([RECOVERY_MODE_ID]);
		expect(profile.application).toBeNull();

		const statusRes = await request("/api/recovery/status");
		expect(statusRes.status).toBe(200);
		const status = (await statusRes.json()) as RecoveryStatus;
		expect(status.recoveryMode).toBe(true);
		expect(status.pluginsJsonCorrupt).toBe(false);
		expect(status.activeIds).toEqual([RECOVERY_MODE_ID]);
	} finally {
		await harness.shutdown();
	}
});

it("auto-enters Recovery Mode on corrupt plugins.json and repairs it with backup on reset-plugins", async () => {
	vi.stubEnv("HASILAN_CODE_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	await writeFile(join(dir, "plugins.json"), "{ invalid json");

	const harness = await startHarness({
		cwd: dir,
		port: 0,
		noOpen: true,
		help: false,
		lan: false,
		development: false,
	});
	try {
		const request = await authClient(harness.launch.launchUrl, harness.launch.origin);
		expect((await request("/api/ui-preferences")).status).toBe(200);
		const profile = (await (await request("/api/plugin-profile")).json()) as PluginProfile;
		expect(profile.recoveryMode).toBe(true);
		expect(profile.activeIds).toEqual([RECOVERY_MODE_ID]);

		const status = (await (await request("/api/recovery/status")).json()) as RecoveryStatus;
		expect(status.pluginsJsonCorrupt).toBe(true);
		expect(status.pluginsJsonError).toBeTruthy();

		const resetRes = await request("/api/recovery/action", "POST", { op: "reset-plugins" });
		expect(resetRes.status).toBe(200);
		const result = (await resetRes.json()) as RecoveryActionResult;
		expect(result.restartRecommended).toBe(true);
		expect(result.status.pluginsJsonCorrupt).toBe(false);

		const repaired = JSON.parse(await readFile(join(dir, "plugins.json"), "utf8")) as Record<string, unknown>;
		expect(repaired).toEqual({});

		const files = await readdir(dir);
		expect(files.some((name) => name.startsWith("plugins.json.recovery-backup-"))).toBe(true);
	} finally {
		await harness.shutdown();
	}
});

it("recovers workspace-ui, disables external plugins, and rolls back Creator backup even when plugin-manager is disabled", async () => {
	vi.stubEnv("HASILAN_CODE_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	const externalPath = join(dir, "broken-ext.mjs");
	await writeFile(
		externalPath,
		"export const apiVersion = 2; export function activate() { throw new Error('boom'); }\n",
	);
	await writeFile(
		join(dir, "plugins.json"),
		JSON.stringify(
			{
				[WORKSPACE_UI_ID]: false,
				[PLUGIN_MANAGER_ID]: false,
				"broken-ext": { enabled: true, module: externalPath },
			},
			null,
			2,
		),
	);
	await writeFile(
		join(dir, "plugins.json.creator-backup"),
		JSON.stringify({
			existed: true,
			raw: JSON.stringify({ "text-transform": false }, null, 2),
			installedIds: ["broken-ext"],
			createdAt: "2026-12-14T00:00:00.000Z",
		}),
	);

	const harness = await startHarness({
		cwd: dir,
		port: 0,
		noOpen: true,
		help: false,
		lan: false,
		development: false,
	});
	try {
		const request = await authClient(harness.launch.launchUrl, harness.launch.origin);
		// plugin-manager API is disabled (404), but recovery API still works!
		expect((await request("/api/plugin-management")).status).toBe(404);

		const status = (await (await request("/api/recovery/status")).json()) as RecoveryStatus;
		expect(status.hasCreatorBackup).toBe(true);
		expect(status.application).toBeNull();
		expect(status.entries.find((e) => e.id === "broken-ext")?.status).toBe("failed");

		// 1. Disable external plugins
		const disableExt = (await (
			await request("/api/recovery/action", "POST", { op: "disable-external" })
		).json()) as RecoveryActionResult;
		expect(disableExt.status.entries.find((e) => e.id === "broken-ext")?.enabled).toBe(false);

		// 2. Re-enable core UI
		const enableCore = (await (
			await request("/api/recovery/action", "POST", { op: "enable-core-ui" })
		).json()) as RecoveryActionResult;
		expect(enableCore.status.entries.find((e) => e.id === WORKSPACE_UI_ID)?.enabled).toBe(true);
		expect(enableCore.status.entries.find((e) => e.id === PLUGIN_MANAGER_ID)?.enabled).toBe(true);

		// 3. Rollback Creator backup
		const rollback = (await (
			await request("/api/recovery/action", "POST", { op: "rollback-creator" })
		).json()) as RecoveryActionResult;
		expect(rollback.status.hasCreatorBackup).toBe(false);
		const restored = JSON.parse(await readFile(join(dir, "plugins.json"), "utf8")) as Record<string, unknown>;
		expect(restored).toEqual({ "text-transform": false });
	} finally {
		await harness.shutdown();
	}
});

it("automatically falls back to Recovery Mode when normal startup throws during initialization", async () => {
	vi.stubEnv("HASILAN_CODE_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	const initSpy = vi
		.spyOn(SessionRegistry.prototype, "initialize")
		.mockRejectedValueOnce(new Error("simulated startup crash"));
	const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

	const harness = await startHarness({
		cwd: dir,
		port: 0,
		noOpen: true,
		help: false,
		lan: false,
		development: false,
	}).finally(() => {
		initSpy.mockRestore();
		warnSpy.mockRestore();
	});

	try {
		expect(harness.recoveryMode).toBe(true);
		const request = await authClient(harness.launch.launchUrl, harness.launch.origin);
		expect((await request("/api/ui-preferences")).status).toBe(200);
		const profile = (await (await request("/api/plugin-profile")).json()) as PluginProfile;
		expect(profile.recoveryMode).toBe(true);
		expect(profile.activeIds).toEqual([RECOVERY_MODE_ID]);

		const status = (await (await request("/api/recovery/status")).json()) as RecoveryStatus;
		expect(status.recoveryMode).toBe(true);
		expect(status.reason).toContain("simulated startup crash");
	} finally {
		await harness.shutdown();
	}
});

it("detects corrupt state.json and backs it up on reset-state", async () => {
	vi.stubEnv("HASILAN_CODE_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	const stateDir = join(dir, "web-harness");
	await mkdir(stateDir, { recursive: true });
	await writeFile(join(stateDir, "state.json"), "{ broken state");

	const harness = await startHarness({
		cwd: dir,
		port: 0,
		noOpen: true,
		help: false,
		lan: false,
		development: false,
	});
	try {
		const request = await authClient(harness.launch.launchUrl, harness.launch.origin);
		const status = (await (await request("/api/recovery/status")).json()) as RecoveryStatus;
		expect(status.stateJsonCorrupt).toBe(true);

		const res = await request("/api/recovery/action", "POST", { op: "reset-state" });
		expect(res.status).toBe(200);
		const result = (await res.json()) as RecoveryActionResult;
		expect(result.restartRecommended).toBe(true);
		expect(result.status.stateJsonCorrupt).toBeUndefined();

		const files = await readdir(stateDir);
		expect(files.includes("state.json")).toBe(false);
		expect(files.some((name) => name.startsWith("state.json.recovery-backup-"))).toBe(true);
	} finally {
		await harness.shutdown();
	}
});

it("diagnoses corrupt settings/models/plugin-config files, resets targets with backups, and reconciles orphaned surfaces", async () => {
	vi.stubEnv("HASILAN_CODE_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	await writeFile(join(dir, "settings.json"), "{ bad settings");
	await writeFile(join(dir, "models.json"), "[]");
	const pluginCfgDir = join(dir, "plugin-config");
	await mkdir(pluginCfgDir, { recursive: true });
	await writeFile(join(pluginCfgDir, "web-search.json"), "{ broken");
	const surfaceDir = join(dir, "web-harness", "surfaces");
	await mkdir(surfaceDir, { recursive: true });
	await writeFile(join(surfaceDir, "pending.json"), JSON.stringify({ id: "s1", status: "pending", ephemeral: true }));

	const harness = await startHarness({
		cwd: dir,
		port: 0,
		noOpen: true,
		help: false,
		lan: false,
		development: false,
		recovery: true,
	});
	try {
		const request = await authClient(harness.launch.launchUrl, harness.launch.origin);
		const status = (await (await request("/api/recovery/status")).json()) as RecoveryStatus;
		expect(status.diagnostics.find((d) => d.target === "settings-json")?.status).toBe("corrupt");
		expect(status.diagnostics.find((d) => d.target === "models-json")?.status).toBe("corrupt");
		expect(status.diagnostics.find((d) => d.target === "plugin-configs")?.status).toBe("corrupt");

		// Reset corrupt settings.json and plugin-config/
		const resetSettings = (await (
			await request("/api/recovery/action", "POST", { op: "reset-file", target: "settings-json" })
		).json()) as RecoveryActionResult;
		expect(resetSettings.status.diagnostics.find((d) => d.target === "settings-json")?.status).toBe("missing");

		const resetPluginCfg = (await (
			await request("/api/recovery/action", "POST", { op: "reset-file", target: "plugin-configs" })
		).json()) as RecoveryActionResult;
		expect(resetPluginCfg.status.diagnostics.find((d) => d.target === "plugin-configs")?.status).toBe("missing");

		// Reconcile orphaned pending surfaces
		const reconcile = (await (
			await request("/api/recovery/action", "POST", { op: "reconcile-surfaces" })
		).json()) as RecoveryActionResult;
		expect(reconcile.message).toContain("保留 1 件を解消");
		const updatedSurface = JSON.parse(await readFile(join(surfaceDir, "pending.json"), "utf8")) as {
			status: string;
		};
		expect(updatedSurface.status).toBe("cancelled");

		// Backups were created
		const rootFiles = await readdir(dir);
		expect(rootFiles.some((name) => name.startsWith("settings.json.recovery-backup-"))).toBe(true);
		expect(rootFiles.some((name) => name.startsWith("plugin-config.recovery-backup-"))).toBe(true);
	} finally {
		await harness.shutdown();
	}
});
