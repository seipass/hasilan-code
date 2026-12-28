import { isExternalProvider } from "../../shared/external-agents.ts";
import type { HarnessState, SessionDescriptor } from "../session-registry.ts";
import {
	HELPER_ROLE_GUIDANCE,
	MANAGER_ROLE_GUIDANCE,
	MANAGER_WORK_GUIDANCE,
	SPECIALIST_ROLE_GUIDANCE,
	SWARM_WORKFLOW_GUIDANCE,
	swarmBoardContext,
	swarmContext,
} from "../swarm.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { suppressesDefaultPromptGuidelines } from "./harness-mode.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const RUNTIME_CONTEXT_META = {
	label: "実行時コンテキスト",
	description: "プラグインが提供する実行時コンテキストの合成を有効にします。",
	category: "core",
} as const;

const MAX_RESPONSIBILITY_CHARS = 160;

function compactResponsibility(raw: string): string {
	const singleLine = raw.replace(/\s+/g, " ").trim();
	return singleLine.length > MAX_RESPONSIBILITY_CHARS
		? `${singleLine.slice(0, MAX_RESPONSIBILITY_CHARS - 1)}…`
		: singleLine;
}

export function teamContextSections(
	descriptor: SessionDescriptor,
	state?: Pick<HarnessState, "agents" | "runs" | "teams" | "sessions">,
	swarmEnabled = true,
): string[] {
	const sections: string[] = [];
	if (descriptor.harnessMode === "minimal") return sections;
	const member = state?.agents.find((agent) => agent.sessionId === descriptor.sessionId);
	const team = state?.teams.find((entry) => entry.teamId === member?.teamId && entry.scope === "workspace");
	if (!member || !team || !state) return sections;

	const manager = state.agents.find((agent) => agent.agentId === team.rootAgentId)!;
	const objective = swarmEnabled
		? state.sessions.find((session) => session.sessionId === manager.sessionId)?.swarm
		: undefined;
	const isManager = member === manager;
	const specialist = member.parentAgentId === manager.agentId;
	const boardSummary = objective ? swarmBoardContext(objective, { agentId: member.agentId, isManager }) : undefined;
	sections.push(
		`Workspace team identity: ${JSON.stringify({
			teamId: team.teamId,
			agentId: member.agentId,
			name: member.name,
			kind: isManager ? "manager" : specialist ? "specialist" : "helper",
			responsibility: compactResponsibility(member.responsibility ?? member.role),
			managerAgentId: manager.agentId,
		})}`,
		...(objective
			? [
					`Shared objective: ${JSON.stringify({
						id: objective.id,
						objective: objective.objective,
						status: objective.status,
						...(objective.reason ? { reason: objective.reason } : {}),
					})}`,
					...(boardSummary ? [boardSummary] : []),
				]
			: []),
		`Workspace roster (contact existing agentId directly): ${JSON.stringify(
			state.agents
				.filter(
					(agent) =>
						agent.teamId === team.teamId &&
						(agent.agentId === manager.agentId || agent.parentAgentId === manager.agentId),
				)
				.map((agent) => {
					const run = state.runs.findLast((entry) => entry.agentId === agent.agentId);
					return {
						agentId: agent.agentId,
						name: agent.name,
						responsibility: compactResponsibility(agent.responsibility ?? agent.role),
						state: !run || run.status === "completed" ? "awaiting_assignment" : run.status,
						...(run ? { runId: run.runId } : {}),
					};
				}),
		)}`,
	);
	return sections;
}

export function goalContextSections(descriptor: SessionDescriptor): string[] {
	if (!descriptor.goal) return [];
	const { id, objective, status, reason } = descriptor.goal;
	const external = isExternalProvider(descriptor.model?.provider);
	return [
		[
			`Goal mode: ${JSON.stringify({ id, objective, status, ...(reason ? { reason } : {}) })}`,
			"Only while active, continue pursuing the objective after ordinary responses.",
			...(external
				? [
						"Never treat ordinary prose as completion. Only after the objective is genuinely achieved and verified with concrete evidence, end your reply with a standalone final line: [GOAL_COMPLETE] <concrete reason>",
						"If progress is blocked on user input, credentials, or an external decision, end your reply with a standalone final line: [GOAL_BLOCKED] <concrete reason>",
					]
				: ["Never treat assistant prose as completion. Use goal complete or block with a concrete reason."]),
			"User instructions and subagent completion context take precedence over autonomous continuation.",
			"Only the user may resume a paused or blocked goal.",
		].join("\n"),
	];
}

export function swarmContextSections(
	descriptor: SessionDescriptor,
	state?: Pick<HarnessState, "agents" | "runs" | "teams" | "sessions">,
): string[] {
	if (!descriptor.swarm) return [];
	const sections: string[] = [swarmContext(descriptor.swarm)];
	const member = state?.agents.find((agent) => agent.sessionId === descriptor.sessionId);
	const team = state?.teams.find((entry) => entry.teamId === member?.teamId && entry.scope === "workspace");
	if (!team && member && state) {
		sections.push(
			`Current direct reports: ${JSON.stringify(
				state.agents
					.filter((agent) => agent.parentAgentId === member.agentId)
					.map((agent) => ({ agentId: agent.agentId, name: agent.name, role: compactResponsibility(agent.role) })),
			)}`,
		);
	}
	return sections;
}

export function standardRuntimeSections(
	descriptor: SessionDescriptor,
	state?: Pick<HarnessState, "agents" | "runs" | "teams" | "sessions">,
	modes = { goal: true, swarm: true },
): string[] {
	return [
		...teamContextSections(descriptor, state, modes.swarm),
		...(modes.goal ? goalContextSections(descriptor) : []),
		...(modes.swarm ? swarmContextSections(descriptor, state) : []),
	];
}

export function runtimeContextPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: RUNTIME_CONTEXT_META,
		hotReloadable: true,
		activate(ctx) {
			// Place static team/Hyakki-Yako role and workflow guidelines once in the cached system
			// prompt instead of repeating them inside every per-turn dynamic runtime context snapshot.
			ctx.registerHooks({
				systemPromptGuidelines: ({ session }) => {
					if (session.harnessMode === "minimal") return [];
					const customMode = session.harnessMode
						? ctx.getService(CORE_SERVICES.harnessModes)?.get(session.harnessMode)
						: undefined;
					if (suppressesDefaultPromptGuidelines(customMode?.runtime?.promptPolicy)) return [];
					const registry = ctx.getService(CORE_SERVICES.registry);
					const member = registry?.state.agents.find((agent) => agent.sessionId === session.sessionId);
					const team = registry?.state.teams.find(
						(entry) => entry.teamId === member?.teamId && entry.scope === "workspace",
					);
					if (team && member) {
						if (member.agentId === team.rootAgentId) {
							return [
								MANAGER_ROLE_GUIDANCE,
								MANAGER_WORK_GUIDANCE,
								...(registry?.swarmEnabled ? [SWARM_WORKFLOW_GUIDANCE] : []),
							];
						}
						const isSpecialist = member.parentAgentId === team.rootAgentId;
						return [isSpecialist ? SPECIALIST_ROLE_GUIDANCE : HELPER_ROLE_GUIDANCE];
					}
					if (!session.parentSessionId) {
						return [
							MANAGER_ROLE_GUIDANCE,
							MANAGER_WORK_GUIDANCE,
							...(registry?.swarmEnabled !== false ? [SWARM_WORKFLOW_GUIDANCE] : []),
						];
					}
					return [SPECIALIST_ROLE_GUIDANCE];
				},
			});
		},
	});
}
