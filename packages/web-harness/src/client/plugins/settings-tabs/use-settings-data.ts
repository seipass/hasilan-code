import { useEffect, useState } from "react";
import type { AgentModels } from "../../../shared/agent-categories.ts";
import { isExternalRuntime } from "../../../shared/external-agents.ts";
import { normalizeMinimalTools } from "../../../shared/harness-mode.ts";
import {
	BROWSER_TOOLS_ID,
	COMPUTER_TOOLS_ID,
	JEV_COMPUTER_ID,
	NATIVE_PI_RUNTIME_ID,
	TEAM_TOOLS_ID,
	TEXT_TRANSFORM_ID,
	WEB_SEARCH_ID,
	WORKSPACE_ROUTER_ID,
} from "../../../shared/plugin-profile.ts";
import { api, errorMessage } from "../../api.ts";
import type { ModelCatalog, Settings } from "../../types.ts";

export function useSettingsData({
	hasPlugin,
	loadAttempt,
	onError,
}: {
	hasPlugin: (pluginId: string) => boolean;
	loadAttempt: number;
	onError: (message: string | undefined) => void;
}) {
	const [settings, setSettings] = useState<Settings>();
	const [savedSettings, setSavedSettings] = useState<Settings>();
	const [catalog, setCatalog] = useState<ModelCatalog>();
	const [selectedProviderId, setSelectedProviderId] = useState("");

	const webSearchEnabled = hasPlugin(WEB_SEARCH_ID);
	const textTransformEnabled = hasPlugin(TEXT_TRANSFORM_ID);
	const workspaceRouterEnabled = hasPlugin(WORKSPACE_ROUTER_ID);
	const jevComputerEnabled = hasPlugin(JEV_COMPUTER_ID);
	const teamToolsEnabled = hasPlugin(TEAM_TOOLS_ID);
	const nativePiEnabled = hasPlugin(NATIVE_PI_RUNTIME_ID);
	const environmentEnabled = hasPlugin(BROWSER_TOOLS_ID) || hasPlugin(COMPUTER_TOOLS_ID);

	useEffect(() => {
		void loadAttempt;
		const controller = new AbortController();
		onError(undefined);
		const optionalGet = <T>(enabled: boolean, url: string) =>
			enabled ? api<T>(url, { signal: controller.signal }).catch(() => undefined) : Promise.resolve(undefined);
		Promise.all([
			api<ModelCatalog>("/api/models", { signal: controller.signal }),
			optionalGet<Partial<Settings["search"]>>(webSearchEnabled, `/api/plugin-config/${WEB_SEARCH_ID}`),
			optionalGet<Partial<Settings["translation"]>>(textTransformEnabled, `/api/plugin-config/${TEXT_TRANSFORM_ID}`),
			optionalGet<Settings["jev"]>(workspaceRouterEnabled, `/api/plugin-config/${WORKSPACE_ROUTER_ID}`),
			optionalGet<{ textModel?: Settings["translation"]["model"] }>(
				jevComputerEnabled,
				`/api/plugin-config/${JEV_COMPUTER_ID}`,
			),
			optionalGet<{ maxConcurrentAgents?: number; maxDepth?: number; agentModels?: AgentModels }>(
				teamToolsEnabled,
				`/api/plugin-config/${TEAM_TOOLS_ID}`,
			),
			optionalGet<{ tools?: string[] }>(nativePiEnabled, `/api/plugin-config/${NATIVE_PI_RUNTIME_ID}`),
			optionalGet<{ browser?: Settings["browser"]; computer?: Settings["computer"] }>(
				environmentEnabled,
				"/api/environment-status",
			),
		])
			.then(([models, searchCfg, translationCfg, jevCfg, jevComputerCfg, teamCfg, minimalCfg, envStatus]) => {
				if (controller.signal.aborted) return;
				const value: Settings = {
					...(teamCfg?.agentModels ? { agentModels: teamCfg.agentModels } : {}),
					translation: {
						language: translationCfg?.language || "日本語",
						...(translationCfg?.model ? { model: translationCfg.model } : {}),
					},
					jev: jevCfg ?? { configured: false },
					...(jevComputerCfg?.textModel ? { jevComputer: { textModel: jevComputerCfg.textModel } } : {}),
					search: {
						defaultProvider: searchCfg?.defaultProvider ?? "brave",
						rustxngUrl: searchCfg?.rustxngUrl ?? "http://127.0.0.1:8888",
						configured: searchCfg?.configured ?? {
							brave: false,
							tavily: false,
							exa: false,
							firecrawl: false,
							rustxng: true,
						},
					},
					teams: {
						maxConcurrentAgents: teamCfg?.maxConcurrentAgents ?? 4,
						maxDepth: teamCfg?.maxDepth ?? 3,
					},
					minimalMode: { tools: normalizeMinimalTools(minimalCfg?.tools) },
					...(envStatus?.browser ? { browser: envStatus.browser } : {}),
					...(envStatus?.computer ? { computer: envStatus.computer } : {}),
				};
				setSettings(value);
				setSavedSettings(value);
				setCatalog(models);
				const nativeProviders = models.providers.filter((provider) => !isExternalRuntime(provider.runtime));
				setSelectedProviderId(
					nativeProviders.find((provider) => provider.configured)?.id ?? nativeProviders[0]?.id ?? "",
				);
			})
			.catch((reason: unknown) => {
				if (!controller.signal.aborted) onError(`設定を読み込めませんでした。詳細: ${errorMessage(reason)}`);
			});
		return () => controller.abort();
	}, [
		loadAttempt,
		webSearchEnabled,
		textTransformEnabled,
		workspaceRouterEnabled,
		jevComputerEnabled,
		teamToolsEnabled,
		nativePiEnabled,
		environmentEnabled,
		onError,
	]);

	return {
		settings,
		savedSettings,
		setSettings,
		setSavedSettings,
		catalog,
		setCatalog,
		selectedProviderId,
		setSelectedProviderId,
	};
}
