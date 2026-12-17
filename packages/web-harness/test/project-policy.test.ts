import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@hasilan-code/pi-ai";
import { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { startHarness } from "../src/server/main.ts";
import { evaluateProjectPolicy, loadProjectPolicy } from "../src/server/project-policy.ts";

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
});
