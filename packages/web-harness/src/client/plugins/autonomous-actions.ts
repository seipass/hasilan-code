import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type { MutableRefObject } from "react";
import type { Goal, GoalAction } from "../../shared/goals.ts";
import { GOAL_ID, HYAKKI_ID } from "../../shared/plugin-profile.ts";
import { command } from "../api.ts";
import type { Model, SessionDetail, TeamSnapshot } from "../types.ts";
import { usePluginProfile } from "./profile.tsx";

export function useAutonomousActions({
	workspaceId,
	sessionId,
	session,
	team,
	model,
	draftThinking,
	modelSetup,
	navRevision,
	draftSession,
	inputSession,
	onOpenSettings,
	onOpenModelMenu,
	onSessionActivated,
	onSwarmStarted,
}: {
	workspaceId?: string;
	sessionId?: string;
	session?: SessionDetail;
	team?: TeamSnapshot;
	model?: Model;
	draftThinking?: ThinkingLevel;
	modelSetup?: "authentication" | "selection";
	navRevision: MutableRefObject<number>;
	draftSession: MutableRefObject<string | undefined>;
	inputSession: (revision: number) => Promise<string>;
	onOpenSettings: () => void;
	onOpenModelMenu: () => void;
	onSessionActivated: (sessionId: string) => void;
	onSwarmStarted: (sessionId: string) => void;
}) {
	const profile = usePluginProfile();
	const goalEnabled = profile?.activeIds.includes(GOAL_ID) ?? false;
	const swarmEnabled = profile?.activeIds.includes(HYAKKI_ID) ?? false;
	const workspaceTeam = team?.teams.find((entry) => entry.scope === "workspace");

	async function goalAction(action: GoalAction): Promise<Goal | null> {
		if (!profile) throw new Error("プラグインの読み込みが完了してから操作してください。");
		if (!goalEnabled) throw new Error("Goal が無効です。");
		const revision = navRevision.current;
		const target = action.op === "create" ? await inputSession(revision) : sessionId;
		if (!target) {
			if (action.op === "get") return null;
			throw new Error("会話を選択してください。");
		}
		const result = await command<Goal | null>(`/api/sessions/${encodeURIComponent(target)}/goal`, action);
		if (action.op === "create" && navRevision.current === revision) onSessionActivated(target);
		return result;
	}

	async function pauseSwarm(targetSessionId: string): Promise<void> {
		if (!profile) throw new Error("プラグインの読み込みが完了してから操作してください。");
		if (!swarmEnabled) throw new Error("Hyakki-Yako が無効です。");
		await command(`/api/sessions/${encodeURIComponent(targetSessionId)}/swarm/pause`, {});
	}

	async function continueSwarm(targetSessionId: string): Promise<void> {
		if (!profile) throw new Error("プラグインの読み込みが完了してから操作してください。");
		if (!swarmEnabled) throw new Error("Hyakki-Yako が無効です。");
		await command(`/api/sessions/${encodeURIComponent(targetSessionId)}/swarm/continue`, {});
	}

	async function startSwarm(objective: string, revision: number): Promise<void> {
		if (!profile) throw new Error("プラグインの読み込みが完了してから操作してください。");
		if (!swarmEnabled) throw new Error("Hyakki-Yako が無効です。");
		if (!workspaceId) throw new Error("ワークスペースを選択してください。");
		const manager = team?.agents.find((agent) => agent.agentId === workspaceTeam?.rootAgentId);
		if (!manager && modelSetup) {
			if (modelSetup === "authentication") onOpenSettings();
			else onOpenModelMenu();
			throw new Error(
				modelSetup === "authentication"
					? "プロバイダーの認証を設定してください。"
					: "送信するモデルを選択してください。",
			);
		}
		const result = await command<{ sessionId: string }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/swarm`, {
			objective,
			...(!manager
				? {
						...(sessionId && !session?.parentSessionId ? { sessionId } : {}),
						model: model && { provider: model.provider, id: model.id },
						...(draftThinking ? { thinkingLevel: draftThinking } : {}),
					}
				: {}),
		});
		if (navRevision.current !== revision) return;
		draftSession.current = undefined;
		onSwarmStarted(result.sessionId);
	}

	function assertSwarmReady(): void {
		if (!profile) throw new Error("プラグインの読み込みが完了してから操作してください。");
		if (!swarmEnabled) throw new Error("Hyakki-Yako が無効です。");
	}

	return {
		goalEnabled,
		swarmEnabled,
		workspaceTeam,
		goalAction,
		startSwarm,
		pauseSwarm,
		continueSwarm,
		assertSwarmReady,
	};
}
