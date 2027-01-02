import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBuiltinPluginCatalog } from "../src/server/plugins/builtin-catalog.ts";
import { CORE_SERVICES, createEnvironmentStatusRegistry } from "../src/server/plugins/core-services.ts";
import { loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { detectSudoAskpassEnvironmentStatus, sudoAskpassPlugin } from "../src/server/plugins/sudo-askpass.ts";
import { SudoAskpassBridge } from "../src/server/sudo-askpass/bridge.ts";
import { SurfaceManager } from "../src/server/surface-manager.ts";
import { SUDO_ASKPASS_ID } from "../src/shared/plugin-profile.ts";
import { parseSudoAuthPayload, SUDO_AUTH_SURFACE_TYPE } from "../src/shared/sudo-askpass.ts";
import type { PluginCustomSurface } from "../src/shared/surfaces.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/**
 * Fake sudo binary that simulates real sudo's `-A` + `Defaults env_reset` behavior:
 * - Clears HCODE_* env vars before spawning SUDO_ASKPASS.
 * - Accepts password matching FAKE_EXPECTED_PASSWORD (passed via file to survive env_reset).
 * - Retries up to 3 times on wrong password just like real sudo.
 */
async function createFakeSudo(dir: string, expectedPassword: string): Promise<string> {
	const expectedFile = join(dir, "expected-password.txt");
	await writeFile(expectedFile, expectedPassword, "utf8");
	const scriptPath = join(dir, "fake-sudo.mjs");
	const wrapperPath = join(dir, "fake-sudo");
	await writeFile(
		scriptPath,
		`import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const expected = readFileSync(${JSON.stringify(expectedFile)}, "utf8");
if (!args.includes("-A") && !args.includes("--askpass")) {
	process.stderr.write("sudo: a terminal is required to read the password (no -A)\\n");
	process.exit(1);
}
const askpass = process.env.SUDO_ASKPASS;
if (!askpass) {
	process.stderr.write("sudo: no askpass program specified\\n");
	process.exit(1);
}
// Simulate sudo Defaults env_reset: strip all HCODE_* variables before calling SUDO_ASKPASS.
const cleanEnv = { PATH: "/usr/bin:/bin", SUDO_ASKPASS: askpass };
for (let attempt = 1; attempt <= 3; attempt++) {
	const res = spawnSync(askpass, ["[sudo] password for tester: "], {
		encoding: "utf8",
		env: cleanEnv,
	});
	if (res.status !== 0) {
		process.stderr.write("sudo: no password was provided\\n");
		process.exit(1);
	}
	const pw = (res.stdout || "").replace(/\\r?\\n$/, "");
	if (pw === expected) {
		const cmdArgs = args.filter((a) => a !== "-A" && a !== "--askpass");
		process.stdout.write("SUDO_OK:" + cmdArgs.join(" ") + "\\n");
		process.exit(0);
	}
	process.stderr.write("Sorry, try again.\\n");
}
process.stderr.write("sudo: 3 incorrect password attempts\\n");
process.exit(1);
`,
		"utf8",
	);
	await writeFile(
		wrapperPath,
		`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
		{
			mode: 0o700,
		},
	);
	await chmod(wrapperPath, 0o700);
	return wrapperPath;
}

function runCommandWithEnv(
	command: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	return new Promise((resolveRun) => {
		const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.once("exit", (code) => {
			resolveRun({ exitCode: code ?? 1, stdout, stderr });
		});
	});
}

async function waitForPendingSurface(
	surfaces: SurfaceManager,
	sessionId: string,
	predicate: (surface: PluginCustomSurface) => boolean = () => true,
	timeoutMs = 5_000,
): Promise<PluginCustomSurface> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const match = surfaces
			.list(sessionId)
			.find(
				(s): s is PluginCustomSurface =>
					s.kind === "plugin_custom" &&
					s.pluginId === SUDO_ASKPASS_ID &&
					s.surfaceType === SUDO_AUTH_SURFACE_TYPE &&
					s.status === "pending" &&
					predicate(s),
			);
		if (match) return match;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("Timed out waiting for pending sudo_auth surface");
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

describe("sudo-askpass plugin & bridge", () => {
	it("registers in builtin catalog, validates config, and hot-reloads cleanly", async () => {
		const agentDir = await makeTempDir("hcode-sudo-catalog-");
		const surfaces = new SurfaceManager({
			getManager: () => undefined,
			getRunId: () => undefined,
			onChanged: () => undefined,
		});
		const envStatus = createEnvironmentStatusRegistry();
		let runtimeRef: Awaited<ReturnType<typeof loadServerProfile>>;
		runtimeRef = await loadServerProfile(
			agentDir,
			createBuiltinPluginCatalog(agentDir, () => runtimeRef),
			{
				initialServices(services) {
					services.provide(CORE_SERVICES.surfaces, surfaces);
					services.provide(CORE_SERVICES.environmentStatus, envStatus);
				},
			},
		);
		try {
			expect(runtimeRef.isBuiltinActive(SUDO_ASKPASS_ID)).toBe(true);
			expect(runtimeRef.services.get(CORE_SERVICES.sudoAskpass)).toBeDefined();
			const defaultCfg = await runtimeRef.configStore.getTransformed(SUDO_ASKPASS_ID);
			expect(defaultCfg).toEqual({ timeoutSeconds: 120, cacheTtlSeconds: 300 });

			await runtimeRef.configStore.set(SUDO_ASKPASS_ID, { timeoutSeconds: 90, cacheTtlSeconds: 600 });
			expect(await runtimeRef.configStore.getTransformed(SUDO_ASKPASS_ID)).toEqual({
				timeoutSeconds: 90,
				cacheTtlSeconds: 600,
			});

			await expect(runtimeRef.configStore.set(SUDO_ASKPASS_ID, { timeoutSeconds: 2 })).rejects.toThrow();

			await runtimeRef.togglePlugin(SUDO_ASKPASS_ID, false);
			expect(runtimeRef.isBuiltinActive(SUDO_ASKPASS_ID)).toBe(false);
			expect(runtimeRef.services.get(CORE_SERVICES.sudoAskpass)).toBeUndefined();

			await runtimeRef.togglePlugin(SUDO_ASKPASS_ID, true);
			expect(runtimeRef.isBuiltinActive(SUDO_ASKPASS_ID)).toBe(true);
			expect(runtimeRef.services.get(CORE_SERVICES.sudoAskpass)).toBeDefined();
		} finally {
			await runtimeRef.close();
		}
	});

	it("reports unsupported on win32 and returns undefined env", async () => {
		const agentDir = await makeTempDir("hcode-sudo-win32-");
		expect(detectSudoAskpassEnvironmentStatus("win32", undefined).ready).toBe(false);
		const bridge = new SudoAskpassBridge({
			agentDir,
			getSurfaces: () => undefined,
			getConfig: () => ({ timeoutSeconds: 120, cacheTtlSeconds: 300 }),
			platform: "win32",
		});
		try {
			expect(bridge.isSupported()).toBe(false);
			expect(await bridge.prepareSessionEnv("s1", agentDir)).toBeUndefined();
		} finally {
			await bridge.dispose();
		}
	});

	it("prompts via sudo_auth surface, survives env_reset, never persists password, and cleans ephemeral scripts", async () => {
		if (process.platform === "win32") return;
		const root = await makeTempDir("hcode-sudo-e2e-");
		const agentDir = join(root, "agent");
		const workspace = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspace, { recursive: true });

		const secret = "s3cr3t-sudo-pw!";
		const fakeSudo = await createFakeSudo(root, secret);

		const persistedEntries: unknown[] = [];
		const surfaces = new SurfaceManager({
			getManager: () =>
				({
					appendCustomEntry(_type: string, data: unknown) {
						persistedEntries.push(data);
					},
				}) as never,
			getRunId: () => "run-1",
			onChanged: () => undefined,
		});

		const bridge = new SudoAskpassBridge({
			agentDir,
			getSurfaces: () => surfaces,
			getConfig: () => ({ timeoutSeconds: 30, cacheTtlSeconds: 300 }),
			realSudoPath: fakeSudo,
		});
		const unregister = bridge.registerSurfaceHandler(surfaces);

		try {
			const envPatch = await bridge.prepareSessionEnv("sess-1", workspace, process.env);
			expect(envPatch).toBeDefined();
			const env = { ...process.env, ...envPatch };

			const cmdPromise = runCommandWithEnv("sudo", ["apt-get", "update"], workspace, env);
			const surface = await waitForPendingSurface(surfaces, "sess-1");
			const payload = parseSudoAuthPayload(surface.payload);
			expect(payload.command).toBe("sudo apt-get update");
			expect(await realpath(payload.cwd)).toBe(await realpath(workspace));
			expect(payload.attempt).toBe(1);

			surfaces.handleAction("sess-1", surface.surfaceId, {
				type: "plugin_action",
				action: "submit",
				payload: { password: secret, remember: false },
			});

			const result = await cmdPromise;
			expect(result.exitCode).toBe(0);
			expect(result.stdout.trim()).toBe("SUDO_OK:apt-get update");

			// Password must NEVER appear in surface state or persisted JSONL entries.
			expect(JSON.stringify(surfaces.list("sess-1"))).not.toContain(secret);
			expect(JSON.stringify(persistedEntries)).not.toContain(secret);
			expect(bridge.hasCachedPassword("sess-1")).toBe(false);

			// Ephemeral invocation askpass script must be cleaned up.
			const remaining = await readdir(join(agentDir, "sudo-askpass", "invocations"));
			expect(remaining).toEqual([]);
		} finally {
			unregister();
			await bridge.dispose();
		}
	});

	it("supports opt-in RAM caching, invalidates cache on wrong password retry, and clears cache on abort", async () => {
		if (process.platform === "win32") return;
		const root = await makeTempDir("hcode-sudo-cache-");
		const agentDir = join(root, "agent");
		const workspace = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspace, { recursive: true });

		const secret = "correct-horse-battery";
		const fakeSudo = await createFakeSudo(root, secret);
		const surfaces = new SurfaceManager({
			getManager: () => undefined,
			getRunId: () => undefined,
			onChanged: () => undefined,
		});
		const bridge = new SudoAskpassBridge({
			agentDir,
			getSurfaces: () => surfaces,
			getConfig: () => ({ timeoutSeconds: 30, cacheTtlSeconds: 300 }),
			realSudoPath: fakeSudo,
		});
		const unregister = bridge.registerSurfaceHandler(surfaces);

		try {
			const envPatch = await bridge.prepareSessionEnv("sess-cache", workspace, process.env);
			const env = { ...process.env, ...envPatch };

			// Attempt 1: enter wrong password first, then retry with correct password + remember=true.
			const firstPromise = runCommandWithEnv("sudo", ["whoami"], workspace, env);
			const attempt1 = await waitForPendingSurface(
				surfaces,
				"sess-cache",
				(s) => parseSudoAuthPayload(s.payload).attempt === 1,
			);
			surfaces.handleAction("sess-cache", attempt1.surfaceId, {
				type: "plugin_action",
				action: "submit",
				payload: { password: "wrong-password", remember: true },
			});

			// Fake sudo retries -> bridge must invalidate cache and display retryMessage on attempt 2.
			const attempt2 = await waitForPendingSurface(
				surfaces,
				"sess-cache",
				(s) => parseSudoAuthPayload(s.payload).attempt === 2,
			);
			expect(parseSudoAuthPayload(attempt2.payload).retryMessage).toContain("パスワードが正しくありません");
			expect(bridge.hasCachedPassword("sess-cache")).toBe(false);

			surfaces.handleAction("sess-cache", attempt2.surfaceId, {
				type: "plugin_action",
				action: "submit",
				payload: { password: secret, remember: true },
			});

			const firstResult = await firstPromise;
			expect(firstResult.exitCode).toBe(0);
			expect(bridge.hasCachedPassword("sess-cache")).toBe(true);

			// Second sudo call succeeds from RAM cache without creating another surface!
			const beforeCount = surfaces.list("sess-cache").length;
			const secondResult = await runCommandWithEnv("sudo", ["id"], workspace, env);
			expect(secondResult.exitCode).toBe(0);
			expect(secondResult.stdout.trim()).toBe("SUDO_OK:id");
			expect(surfaces.list("sess-cache").length).toBe(beforeCount);

			// Session abort clears RAM cache immediately.
			bridge.onSessionAbort("sess-cache");
			expect(bridge.hasCachedPassword("sess-cache")).toBe(false);
		} finally {
			unregister();
			await bridge.dispose();
		}
	});

	it("skips interactive prompt for MCP-originated runs (pre-hook non-interactive behavior)", async () => {
		if (process.platform === "win32") return;
		const root = await makeTempDir("hcode-sudo-mcp-");
		const agentDir = join(root, "agent");
		const workspace = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspace, { recursive: true });

		const fakeSudo = await createFakeSudo(root, "pw");
		const surfaces = new SurfaceManager({
			getManager: () => undefined,
			getRunId: () => undefined,
			onChanged: () => undefined,
		});
		const bridge = new SudoAskpassBridge({
			agentDir,
			getSurfaces: () => surfaces,
			getConfig: () => ({ timeoutSeconds: 30, cacheTtlSeconds: 300 }),
			realSudoPath: fakeSudo,
		});
		const unregister = bridge.registerSurfaceHandler(surfaces);

		try {
			const envPatch = await bridge.prepareSessionEnv("sess-mcp", workspace, process.env);
			const env = { ...process.env, ...envPatch };

			bridge.setSessionOrigin("sess-mcp", "mcp");
			const result = await runCommandWithEnv("sudo", ["ls"], workspace, env);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("no -A");
			expect(surfaces.list("sess-mcp")).toHaveLength(0);
		} finally {
			unregister();
			await bridge.dispose();
		}
	});

	it("enforces project policy denyCommands before prompting for password", async () => {
		if (process.platform === "win32") return;
		const root = await makeTempDir("hcode-sudo-policy-");
		const agentDir = join(root, "agent");
		const workspace = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(workspace, ".hasilan-code"), { recursive: true });
		await writeFile(
			join(workspace, ".hasilan-code", "policy.json"),
			JSON.stringify({ denyCommands: ["sudo *"] }),
			"utf8",
		);

		const fakeSudo = await createFakeSudo(root, "pw");
		const surfaces = new SurfaceManager({
			getManager: () => undefined,
			getRunId: () => undefined,
			onChanged: () => undefined,
		});
		const bridge = new SudoAskpassBridge({
			agentDir,
			getSurfaces: () => surfaces,
			getConfig: () => ({ timeoutSeconds: 30, cacheTtlSeconds: 300 }),
			realSudoPath: fakeSudo,
		});
		const unregister = bridge.registerSurfaceHandler(surfaces);

		try {
			const envPatch = await bridge.prepareSessionEnv("sess-policy", workspace, process.env);
			const env = { ...process.env, ...envPatch };

			const result = await runCommandWithEnv("sudo", ["rm", "-rf", "/tmp/x"], workspace, env);
			expect(result.exitCode).toBe(1);
			expect(surfaces.list("sess-policy")).toHaveLength(0);
		} finally {
			unregister();
			await bridge.dispose();
		}
	});

	it("cancels cleanly when the user rejects the sudo card", async () => {
		if (process.platform === "win32") return;
		const root = await makeTempDir("hcode-sudo-cancel-");
		const agentDir = join(root, "agent");
		const workspace = join(root, "ws");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspace, { recursive: true });

		const fakeSudo = await createFakeSudo(root, "pw");
		const surfaces = new SurfaceManager({
			getManager: () => undefined,
			getRunId: () => undefined,
			onChanged: () => undefined,
		});
		const plugin = sudoAskpassPlugin({ realSudoPath: fakeSudo });
		const profile = await loadServerProfile(
			agentDir,
			new Map([
				[
					SUDO_ASKPASS_ID,
					{
						id: SUDO_ASKPASS_ID,
						hotReloadable: true,
						load: () => plugin,
					},
				],
			]),
			{
				initialServices(services) {
					services.provide(CORE_SERVICES.surfaces, surfaces);
				},
			},
		);

		try {
			const service = profile.services.require(CORE_SERVICES.sudoAskpass);
			const envPatch = await service.prepareSessionEnv("sess-cancel", workspace, process.env);
			const env = { ...process.env, ...envPatch };

			const cmdPromise = runCommandWithEnv("sudo", ["echo", "hi"], workspace, env);
			const surface = await waitForPendingSurface(surfaces, "sess-cancel");
			surfaces.handleAction("sess-cancel", surface.surfaceId, {
				type: "plugin_action",
				action: "cancel",
				payload: { reason: "拒否しました" },
			});
			const result = await cmdPromise;
			expect(result.exitCode).toBe(1);
			const updated = surfaces.get("sess-cancel", surface.surfaceId);
			expect(updated?.kind === "plugin_custom" && updated.status).toBe("cancelled");
		} finally {
			await profile.close();
		}
	});
});
