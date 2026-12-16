import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@hasilan-code/pi-ai";
import { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { startHarness } from "../src/server/main.ts";
import type { SessionSurface } from "../src/shared/surfaces.ts";

async function waitUntil<T>(fn: () => Promise<T | undefined>, label: string, timeoutMs = 6_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await fn();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

it("enforces unified read-only, ask, and auto-edits permission modes on native Pi runtime", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "hcode-perm-agent-"));
	const workspaceDir = await mkdtemp(join(tmpdir(), "hcode-perm-ws-"));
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
	try {
		const wsRes = await api("/api/workspaces", {
			method: "POST",
			body: JSON.stringify({ path: workspaceDir }),
		});
		expect(wsRes.ok).toBe(true);
		const { workspaceId } = (await wsRes.json()) as { workspaceId: string };

		// 1. read-only mode blocks bash immediately without creating a pending approval card
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo blocked" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Denied as expected."),
		]);
		const roSessionRes = await api("/api/sessions", {
			method: "POST",
			body: JSON.stringify({
				workspaceId,
				model: { provider: model.provider, id: model.id },
				approvalMode: "read-only",
			}),
		});
		expect(roSessionRes.ok).toBe(true);
		const { sessionId: roSessionId } = (await roSessionRes.json()) as { sessionId: string };
		const roPromptRes = await api(`/api/sessions/${roSessionId}/prompt`, {
			method: "POST",
			body: JSON.stringify({ text: "run bash", mode: "prompt" }),
		});
		expect(roPromptRes.ok).toBe(true);
		const roDone = await waitUntil(async () => {
			const detail = (await (await api(`/api/sessions/${roSessionId}`)).json()) as {
				currentRun?: unknown;
				toolCalls: { name: string; status: string; result?: unknown }[];
			};
			return !detail.currentRun && detail.toolCalls.length > 0 ? detail : undefined;
		}, "read-only completion");
		expect(roDone.toolCalls[0]?.name).toBe("bash");
		expect(roDone.toolCalls[0]?.status).toBe("error");
		expect(JSON.stringify(roDone.toolCalls[0]?.result ?? "")).toContain("読み取り専用");

		// 2. ask mode raises a native external_approval surface and executes after user accepts
		const markerFile = join(workspaceDir, "approved.txt");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "approved.txt", content: "approved-ok" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Write complete."),
		]);
		const askSessionRes = await api("/api/sessions", {
			method: "POST",
			body: JSON.stringify({
				workspaceId,
				model: { provider: model.provider, id: model.id },
				approvalMode: "ask",
			}),
		});
		expect(askSessionRes.ok).toBe(true);
		const { sessionId: askSessionId } = (await askSessionRes.json()) as { sessionId: string };
		const askPromptRes = await api(`/api/sessions/${askSessionId}/prompt`, {
			method: "POST",
			body: JSON.stringify({ text: "write a file", mode: "prompt" }),
		});
		expect(askPromptRes.ok).toBe(true);
		const pendingApproval = await waitUntil(async () => {
			const detail = (await (await api(`/api/sessions/${askSessionId}`)).json()) as {
				surfaces?: SessionSurface[];
			};
			return detail.surfaces?.find(
				(s) => s.kind === "external_approval" && s.runtime === "native" && s.status === "pending",
			);
		}, "ask pending approval");
		expect(pendingApproval.kind).toBe("external_approval");
		const approveRes = await api(`/api/sessions/${askSessionId}/surfaces/${pendingApproval.surfaceId}/action`, {
			method: "POST",
			body: JSON.stringify({ type: "respond_external_approval", choiceId: "accept" }),
		});
		expect(approveRes.ok).toBe(true);
		const askDone = await waitUntil(async () => {
			const detail = (await (await api(`/api/sessions/${askSessionId}`)).json()) as {
				currentRun?: unknown;
				toolCalls: { name: string; status: string; result?: unknown }[];
			};
			return !detail.currentRun && detail.toolCalls.length > 0 ? detail : undefined;
		}, "ask completion");
		expect(askDone.toolCalls[0]?.status).toBe("success");
		expect(await readFile(markerFile, "utf8")).toBe("approved-ok");

		// 3. Switch mode to auto-edits via PATCH /approval-mode: write proceeds without prompt, bash still prompts
		const patchRes = await api(`/api/sessions/${askSessionId}/approval-mode`, {
			method: "PATCH",
			body: JSON.stringify({ approvalMode: "auto-edits" }),
		});
		expect(patchRes.ok).toBe(true);
		const autoEditFile = join(workspaceDir, "auto-edit.txt");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "auto-edit.txt", content: "auto-ok" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo need-approval" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done after decline."),
		]);
		const autoPromptRes = await api(`/api/sessions/${askSessionId}/prompt`, {
			method: "POST",
			body: JSON.stringify({ text: "edit then bash", mode: "prompt" }),
		});
		expect(autoPromptRes.ok).toBe(true);
		const bashApproval = await waitUntil(async () => {
			const detail = (await (await api(`/api/sessions/${askSessionId}`)).json()) as {
				surfaces?: SessionSurface[];
			};
			return detail.surfaces?.find(
				(s) => s.kind === "external_approval" && s.runtime === "native" && s.status === "pending",
			);
		}, "auto-edits bash approval");
		expect(await readFile(autoEditFile, "utf8")).toBe("auto-ok");
		const declineRes = await api(`/api/sessions/${askSessionId}/surfaces/${bashApproval.surfaceId}/action`, {
			method: "POST",
			body: JSON.stringify({ type: "respond_external_approval", choiceId: "decline" }),
		});
		expect(declineRes.ok).toBe(true);
		await waitUntil(async () => {
			const detail = (await (await api(`/api/sessions/${askSessionId}`)).json()) as {
				currentRun?: unknown;
			};
			return detail.currentRun ? undefined : detail;
		}, "auto-edits completion");
	} finally {
		await harness.shutdown();
		vi.unstubAllEnvs();
		await rm(agentDir, { recursive: true, force: true });
		await rm(workspaceDir, { recursive: true, force: true });
	}
}, 20_000);
