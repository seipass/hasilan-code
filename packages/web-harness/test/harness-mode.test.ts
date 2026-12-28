import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, getCurrentTools } from "@hasilan-code/pi-ai";
import { ModelRuntime, type ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PluginConfigValidationError } from "../src/server/plugins/config-store.ts";
import { nativePiRuntimePlugin } from "../src/server/plugins/native-pi-runtime.ts";
import { standardRuntimeSections } from "../src/server/plugins/runtime-context.ts";
import { defineBuiltinPlugin, loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { SessionRegistry } from "../src/server/session-registry.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { DEFAULT_MINIMAL_TOOLS, normalizeMinimalTools, sameMinimalTools } from "../src/shared/harness-mode.ts";
import { NATIVE_PI_RUNTIME_ID } from "../src/shared/plugin-profile.ts";
import { validUiPreference } from "../src/shared/ui-preferences.ts";

function fakeTool(name: string): ToolDefinition {
	return {
		name,
		label: name,
		description: `Fake ${name} tool`,
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
	};
}

describe("Native harness mode (Standard / Minimal)", () => {
	let directory: string;
	let workspaceDir: string;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "pi-web-harness-mode-"));
		workspaceDir = await mkdtemp(join(tmpdir(), "pi-web-harness-mode-ws-"));
	});

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
		await rm(workspaceDir, { recursive: true, force: true });
	});

	it("normalizes minimal tool lists with bash as default", () => {
		expect(DEFAULT_MINIMAL_TOOLS).toEqual(["bash"]);
		expect(normalizeMinimalTools(undefined)).toEqual(["bash"]);
		expect(normalizeMinimalTools([])).toEqual([]);
		expect(normalizeMinimalTools(["write", "bash", "unknown_tool", "bash", "read"])).toEqual([
			"bash",
			"read",
			"write",
		]);
		expect(sameMinimalTools(["read", "bash"], ["bash", "read"])).toBe(true);
		expect(sameMinimalTools(["bash"], ["bash", "read"])).toBe(false);
	});

	it("validates harnessMode in pi-web-model-selection UI preference", () => {
		expect(validUiPreference("pi-web-model-selection", JSON.stringify({ harnessMode: "standard" }))).toBe(true);
		expect(validUiPreference("pi-web-model-selection", JSON.stringify({ harnessMode: "minimal" }))).toBe(true);
		expect(validUiPreference("pi-web-model-selection", JSON.stringify({ harnessMode: "freehand" }))).toBe(true);
		expect(validUiPreference("pi-web-model-selection", JSON.stringify({ harnessMode: "Invalid Mode!" }))).toBe(false);
		expect(validUiPreference("pi-web-model-selection", JSON.stringify({ harnessMode: "" }))).toBe(false);
	});

	it("persists and validates minimalMode.tools in native-pi-runtime plugin config with bash default", async () => {
		const builtins = new Map([
			[NATIVE_PI_RUNTIME_ID, defineBuiltinPlugin({ id: NATIVE_PI_RUNTIME_ID, load: () => nativePiRuntimePlugin() })],
		]);
		const first = await loadServerProfile(directory, builtins);
		expect(await first.configStore.getTransformed(NATIVE_PI_RUNTIME_ID)).toEqual({ tools: ["bash"] });

		const updated = await first.configStore.patch(NATIVE_PI_RUNTIME_ID, { tools: ["read", "bash"] });
		expect(updated).toEqual({ tools: ["bash", "read"] });
		await first.close();

		const reopened = await loadServerProfile(directory, builtins);
		try {
			expect(await reopened.configStore.getTransformed(NATIVE_PI_RUNTIME_ID)).toEqual({ tools: ["bash", "read"] });

			const empty = await reopened.configStore.patch(NATIVE_PI_RUNTIME_ID, { tools: [] });
			expect(empty).toEqual({ tools: [] });

			await expect(
				reopened.configStore.patch(NATIVE_PI_RUNTIME_ID, { tools: ["nonexistent_tool"] }),
			).rejects.toBeInstanceOf(PluginConfigValidationError);
		} finally {
			await reopened.close();
		}
	});

	it("omits workspace team/manager runtime sections in minimal mode", () => {
		const baseDescriptor = {
			sessionId: "s-1",
			workspaceId: "w-1",
			cwd: workspaceDir,
			materialized: false,
			availability: "ready" as const,
		};
		const state = {
			sessions: [baseDescriptor],
			teams: [{ teamId: "t-1", workspaceId: "w-1", rootAgentId: "a-1", scope: "workspace" as const }],
			agents: [{ agentId: "a-1", teamId: "t-1", sessionId: "s-1", name: "Manager", role: "manager" }],
			runs: [],
		};

		const standardSections = standardRuntimeSections({ ...baseDescriptor, harnessMode: "standard" }, state);
		expect(standardSections.some((section) => section.includes("Workspace team identity"))).toBe(true);

		const minimalSections = standardRuntimeSections({ ...baseDescriptor, harnessMode: "minimal" }, state);
		expect(minimalSections.some((section) => section.includes("Workspace team identity"))).toBe(false);
	});

	it("restricts native session tools to configured minimal tools (default bash only)", async () => {
		const faux = fauxProvider({
			provider: "harness-mode-faux",
			tokenSize: { min: 1, max: 1 },
		});
		const observedToolNames: string[][] = [];
		faux.setResponses([
			(context) => {
				observedToolNames.push(
					getCurrentTools(context.messages)
						.map((tool) => tool.name)
						.sort(),
				);
				return fauxAssistantMessage("ok-minimal-default");
			},
			(context) => {
				observedToolNames.push(
					getCurrentTools(context.messages)
						.map((tool) => tool.name)
						.sort(),
				);
				return fauxAssistantMessage("ok-minimal-custom");
			},
			(context) => {
				observedToolNames.push(
					getCurrentTools(context.messages)
						.map((tool) => tool.name)
						.sort(),
				);
				return fauxAssistantMessage("ok-minimal-empty");
			},
			(context) => {
				observedToolNames.push(
					getCurrentTools(context.messages)
						.map((tool) => tool.name)
						.sort(),
				);
				return fauxAssistantMessage("ok-standard");
			},
		]);

		let minimalTools: string[] = ["bash"];
		const modelRuntime = await ModelRuntime.create({
			refreshOnCreate: false,
			modelsPath: null,
			authPath: join(directory, "auth.json"),
		});
		modelRuntime.registerNativeProvider(faux.provider);

		const files = new WorkspaceFiles();
		const registry = new SessionRegistry({
			agentDir: directory,
			workspaceFiles: files,
			modelRuntime,
			getMinimalTools: () => minimalTools,
			pluginOwnedTools: ["read", "edit", "write"],
			customTools: () => [
				fakeTool("read"),
				fakeTool("edit"),
				fakeTool("write"),
				fakeTool("shell_process"),
				fakeTool("web_search"),
				fakeTool("team"),
				fakeTool("action_plan"),
			],
		});
		await registry.initialize();
		try {
			const ws = await registry.addWorkspace(workspaceDir);
			const model = { provider: faux.getModel().provider, id: faux.getModel().id };

			// 1. Minimal mode default: ONLY bash
			const minimalSession = await registry.create({
				workspaceId: ws.id,
				model,
				harnessMode: "minimal",
			});
			expect(minimalSession.harnessMode).toBe("minimal");
			await registry.execute(minimalSession.sessionId, "run-1", "hi", new AbortController().signal);
			expect(observedToolNames[0]).toEqual(["bash"]);

			// 2. Update minimal tools to bash + read + web_search and reset idle minimal adapters
			minimalTools = ["bash", "read", "web_search"];
			registry.resetIdleMinimalAdapters();
			await registry.execute(minimalSession.sessionId, "run-2", "hi again", new AbortController().signal);
			expect(observedToolNames[1]).toEqual(["bash", "read", "web_search"]);

			// 3. Empty minimal tools: zero tools
			minimalTools = [];
			registry.resetIdleMinimalAdapters();
			await registry.execute(minimalSession.sessionId, "run-3", "chat only", new AbortController().signal);
			expect(observedToolNames[2]).toEqual([]);

			// 4. Switch same session to standard mode: full tools including action_plan
			await registry.setHarnessMode(minimalSession.sessionId, "standard");
			expect(registry.descriptor(minimalSession.sessionId).harnessMode).toBe("standard");
			await registry.execute(minimalSession.sessionId, "run-4", "standard turn", new AbortController().signal);
			expect(observedToolNames[3]).toContain("bash");
			expect(observedToolNames[3]).toContain("read");
			expect(observedToolNames[3]).toContain("edit");
			expect(observedToolNames[3]).toContain("write");
			expect(observedToolNames[3]).toContain("action_plan");
		} finally {
			await registry.close();
		}
	});
});
