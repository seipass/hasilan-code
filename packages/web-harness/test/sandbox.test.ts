import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@hasilan-code/pi-ai";
import { type ExtensionToolContext, ModelRuntime, SessionManager } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { PluginConfigValidationError } from "../src/server/plugins/config-store.ts";
import {
	CORE_SERVICES,
	type CommandSandboxService,
	createEnvironmentStatusRegistry,
} from "../src/server/plugins/core-services.ts";
import { createNativePiAdapter } from "../src/server/plugins/native-pi-runtime.ts";
import {
	buildSandboxRuntimeConfig,
	detectSandboxEnvironmentStatus,
	type SandboxRuntimeAdapter,
	sandboxPlugin,
} from "../src/server/plugins/sandbox.ts";
import { defineBuiltinPlugin, loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { SurfaceManager } from "../src/server/surface-manager.ts";
import { ShellProcessManager } from "../src/server/tools/shell-process.ts";
import { SANDBOX_ID } from "../src/shared/plugin-profile.ts";

function createFakeRuntime(overrides?: Partial<SandboxRuntimeAdapter>) {
	const initCalls: SandboxRuntimeConfig[] = [];
	const wrapCalls: Array<{
		command: string;
		binShell?: string;
		customConfig?: Partial<SandboxRuntimeConfig>;
	}> = [];
	let resetCount = 0;

	const runtime: SandboxRuntimeAdapter = {
		getPlatform: () => "linux",
		isSupportedPlatform: (platform) => platform === "linux" || platform === "macos",
		checkDependencies: () => true,
		hasBinary: () => true,
		initialize: async (config) => {
			initCalls.push(config);
		},
		wrapWithSandbox: async (command, binShell, customConfig) => {
			wrapCalls.push({ command, binShell, customConfig });
			return `printf '%s\\n' ${JSON.stringify(`wrapped:${command}`)}`;
		},
		reset: async () => {
			resetCount += 1;
		},
		...overrides,
	};

	return {
		runtime,
		initCalls,
		wrapCalls,
		getResetCount: () => resetCount,
	};
}

describe("OS command sandbox plugin", () => {
	it("builds mode-specific runtime configs for workspace-write and read-only", () => {
		const workspaceConfig = buildSandboxRuntimeConfig("/repo/project", "workspace-write");
		expect(workspaceConfig.filesystem.allowWrite).toEqual(["/repo/project", tmpdir()]);
		expect(workspaceConfig.filesystem.denyRead).toContain("~/.ssh");
		expect(workspaceConfig.filesystem.denyRead).toContain("~/.aws");
		expect(workspaceConfig.filesystem.denyWrite).toContain(".env");
		expect(workspaceConfig.network).toEqual({ allowedDomains: [], deniedDomains: [] });

		const readOnlyConfig = buildSandboxRuntimeConfig("/repo/project", "read-only");
		expect(readOnlyConfig.filesystem.allowWrite).toEqual([]);
		expect(readOnlyConfig.filesystem.denyRead).toContain("~/.ssh");
		expect(readOnlyConfig.network).toEqual({ allowedDomains: [], deniedDomains: [] });
	});

	it("reports environmentStatus readiness and actionable setup instructions", () => {
		const ready = detectSandboxEnvironmentStatus(createFakeRuntime().runtime);
		expect(ready).toEqual({ ready: true });

		const missingSocat = detectSandboxEnvironmentStatus(
			createFakeRuntime({
				checkDependencies: () => false,
				hasBinary: (name) => name !== "socat",
			}).runtime,
		);
		expect(missingSocat.ready).toBe(false);
		expect(missingSocat.error).toContain("socat");
		expect(missingSocat.setup?.join(" ")).toContain("bubblewrap");

		const macMissingRg = detectSandboxEnvironmentStatus(
			createFakeRuntime({
				getPlatform: () => "macos",
				checkDependencies: () => false,
			}).runtime,
		);
		expect(macMissingRg.ready).toBe(false);
		expect(macMissingRg.error).toContain("ripgrep");
		expect(macMissingRg.setup?.join(" ")).toContain("brew install ripgrep");

		const windows = detectSandboxEnvironmentStatus(
			createFakeRuntime({
				getPlatform: () => "windows",
				isSupportedPlatform: () => false,
			}).runtime,
		);
		expect(windows.ready).toBe(false);
		expect(windows.error).toContain("windows");
	});

	it("validates config, provides/disposes CORE_SERVICES.commandSandbox, and wraps commands", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-sandbox-plugin-"));
		const fake = createFakeRuntime();
		const envStatus = createEnvironmentStatusRegistry();

		try {
			const profile = await loadServerProfile(
				agentDir,
				new Map([
					[
						SANDBOX_ID,
						defineBuiltinPlugin({
							id: SANDBOX_ID,
							hotReloadable: true,
							load: () => sandboxPlugin({ runtime: fake.runtime }),
						}),
					],
				]),
				{
					initialServices: (services) => {
						services.provide(CORE_SERVICES.environmentStatus, envStatus);
					},
				},
			);

			const service = profile.services.get(CORE_SERVICES.commandSandbox);
			expect(service).toBeDefined();
			expect(service?.getMode()).toBe("off");
			expect((await profile.configStore.getTransformed(SANDBOX_ID)).mode).toBe("off");
			expect((await envStatus.collect()).sandbox).toEqual({ ready: true });

			// Default mode "off" returns commands untouched without initializing the runtime.
			expect(await service?.wrapCommand("echo raw", { cwd: agentDir })).toBe("echo raw");
			expect(fake.initCalls).toHaveLength(0);

			// Invalid mode and unexpected properties are rejected.
			await expect(profile.configStore.set(SANDBOX_ID, { mode: "unsafe" })).rejects.toThrow(
				PluginConfigValidationError,
			);
			await expect(profile.configStore.set(SANDBOX_ID, { mode: "read-only", extra: true })).rejects.toThrow(
				PluginConfigValidationError,
			);

			// Enable workspace-write live; concurrent wrapCommand calls initialize once.
			await profile.configStore.set(SANDBOX_ID, { mode: "workspace-write" });
			expect(service?.getMode()).toBe("workspace-write");
			const [wrappedA, wrappedB] = await Promise.all([
				service!.wrapCommand("echo a", { cwd: agentDir }),
				service!.wrapCommand("echo b", { cwd: agentDir }),
			]);
			expect(wrappedA).toContain("wrapped:echo a");
			expect(wrappedB).toContain("wrapped:echo b");
			expect(fake.initCalls).toHaveLength(1);
			expect(fake.wrapCalls[0]?.customConfig?.filesystem?.allowWrite).toEqual([agentDir, tmpdir()]);

			// Explicit per-call mode override enforces read-only write/network restrictions.
			await service!.wrapCommand("ls", { cwd: agentDir, mode: "read-only" });
			expect(fake.wrapCalls[2]?.customConfig?.filesystem?.allowWrite).toEqual([]);
			expect(fake.wrapCalls[2]?.customConfig?.network).toEqual({ allowedDomains: [], deniedDomains: [] });

			// Switching back to "off" resets the runtime cleanly.
			await profile.configStore.set(SANDBOX_ID, { mode: "off" });
			expect(service?.getMode()).toBe("off");
			expect(fake.getResetCount()).toBe(1);

			// Disabling the plugin removes CORE_SERVICES.commandSandbox and environmentStatus entry.
			await profile.togglePlugin(SANDBOX_ID, false);
			expect(profile.services.get(CORE_SERVICES.commandSandbox)).toBeUndefined();
			expect((await envStatus.collect()).sandbox).toBeUndefined();

			await profile.close();
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("fails closed when sandbox mode is enabled without required OS dependencies", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-sandbox-missing-"));
		const fake = createFakeRuntime({
			checkDependencies: () => false,
			hasBinary: (name) => name === "rg",
		});

		try {
			const profile = await loadServerProfile(
				agentDir,
				new Map([
					[
						SANDBOX_ID,
						defineBuiltinPlugin({
							id: SANDBOX_ID,
							hotReloadable: true,
							load: () => sandboxPlugin({ runtime: fake.runtime }),
						}),
					],
				]),
			);

			await profile.configStore.set(SANDBOX_ID, { mode: "read-only" });
			const service = profile.services.get(CORE_SERVICES.commandSandbox)!;
			await expect(service.wrapCommand("echo unsafe", { cwd: agentDir })).rejects.toThrow("bwrap");
			expect(fake.wrapCalls).toHaveLength(0);
			await profile.close();
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("wraps shell_process commands when sandbox is active", async () => {
		const manager = new ShellProcessManager();
		const wrapSpy = vi.fn(async (command: string) => `echo sandboxed:${JSON.stringify(command)}`);
		let activeMode: "off" | "workspace-write" | "read-only" = "workspace-write";
		const sandbox: CommandSandboxService = {
			getMode: () => activeMode,
			wrapCommand: wrapSpy,
		};

		try {
			const tool = manager.createTool("sb-session", process.cwd(), {
				getSandbox: () => sandbox,
			});
			const wrappedRes = await tool.execute(
				"t1",
				{ action: "start", command: "echo original", yieldMs: 5000 },
				undefined,
				undefined,
				{} as ExtensionToolContext,
			);
			const wrappedText = wrappedRes.content[0];
			if (wrappedText.type !== "text") throw new Error("Expected text result");
			const wrappedParsed = JSON.parse(wrappedText.text) as { status: string; output: string; exitCode?: number };
			expect(wrappedParsed.status).toBe("finished");
			expect(wrappedParsed.exitCode).toBe(0);
			expect(wrappedParsed.output).toContain("sandboxed:echo original");
			expect(wrapSpy).toHaveBeenCalledWith("echo original", { cwd: process.cwd(), mode: "workspace-write" });

			activeMode = "off";
			const plainRes = await tool.execute(
				"t2",
				{ action: "start", command: "echo plain", yieldMs: 5000 },
				undefined,
				undefined,
				{} as ExtensionToolContext,
			);
			const plainText = plainRes.content[0];
			if (plainText.type !== "text") throw new Error("Expected text result");
			const plainParsed = JSON.parse(plainText.text) as { status: string; output: string };
			expect(plainParsed.output.trim()).toBe("plain");
			expect(wrapSpy).toHaveBeenCalledTimes(1);
		} finally {
			manager.close();
		}
	});

	it("evaluates project policy on the original command before wrapping bash with sandbox", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-sandbox-order-agent-"));
		const workspaceDir = await mkdtemp(join(tmpdir(), "hcode-sandbox-order-ws-"));
		try {
			await mkdir(join(workspaceDir, ".hasilan-code"), { recursive: true });
			await writeFile(
				join(workspaceDir, ".hasilan-code", "policy.json"),
				JSON.stringify({
					allowCommands: ["echo policy-sandbox-ok*"],
					denyCommands: ["rm -rf *"],
				}),
			);
			const faux = fauxProvider();
			const model = faux.getModel();
			const modelRuntime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory({ [model.provider]: { type: "api_key", key: "faux-key" } }),
				modelsPath: null,
				modelsStore: new InMemoryModelsStore(),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			modelRuntime.registerNativeProvider(faux.provider);

			const wrapCommand = vi.fn(async (command: string) => `printf '%s\\n' "sandbox-ran:${command}"`);
			const sandbox: CommandSandboxService = {
				getMode: () => "workspace-write",
				wrapCommand,
			};

			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command: "rm -rf /tmp/forbidden" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage([fauxToolCall("bash", { command: "echo policy-sandbox-ok" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Done."),
			]);

			const manager = SessionManager.inMemory(workspaceDir);
			const surfaces = new SurfaceManager({
				getManager: () => manager,
				getRunId: () => "run-sandbox-order",
				onChanged: () => {},
			});
			const adapter = await createNativePiAdapter(
				{
					agentDir,
					descriptor: {
						sessionId: "s-sandbox-order",
						workspaceId: "w-sandbox-order",
						cwd: workspaceDir,
						materialized: false,
						model: { provider: model.provider, id: model.id },
						approvalMode: "ask",
						availability: "ready",
					},
					manager,
					surfaces,
					modelRuntime,
					getRuntimeSections: () => [],
					runtimeGoal: () => undefined,
					runtimeSwarm: () => undefined,
					isWorkspaceManager: () => false,
					isWorkspaceSpecialist: () => false,
					getDelegatedTools: () => undefined,
					setDelegatedTools: () => {},
					consumeResetStandardTools: () => false,
					flushMutations: async () => {},
					persist: async () => {},
					changed: () => {},
				},
				{ getCommandSandbox: () => sandbox },
			);

			const toolEnds: Array<{ isError: boolean; result: unknown }> = [];
			adapter.subscribe((event) => {
				if (event.type === "tool_execution_end") {
					toolEnds.push({ isError: event.isError, result: event.result });
				}
			});
			await adapter.prompt("run denied then allowed");
			await adapter.waitForIdle();

			expect(toolEnds).toHaveLength(2);
			// First call blocked by denyCommands before wrapCommand is ever called.
			expect(toolEnds[0]?.isError).toBe(true);
			expect(JSON.stringify(toolEnds[0]?.result)).toContain("denyCommands");
			// Second call matched allowCommands on the original command, then ran wrapped.
			expect(toolEnds[1]?.isError).toBe(false);
			expect(JSON.stringify(toolEnds[1]?.result)).toContain("sandbox-ran:echo policy-sandbox-ok");
			expect(wrapCommand).toHaveBeenCalledTimes(1);
			expect(wrapCommand).toHaveBeenCalledWith("echo policy-sandbox-ok", {
				cwd: workspaceDir,
				mode: "workspace-write",
			});
			adapter.dispose();
		} finally {
			await rm(agentDir, { recursive: true, force: true });
			await rm(workspaceDir, { recursive: true, force: true });
		}
	}, 20_000);

	it("blocks bash when wrapCommand throws and classifies Phase 5 tools properly", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-sandbox-failclosed-agent-"));
		const workspaceDir = await mkdtemp(join(tmpdir(), "hcode-sandbox-failclosed-ws-"));
		try {
			const faux = fauxProvider();
			const model = faux.getModel();
			const modelRuntime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory({ [model.provider]: { type: "api_key", key: "faux-key" } }),
				modelsPath: null,
				modelsStore: new InMemoryModelsStore(),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			modelRuntime.registerNativeProvider(faux.provider);

			const sandbox: CommandSandboxService = {
				getMode: () => "read-only",
				wrapCommand: async () => {
					throw new Error("bwrap missing");
				},
			};

			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command: "echo should-not-run" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Blocked."),
			]);

			const manager = SessionManager.inMemory(workspaceDir);
			const surfaces = new SurfaceManager({
				getManager: () => manager,
				getRunId: () => "run-sandbox-classify",
				onChanged: () => {},
			});
			const makeReadTool = (name: string) => ({
				name,
				label: name,
				description: name,
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text" as const, text: `ok:${name}` }], details: undefined }),
			});
			const adapter = await createNativePiAdapter(
				{
					agentDir,
					descriptor: {
						sessionId: "s-sandbox-classify",
						workspaceId: "w-sandbox-classify",
						cwd: workspaceDir,
						materialized: false,
						model: { provider: model.provider, id: model.id },
						approvalMode: "auto",
						availability: "ready",
					},
					manager,
					surfaces,
					modelRuntime,
					customTools: () => [
						makeReadTool("webfetch"),
						makeReadTool("memory_recall"),
						makeReadTool("todo_write"),
						makeReadTool("python_exec"),
					],
					getRuntimeSections: () => [],
					runtimeGoal: () => undefined,
					runtimeSwarm: () => undefined,
					isWorkspaceManager: () => false,
					isWorkspaceSpecialist: () => false,
					getDelegatedTools: () => undefined,
					setDelegatedTools: () => {},
					consumeResetStandardTools: () => false,
					flushMutations: async () => {},
					persist: async () => {},
					changed: () => {},
				},
				{ getCommandSandbox: () => sandbox },
			);

			const toolEnds: Array<{ toolName: string; isError: boolean; result: unknown }> = [];
			adapter.subscribe((event) => {
				if (event.type === "tool_execution_end") {
					toolEnds.push({ toolName: event.toolName, isError: event.isError, result: event.result });
				}
			});

			// 1. In auto mode, bash fails closed when wrapCommand throws.
			await adapter.prompt("run bash");
			await adapter.waitForIdle();
			expect(toolEnds[0]?.isError).toBe(true);
			expect(JSON.stringify(toolEnds[0]?.result)).toContain("bwrap missing");

			// 2. Switch to read-only: read-classified Phase 5 tools succeed; python_exec is blocked.
			adapter.setApprovalMode?.("read-only");
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("webfetch", { url: "https://example.com" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("memory_recall", { query: "test" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("todo_write", { items: [] })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("python_exec", { code: "print(1)" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Done."),
			]);
			await adapter.prompt("test read-only classifications");
			await adapter.waitForIdle();

			expect(toolEnds.slice(1)).toHaveLength(4);
			expect(toolEnds[1]?.toolName).toBe("webfetch");
			expect(toolEnds[1]?.isError).toBe(false);
			expect(toolEnds[2]?.toolName).toBe("memory_recall");
			expect(toolEnds[2]?.isError).toBe(false);
			expect(toolEnds[3]?.toolName).toBe("todo_write");
			expect(toolEnds[3]?.isError).toBe(false);
			expect(toolEnds[4]?.toolName).toBe("python_exec");
			expect(toolEnds[4]?.isError).toBe(true);
			expect(JSON.stringify(toolEnds[4]?.result)).toContain("読み取り専用");

			adapter.dispose();
		} finally {
			await rm(agentDir, { recursive: true, force: true });
			await rm(workspaceDir, { recursive: true, force: true });
		}
	}, 20_000);
});
