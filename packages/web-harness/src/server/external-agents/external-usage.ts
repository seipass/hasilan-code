import type { AccountUsageMetric } from "@hasilan-code/pi-ai";
import type { ProviderAccountUsageView } from "../../shared/account-usage.ts";
import { acpProviderId, CODEX_APP_SERVER_PROVIDER } from "../../shared/external-agents.ts";
import { isAntigravityAgent } from "./antigravity-acp.ts";
import { probeAntigravityUsageLimits } from "./antigravity-usage-limits.ts";
import type { ExternalAgentsService } from "./store.ts";

function parseResetMs(iso?: string): number | undefined {
	if (!iso) return undefined;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Collects quota/rate-limit views from enabled external agents (Codex App Server & Antigravity ACP)
 * in the same `ProviderAccountUsageView` shape used by `/api/account-usage`, `AccountUsagePanel`,
 * and `ChatStatusBar`.
 */
export async function readExternalAccountUsage(
	externalAgents: ExternalAgentsService,
	cwd: string,
	signal?: AbortSignal,
): Promise<ProviderAccountUsageView[]> {
	const config = externalAgents.getConfig();
	const tasks: Promise<ProviderAccountUsageView | undefined>[] = [];

	if (config.codex.enabled) {
		tasks.push(
			(async (): Promise<ProviderAccountUsageView | undefined> => {
				if (signal?.aborted) return undefined;
				const limits = await externalAgents.probeCodexUsageLimits(cwd, 6_000).catch(() => undefined);
				if (!limits || limits.windows.length === 0) return undefined;
				const metrics: AccountUsageMetric[] = limits.windows.map((win) => {
					const resetsAt = parseResetMs(win.resetsAt);
					return {
						id: win.id,
						label: win.label,
						usedPercent: win.usedPercent,
						...(resetsAt !== undefined ? { resetsAt } : {}),
					};
				});
				return {
					provider: CODEX_APP_SERVER_PROVIDER,
					name: "Codex App Server",
					status: "ok",
					checkedAt: Date.parse(limits.updatedAt) || Date.now(),
					usage: {
						...(limits.planType ? { plan: limits.planType } : {}),
						...(config.codex.accountEmail ? { account: config.codex.accountEmail } : {}),
						metrics,
						...(limits.rateLimitReachedType
							? { notices: [`レート制限に到達しました (${limits.rateLimitReachedType})`] }
							: {}),
					},
				};
			})(),
		);
	}

	const antigravity = config.acp.find((agent) => agent.enabled && isAntigravityAgent(agent.id, agent.name));
	if (antigravity) {
		tasks.push(
			(async (): Promise<ProviderAccountUsageView | undefined> => {
				if (signal?.aborted) return undefined;
				const result = await probeAntigravityUsageLimits({
					command: antigravity.command || "agy",
					cwd,
					env: antigravity.env,
					version: antigravity.version,
					timeoutMs: 8_000,
				}).catch(() => undefined);
				if (!result) return undefined;
				const checkedAt = Date.parse(result.checkedAt) || Date.now();
				const provider = acpProviderId(antigravity.id);
				if (!result.available) {
					return {
						provider,
						name: antigravity.name,
						status: result.reason === "unsupported" ? "unsupported" : "error",
						checkedAt,
						error: result.message,
					};
				}
				const metrics: AccountUsageMetric[] = result.windows.map((win) => {
					const resetsAt = parseResetMs(win.resetsAt);
					return {
						id: win.id,
						label: win.label,
						usedPercent: win.usedPercent,
						...(resetsAt !== undefined ? { resetsAt } : {}),
					};
				});
				return {
					provider,
					name: antigravity.name,
					status: "ok",
					checkedAt,
					usage: {
						...(result.accountEmail ? { account: result.accountEmail } : {}),
						metrics,
					},
				};
			})(),
		);
	}

	const settled = await Promise.all(tasks);
	return settled.filter((entry): entry is ProviderAccountUsageView => entry !== undefined);
}
