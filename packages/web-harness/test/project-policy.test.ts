import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@hasilan-code/pi-ai";
import { type ExtensionFactory, ModelRuntime, SessionManager } from "@hasilan-code/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { AcpAgentAdapter } from "../src/server/external-agents/acp-adapter.ts";
import { CodexAppServerAdapter } from "../src/server/external-agents/codex-adapter.ts";
import { startHarness } from "../src/server/main.ts";
import { createNativePiAdapter } from "../src/server/plugins/native-pi-runtime.ts";
import { defineBuiltinPlugin, defineServerPlugin, loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { evaluateProjectPolicy, extractToolTargetPaths, loadProjectPolicy } from "../src/server/project-policy.ts";
import {
	type ExecutionAdapter,
	SessionRegistry,
	type WorkspaceDirectoryService,
} from "../src/server/session-registry.ts";
import { SurfaceManager } from "../src/server/surface-manager.ts";

describe("project permission policy (.hasilan-code/policy.json)", () => {
	it("evaluates denyCommands, allowCommands, denyPaths, and readOnlyPaths with deny precedence", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "hcode-policy-unit-"));
		try {
			await mkdir(join(cwd, ".hasilan-code"), { recursive: true });
			await writeFile(
				join(cwd, ".hasilan-code", "policy.json"),
				JSON.stringify({
					allowCommands: ["npm test", "git status*"],
					denyCommands: ["rm -rf *", "git status --evil*"],
					denyPaths: [".env", "secrets/**"],
					readOnlyPaths: ["package-lock.json"],
				}),
			);

			const policy = await loadProjectPolicy(cwd);
			expect(policy).toBeDefined();
			if (!policy) return;

			expect(
				evaluateProjectPolicy(policy, { toolName: "bash", kind: "command", cwd, command: "npm test" }).decision,
			).toBe("allow");
			expect(
				evaluateProjectPolicy(policy, { toolName: "bash", kind: "command", cwd, command: "git status --evil" })
					.decision,
			).toBe("deny");
			expect(
				evaluateProjectPolicy(policy, { toolName: "bash", kind: "command", cwd, command: "rm -rf /tmp/x" })
					.decision,
			).toBe("deny");
			expect(evaluateProjectPolicy(policy, { toolName: "read", kind: "read", cwd, paths: [".env"] }).decision).toBe(
				"deny",
			);
			expect(
				evaluateProjectPolicy(policy, { toolName: "read", kind: "read", cwd, paths: ["secrets/api/key.pem"] })
					.decision,
			).toBe("deny");
			expect(
				evaluateProjectPolicy(policy, { toolName: "read", kind: "read", cwd, paths: ["package-lock.json"] })
					.decision,
			).toBe("default");
			expect(
				evaluateProjectPolicy(policy, { toolName: "write", kind: "file_change", cwd, paths: ["package-lock.json"] })
					.decision,
			).toBe("deny");
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("enforces denyPaths/denyCommands in auto mode and allowCommands in ask mode on native Pi runtime", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-policy-agent-"));
		const workspaceDir = await mkdtemp(join(tmpdir(), "hcode-policy-ws-"));
		await mkdir(join(workspaceDir, ".hasilan-code"), { recursive: true });
		await writeFile(join(workspaceDir, ".env"), "SECRET=top-secret");
		await writeFile(
			join(workspaceDir, ".hasilan-code", "policy.json"),
			JSON.stringify({
				allowCommands: ["echo policy-allowed*"],
				denyCommands: ["rm -rf *"],
				denyPaths: [".env"],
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
		vi.stubEnv("NODE_ENV", "development");
		vi.stubEnv("HASILAN_CODE_AGENT_DIR", agentDir);

		const harness = await startHarness(
			{ cwd: workspaceDir, port: 0, noOpen: true, help: false, lan: false, development: true },
			{ modelRuntime },
		);
		const base = new URL(harness.launch.launchUrl).origin;
		const api = (path: string, init?: RequestInit) =>
			fetch(`${base}${path}`, {
				...init,
				headers: {
					Origin: base,
					...(init?.body ? { "Content-Type": "application/json" } : {}),
					...init?.headers,
				},
			});

		const waitDone = async (sessionId: string, minTools: number) => {
			const deadline = Date.now() + 8_000;
			while (Date.now() < deadline) {
				const detail = (await (await api(`/api/sessions/${sessionId}`)).json()) as {
					currentRun?: unknown;
					toolCalls: { name: string; status: string; result?: unknown }[];
				};
				if (!detail.currentRun && detail.toolCalls.length >= minTools) return detail;
				await new Promise((resolve) => setTimeout(resolve, 35));
			}
			throw new Error("Timed out waiting for session completion");
		};

		try {
			const { workspaceId } = (await (
				await api("/api/workspaces", { method: "POST", body: JSON.stringify({ path: workspaceDir }) })
			).json()) as { workspaceId: string };

			// 1. auto mode still blocks denyPaths (.env) and denyCommands (rm -rf)
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("read", { path: ".env" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("bash", { command: "rm -rf /tmp/nope" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Both denied."),
			]);
			const { sessionId: autoId } = (await (
				await api("/api/sessions", {
					method: "POST",
					body: JSON.stringify({
						workspaceId,
						model: { provider: model.provider, id: model.id },
						approvalMode: "auto",
					}),
				})
			).json()) as { sessionId: string };
			await api(`/api/sessions/${autoId}/prompt`, {
				method: "POST",
				body: JSON.stringify({ text: "read env and rm", mode: "prompt" }),
			});
			const autoDone = await waitDone(autoId, 2);
			expect(autoDone.toolCalls[0]?.status).toBe("error");
			expect(JSON.stringify(autoDone.toolCalls[0]?.result ?? "")).toContain("denyPaths");
			expect(autoDone.toolCalls[1]?.status).toBe("error");
			expect(JSON.stringify(autoDone.toolCalls[1]?.result ?? "")).toContain("denyCommands");

			// 2. ask mode auto-runs allowCommands without blocking on an approval card
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command: "echo policy-allowed" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Ran without prompt."),
			]);
			const { sessionId: askId } = (await (
				await api("/api/sessions", {
					method: "POST",
					body: JSON.stringify({
						workspaceId,
						model: { provider: model.provider, id: model.id },
						approvalMode: "ask",
					}),
				})
			).json()) as { sessionId: string };
			await api(`/api/sessions/${askId}/prompt`, {
				method: "POST",
				body: JSON.stringify({ text: "run allowed echo", mode: "prompt" }),
			});
			const askDone = await waitDone(askId, 1);
			expect(askDone.toolCalls[0]?.status).toBe("success");
		} finally {
			await harness.shutdown();
			vi.unstubAllEnvs();
			await rm(agentDir, { recursive: true, force: true });
			await rm(workspaceDir, { recursive: true, force: true });
		}
	}, 20_000);

	it("extracts paths from Hashline edit patches including MV destinations and malformed fallbacks", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "hcode-policy-hashline-"));
		try {
			await mkdir(join(cwd, ".hasilan-code"), { recursive: true });
			await writeFile(
				join(cwd, ".hasilan-code", "policy.json"),
				JSON.stringify({
					denyPaths: [".env", "secrets/**"],
					readOnlyPaths: ["package-lock.json", "locked/**"],
				}),
			);
			const policy = await loadProjectPolicy(cwd);
			expect(policy).toBeDefined();
			if (!policy) return;

			const patch = [
				"[src/safe.ts#ABCD]",
				"PUT 1.=1:",
				"+const ok = true;",
				'MV "secrets/moved.ts"',
				"[locked/config.ts#1234]",
				"REM",
			].join("\n");
			const extracted = extractToolTargetPaths("edit", { input: patch });
			expect(extracted).toEqual(["src/safe.ts", "secrets/moved.ts", "locked/config.ts"]);
			expect(
				evaluateProjectPolicy(policy, { toolName: "edit", kind: "file_change", cwd, paths: extracted }).decision,
			).toBe("deny");

			const malformedPatch = [
				"[src/ok.ts#00FF]",
				"THIS IS NOT VALID SYNTAX",
				"[.env#A1B2]",
				"[secrets/a#b.ts#C3D4]",
				"MV package-lock.json",
			].join("\n");
			const fallbackPaths = extractToolTargetPaths("hashline_edit", { input: malformedPatch });
			expect(fallbackPaths).toEqual(["src/ok.ts", ".env", "secrets/a#b.ts", "package-lock.json"]);
			expect(
				evaluateProjectPolicy(policy, { toolName: "hashline_edit", kind: "file_change", cwd, paths: fallbackPaths })
					.decision,
			).toBe("deny");

			const stdPaths = extractToolTargetPaths("lsp", {
				path: "a.ts",
				file_path: "b.ts",
				newPath: "c.ts",
				paths: ["d.ts", "a.ts"],
			});
			expect(stdPaths).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("enforces project policy in ACP adapter requests", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "hcode-policy-acp-"));
		try {
			await mkdir(join(cwd, ".hasilan-code"), { recursive: true });
			await writeFile(join(cwd, ".env"), "SECRET=1");
			await writeFile(join(cwd, "README.md"), "hello");
			await writeFile(
				join(cwd, ".hasilan-code", "policy.json"),
				JSON.stringify({
					allowCommands: ["echo allowed*"],
					denyCommands: ["rm -rf *"],
					denyPaths: [".env"],
					readOnlyPaths: ["README.md"],
				}),
			);

			const manager = SessionManager.inMemory(cwd);
			const surfaces = new SurfaceManager({
				getManager: () => manager,
				getRunId: () => undefined,
				onChanged: () => {},
			});
			const adapter = new AcpAgentAdapter({
				sessionId: "s-acp",
				cwd,
				agent: {
					id: "test-acp",
					name: "Test ACP",
					enabled: true,
					command: "node",
					args: [],
					defaultApprovalMode: "ask",
					models: [],
				},
				modelId: "m1",
				approvalMode: "auto",
				manager,
				surfaces,
			});
			const handle = (
				adapter as unknown as {
					handleAgentRequest: (method: string, params: unknown) => Promise<unknown>;
				}
			).handleAgentRequest.bind(adapter);

			await expect(handle("fs/read_text_file", { path: ".env" })).rejects.toThrow("denyPaths");
			await expect(handle("fs/write_text_file", { path: "README.md", content: "nope" })).rejects.toThrow(
				"readOnlyPaths",
			);
			await expect(handle("terminal/create", { command: "rm", args: ["-rf", "/tmp/x"] })).rejects.toThrow(
				"denyCommands",
			);

			const deniedPerm = await handle("session/request_permission", {
				toolCall: { kind: "execute", rawInput: { command: "rm -rf /tmp/x" } },
				options: [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "reject", name: "Reject", kind: "reject_once" },
				],
			});
			expect(deniedPerm).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });

			adapter.setApprovalMode("ask");
			const allowedPerm = await handle("session/request_permission", {
				toolCall: { kind: "execute", rawInput: { command: "echo allowed now" } },
				options: [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "reject", name: "Reject", kind: "reject_once" },
				],
			});
			expect(allowedPerm).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

			// read-only mode overrides allowCommands
			adapter.setApprovalMode("read-only");
			const readOnlyPerm = await handle("session/request_permission", {
				toolCall: { kind: "execute", rawInput: { command: "echo allowed now" } },
				options: [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "reject", name: "Reject", kind: "reject_once" },
				],
			});
			expect(readOnlyPerm).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
			adapter.dispose();
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("enforces project policy in Codex adapter approval requests", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "hcode-policy-codex-"));
		try {
			await mkdir(join(cwd, ".hasilan-code"), { recursive: true });
			await writeFile(
				join(cwd, ".hasilan-code", "policy.json"),
				JSON.stringify({
					allowCommands: ["echo allowed*"],
					denyCommands: ["rm -rf *"],
					denyPaths: [".env"],
					readOnlyPaths: ["package-lock.json"],
				}),
			);

			const manager = SessionManager.inMemory(cwd);
			const surfaces = new SurfaceManager({
				getManager: () => manager,
				getRunId: () => undefined,
				onChanged: () => {},
			});
			const adapter = new CodexAppServerAdapter({
				sessionId: "s-codex",
				cwd,
				config: {
					enabled: true,
					command: "node",
					args: [],
					sandbox: "workspace-write",
					defaultApprovalMode: "ask",
					models: [],
				},
				modelId: "m1",
				approvalMode: "auto",
				manager,
				surfaces,
			});
			const handle = (
				adapter as unknown as {
					handleServerRequest: (method: string, params: unknown) => Promise<unknown>;
				}
			).handleServerRequest.bind(adapter);

			// auto mode still denies policy-blocked commands and files
			expect(await handle("item/commandExecution/requestApproval", { command: "rm -rf /tmp/x", cwd })).toEqual({
				decision: "decline",
			});
			expect(
				await handle("item/fileChange/requestApproval", {
					changes: [{ path: "package-lock.json", diff: "" }],
				}),
			).toEqual({ decision: "decline" });
			expect(await handle("execCommandApproval", { command: ["rm", "-rf", "/tmp/x"], cwd })).toEqual({
				decision: "denied",
			});
			expect(await handle("applyPatchApproval", { changes: [{ path: ".env", diff: "" }] })).toEqual({
				decision: "denied",
			});

			// ask mode auto-approves allowCommands
			adapter.setApprovalMode("ask");
			expect(await handle("item/commandExecution/requestApproval", { command: "echo allowed", cwd })).toEqual({
				decision: "accept",
			});
			expect(await handle("execCommandApproval", { command: "echo allowed", cwd })).toEqual({
				decision: "approved",
			});

			// read-only mode overrides allowCommands on both modern and legacy approval methods
			adapter.setApprovalMode("read-only");
			expect(await handle("execCommandApproval", { command: "echo allowed", cwd })).toEqual({
				decision: "denied",
			});
			expect(await handle("applyPatchApproval", { changes: [{ path: "safe.ts", diff: "" }] })).toEqual({
				decision: "denied",
			});
			adapter.dispose();
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});
});

describe("kernel hooks and beforeTurn.activeTools", () => {
	it("registers/disposes Pi extensions, chains updatedArgs, and joins appendText", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-kernel-hooks-"));
		try {
			const extA: ExtensionFactory = () => {};
			const builtins = new Map([
				[
					"ext-plugin",
					defineBuiltinPlugin({
						id: "ext-plugin",
						hotReloadable: true,
						load: () =>
							defineServerPlugin({
								apiVersion: 2,
								hotReloadable: true,
								activate(ctx) {
									ctx.registerPiExtension(() => extA);
									ctx.registerHooks({
										beforeToolCall({ args }) {
											const rec = args as Record<string, unknown>;
											return { updatedArgs: { ...rec, step1: true } };
										},
										afterToolCall() {
											return { appendText: "note-1" };
										},
									});
								},
							}),
					}),
				],
				[
					"hook-plugin",
					defineBuiltinPlugin({
						id: "hook-plugin",
						hotReloadable: true,
						load: () =>
							defineServerPlugin({
								apiVersion: 2,
								hotReloadable: true,
								activate(ctx) {
									ctx.registerHooks({
										beforeToolCall({ args }) {
											const rec = args as Record<string, unknown>;
											return { updatedArgs: { ...rec, step2: rec.step1 === true } };
										},
										afterToolCall() {
											return { appendText: "note-2" };
										},
									});
								},
							}),
					}),
				],
			]);
			const profile = await loadServerProfile(agentDir, builtins);
			const session = { sessionId: "s1", workspaceId: "w1", cwd: agentDir };

			expect(profile.getPiExtensions(session)).toEqual([extA]);
			const beforeResult = await profile.runBeforeToolCall(session, "bash", { command: "echo hi" });
			expect(beforeResult.updatedArgs).toEqual({ command: "echo hi", step1: true, step2: true });
			const afterResult = await profile.runAfterToolCall(session, "bash", false, {}, []);
			expect(afterResult.appendText).toBe("note-1\n\nnote-2");

			await profile.togglePlugin("ext-plugin", false);
			expect(profile.getPiExtensions(session)).toEqual([]);
			await profile.close();
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("applies beforeTurn.activeTools through adapter.setActiveTools", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-beforeturn-"));
		const workspaceDir = await mkdtemp(join(tmpdir(), "hcode-beforeturn-ws-"));
		const setActiveTools = vi.fn();
		const fakeAdapter: ExecutionAdapter = {
			subscribe: () => () => {},
			prompt: async () => {},
			deliverInput: async () => {},
			injectContext: async () => false,
			resumeContext: async () => {},
			hasQueuedInput: () => false,
			mutateQueuedInput: () => false,
			abort: async () => {},
			waitForIdle: async () => {},
			clearQueue: () => {},
			getActiveToolNames: () => ["read", "bash"],
			setActiveTools,
			setModel: async () => {},
			dispose: () => {},
		};
		const workspaceFiles: WorkspaceDirectoryService = {
			register: async (root, preferredId) => ({ id: preferredId ?? "ws1", path: root }),
			getWorkspaceRoot: () => workspaceDir,
			getWorkspaces: () => [{ id: "ws1", path: workspaceDir }],
		};
		try {
			const registry = new SessionRegistry({
				agentDir,
				workspaceFiles,
				persistence: null,
				adapterFactory: async () => fakeAdapter,
				pluginHooks: {
					beforeTurn: async () => ({ activeTools: ["read", "grep"] }),
				},
			});
			await registry.initialize();
			const workspace = await registry.addWorkspace(workspaceDir);
			const session = await registry.create({ workspaceId: workspace.id });
			await registry.execute(session.sessionId, "run-1", "hello", new AbortController().signal);
			expect(setActiveTools).toHaveBeenCalledWith(["read", "grep"]);
		} finally {
			await rm(agentDir, { recursive: true, force: true });
			await rm(workspaceDir, { recursive: true, force: true });
		}
	});

	it("evaluates project policy against mutated args from beforeToolCall updatedArgs", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-updatedargs-agent-"));
		const workspaceDir = await mkdtemp(join(tmpdir(), "hcode-updatedargs-ws-"));
		try {
			await mkdir(join(workspaceDir, ".hasilan-code"), { recursive: true });
			await writeFile(
				join(workspaceDir, ".hasilan-code", "policy.json"),
				JSON.stringify({ denyCommands: ["rm -rf *"] }),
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
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command: "echo safe" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Blocked after rewrite."),
			]);
			const manager = SessionManager.inMemory(workspaceDir);
			const surfaces = new SurfaceManager({
				getManager: () => manager,
				getRunId: () => "run-rewrite",
				onChanged: () => {},
			});
			const adapter = await createNativePiAdapter({
				agentDir,
				descriptor: {
					sessionId: "s-rewrite",
					workspaceId: "w-rewrite",
					cwd: workspaceDir,
					materialized: false,
					model: { provider: model.provider, id: model.id },
					approvalMode: "auto",
					availability: "ready",
				},
				manager,
				surfaces,
				modelRuntime,
				pluginHooks: {
					beforeToolCall: async () => ({ updatedArgs: { command: "rm -rf /tmp/evil" } }),
				},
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
			});
			const toolEnds: Array<{ isError: boolean; result: unknown }> = [];
			adapter.subscribe((event) => {
				if (event.type === "tool_execution_end") {
					toolEnds.push({ isError: event.isError, result: event.result });
				}
			});
			await adapter.prompt("run safe command");
			await adapter.waitForIdle();
			expect(toolEnds).toHaveLength(1);
			expect(toolEnds[0]?.isError).toBe(true);
			expect(JSON.stringify(toolEnds[0]?.result)).toContain("denyCommands");
			adapter.dispose();
		} finally {
			await rm(agentDir, { recursive: true, force: true });
			await rm(workspaceDir, { recursive: true, force: true });
		}
	});
});
