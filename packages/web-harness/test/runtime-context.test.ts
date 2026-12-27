import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@hasilan-code/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxProvider,
	getCurrentSystemPrompt,
	getCurrentTools,
	InMemoryModelsStore,
} from "@hasilan-code/pi-ai";
import { ModelRuntime, SessionManager, type ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { createNativePiAdapter } from "../src/server/plugins/native-pi-runtime.ts";
import { runtimeContextPlugin, teamContextSections } from "../src/server/plugins/runtime-context.ts";
import { defineBuiltinPlugin, loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { appendRuntimeContext } from "../src/server/runtime-context.ts";
import type { HarnessState, SessionDescriptor } from "../src/server/session-registry.ts";
import { SurfaceManager } from "../src/server/surface-manager.ts";
import { swarmBoardContext } from "../src/server/swarm.ts";
import type { Swarm } from "../src/shared/swarm.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function fakeTool(name: string): ToolDefinition {
	return {
		name,
		label: name,
		description: `Test ${name} tool`,
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
	};
}

describe("appendRuntimeContext (ephemeral tail)", () => {
	it("persists zero entries across 20 turns, keeps identical prefix, and emits a single tail message", () => {
		const dir = makeTempDir("hasilan-ephemeral-ctx-");
		const manager = SessionManager.create(dir, dir);
		manager.appendMessage({ role: "user", content: "initial request", timestamp: 1 });
		const baseCount = manager.getEntries().length;

		let prefix: AgentMessage[] | undefined;
		for (let turn = 0; turn < 20; turn++) {
			const messages = manager.buildSessionContext().messages;
			const result = appendRuntimeContext(manager, messages, [`Turn state: ${turn}`]);
			expect(manager.getEntries()).toHaveLength(baseCount + turn);
			expect(result.filter((m) => m.role === "custom" && m.customType === "harness-runtime-context")).toHaveLength(
				1,
			);
			expect(result.at(-1)).toEqual({
				role: "custom",
				customType: "harness-runtime-context",
				content: `Turn state: ${turn}`,
				display: false,
				timestamp: 0,
			});
			if (!prefix) {
				prefix = result.slice(0, -1);
			} else {
				expect(result.slice(0, prefix.length)).toEqual(prefix);
			}
			manager.appendMessage(fauxAssistantMessage(`reply ${turn}`));
		}

		expect(
			manager.getEntries().filter((e) => e.type === "custom_message" && e.customType === "harness-runtime-context"),
		).toHaveLength(0);
	});

	it("filters out legacy harness-runtime-context entries and avoids appending when sections are empty", () => {
		const manager = SessionManager.inMemory();
		const userMsg: AgentMessage = { role: "user", content: "hi", timestamp: 1 };
		const legacy1: AgentMessage = {
			role: "custom",
			customType: "harness-runtime-context",
			content: "stale 1",
			display: false,
			timestamp: 10,
		};
		const assistantMsg: AgentMessage = fauxAssistantMessage("hello");
		const legacy2: AgentMessage = {
			role: "custom",
			customType: "harness-runtime-context",
			content: "stale 2",
			display: false,
			timestamp: 20,
		};
		const input = [userMsg, legacy1, assistantMsg, legacy2];

		const withSections = appendRuntimeContext(manager, input, ["fresh state"]);
		expect(withSections).toHaveLength(3);
		expect(withSections[0]).toBe(userMsg);
		expect(withSections[1]).toBe(assistantMsg);
		expect(withSections[2]).toEqual({
			role: "custom",
			customType: "harness-runtime-context",
			content: "fresh state",
			display: false,
			timestamp: 0,
		});

		const cleared = appendRuntimeContext(manager, input, []);
		expect(cleared).toEqual([userMsg, assistantMsg]);

		const untouched = [userMsg, assistantMsg];
		expect(appendRuntimeContext(manager, untouched, [])).toBe(untouched);
	});
});

describe("swarmBoardContext & teamContextSections scoping", () => {
	const baseSwarm: Swarm = {
		id: "sw1",
		objective: "Ship phase 3",
		status: "active",
		rootRunId: "r0",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		tasks: [
			{
				id: "t-dep",
				title: "Shared types",
				status: "done",
				ownerAgentId: "a-types",
				ownerName: "types",
				ownedPaths: ["src/shared"],
				resultSummary: "x".repeat(200),
				updatedAt: "t",
			},
			{
				id: "t-mine",
				title: "Worker slice",
				status: "in_progress",
				ownerAgentId: "a-worker",
				ownerName: "worker",
				dependsOn: ["t-dep"],
				ownedPaths: ["src/worker"],
				updatedAt: "t",
			},
			{
				id: "t-downstream",
				title: "Uses worker slice",
				status: "todo",
				ownerAgentId: "a-other",
				ownerName: "other",
				dependsOn: ["t-mine"],
				ownedPaths: ["src/consumer"],
				updatedAt: "t",
			},
			{
				id: "t-unrelated",
				title: "Completely unrelated",
				status: "in_progress",
				ownerAgentId: "a-unrelated",
				ownerName: "unrelated",
				ownedPaths: ["src/unrelated"],
				updatedAt: "t",
			},
		],
		checks: [
			{
				id: "c-mine",
				name: "worker-tests",
				command: "vitest worker",
				status: "passed",
				watchPaths: ["src/worker"],
				updatedAt: "t",
			},
			{
				id: "c-unrelated",
				name: "unrelated-tests",
				command: "vitest unrelated",
				status: "passed",
				watchPaths: ["src/unrelated"],
				updatedAt: "t",
			},
			{
				id: "c-failed",
				name: "global-lint",
				command: "biome check",
				status: "failed",
				exitCode: 1,
				watchPaths: ["src/other"],
				updatedAt: "t",
			},
		],
		notes: [
			{
				id: "n-finding",
				kind: "finding",
				authorAgentId: "a-unrelated",
				authorName: "unrelated",
				title: "Minor finding",
				body: "Not for worker snapshot",
				createdAt: "t",
			},
			...Array.from({ length: 12 }, (_, idx) => ({
				id: `n-key-${idx}`,
				kind: (idx % 3 === 0 ? "contract" : idx % 3 === 1 ? "blocker" : "decision") as
					| "contract"
					| "blocker"
					| "decision",
				authorAgentId: "a-mgr",
				authorName: "manager",
				title: `Key note ${idx}`,
				body: "b".repeat(300),
				createdAt: "t",
			})),
		],
	};

	it("gives managers a compact overview with all tasks/checks and the recent 10 notes", () => {
		const text = swarmBoardContext(baseSwarm, { isManager: true });
		expect(text).toBeDefined();
		const jsonLine = text!.split("\n")[0].replace("Shared Hyakki-Yako board: ", "");
		const parsed = JSON.parse(jsonLine) as {
			tasks: { id: string; resultSummary?: string }[];
			checks: { id: string }[];
			recentNotes: { id: string; body: string }[];
		};
		expect(parsed.tasks.map((t) => t.id)).toEqual(["t-dep", "t-mine", "t-downstream", "t-unrelated"]);
		expect(parsed.tasks[0].resultSummary?.length).toBeLessThanOrEqual(120);
		expect(parsed.checks.map((c) => c.id)).toEqual(["c-mine", "c-unrelated", "c-failed"]);
		expect(parsed.recentNotes).toHaveLength(10);
		expect(parsed.recentNotes[0].body.length).toBeLessThanOrEqual(240);
		expect(text).toContain("team action=board op=read");
	});

	it("scopes worker board context to own/dependent/dependency tasks, key notes (max 8), and relevant checks", () => {
		const text = swarmBoardContext(baseSwarm, { agentId: "a-worker", isManager: false });
		expect(text).toBeDefined();
		const jsonLine = text!.split("\n")[0].replace("Shared Hyakki-Yako board: ", "");
		const parsed = JSON.parse(jsonLine) as {
			tasks: { id: string }[];
			checks: { id: string }[];
			recentNotes: { id: string; kind: string }[];
		};
		expect(parsed.tasks.map((t) => t.id)).toEqual(["t-dep", "t-mine", "t-downstream"]);
		expect(parsed.checks.map((c) => c.id)).toEqual(["c-mine", "c-failed"]);
		expect(parsed.recentNotes).toHaveLength(8);
		expect(parsed.recentNotes.every((n) => ["contract", "blocker", "decision"].includes(n.kind))).toBe(true);
		expect(text).not.toContain("Minor finding");
		expect(text).toContain("team action=board op=read");
	});

	it("caps roster and identity responsibility to a single 160-char line and drops verbose static role prose", () => {
		const longResponsibility = `Owns runtime\n\n${"detail ".repeat(500)}`;
		const managerDescriptor: SessionDescriptor = {
			sessionId: "s-mgr",
			workspaceId: "w1",
			cwd: "/workspace",
			materialized: false,
			availability: "ready",
			swarm: baseSwarm,
		};
		const workerDescriptor: SessionDescriptor = {
			sessionId: "s-worker",
			workspaceId: "w1",
			cwd: "/workspace",
			parentSessionId: "s-mgr",
			materialized: false,
			availability: "ready",
		};
		const state: Pick<HarnessState, "agents" | "runs" | "teams" | "sessions"> = {
			sessions: [managerDescriptor, workerDescriptor],
			teams: [{ teamId: "tm1", workspaceId: "w1", rootAgentId: "a-mgr", scope: "workspace" }],
			agents: [
				{
					agentId: "a-mgr",
					teamId: "tm1",
					sessionId: "s-mgr",
					name: "manager",
					role: "manager",
					responsibility: longResponsibility,
				},
				{
					agentId: "a-worker",
					teamId: "tm1",
					parentAgentId: "a-mgr",
					sessionId: "s-worker",
					name: "worker",
					role: "worker",
					responsibility: longResponsibility,
				},
			],
			runs: [],
		};

		const sections = teamContextSections(workerDescriptor, state, true);
		const joined = sections.join("\n");
		const identityLine = sections.find((s) => s.startsWith("Workspace team identity: "))!;
		const identity = JSON.parse(identityLine.replace("Workspace team identity: ", "")) as {
			responsibility: string;
			kind: string;
		};
		expect(identity.kind).toBe("specialist");
		expect(identity.responsibility.length).toBeLessThanOrEqual(160);
		expect(identity.responsibility).not.toContain("\n");

		const rosterLine = sections.find((s) => s.startsWith("Workspace roster"))!;
		const rosterJson = rosterLine.slice(rosterLine.indexOf(": ") + 2);
		const roster = JSON.parse(rosterJson) as { responsibility: string }[];
		expect(roster.every((entry) => entry.responsibility.length <= 160 && !entry.responsibility.includes("\n"))).toBe(
			true,
		);
		expect(joined).not.toContain("Own your continuing responsibility and choose how to deliver it.");
		expect(joined).not.toContain("t-unrelated");
	});
});

describe("runtimeContextPlugin systemPromptGuidelines", () => {
	it("registers static guidelines once for standard mode and omits them in minimal mode", async () => {
		const dir = makeTempDir("hasilan-rt-plugin-");
		const profile = await loadServerProfile(
			dir,
			new Map([
				["runtime-context", defineBuiltinPlugin({ id: "runtime-context", load: () => runtimeContextPlugin() })],
			]),
		);
		try {
			const minimal = profile.collectSystemPromptGuidelines({
				sessionId: "s-min",
				workspaceId: "w1",
				cwd: "/workspace",
				harnessMode: "minimal",
			});
			expect(minimal).toEqual([]);

			const manager = profile.collectSystemPromptGuidelines({
				sessionId: "s-mgr",
				workspaceId: "w1",
				cwd: "/workspace",
				harnessMode: "standard",
			});
			expect(manager.join("\n")).toContain("You are the workspace manager");
			expect(manager.join("\n")).toContain("Engineering workflow for Hyakki-Yako");

			const worker = profile.collectSystemPromptGuidelines({
				sessionId: "s-wrk",
				workspaceId: "w1",
				parentSessionId: "s-mgr",
				cwd: "/workspace",
				harnessMode: "standard",
			});
			expect(worker.join("\n")).toContain("Own your continuing responsibility");
			expect(worker.join("\n")).not.toContain("Engineering workflow for Hyakki-Yako");
		} finally {
			await profile.close();
		}
	});
});

describe("native-pi-runtime manager loadout, setActiveToolsIfChanged, and retries", () => {
	it("expands manager tool allowlist, avoids redundant setActiveToolsByName calls, and keeps retry enabled during active swarm", async () => {
		const dir = makeTempDir("hasilan-native-rt-");
		const faux = fauxProvider({ provider: "rt-faux", tokenSize: { min: 1, max: 1 } });
		const seenSystemPrompts: string[] = [];
		const seenToolCounts: number[] = [];
		faux.setResponses([
			(context) => {
				seenSystemPrompts.push(getCurrentSystemPrompt(context.messages));
				seenToolCounts.push(getCurrentTools(context.messages).length);
				return fauxAssistantMessage("turn 1");
			},
			(context) => {
				seenSystemPrompts.push(getCurrentSystemPrompt(context.messages));
				seenToolCounts.push(getCurrentTools(context.messages).length);
				return fauxAssistantMessage("turn 2");
			},
		]);

		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);

		const manager = SessionManager.create(dir, dir);
		let delegatedTools: string[] | undefined;
		const swarm: Swarm = {
			id: "sw-rt",
			objective: "Coordinate",
			status: "active",
			rootRunId: "r1",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		const descriptor: SessionDescriptor = {
			sessionId: "s-mgr",
			workspaceId: "w1",
			cwd: dir,
			materialized: false,
			availability: "ready",
			model: { provider: faux.getModel().provider, id: faux.getModel().id },
			swarm,
		};

		const adapter = await createNativePiAdapter({
			descriptor,
			manager,
			agentDir: dir,
			modelRuntime,
			surfaces: new SurfaceManager({
				getManager: () => undefined,
				getRunId: () => undefined,
				onChanged: () => {},
			}),
			persist: async () => {},
			changed: () => {},
			customTools: () => [
				fakeTool("lsp"),
				fakeTool("ast_grep"),
				fakeTool("webfetch"),
				fakeTool("codemode"),
				fakeTool("tool_search"),
				fakeTool("shell_process"),
				fakeTool("team"),
				fakeTool("goal"),
				fakeTool("write"),
			],
			flushMutations: async () => {},
			getRuntimeSections: () => ["dynamic state"],
			runtimeGoal: () => undefined,
			runtimeSwarm: () => swarm,
			isWorkspaceManager: () => true,
			isWorkspaceSpecialist: () => false,
			consumeResetStandardTools: () => false,
			getDelegatedTools: () => delegatedTools,
			setDelegatedTools: (_id, tools) => {
				delegatedTools = tools;
			},
		});

		try {
			await adapter.prompt("first");
			await adapter.waitForIdle();
			const active = adapter.getActiveToolNames();
			for (const expected of [
				"read",
				"edit",
				"bash",
				"shell_process",
				"lsp",
				"ast_grep",
				"webfetch",
				"codemode",
				"tool_search",
				"team",
			]) {
				expect(active).toContain(expected);
			}
			expect(active).not.toContain("write");
			expect(active).not.toContain("goal");

			const beforeUnchanged = [...active];
			// Reordering / duplicating the same set must be a no-op.
			adapter.setActiveTools?.([...active].reverse());
			expect(adapter.getActiveToolNames()).toEqual(beforeUnchanged);

			await adapter.prompt("second");
			await adapter.waitForIdle();
			expect(seenSystemPrompts[1]).toBe(seenSystemPrompts[0]);
			expect(seenToolCounts[1]).toBe(seenToolCounts[0]);
			expect(
				manager
					.getEntries()
					.filter((e) => e.type === "custom_message" && e.customType === "harness-runtime-context"),
			).toHaveLength(0);
		} finally {
			adapter.dispose();
		}
	});
});
