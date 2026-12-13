import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createPluginConfigStore } from "../src/server/plugins/config-store.ts";
import { loadServerProfile, type ServerPlugin } from "../src/server/plugins/server-profile.ts";
import type { ToolSession } from "../src/server/plugins/session.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "hcode-microkernel-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

const sampleSession: ToolSession = {
	sessionId: "s-1",
	workspaceId: "w-1",
	cwd: "/tmp",
};

describe("server plugin microkernel", () => {
	it("registers and resolves services across plugins via Service Registry DI", async () => {
		const dir = await makeTempDir();
		let resolvedValue: string | undefined;
		const builtins = new Map<string, () => ServerPlugin>([
			[
				"provider-plugin",
				() => ({
					apiVersion: 1,
					services(registry) {
						registry.provide("greeting", "hello-from-di");
					},
				}),
			],
			[
				"consumer-plugin",
				() => ({
					apiVersion: 1,
					requires: ["provider-plugin"],
					services(registry) {
						resolvedValue = registry.get<string>("greeting");
					},
				}),
			],
		]);
		const runtime = await loadServerProfile(dir, builtins);
		expect(runtime.profile.activeIds).toEqual(["provider-plugin", "consumer-plugin"]);
		expect(resolvedValue).toBe("hello-from-di");
		expect(runtime.services.get<string>("greeting")).toBe("hello-from-di");
	});

	it("runs prompt, compaction, and tool-call lifecycle hooks (including blocking)", async () => {
		const dir = await makeTempDir();
		const events: string[] = [];
		const builtins = new Map<string, () => ServerPlugin>([
			[
				"sample-tools",
				() => ({
					apiVersion: 1,
					tools: () => [
						{
							name: "echo_tool",
							label: "Echo",
							description: "Echo input",
							parameters: Type.Object({ value: Type.String() }),
							async execute(_id, params) {
								const input = params as { value: string };
								events.push(`exec:${input.value}`);
								return { content: [{ type: "text", text: input.value }], details: {} };
							},
						},
					],
				}),
			],
			[
				"guard-hooks",
				() => ({
					apiVersion: 1,
					hooks: {
						beforePrompt({ text }) {
							return `[guarded] ${text}`;
						},
						afterPrompt({ text }) {
							events.push(`afterPrompt:${text}`);
						},
						beforeToolCall({ toolName, args }) {
							const input = args as { value?: string };
							if (toolName === "echo_tool" && input.value === "forbidden") {
								return { block: true, reason: "Blocked by guard-hooks" };
							}
							return undefined;
						},
						afterToolCall({ toolName, isError }) {
							events.push(`afterTool:${toolName}:${isError}`);
						},
						onCompaction({ instructions }) {
							return instructions ? `${instructions}\nKeep plugin notes.` : "Keep plugin notes.";
						},
					},
				}),
			],
		]);

		const runtime = await loadServerProfile(dir, builtins);
		const prompt = await runtime.runBeforePrompt(sampleSession, "hello");
		expect(prompt).toBe("[guarded] hello");
		await runtime.runAfterPrompt(sampleSession, prompt);
		expect(await runtime.runOnCompaction(sampleSession, "Shorten")).toBe("Shorten\nKeep plugin notes.");

		const [echoTool] = runtime.toolsForSession(sampleSession);
		expect(echoTool).toBeDefined();

		// Allowed call
		const ok = await echoTool.execute("c1", { value: "ok" }, undefined, undefined, {} as never);
		expect(ok.content[0]).toEqual({ type: "text", text: "ok" });

		// Blocked call
		await expect(echoTool.execute("c2", { value: "forbidden" }, undefined, undefined, {} as never)).rejects.toThrow(
			"Blocked by guard-hooks",
		);

		expect(events).toEqual(["afterPrompt:[guarded] hello", "exec:ok", "afterTool:echo_tool:false"]);
	});

	it("isolates per-plugin namespaced config storage", async () => {
		const dir = await makeTempDir();
		const store = createPluginConfigStore(dir);

		expect(await store.get("alpha")).toBeUndefined();
		await store.set("alpha", { enabled: true, limit: 5 });
		await store.patch("alpha", { limit: 10, tag: "v1" });
		await store.set("beta", { secret: "xyz" });

		expect(await store.get("alpha")).toEqual({ enabled: true, limit: 10, tag: "v1" });
		expect(await store.get("beta")).toEqual({ secret: "xyz" });

		expect(await store.delete("alpha")).toBe(true);
		expect(await store.get("alpha")).toBeUndefined();
		expect(await store.get("beta")).toEqual({ secret: "xyz" });
		await expect(store.get("../escape")).rejects.toThrow("Invalid plugin ID");
	});

	it("hot-reloads clientFeature and hotReloadable plugins live without restart", async () => {
		const dir = await makeTempDir();
		let closed = 0;
		const builtins = new Map<string, () => ServerPlugin>([
			["workspace-ui", () => ({ apiVersion: 1, bundledApplication: true })],
			[
				"live-ui-feature",
				() => ({
					apiVersion: 1,
					clientFeature: true,
					requires: ["workspace-ui"],
					close() {
						closed++;
					},
				}),
			],
		]);

		const runtime = await loadServerProfile(dir, builtins);
		expect(runtime.isHotReloadable("live-ui-feature")).toBe(true);
		expect(runtime.isHotReloadable("workspace-ui")).toBe(false);
		expect(runtime.profile.activeIds).toContain("live-ui-feature");

		// Live disable
		const off = await runtime.togglePlugin("live-ui-feature", false);
		expect(off.appliedLive).toBe(true);
		expect(closed).toBe(1);
		expect(runtime.profile.activeIds).not.toContain("live-ui-feature");

		// Live re-enable
		const on = await runtime.togglePlugin("live-ui-feature", true);
		expect(on.appliedLive).toBe(true);
		expect(runtime.profile.activeIds).toContain("live-ui-feature");

		// Core bundledApplication plugin cannot be hot-reloaded
		const coreOff = await runtime.togglePlugin("workspace-ui", false);
		expect(coreOff.appliedLive).toBe(false);
	});
});
