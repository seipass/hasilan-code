import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import { normalizeMinimalTools } from "../../shared/harness-mode.ts";
import { asRecord } from "../../shared/object-utils.ts";
import { NATIVE_PI_RUNTIME_ID } from "../../shared/plugin-profile.ts";
import type {
	ActionPlanFileChange,
	ActionPlanStep,
	ActionPlanSurface,
	ActionPlanTestCase,
	ActionPlanTestSummary,
	ActionPlanToolTrace,
} from "../../shared/surfaces.ts";
import { HarnessError } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const ACTION_PLAN_META = {
	label: "実行プランカード",
	description: "複数ステップの変更を事前に編集・承認し、進捗やテスト結果を記録します。",
	category: "tools",
} as const;

interface PlanDecision {
	approved: boolean;
	steps: { id: string; title: string }[];
	reason?: string;
}

function toolTraceTarget(name: string, args: unknown): { label: string; target?: string } {
	const input = asRecord(args);
	if (name === "read") {
		const path = typeof input?.path === "string" ? basename(input.path) : undefined;
		return { label: "Reading", target: path };
	}
	if (name === "edit") {
		const patch = typeof input?.input === "string" ? input.input : "";
		const first = /^\[([^\r\n#]+)#[A-F0-9]{4}\]$/m.exec(patch)?.[1];
		const path = first ? basename(first) : typeof input?.path === "string" ? basename(input.path) : undefined;
		return { label: "Editing", target: path };
	}
	if (name === "write") {
		const path = typeof input?.path === "string" ? basename(input.path) : undefined;
		return { label: "Writing", target: path };
	}
	if (name === "grep" || name === "glob" || name === "find" || name === "web_search") {
		const query =
			typeof input?.pattern === "string"
				? input.pattern
				: typeof input?.query === "string"
					? input.query
					: typeof input?.path === "string"
						? basename(input.path)
						: undefined;
		return { label: "Searching", target: query?.slice(0, 60) };
	}
	if (name === "bash" || name === "shell_process") {
		const cmd = typeof input?.command === "string" ? input.command.trim().split(/\r?\n/, 1)[0] : undefined;
		return { label: "Running", target: cmd?.slice(0, 72) };
	}
	return { label: name };
}

function settledToolLabel(name: string): string {
	switch (name) {
		case "read":
			return "Read";
		case "edit":
			return "Edited";
		case "write":
			return "Created";
		case "grep":
		case "glob":
		case "find":
		case "web_search":
			return "Searched";
		case "bash":
		case "shell_process":
			return "Ran";
		default:
			return name;
	}
}

export function extractStepFileChanges(toolName: string, args: unknown, result: unknown): ActionPlanFileChange[] {
	const input = asRecord(args);
	const res = asRecord(result);
	const details = (res ? asRecord(res.details) : undefined) ?? res;
	const changes: ActionPlanFileChange[] = [];

	const addPatch = (path: string, patch: string, isNew?: boolean) => {
		const added = (patch.match(/^\+(?!\+\+)/gm) ?? []).length;
		const removed = (patch.match(/^-(?!--)/gm) ?? []).length;
		changes.push({ path, added, removed, isNew, patch: patch.slice(0, 16_000) });
	};

	if (toolName === "edit" && typeof details?.diff === "string") {
		const chunks = details.diff.split(/(?=^--- .+\r?\n\+\+\+ .+\r?\n@@ )/m);
		for (const chunk of chunks) {
			const oldPath = /^--- (.+)\r?$/m.exec(chunk)?.[1];
			const newPath = /^\+\+\+ (.+)\r?$/m.exec(chunk)?.[1];
			if (!oldPath || !newPath) continue;
			const targetPath = newPath === "/dev/null" ? oldPath : newPath;
			addPatch(targetPath.replace(/^[ab]\//, ""), chunk.trimEnd(), oldPath === "/dev/null");
		}
	} else if (toolName === "write" && typeof details?.path === "string" && typeof input?.content === "string") {
		const lines = input.content ? input.content.replace(/\n$/, "").split("\n") : [];
		const patch = [
			"--- /dev/null",
			`+++ ${details.path}`,
			`@@ -0,0 +1,${lines.length} @@`,
			...lines.map((line) => `+${line}`),
		].join("\n");
		addPatch(details.path, patch, true);
	}
	return changes;
}

function flattenResultText(result: unknown): string {
	const res = asRecord(result);
	const structured = res ? asRecord(res.structuredContent) : undefined;
	if (typeof structured?.output === "string") return structured.output;
	const content = res && "content" in res ? res.content : result;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				const rec = asRecord(part);
				return rec?.type === "text" && typeof rec.text === "string" ? rec.text : "";
			})
			.join("\n");
	}
	return "";
}

export function parseTestSummary(command: string | undefined, output: string): ActionPlanTestSummary | undefined {
	const looksLikeTest =
		(command && /\b(vitest|jest|playwright|pytest|mocha|ava|tap|test)\b/i.test(command)) ||
		/\bTests\s+\d+\s+passed/i.test(output) ||
		/\b\d+\s+passed\b.*\b\d+\s+failed\b/i.test(output);
	if (!looksLikeTest) return undefined;

	let passed = 0;
	let failed = 0;
	let matched = false;

	const vitestLine = /Tests[:\s]+([^\r\n]+)/i.exec(output)?.[1];
	if (vitestLine) {
		const p = /(\d+)\s+passed/i.exec(vitestLine);
		const f = /(\d+)\s+failed/i.exec(vitestLine);
		if (p) {
			passed = Number(p[1]);
			matched = true;
		}
		if (f) {
			failed = Number(f[1]);
			matched = true;
		}
	}

	if (!matched) {
		const p = /\b(\d+)\s+passed\b/i.exec(output);
		const f = /\b(\d+)\s+failed\b/i.exec(output);
		if (p || f) {
			passed = p ? Number(p[1]) : 0;
			failed = f ? Number(f[1]) : 0;
			matched = true;
		}
	}

	if (!matched) {
		const p = /#\s*pass\s+(\d+)/i.exec(output);
		const f = /#\s*fail\s+(\d+)/i.exec(output);
		if (p || f) {
			passed = p ? Number(p[1]) : 0;
			failed = f ? Number(f[1]) : 0;
			matched = true;
		}
	}

	if (!matched || passed + failed === 0) return undefined;

	const cases: ActionPlanTestCase[] = [];
	for (const line of output.split(/\r?\n/)) {
		if (cases.length >= 24) break;
		const passLine = /^\s*[✓✔]\s+(.+?)(?:\s+\((\d+)\s*ms\))?\s*$/.exec(line);
		if (passLine) {
			cases.push({
				name: passLine[1].trim(),
				status: "passed",
				...(passLine[2] ? { durationMs: Number(passLine[2]) } : {}),
			});
			continue;
		}
		const failLine = /^\s*[×✕✗]\s+(.+?)(?:\s+\((\d+)\s*ms\))?\s*$/.exec(line);
		if (failLine) {
			cases.push({
				name: failLine[1].trim(),
				status: "failed",
				...(failLine[2] ? { durationMs: Number(failLine[2]) } : {}),
			});
		}
	}

	return {
		passed,
		failed,
		total: passed + failed,
		...(cases.length > 0 ? { cases } : {}),
	};
}

const actionPlanParameters = Type.Union([
	Type.Object({
		action: Type.Literal("propose"),
		title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
		estimatedFiles: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
		steps: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 1, maxItems: 30 }),
	}),
	Type.Object({
		action: Type.Literal("start_step"),
		surfaceId: Type.Optional(Type.String({ minLength: 1 })),
		stepId: Type.String({ minLength: 1 }),
	}),
	Type.Object({
		action: Type.Literal("complete_step"),
		surfaceId: Type.Optional(Type.String({ minLength: 1 })),
		stepId: Type.String({ minLength: 1 }),
		note: Type.Optional(Type.String({ maxLength: 400 })),
	}),
]);

function activePlan(store: SurfaceManager, sessionId: string, surfaceId?: string): ActionPlanSurface | undefined {
	if (surfaceId) {
		const exact = store.get(sessionId, surfaceId);
		return exact?.kind === "action_plan" ? exact : undefined;
	}
	const plans = store.listRaw(sessionId).filter((entry): entry is ActionPlanSurface => entry.kind === "action_plan");
	return plans.findLast((plan) => plan.phase === "executing") ?? plans.at(-1);
}

export function upsertExternalPlan(
	store: SurfaceManager,
	sessionId: string,
	options: {
		surfaceId?: string;
		title?: string;
		entries: readonly { content: string; status?: string; priority?: string }[];
	},
): ActionPlanSurface {
	const currentRunId = store.getRunId(sessionId);
	const existing =
		(options.surfaceId ? store.get(sessionId, options.surfaceId) : undefined) ??
		store
			.listRaw(sessionId)
			.findLast(
				(entry): entry is ActionPlanSurface =>
					entry.kind === "action_plan" &&
					entry.surfaceId.startsWith("ext-plan-") &&
					(entry.phase === "executing" || (currentRunId !== undefined && entry.runId === currentRunId)),
			);
	const prevPlan = existing?.kind === "action_plan" ? existing : undefined;
	const now = new Date().toISOString();
	const matchedPrevIndices = new Set<number>();
	const steps: ActionPlanStep[] = options.entries.map((entry, index) => {
		const rawStatus = (entry.status ?? "pending").toLowerCase();
		const status: ActionPlanStep["status"] =
			rawStatus === "in_progress" || rawStatus === "active"
				? "active"
				: rawStatus === "completed" || rawStatus === "done"
					? "completed"
					: rawStatus === "cancelled" || rawStatus === "skipped"
						? "skipped"
						: "pending";
		let prevStep: ActionPlanStep | undefined;
		if (prevPlan) {
			const byTitleIdx = prevPlan.steps.findIndex(
				(step, i) => !matchedPrevIndices.has(i) && step.title === entry.content,
			);
			if (byTitleIdx !== -1) {
				matchedPrevIndices.add(byTitleIdx);
				prevStep = prevPlan.steps[byTitleIdx];
			} else if (!matchedPrevIndices.has(index) && prevPlan.steps[index]) {
				matchedPrevIndices.add(index);
				prevStep = prevPlan.steps[index];
			}
		}
		return {
			id: prevStep?.id ?? `step_${index + 1}`,
			title: entry.content,
			status,
			...(entry.priority ? { note: `priority: ${entry.priority}` } : {}),
			tools: prevStep?.tools ?? [],
			files: prevStep?.files ?? [],
			...(prevStep?.tests ? { tests: prevStep.tests } : {}),
		};
	});
	const allDone = steps.length > 0 && steps.every((step) => step.status === "completed" || step.status === "skipped");
	const activeStep = steps.find((step) => step.status === "active");
	const surface: ActionPlanSurface = {
		kind: "action_plan",
		surfaceId: prevPlan?.surfaceId ?? options.surfaceId ?? `ext-plan-${randomUUID()}`,
		sessionId,
		runId: prevPlan?.runId ?? currentRunId,
		phase: allDone ? "completed" : "executing",
		title: options.title ?? prevPlan?.title ?? "実行プラン",
		estimatedFiles: prevPlan?.estimatedFiles ?? 0,
		steps,
		...(activeStep ? { activeStepId: activeStep.id } : {}),
		startedAt: prevPlan?.startedAt ?? now,
		...(allDone ? { completedAt: prevPlan?.completedAt ?? now } : {}),
		updatedAt: now,
	};
	return store.upsert(sessionId, surface, true);
}

export function registerActionPlanSurfaceHandler(store: SurfaceManager): () => void {
	const toolArgs = new Map<string, { name: string; args: unknown }>();
	return store.registerHandler<ActionPlanSurface>("action_plan", {
		handleAction({ sessionId, surface, action, store: target }) {
			if (action.type !== "approve_plan" && action.type !== "cancel_plan") {
				throw new HarnessError("この操作には対応していません。", 400);
			}
			if (surface.phase !== "draft") {
				throw new HarnessError("このプランはすでに確定しています。", 409);
			}
			if (action.type === "cancel_plan") {
				surface.phase = "cancelled";
				surface.completedAt = new Date().toISOString();
				const saved = target.upsert(sessionId, surface, true);
				target.resolveDecision<PlanDecision>(sessionId, surface.surfaceId, {
					approved: false,
					steps: [],
					reason: action.reason,
				});
				return saved;
			}
			const steps: ActionPlanStep[] = action.steps.map((item, index) => ({
				id: item.id.trim() || `step_${index + 1}`,
				title: item.title.trim(),
				status: "pending",
				tools: [],
				files: [],
			}));
			surface.steps = steps;
			surface.phase = "executing";
			surface.startedAt = new Date().toISOString();
			const saved = target.upsert(sessionId, surface, true);
			target.resolveDecision<PlanDecision>(sessionId, surface.surfaceId, {
				approved: true,
				steps: steps.map((step) => ({ id: step.id, title: step.title })),
			});
			return saved;
		},
		onExecutionEvent(sessionId, event, target) {
			const plan = activePlan(target, sessionId);
			if (!plan || plan.phase !== "executing") return;

			if (event.type === "tool_execution_start") {
				if (event.toolName === "action_plan") return;
				toolArgs.set(`${sessionId}:${event.toolCallId}`, { name: event.toolName, args: event.args });
				const step =
					plan.steps.find((entry) => entry.id === plan.activeStepId) ??
					plan.steps.find((entry) => entry.status === "pending");
				if (!step) return;
				if (step.status === "pending") {
					step.status = "active";
					plan.activeStepId = step.id;
				}
				const { label, target: traceTarget } = toolTraceTarget(event.toolName, event.args);
				const trace: ActionPlanToolTrace = {
					callId: event.toolCallId,
					name: event.toolName,
					label,
					target: traceTarget,
					status: "running",
				};
				step.tools.push(trace);
				target.upsert(sessionId, plan, false);
				return;
			}

			if (event.type === "tool_execution_end") {
				if (event.toolName === "action_plan") return;
				const recorded = toolArgs.get(`${sessionId}:${event.toolCallId}`);
				toolArgs.delete(`${sessionId}:${event.toolCallId}`);
				const step =
					plan.steps.find((entry) => entry.tools.some((tool) => tool.callId === event.toolCallId)) ??
					plan.steps.find((entry) => entry.id === plan.activeStepId);
				if (!step) return;
				const trace = step.tools.find((tool) => tool.callId === event.toolCallId);
				if (trace) {
					trace.status = event.isError ? "error" : "success";
					trace.label = settledToolLabel(event.toolName);
				}
				if (!event.isError) {
					const changes = extractStepFileChanges(event.toolName, recorded?.args, event.result);
					let totalAdded = 0;
					let totalRemoved = 0;
					for (const change of changes) {
						totalAdded += change.added;
						totalRemoved += change.removed;
						const existingFile = step.files.find((entry) => entry.path === change.path);
						if (existingFile) {
							existingFile.added += change.added;
							existingFile.removed += change.removed;
							existingFile.patch = `${existingFile.patch}\n${change.patch}`.slice(0, 24_000);
						} else {
							step.files.push(change);
						}
					}
					if (trace && (totalAdded > 0 || totalRemoved > 0)) {
						trace.added = totalAdded;
						trace.removed = totalRemoved;
					}
					if (event.toolName === "bash" || event.toolName === "shell_process") {
						const argsRecord = asRecord(recorded?.args);
						const cmd = typeof argsRecord?.command === "string" ? argsRecord.command : undefined;
						const summary = parseTestSummary(cmd, flattenResultText(event.result));
						if (summary) step.tests = summary;
					}
				}
				target.upsert(sessionId, plan, false);
				return;
			}

			if (event.type === "agent_settled") {
				for (const step of plan.steps) {
					for (const trace of step.tools) {
						if (trace.status === "running") trace.status = event.aborted ? "error" : "success";
					}
					if (step.status === "active") {
						step.status = event.aborted ? "pending" : "completed";
					}
				}
				if (!event.aborted) {
					const allDone = plan.steps.every((step) => step.status === "completed" || step.status === "skipped");
					if (allDone) {
						plan.phase = "completed";
						plan.completedAt = new Date().toISOString();
						plan.activeStepId = undefined;
					}
				}
				target.upsert(sessionId, plan, true);
			}
		},
		onAbort(sessionId, surface, target) {
			if (surface.phase === "draft" && target.hasPendingDecision(sessionId, surface.surfaceId)) {
				surface.phase = "cancelled";
				surface.completedAt = new Date().toISOString();
				target.upsert(sessionId, surface, true);
			}
		},
	});
}

export function createActionPlanTool(store: SurfaceManager, sessionId: string): ToolDefinition {
	return {
		name: "action_plan",
		label: "Action Plan",
		description:
			"Propose an interactive editable action plan for user approval before editing files, then mark each approved step as started and completed while executing.",
		parameters: actionPlanParameters,
		execute: async (toolCallId, rawParams, signal) => {
			const params = rawParams as
				| { action: "propose"; title?: string; estimatedFiles?: number; steps: string[] }
				| { action: "start_step"; surfaceId?: string; stepId: string }
				| { action: "complete_step"; surfaceId?: string; stepId: string; note?: string };

			if (params.action === "propose") {
				const surfaceId = `plan-${randomUUID()}`;
				const surface: ActionPlanSurface = {
					kind: "action_plan",
					surfaceId,
					sessionId,
					runId: store.getRunId(sessionId),
					anchorCallId: toolCallId,
					phase: "draft",
					title: params.title?.trim() || undefined,
					estimatedFiles: params.estimatedFiles ?? 0,
					steps: params.steps.map((title, index) => ({
						id: `step_${index + 1}`,
						title: title.trim(),
						status: "pending",
						tools: [],
						files: [],
					})),
					updatedAt: new Date().toISOString(),
				};
				store.upsert(sessionId, surface, true);

				const decision = await store.waitForDecision<PlanDecision>(sessionId, surfaceId, {
					signal,
					onCancel: (reason) => {
						if (surface.phase === "draft") {
							surface.phase = "cancelled";
							surface.completedAt = new Date().toISOString();
							store.upsert(sessionId, surface, true);
						}
						return { approved: false, steps: [], reason: reason ?? "Aborted" };
					},
				});

				if (!decision.approved) {
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									status: "cancelled",
									surfaceId,
									reason: decision.reason ?? "User cancelled the plan",
								}),
							},
						],
						details: { surfaceId, status: "cancelled" },
					};
				}

				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								status: "approved",
								surfaceId,
								steps: decision.steps,
								instruction:
									"Execute the approved steps strictly in order (including any steps added or edited by the user). Call action_plan start_step before each step and action_plan complete_step after each step.",
							}),
						},
					],
					details: { surfaceId, status: "approved", steps: decision.steps },
				};
			}

			const plan = activePlan(store, sessionId, params.surfaceId);
			if (!plan) {
				return {
					content: [{ type: "text", text: "No active action plan found in this session." }],
					details: { error: "not_found" },
				};
			}
			const step = plan.steps.find((entry) => entry.id === params.stepId);
			if (!step) {
				return {
					content: [{ type: "text", text: `Step ${params.stepId} not found in plan ${plan.surfaceId}.` }],
					details: { error: "step_not_found" },
				};
			}

			if (params.action === "start_step") {
				for (const candidate of plan.steps) {
					if (candidate.status === "active" && candidate.id !== step.id) {
						candidate.status = "completed";
					}
				}
				step.status = "active";
				plan.activeStepId = step.id;
				store.upsert(sessionId, plan, true);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({ status: "started", surfaceId: plan.surfaceId, stepId: step.id }),
						},
					],
					details: { surfaceId: plan.surfaceId, stepId: step.id, status: "active" },
				};
			}

			step.status = "completed";
			if (params.note?.trim()) step.note = params.note.trim();
			if (plan.activeStepId === step.id) plan.activeStepId = undefined;
			if (plan.steps.every((entry) => entry.status === "completed" || entry.status === "skipped")) {
				plan.phase = "completed";
				plan.completedAt = new Date().toISOString();
			}
			store.upsert(sessionId, plan, true);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							status: "completed",
							surfaceId: plan.surfaceId,
							stepId: step.id,
							planCompleted: plan.phase === "completed",
						}),
					},
				],
				details: { surfaceId: plan.surfaceId, stepId: step.id, planCompleted: plan.phase === "completed" },
			};
		},
	};
}

export function actionPlanPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: ACTION_PLAN_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.onServiceAvailable(CORE_SERVICES.surfaces, (surfaces) => registerActionPlanSurfaceHandler(surfaces));
			ctx.registerTools((session) => {
				if (session.parentSessionId) return [];
				const surfaces = ctx.getService(CORE_SERVICES.surfaces);
				if (!surfaces) return [];
				return [createActionPlanTool(surfaces, session.sessionId)];
			});
			ctx.registerHooks({
				systemPromptGuidelines: ({ session }) => {
					if (session.parentSessionId) return [];
					const registry = ctx.getService(CORE_SERVICES.registry);
					const descriptor = registry?.state.sessions.find((entry) => entry.sessionId === session.sessionId);
					if (descriptor?.harnessMode === "minimal") {
						const configStore = ctx.getService(CORE_SERVICES.configStore);
						const minimalTools = normalizeMinimalTools(
							descriptor.tools ?? configStore?.getSync<{ tools?: string[] }>(NATIVE_PI_RUNTIME_ID)?.tools,
						);
						if (!minimalTools.includes("action_plan")) return [];
					}
					return [
						"When the user asks for an interactive plan (e.g. via /plan) or requests planning before implementation of a multi-step change, explore the relevant files first and then call the action_plan tool with action 'propose' so the user can edit, reorder, and approve the steps before editing files. After approval, call action_plan start_step and complete_step around each approved step.",
					];
				},
			});
		},
	});
}
