import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markBootHealthy, recordBootStart } from "../src/server/boot-health.ts";
import { parseCliArgs } from "../src/server/cli.ts";
import { startHarness } from "../src/server/main.ts";
import { maskSensitiveString } from "../src/server/plugins/recovery-mode.ts";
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

it("detects crash loops after 3 consecutive abrupt boots and restores Last Known Good snapshot", async () => {
	vi.stubEnv("HASILAN_CODE_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	await writeFile(join(dir, "plugins.json"), JSON.stringify({ "text-transform": false }, null, 2));
	await writeFile(join(dir, "settings.json"), JSON.stringify({ theme: "dark" }, null, 2));
	await markBootHealthy(dir);

	// Now corrupt plugins.json (or change it) and simulate 3 abrupt crashes (never cleanly shut down).
	await writeFile(join(dir, "plugins.json"), JSON.stringify({ "workspace-ui": false }, null, 2));
	await recordBootStart(dir); // boot 1 (abrupt)
	await recordBootStart(dir); // boot 2 -> crash 1
	await recordBootStart(dir); // boot 3 -> crash 2

	const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
	const harness = await startHarness({
		cwd: dir,
		port: 0,
		noOpen: true,
		help: false,
		lan: false,
		development: false,
	}).finally(() => {
		warnSpy.mockRestore();
	});

	try {
		expect(harness.recoveryMode).toBe(true);
		const request = await authClient(harness.launch.launchUrl, harness.launch.origin);
		const status = (await (await request("/api/recovery/status")).json()) as RecoveryStatus;
		expect(status.consecutiveCrashes).toBe(3);
		expect(status.hasLastKnownGood).toBe(true);
		expect(status.reason).toContain("3 回連続");
		expect(status.healthChecks.find((c) => c.id === "boot-health")?.status).toBe("error");

		// Roll back to Last Known Good snapshot
		const rollback = (await (
			await request("/api/recovery/action", "POST", { op: "rollback-lkg" })
		).json()) as RecoveryActionResult;
		expect(rollback.status.consecutiveCrashes).toBe(0);
		const restoredPlugins = JSON.parse(await readFile(join(dir, "plugins.json"), "utf8")) as Record<string, unknown>;
		expect(restoredPlugins).toEqual({ "text-transform": false });
	} finally {
		await harness.shutdown();
	}
});

it("clears caches, resets all config while protecting auth.json and sessions/, and exports masked diagnostics", async () => {
	vi.stubEnv("HASILAN_CODE_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	await writeFile(join(dir, "stale.tmp"), "temp");
	await writeFile(join(dir, "models-store.json"), "{}");
	await writeFile(join(dir, "auth.json"), JSON.stringify({ openai: { key: "sk-secret1234567890" } }));
	await writeFile(join(dir, "settings.json"), JSON.stringify({ httpProxy: "http://127.0.0.1:9999" }));
	const sessionsDir = join(dir, "web-harness", "sessions");
	await mkdir(sessionsDir, { recursive: true });
	await writeFile(join(sessionsDir, "keep-me.jsonl"), '{"type":"session"}\n');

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

		// 1. Clear caches
		const cleared = (await (
			await request("/api/recovery/action", "POST", { op: "clear-caches" })
		).json()) as RecoveryActionResult;
		expect(cleared.message).toContain("一時ファイル 1 件");
		const afterClear = await readdir(dir);
		expect(afterClear.includes("stale.tmp")).toBe(false);
		expect(afterClear.includes("models-store.json")).toBe(false);

		// 2. Reset all config (must preserve auth.json and web-harness/sessions/)
		const resetAll = (await (
			await request("/api/recovery/action", "POST", { op: "reset-all-config" })
		).json()) as RecoveryActionResult;
		expect(resetAll.restartRecommended).toBe(true);
		expect(JSON.parse(await readFile(join(dir, "auth.json"), "utf8"))).toEqual({
			openai: { key: "sk-secret1234567890" },
		});
		expect(await readFile(join(sessionsDir, "keep-me.jsonl"), "utf8")).toBe('{"type":"session"}\n');

		// 3. Export masked diagnostics
		const exportRes = await request("/api/recovery/export");
		expect(exportRes.status).toBe(200);
		expect(exportRes.headers.get("content-disposition")).toContain("attachment;");
		const reportText = await exportRes.text();
		expect(reportText).not.toContain("sk-secret1234567890");
		const report = JSON.parse(reportText) as {
			healthChecks: Array<{ id: string }>;
			diagnostics: Array<{ target: string }>;
		};
		expect(report.healthChecks.some((c) => c.id === "disk-space")).toBe(true);
		expect(report.healthChecks.some((c) => c.id === "agent-dir-access")).toBe(true);
		expect(report.healthChecks.some((c) => c.id === "sqlite-lock-db")).toBe(true);
		expect(report.diagnostics.length).toBeGreaterThanOrEqual(8);

		// 4. Verify masking helper directly
		const sample = `home=${homedir()}/secret key=sk-abcdefghijklmnop token=ghp_1234567890abcdef Bearer eyJhbGciOiJIUzI1NiJ9.payload`;
		const masked = maskSensitiveString(sample);
		expect(masked).not.toContain(homedir());
		expect(masked).not.toContain("sk-abcdefghijklmnop");
		expect(masked).not.toContain("ghp_1234567890abcdef");
		expect(masked).not.toContain("eyJhbGciOiJIUzI1NiJ9");
	} finally {
		await harness.shutdown();
	}
});
