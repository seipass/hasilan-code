import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@hasilan-code/pi-ai";
import { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { EventHub } from "../src/server/events.ts";
import { ModelCatalogService } from "../src/server/model-catalog.ts";
import { createPluginConfigStore } from "../src/server/plugins/config-store.ts";
import { createPluginSecretStore } from "../src/server/plugins/secret-store.ts";
import {
	type BuiltinPluginSpec,
	createServiceKey,
	defineBuiltinPlugin,
	defineServerPlugin,
	loadServerProfile,
} from "../src/server/plugins/server-profile.ts";
import { pluginSession, type ToolSession } from "../src/server/plugins/session.ts";
import { SessionRegistry } from "../src/server/session-registry.ts";
import { TeamManager } from "../src/server/team-manager.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { validUiPreference } from "../src/shared/ui-preferences.ts";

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

describe("server plugin microkernel (apiVersion 2)", () => {
	it("registers and resolves typed services across plugins via Service Registry DI and cleans up on disable", async () => {
		const dir = await makeTempDir();
		const GREETING = createServiceKey<string>("test:greeting");
		let resolvedValue: string | undefined;
		let listenerCleaned = 0;

		const builtins = new Map<string, BuiltinPluginSpec>([
			[
				"provider-plugin",
				defineBuiltinPlugin({
					id: "provider-plugin",
					hotReloadable: true,
					load: () =>
						defineServerPlugin({
							apiVersion: 2,
							hotReloadable: true,
							activate(ctx) {
								ctx.provideService(GREETING, "hello-from-di");
							},
						}),
				}),
			],
			[
				"consumer-plugin",
				defineBuiltinPlugin({
					id: "consumer-plugin",
					requires: ["provider-plugin"],
					hotReloadable: true,
					load: () =>
						defineServerPlugin({
							apiVersion: 2,
							requires: ["provider-plugin"],
							hotReloadable: true,
							activate(ctx) {
								resolvedValue = ctx.requireService(GREETING);
								ctx.onServiceAvailable(GREETING, () => () => {
									listenerCleaned++;
								});
							},
						}),
				}),
			],
		]);

		const runtime = await loadServerProfile(dir, builtins);
		expect(runtime.profile.activeIds).toEqual(["provider-plugin", "consumer-plugin"]);
		expect(resolvedValue).toBe("hello-from-di");
		expect(runtime.services.get(GREETING)).toBe("hello-from-di");

		// Disabling provider cascades to consumer and completely cleans owned services!
		const off = await runtime.togglePlugin("provider-plugin", false);
		expect(off.appliedLive).toBe(true);
		expect(runtime.profile.activeIds).toEqual([]);
		expect(runtime.services.get(GREETING)).toBeUndefined();
		expect(listenerCleaned).toBe(1);
		expect(runtime.profile.plugins).toContainEqual(
			expect.objectContaining({ id: "consumer-plugin", status: "blocked" }),
		);

		// Re-enabling provider automatically restores blocked dependent consumer!
		const on = await runtime.togglePlugin("provider-plugin", true);
		expect(on.appliedLive).toBe(true);
		expect(runtime.profile.activeIds).toEqual(["provider-plugin", "consumer-plugin"]);
		expect(runtime.services.get(GREETING)).toBe("hello-from-di");
	});

	it("rolls back all partial registrations when activate() fails midway", async () => {
		const dir = await makeTempDir();
		const LEAK_KEY = createServiceKey<string>("test:leak");
		let rolledBack = 0;
		const model = fauxProvider({ provider: "rollback-provider" }).getModel();
		const report = vi.fn();

		const builtins = new Map<string, BuiltinPluginSpec>([
			[
				"failing-plugin",
				defineBuiltinPlugin({
					id: "failing-plugin",
					load: () =>
						defineServerPlugin({
							apiVersion: 2,
							activate(ctx) {
								ctx.provideService(LEAK_KEY, "should-not-leak");
								ctx.registerProviders([
									{
										id: "rollback-provider",
										name: "Rollback",
										auth: {
											apiKey: {
												name: "Key",
												async resolve() {
													return { auth: {} };
												},
											},
										},
										getModels: () => [model],
										stream() {
											throw new Error("unused");
										},
										streamSimple() {
											throw new Error("unused");
										},
									},
								]);
								ctx.registerTheme({
									title: "Leak Theme",
									dark: { background: "#000000", foreground: "#ffffff", accent: "#123456", contrast: 50 },
									light: { background: "#ffffff", foreground: "#000000", accent: "#123456", contrast: 50 },
								});
								ctx.scope.onDispose(() => {
									rolledBack++;
								});
								throw new Error("boom during activate");
							},
						}),
				}),
			],
		]);

		const runtime = await loadServerProfile(dir, builtins, report);
		expect(runtime.profile.activeIds).toEqual([]);
		expect(runtime.services.get(LEAK_KEY)).toBeUndefined();
		expect(runtime.providers).toEqual([]);
		expect(runtime.profile.themes).toEqual([]);
		expect(rolledBack).toBe(1);
		expect(runtime.profile.plugins).toContainEqual(
			expect.objectContaining({ id: "failing-plugin", status: "failed", reason: "boom during activate" }),
		);
	});

	it("never evaluates disabled built-in plugins even when checking isHotReloadable or getManifest", async () => {
		const dir = await makeTempDir();
		await writeFile(join(dir, "plugins.json"), JSON.stringify({ heavy: false }));
		const load = vi.fn(() =>
			defineServerPlugin({
				apiVersion: 2,
				hotReloadable: true,
				activate() {},
			}),
		);
		const builtins = new Map<string, BuiltinPluginSpec>([
			[
				"heavy",
				defineBuiltinPlugin({
					id: "heavy",
					meta: { label: "Heavy", description: "Expensive plugin", category: "tools" },
					hotReloadable: true,
					load,
				}),
			],
		]);

		const runtime = await loadServerProfile(dir, builtins);
		expect(runtime.profile.activeIds).toEqual([]);
		expect(runtime.isHotReloadable("heavy")).toBe(true);
		expect(runtime.getManifest("heavy")?.label).toBe("Heavy");
		expect(load).not.toHaveBeenCalled();
	});

	it("hot-loads, reloads, and removes external ESM plugins live without restart", async () => {
		const dir = await makeTempDir();
		const esmPath = join(dir, "ext-esm.mjs");
		await writeFile(
			esmPath,
			`export default {
				apiVersion: 2,
				meta: { label: "ESM V1", description: "v1", category: "tools" },
				activate(ctx) {
					ctx.registerTools(() => [{
						name: "esm_echo",
						label: "ESM Echo",
						description: "v1",
						parameters: { type: "object", properties: {} },
						async execute() { return { content: [{ type: "text", text: "v1" }], details: {} }; },
					}]);
				},
			};`,
		);
		const onChanged = vi.fn();
		const runtime = await loadServerProfile(dir, new Map(), { onProfileChanged: onChanged });
		expect(runtime.profile.activeIds).toEqual([]);

		const added = await runtime.addPlugin("esm-demo", "./ext-esm.mjs");
		expect(added.appliedLive).toBe(true);
		expect(runtime.profile.activeIds).toEqual(["esm-demo"]);
		expect(runtime.toolsForSession(sampleSession).map((t) => t.name)).toEqual(["esm_echo"]);

		const off = await runtime.togglePlugin("esm-demo", false);
		expect(off.appliedLive).toBe(true);
		expect(runtime.profile.activeIds).toEqual([]);
		expect(runtime.toolsForSession(sampleSession)).toEqual([]);

		// Update ESM code on disk and re-add live (cache busting verifies new code runs).
		await writeFile(
			esmPath,
			`export default {
				apiVersion: 2,
				activate(ctx) {
					ctx.registerTools(() => [{
						name: "esm_echo_v2",
						label: "ESM Echo V2",
						description: "v2",
						parameters: { type: "object", properties: {} },
						async execute() { return { content: [{ type: "text", text: "v2" }], details: {} }; },
					}]);
				},
			};`,
		);
		const reloaded = await runtime.addPlugin("esm-demo", "./ext-esm.mjs");
		expect(reloaded.appliedLive).toBe(true);
		expect(runtime.toolsForSession(sampleSession).map((t) => t.name)).toEqual(["esm_echo_v2"]);

		const removed = await runtime.removePlugin("esm-demo");
		expect(removed.appliedLive).toBe(true);
		expect(runtime.profile.activeIds).toEqual([]);
		expect(onChanged).toHaveBeenCalledTimes(4);
	});

	it("runs prompt, compaction, and tool-call lifecycle hooks (including blocking)", async () => {
		const dir = await makeTempDir();
		const events: string[] = [];
		const builtins = new Map<string, BuiltinPluginSpec>([
			[
				"sample-tools",
				defineBuiltinPlugin({
					id: "sample-tools",
					load: () =>
						defineServerPlugin({
							apiVersion: 2,
							activate(ctx) {
								ctx.registerTools(() => [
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
								]);
							},
						}),
				}),
			],
			[
				"guard-hooks",
				defineBuiltinPlugin({
					id: "guard-hooks",
					load: () =>
						defineServerPlugin({
							apiVersion: 2,
							activate(ctx) {
								ctx.registerHooks({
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
								});
							},
						}),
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

		const ok = await echoTool.execute("c1", { value: "ok" }, undefined, undefined, {} as never);
		expect(ok.content[0]).toEqual({ type: "text", text: "ok" });

		await expect(echoTool.execute("c2", { value: "forbidden" }, undefined, undefined, {} as never)).rejects.toThrow(
			"Blocked by guard-hooks",
		);

		expect(events).toEqual(["afterPrompt:[guarded] hello", "exec:ok", "afterTool:echo_tool:false"]);
	});

	it("intercepts Pi built-in bash tool calls via beforeToolCall and afterToolCall hooks", async () => {
		const dir = await makeTempDir();
		const observed: string[] = [];
		const builtins = new Map<string, BuiltinPluginSpec>([
			[
				"bash-guard",
				defineBuiltinPlugin({
					id: "bash-guard",
					load: () =>
						defineServerPlugin({
							apiVersion: 2,
							activate(ctx) {
								ctx.registerHooks({
									beforeToolCall({ toolName, args }) {
										observed.push(`before:${toolName}`);
										const command = (args as { command?: string })?.command ?? "";
										if (toolName === "bash" && command.includes("forbidden")) {
											return { block: true, reason: "Forbidden shell command" };
										}
										return undefined;
									},
									afterToolCall({ toolName, isError }) {
										observed.push(`after:${toolName}:${isError}`);
									},
								});
							},
						}),
				}),
			],
		]);
		const plugins = await loadServerProfile(dir, builtins);
		const faux = fauxProvider({ provider: "hook-test" });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo ok" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo forbidden" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Handled both commands"),
		]);
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		const files = new WorkspaceFiles();
		const registry = new SessionRegistry({
			agentDir: dir,
			workspaceFiles: files,
			modelRuntime,
			customTools: (descriptor) => plugins.toolsForSession(pluginSession(descriptor), { wrapToolHooks: false }),
			pluginHooks: {
				beforeToolCall: (session, toolName, args) => plugins.runBeforeToolCall(session, toolName, args),
				afterToolCall: (session, toolName, isError, args, result) =>
					plugins.runAfterToolCall(session, toolName, isError, args, result),
			},
		});
		const teams = new TeamManager(registry);
		try {
			await registry.initialize();
			await teams.initialize();
			const workspace = await registry.addWorkspace(dir);
			const { provider, id } = faux.getModel();
			const { sessionId } = await registry.create({ workspaceId: workspace.id, model: { provider, id } });
			await teams.prompt(sessionId, { text: "Run command", mode: "prompt" });
			await expect.poll(() => registry.get(sessionId).currentRun).toBeUndefined();
			expect(observed).toEqual(["before:bash", "after:bash:false", "before:bash"]);
			const snapshot = registry.projection(sessionId);
			expect(snapshot.toolCalls.some((tool) => tool.name === "bash" && tool.status === "success")).toBe(true);
			expect(snapshot.toolCalls.some((tool) => tool.name === "bash" && tool.status === "error")).toBe(true);
		} finally {
			await teams.close();
			await registry.close();
		}
	});

	it("isolates per-plugin namespaced config and secret storage", async () => {
		const dir = await makeTempDir();
		const store = createPluginConfigStore(dir);
		const secrets = createPluginSecretStore(dir);

		expect(await store.get("alpha")).toBeUndefined();
		await store.set("alpha", { enabled: true, limit: 5 });
		await store.patch("alpha", { limit: 10, tag: "v1" });
		await store.set("beta", { secret: "xyz" });

		expect(await store.get("alpha")).toEqual({ enabled: true, limit: 10, tag: "v1" });
		expect(await store.get("beta")).toEqual({ secret: "xyz" });
		expect(await store.delete("alpha")).toBe(true);
		expect(await store.get("alpha")).toBeUndefined();
		await expect(store.get("../escape")).rejects.toThrow("Invalid plugin ID");

		await secrets.set("web-search", "brave", "secret-token-123");
		expect(await secrets.has("web-search", "brave")).toBe(true);
		expect(await secrets.get("web-search", "brave")).toBe("secret-token-123");
		expect(await secrets.keys("web-search")).toEqual(["brave"]);
		expect(await secrets.delete("web-search", "brave")).toBe(true);
		expect(await secrets.has("web-search", "brave")).toBe(false);
		await expect(secrets.get("../escape", "k")).rejects.toThrow("Invalid plugin ID");
	});

	it("hot-reloads clientFeature and hotReloadable plugins live without restart", async () => {
		const dir = await makeTempDir();
		let closed = 0;
		const builtins = new Map<string, BuiltinPluginSpec>([
			[
				"workspace-ui",
				defineBuiltinPlugin({
					id: "workspace-ui",
					bundledApplication: true,
					load: () =>
						defineServerPlugin({
							apiVersion: 2,
							bundledApplication: true,
							activate() {},
						}),
				}),
			],
			[
				"live-ui-feature",
				defineBuiltinPlugin({
					id: "live-ui-feature",
					clientFeature: true,
					requires: ["workspace-ui"],
					load: () =>
						defineServerPlugin({
							apiVersion: 2,
							clientFeature: true,
							requires: ["workspace-ui"],
							activate(ctx) {
								ctx.scope.onDispose(() => {
									closed++;
								});
							},
						}),
				}),
			],
		]);

		const runtime = await loadServerProfile(dir, builtins);
		expect(runtime.isHotReloadable("live-ui-feature")).toBe(true);
		expect(runtime.isHotReloadable("workspace-ui")).toBe(false);
		expect(runtime.profile.activeIds).toContain("live-ui-feature");

		const off = await runtime.togglePlugin("live-ui-feature", false);
		expect(off.appliedLive).toBe(true);
		expect(closed).toBe(1);
		expect(runtime.profile.activeIds).not.toContain("live-ui-feature");

		const on = await runtime.togglePlugin("live-ui-feature", true);
		expect(on.appliedLive).toBe(true);
		expect(runtime.profile.activeIds).toContain("live-ui-feature");

		const coreOff = await runtime.togglePlugin("workspace-ui", false);
		expect(coreOff.appliedLive).toBe(false);
	});

	it("supports dynamic EventHub channels and projection extenders", async () => {
		const hub = new EventHub(
			(channel, id) => (channel === "workspace" ? { sessions: [id] } : { sessionId: id }),
			() => () => {},
		);
		let value = { version: 1 };
		let retained = 0;
		const unregisterChannel = hub.registerChannel("plugin-profile", {
			snapshot: () => value,
			retain: () => {
				retained++;
				return () => {
					retained--;
				};
			},
		});
		const unregisterExtender = hub.registerProjectionExtender("workspace", (id, base) => ({
			...base,
			extraFor: id,
		}));

		const sent: string[] = [];
		const listeners = new Map<string, (...args: unknown[]) => void>();
		const fakeSocket = {
			readyState: 1,
			OPEN: 1,
			bufferedAmount: 0,
			send: (payload: string, cb?: () => void) => {
				sent.push(payload);
				cb?.();
			},
			ping: () => {},
			on: (event: string, fn: (...args: unknown[]) => void) => {
				listeners.set(event, fn);
			},
			close: () => {},
		};
		try {
			hub.attach(fakeSocket as never);
			listeners.get("message")?.(
				JSON.stringify({ type: "subscribe", subscriptionId: "sub-1", channel: "plugin-profile", id: "global" }),
				false,
			);
			listeners.get("message")?.(
				JSON.stringify({ type: "subscribe", subscriptionId: "sub-2", channel: "workspace", id: "ws-1" }),
				false,
			);
			expect(retained).toBe(1);
			expect(JSON.parse(sent[0])).toMatchObject({
				type: "snapshot",
				channel: "plugin-profile",
				id: "global",
				data: { version: 1 },
			});
			expect(JSON.parse(sent[1])).toMatchObject({
				type: "snapshot",
				channel: "workspace",
				id: "ws-1",
				data: { sessions: ["ws-1"], extraFor: "ws-1" },
			});

			value = { version: 2 };
			hub.publish("plugin-profile", "global");
			await expect.poll(() => sent.length).toBeGreaterThanOrEqual(3);
			expect(JSON.parse(sent[2])).toMatchObject({
				type: "event",
				channel: "plugin-profile",
				id: "global",
				event: { type: "projection", data: { version: 2 } },
			});

			unregisterExtender();
			hub.publish("workspace", "ws-1");
			await expect.poll(() => sent.length).toBeGreaterThanOrEqual(4);
			expect(JSON.parse(sent[3])).toMatchObject({
				type: "event",
				channel: "workspace",
				id: "ws-1",
				event: { type: "projection", data: { sessions: ["ws-1"] } },
			});

			unregisterChannel();
			listeners.get("close")?.();
			expect(retained).toBe(0);
		} finally {
			hub.close();
		}
	});

	it("validates extensible plugin UI preferences, right tabs, keybindings, and detail tabs", () => {
		expect(validUiPreference("plugin:hyakki:dismissed:s1", JSON.stringify("abc"))).toBe(true);
		expect(validUiPreference("plugin:../escape:k", JSON.stringify("abc"))).toBe(false);
		expect(validUiPreference("pi-web-right-tab", JSON.stringify("custom-plugin-view"))).toBe(true);
		expect(validUiPreference("pi-web-right-tab", JSON.stringify("../bad"))).toBe(false);
		expect(validUiPreference("pi-web-keybindings", JSON.stringify({ "custom.action": ["ctrl+shift+y"] }))).toBe(true);
		expect(
			validUiPreference(
				"pi-web-tabs:ws-1",
				JSON.stringify({
					tabs: [{ id: "t1", pane: 0, kind: "plugin", tabType: "canvas-note", state: { noteId: "n1" } }],
					selected: ["t1", null],
					focused: 0,
					mode: "single",
				}),
			),
		).toBe(true);
	});

	it("registers and removes dynamic ModelCatalogService contributors", () => {
		const catalog = new ModelCatalogService({
			getProviders: () => [],
			getModels: () => [],
			getModelsOfType: () => [],
			hasConfiguredAuth: () => false,
			saveApiKey: async () => {},
		});
		const dispose = catalog.registerContributor({
			getEntries: () => ({
				providers: [{ id: "custom-ext", name: "Custom Ext", configured: true }],
				models: [{ provider: "custom-ext", id: "m1", name: "Model 1", contextWindow: 128000, input: ["text"] }],
			}),
		});
		expect(catalog.getModels().providers.map((p) => p.id)).toEqual(["custom-ext"]);
		expect(catalog.getModels().models.map((m) => m.id)).toEqual(["m1"]);
		dispose();
		expect(catalog.getModels().providers).toEqual([]);
		expect(catalog.getModels().models).toEqual([]);
	});
});
