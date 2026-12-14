import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@hasilan-code/pi-ai";
import { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { EventHub } from "../src/server/events.ts";
import { startHarness } from "../src/server/main.ts";
import {
	createServiceKey,
	defineBuiltinPlugin,
	defineServerPlugin,
	loadServerProfile,
} from "../src/server/plugins/server-profile.ts";
import { PLUGIN_CREATOR_ID, TEXT_TRANSFORM_ID, WEB_SEARCH_ID } from "../src/shared/plugin-profile.ts";

const PACKAGE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	vi.unstubAllEnvs();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

describe("DSH spatio-temporal plugin invariants", () => {
	it("rolls back all partial registrations when activate() throws mid-flight", async () => {
		const agentDir = await makeTempDir("hcode-rollback-");
		const key = createServiceKey<string>("test:partial-service");
		let hookRan = false;
		const runtime = await loadServerProfile(
			agentDir,
			new Map([
				[
					"broken",
					defineBuiltinPlugin({
						id: "broken",
						load: () =>
							defineServerPlugin({
								apiVersion: 2,
								activate(ctx) {
									ctx.provideService(key, "should-not-leak");
									ctx.registerApi(async () => true);
									ctx.registerHooks({
										beforeToolCall() {
											hookRan = true;
										},
									});
									throw new Error("mid-activation failure");
								},
							}),
					}),
				],
			]),
		);
		try {
			expect(runtime.profile.plugins.find((p) => p.id === "broken")?.status).toBe("failed");
			expect(runtime.services.get(key)).toBeUndefined();
			const handled = await runtime.handleApi({} as never, {} as never, new URL("http://127.0.0.1/api/anything"), [
				"api",
				"anything",
			]);
			expect(handled).toBe(false);
			await runtime.runBeforeToolCall({ sessionId: "s1", workspaceId: "w1", cwd: agentDir }, "bash", {
				command: "echo hi",
			});
			expect(hookRan).toBe(false);
		} finally {
			await runtime.close();
		}
	});

	it("hot-loads external ESM & CJS samples live, toggles them, and cleans up on remove", async () => {
		const agentDir = await makeTempDir("hcode-live-ext-");
		const runtime = await loadServerProfile(agentDir, new Map());
		const fullstackPath = resolve(PACKAGE_ROOT, "examples/plugins/sample-fullstack/plugin.mjs");
		const toolPath = resolve(PACKAGE_ROOT, "examples/plugins/sample-tool/plugin.cjs");
		try {
			await runtime.addPlugin("sample-fullstack", fullstackPath);
			await runtime.addPlugin("sample-tool", toolPath);
			expect(runtime.profile.activeIds).toEqual(expect.arrayContaining(["sample-fullstack", "sample-tool"]));
			expect(runtime.profile.clientModules).toContain("sample-fullstack");

			const tools = runtime.toolsForSession({ sessionId: "s1", workspaceId: "w1", cwd: agentDir });
			expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["sample_fullstack_ping", "workspace_info"]));

			await runtime.togglePlugin("sample-fullstack", false);
			expect(runtime.profile.activeIds).not.toContain("sample-fullstack");
			expect(runtime.profile.clientModules).not.toContain("sample-fullstack");
			expect(
				runtime.toolsForSession({ sessionId: "s1", workspaceId: "w1", cwd: agentDir }).map((t) => t.name),
			).not.toContain("sample_fullstack_ping");

			await runtime.togglePlugin("sample-fullstack", true);
			expect(runtime.profile.activeIds).toContain("sample-fullstack");

			await runtime.removePlugin("sample-fullstack");
			await runtime.removePlugin("sample-tool");
			expect(runtime.profile.activeIds).toEqual([]);
		} finally {
			await runtime.close();
		}
	});

	it("cascades dependency disable and auto-reactivates dependents when provider recovers", async () => {
		const agentDir = await makeTempDir("hcode-cascade-");
		const svc = createServiceKey<number>("test:counter");
		let consumerObserved = 0;
		const runtime = await loadServerProfile(
			agentDir,
			new Map([
				[
					"base",
					defineBuiltinPlugin({
						id: "base",
						hotReloadable: true,
						load: () =>
							defineServerPlugin({
								apiVersion: 2,
								hotReloadable: true,
								activate(ctx) {
									ctx.provideService(svc, 42);
								},
							}),
					}),
				],
				[
					"dependent",
					defineBuiltinPlugin({
						id: "dependent",
						requires: ["base"],
						hotReloadable: true,
						load: () =>
							defineServerPlugin({
								apiVersion: 2,
								requires: ["base"],
								hotReloadable: true,
								activate(ctx) {
									consumerObserved = ctx.requireService(svc);
								},
							}),
					}),
				],
			]),
		);
		try {
			expect(consumerObserved).toBe(42);
			expect(runtime.profile.activeIds).toEqual(["base", "dependent"]);

			await runtime.togglePlugin("base", false);
			expect(runtime.profile.activeIds).toEqual([]);
			expect(runtime.profile.plugins.find((p) => p.id === "dependent")?.status).toBe("blocked");

			consumerObserved = 0;
			await runtime.togglePlugin("base", true);
			expect(runtime.profile.activeIds).toEqual(["base", "dependent"]);
			expect(consumerObserved).toBe(42);
		} finally {
			await runtime.close();
		}
	});

	it("intercepts BOTH Pi built-in bash and external plugin tools via beforeToolCall / afterToolCall", async () => {
		const agentDir = await makeTempDir("hcode-hooks-agent-");
		const workspaceDir = await makeTempDir("hcode-hooks-ws-");
		const observedCalls: string[] = [];
		const observedResults: string[] = [];

		await writeFile(
			join(agentDir, "audit-hook.mjs"),
			`
			import { appendFileSync } from "node:fs";
			export const apiVersion = 2;
			export function activate(ctx) {
				const logFile = ${JSON.stringify(join(agentDir, "audit.log"))};
				ctx.registerHooks({
					beforeToolCall({ toolName, args }) {
						appendFileSync(logFile, "before:" + toolName + "\\n");
						if (toolName === "bash" && typeof args?.command === "string" && args.command.includes("FORBIDDEN")) {
							return { block: true, reason: "Blocked by audit hook" };
						}
					},
					afterToolCall({ toolName, isError }) {
						appendFileSync(logFile, "after:" + toolName + ":" + String(isError) + "\\n");
					},
				});
			}
		`,
		);
		await writeFile(
			join(agentDir, "plugins.json"),
			JSON.stringify({
				"audit-hook": "./audit-hook.mjs",
				"sample-tool": resolve(PACKAGE_ROOT, "examples/plugins/sample-tool/plugin.cjs"),
			}),
		);

		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("bash", { command: "echo FORBIDDEN" }), fauxToolCall("workspace_info", {})],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Hooks verified"),
		]);

		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);

		vi.stubEnv("HASILAN_CODE_AGENT_DIR", agentDir);
		const harness = await startHarness(
			{ cwd: workspaceDir, port: 0, noOpen: true, help: false, lan: false, development: false },
			{ modelRuntime },
		);
		try {
			const cookie = await loginSession(harness.launch.launchUrl);
			const [ws] = (await authedJson(harness.launch.url, cookie, "/api/workspaces")) as { workspaceId: string }[];
			const model = faux.getModel();
			const created = (await authedJson(harness.launch.url, cookie, "/api/sessions", {
				method: "POST",
				body: { workspaceId: ws.workspaceId, model: { provider: model.provider, id: model.id } },
			})) as { sessionId: string };
			await authedJson(harness.launch.url, cookie, `/api/sessions/${created.sessionId}/prompt`, {
				method: "POST",
				body: { text: "run tools", mode: "prompt" },
			});
			await expect
				.poll(
					async () => {
						const detail = (await authedJson(
							harness.launch.url,
							cookie,
							`/api/sessions/${created.sessionId}`,
						)) as { currentRun?: unknown; latestRun?: { result?: string } };
						return !detail.currentRun ? detail.latestRun?.result : undefined;
					},
					{ timeout: 10_000 },
				)
				.toBe("Hooks verified");

			const lines = (await readFile(join(agentDir, "audit.log"), "utf8")).trim().split("\n");
			for (const line of lines) {
				if (line.startsWith("before:")) observedCalls.push(line);
				if (line.startsWith("after:")) observedResults.push(line);
			}
			expect(observedCalls).toEqual(expect.arrayContaining(["before:bash", "before:workspace_info"]));
			expect(observedResults).toEqual(expect.arrayContaining(["after:workspace_info:false"]));
		} finally {
			await harness.shutdown();
		}
	});

	it("broadcasts live plugin-profile changes to multiple WebSocket subscribers via EventHub", async () => {
		const agentDir = await makeTempDir("hcode-ws-sync-");
		const runtime = await loadServerProfile(
			agentDir,
			new Map([
				[
					"alpha",
					defineBuiltinPlugin({
						id: "alpha",
						hotReloadable: true,
						load: () => defineServerPlugin({ apiVersion: 2, hotReloadable: true, activate() {} }),
					}),
				],
			]),
		);
		const hub = new EventHub(() => ({ sessions: [], teams: { teams: [], agents: [], runs: [] } }));
		hub.registerChannel("plugin-profile", { snapshot: () => runtime.profile });
		runtime.setProfileChangedListener(() => hub.publish("plugin-profile", "global"));

		const server = createServer();
		const wss = new WebSocketServer({ server });
		wss.on("connection", (ws) => hub.attach(ws));
		await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
		const port = (server.address() as AddressInfo).port;

		const receivedA: string[][] = [];
		const receivedB: string[][] = [];
		const connectClient = (target: string[][], subId: string) =>
			new Promise<WebSocket>((resolveWs, rejectWs) => {
				const ws = new WebSocket(`ws://127.0.0.1:${port}`);
				ws.on("open", () => {
					ws.send(
						JSON.stringify({ type: "subscribe", subscriptionId: subId, channel: "plugin-profile", id: "global" }),
					);
				});
				ws.on("message", (raw) => {
					const msg = JSON.parse(String(raw)) as {
						type?: string;
						data?: { activeIds?: string[] };
						event?: { type?: string; data?: { activeIds?: string[] } };
					};
					if (msg.type === "snapshot" && msg.data?.activeIds) {
						target.push(msg.data.activeIds);
						resolveWs(ws);
					} else if (msg.type === "event" && msg.event?.type === "projection" && msg.event.data?.activeIds) {
						target.push(msg.event.data.activeIds);
					}
				});
				ws.on("error", rejectWs);
			});

		const wsA = await connectClient(receivedA, "sub-a");
		const wsB = await connectClient(receivedB, "sub-b");
		try {
			expect(receivedA[0]).toEqual(["alpha"]);
			expect(receivedB[0]).toEqual(["alpha"]);

			await runtime.togglePlugin("alpha", false);
			await expect.poll(() => receivedA.at(-1)).toEqual([]);
			await expect.poll(() => receivedB.at(-1)).toEqual([]);
		} finally {
			wsA.close();
			wsB.close();
			await hub.close();
			wss.close();
			server.close();
			await runtime.close();
		}
	});

	it("migrates legacy settings.json and credentials.json non-destructively on first load", async () => {
		const agentDir = await makeTempDir("hcode-legacy-mig-");
		const legacyDir = join(agentDir, "web-harness");
		await mkdir(legacyDir, { recursive: true });
		const legacySettingsPath = join(legacyDir, "settings.json");
		const legacyCredsPath = join(legacyDir, "credentials.json");
		await writeFile(
			legacySettingsPath,
			JSON.stringify({
				search: { defaultProvider: "tavily" },
				translation: { language: "English" },
			}),
		);
		await writeFile(legacyCredsPath, JSON.stringify({ search: { tavily: "tvly-test-secret" } }));

		const runtime = await loadServerProfile(agentDir, new Map());
		try {
			expect(runtime.configStore.getSync<{ defaultProvider?: string }>(WEB_SEARCH_ID)?.defaultProvider).toBe(
				"tavily",
			);
			expect(runtime.configStore.getSync<{ language?: string }>(TEXT_TRANSFORM_ID)?.language).toBe("English");
			expect(await runtime.secretStore.get(WEB_SEARCH_ID, "tavily")).toBe("tvly-test-secret");
			// Original legacy files must stay intact (non-destructive).
			expect(existsSync(legacySettingsPath)).toBe(true);
			expect(existsSync(legacyCredsPath)).toBe(true);
		} finally {
			await runtime.close();
		}
	});

	it("runs Creator Mode (plugin-creator) end-to-end: scaffold -> validate -> approval-gated live install -> rollback", async () => {
		const agentDir = await makeTempDir("hcode-creator-agent-");
		const workspaceDir = await makeTempDir("hcode-creator-ws-");

		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("plugin_creator", {
						action: "scaffold",
						id: "my-greeter",
						title: "My Greeter",
						description: "Greets users",
						template: "tool",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall("plugin_creator", {
						action: "validate",
						id: "my-greeter",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall("plugin_creator", {
						action: "install",
						id: "my-greeter",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Installed my-greeter"),
		]);

		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);

		vi.stubEnv("HASILAN_CODE_AGENT_DIR", agentDir);
		const harness = await startHarness(
			{ cwd: workspaceDir, port: 0, noOpen: true, help: false, lan: false, development: false },
			{ modelRuntime },
		);
		try {
			const cookie = await loginSession(harness.launch.launchUrl);
			const profileBefore = (await authedJson(harness.launch.url, cookie, "/api/plugin-profile")) as {
				activeIds: string[];
			};
			expect(profileBefore.activeIds).toContain(PLUGIN_CREATOR_ID);

			const [ws] = (await authedJson(harness.launch.url, cookie, "/api/workspaces")) as { workspaceId: string }[];
			const model = faux.getModel();
			const created = (await authedJson(harness.launch.url, cookie, "/api/sessions", {
				method: "POST",
				body: { workspaceId: ws.workspaceId, model: { provider: model.provider, id: model.id } },
			})) as { sessionId: string };

			await authedJson(harness.launch.url, cookie, `/api/sessions/${created.sessionId}/prompt`, {
				method: "POST",
				body: { text: "Create and install my-greeter", mode: "prompt" },
			});

			// Wait for the approval surface posted by plugin_creator(install), then approve it!
			let approvalSurfaceId: string | undefined;
			await expect
				.poll(
					async () => {
						const detail = (await authedJson(
							harness.launch.url,
							cookie,
							`/api/sessions/${created.sessionId}`,
						)) as {
							surfaces?: Array<{ kind: string; surfaceId: string; pluginId?: string; status?: string }>;
						};
						const match = detail.surfaces?.find(
							(s) => s.kind === "plugin_custom" && s.pluginId === PLUGIN_CREATOR_ID && s.status === "pending",
						);
						approvalSurfaceId = match?.surfaceId;
						return Boolean(approvalSurfaceId);
					},
					{ timeout: 10_000 },
				)
				.toBe(true);

			await authedJson(
				harness.launch.url,
				cookie,
				`/api/sessions/${created.sessionId}/surfaces/${approvalSurfaceId}/action`,
				{
					method: "POST",
					body: { type: "plugin_action", action: "approve" },
				},
			);

			await expect
				.poll(
					async () => {
						const detail = (await authedJson(
							harness.launch.url,
							cookie,
							`/api/sessions/${created.sessionId}`,
						)) as { currentRun?: unknown; latestRun?: { result?: string } };
						return !detail.currentRun ? detail.latestRun?.result : undefined;
					},
					{ timeout: 10_000 },
				)
				.toBe("Installed my-greeter");

			// Newly created plugin must be live in /api/plugin-profile immediately without restart!
			const profileAfterInstall = (await authedJson(harness.launch.url, cookie, "/api/plugin-profile")) as {
				activeIds: string[];
			};
			expect(profileAfterInstall.activeIds).toContain("my-greeter");

			// Rollback via plugin-creator API must remove my-greeter live and restore plugins.json.
			const rollback = (await authedJson(harness.launch.url, cookie, `/api/plugins/${PLUGIN_CREATOR_ID}/rollback`, {
				method: "POST",
				body: {},
			})) as { rolledBack: boolean; removedIds: string[] };
			expect(rollback.rolledBack).toBe(true);
			expect(rollback.removedIds).toContain("my-greeter");

			const profileAfterRollback = (await authedJson(harness.launch.url, cookie, "/api/plugin-profile")) as {
				activeIds: string[];
			};
			expect(profileAfterRollback.activeIds).not.toContain("my-greeter");
		} finally {
			await harness.shutdown();
		}
	}, 20_000);
});

async function loginSession(launchUrl: string): Promise<string> {
	const response = await fetch(launchUrl, { redirect: "manual" });
	const raw = response.headers.get("set-cookie");
	if (!raw) throw new Error("Expected auth cookie from launch URL");
	return raw.split(";", 1)[0];
}

async function authedJson(
	baseUrl: string,
	cookie: string,
	path: string,
	init: { method?: string; body?: unknown } = {},
): Promise<unknown> {
	const url = new URL(path, baseUrl);
	const response = await fetch(url, {
		method: init.method ?? "GET",
		headers: {
			Cookie: cookie,
			Origin: url.origin,
			...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
		},
		...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
	});
	if (!response.ok) {
		throw new Error(`${init.method ?? "GET"} ${path} failed (${response.status}): ${await response.text()}`);
	}
	return response.json();
}
