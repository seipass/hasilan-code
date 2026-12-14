import { randomUUID } from "node:crypto";
import { ATTACHMENT_LIMITS } from "../../shared/attachments.ts";
import { sessionSplitSchema } from "../../shared/contracts.ts";
import { WORKSPACE_ROUTER_ID } from "../../shared/plugin-profile.ts";
import type { SplitProposalSurface } from "../../shared/surfaces.ts";
import type { JevSelection } from "../../shared/workspace-routing.ts";
import { readJson, sendJson } from "../http-host.ts";
import { HarnessError, type SessionDescriptor, type SessionRegistry } from "../session-registry.ts";
import {
	addSplitNoticeSurface,
	classifyMidTurnSplit,
	createSplitProposalSurface,
	deriveSplitMetadata,
	resolveSplitProposalSurface,
} from "../session-splitter.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const SESSION_SPLIT_META = {
	label: "ワークツリー分割",
	description: "作業途中の別件を独立したワークツリー会話へ自動提案・分割します。",
	category: "sessions",
} as const;

export function createSplitSessionForRegistry(
	registry: SessionRegistry,
	parentSessionId: string,
	options: { title: string; branchName: string },
): Promise<SessionDescriptor> {
	return registry.mutate(async () => {
		if (!registry.isAccepting) throw new HarnessError("Host is shutting down", 503);
		const parent = registry.descriptor(parentSessionId);
		const workspaceRoot = registry.getWorkspaceRoot(parent.workspaceId);
		const descriptor: SessionDescriptor = {
			sessionId: randomUUID(),
			workspaceId: parent.workspaceId,
			cwd: workspaceRoot,
			materialized: false,
			availability: "ready",
			splitFromSessionId: parentSessionId,
			title: options.title.trim().slice(0, 200) || undefined,
			model: parent.model ? { ...parent.model } : undefined,
			thinkingLevel: parent.thinkingLevel,
			...(parent.approvalMode ? { approvalMode: parent.approvalMode } : {}),
			...(parent.externalMode ? { externalMode: parent.externalMode } : {}),
			...(parent.serviceTier !== undefined ? { serviceTier: parent.serviceTier } : {}),
			...(parent.harnessMode ? { harnessMode: parent.harnessMode } : {}),
		};
		await registry.createWorktreeForDescriptor(descriptor, workspaceRoot, options.branchName);
		const forkedThreadId = await registry.forkExternalThreadIfSupported(parentSessionId, descriptor.cwd);
		if (forkedThreadId) descriptor.externalThreadId = forkedThreadId;
		registry.createAndAttachSessionWithinMutation(descriptor);
		await registry.persist();
		registry.changed(descriptor.sessionId);
		return structuredClone(descriptor);
	});
}

export function sessionSplitPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: SESSION_SPLIT_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.provideService(CORE_SERVICES.splitClassifier, {
				async checkSteerSplit(sessionId, incomingText) {
					const registry = ctx.requireService(CORE_SERVICES.registry);
					const descriptor = registry.descriptor(sessionId);
					const snapshot = registry.projection(sessionId);
					if (descriptor.parentSessionId || !snapshot.currentRun) return undefined;
					const modelRuntime = ctx.getService(CORE_SERVICES.modelRuntime);
					const configStore = ctx.getService(CORE_SERVICES.configStore);
					const decision = await classifyMidTurnSplit({
						currentTask: snapshot.title ?? snapshot.currentRun.task,
						incomingText,
						runtime: modelRuntime,
						getClassifier: () => configStore?.getSync<{ model?: JevSelection }>(WORKSPACE_ROUTER_ID)?.model,
					});
					if (!decision.shouldSplit) return undefined;
					const proposal = createSplitProposalSurface(registry.surfaces, sessionId, {
						promptText: incomingText,
						suggestedTitle: decision.suggestedTitle,
						branchName: decision.branchName,
						explanation: decision.explanation,
					});
					return { surfaceId: proposal.surfaceId, decision };
				},
			});

			ctx.onServiceAvailable(CORE_SERVICES.surfaces, (surfaces) =>
				surfaces.registerHandler<SplitProposalSurface>("split_proposal", {
					async handleAction({ sessionId, surface, action, store }) {
						if (action.type !== "accept_split" && action.type !== "keep_here") {
							throw new HarnessError("この操作には対応していません。", 400);
						}
						if (surface.status !== "pending") {
							throw new HarnessError("この分割提案はすでに処理されています。", 409);
						}
						const registry = ctx.requireService(CORE_SERVICES.registry);
						const teams = ctx.requireService(CORE_SERVICES.teams);
						if (action.type === "accept_split") {
							const child = await createSplitSessionForRegistry(registry, sessionId, {
								title: surface.suggestedTitle,
								branchName: surface.branchName,
							});
							await teams.ensureRoot(child.sessionId);
							await teams.prompt(child.sessionId, { text: surface.promptText, mode: "prompt" });
							return resolveSplitProposalSurface(store, sessionId, surface.surfaceId, "split", child.sessionId);
						}
						const resolved = resolveSplitProposalSurface(store, sessionId, surface.surfaceId, "kept");
						const current = registry.projection(sessionId).currentRun;
						await teams.prompt(sessionId, { text: surface.promptText, mode: current ? "steer" : "prompt" });
						return resolved;
					},
				}),
			);

			ctx.registerHooks({
				onExecutionEvent({ sessionId, event }) {
					if (event.type !== "agent_settled") return;
					const registry = ctx.getService(CORE_SERVICES.registry);
					if (!registry) return;
					const child = registry.state.sessions.find((entry) => entry.sessionId === sessionId);
					if (!child?.splitFromSessionId) return;
					if (!registry.state.sessions.some((entry) => entry.sessionId === child.splitFromSessionId)) return;
					const snapshot = registry.projection(sessionId);
					const failed = snapshot.latestRun?.status === "failed";
					addSplitNoticeSurface(registry.surfaces, child.splitFromSessionId, {
						childSessionId: sessionId,
						childTitle: snapshot.title ?? "分割セッション",
						branchName: child.worktree?.branch,
						changedFiles: registry.changedFileCount(sessionId),
						status: failed ? "failed" : "completed",
					});
				},
			});

			ctx.registerApi(async (request, response, _url, parts) => {
				if (parts[1] !== "sessions" || !parts[2] || parts[3] !== "split" || parts.length !== 4) return false;
				if (request.method !== "POST") return false;
				const registry = ctx.requireService(CORE_SERVICES.registry);
				const teams = ctx.requireService(CORE_SERVICES.teams);
				const input = await readJson(request, sessionSplitSchema, ATTACHMENT_LIMITS.requestBytes);
				const meta = deriveSplitMetadata(input.text);
				const child = await createSplitSessionForRegistry(registry, parts[2], {
					title: input.title ?? meta.suggestedTitle,
					branchName: input.branchName ?? meta.branchName,
				});
				await teams.ensureRoot(child.sessionId);
				await teams.prompt(child.sessionId, { text: input.text, mode: "prompt" });
				sendJson(response, 201, { session: registry.page(child.sessionId) });
				return true;
			});
		},
	});
}
