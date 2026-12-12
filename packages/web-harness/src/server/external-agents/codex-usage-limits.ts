export interface CodexRateLimitWindowInput {
	readonly usedPercent: number;
	readonly resetsAt?: number | null;
	readonly windowDurationMins?: number | null;
}

export interface CodexRateLimitSnapshotInput {
	readonly limitId?: string | null;
	readonly planType?: string | null;
	readonly rateLimitReachedType?: string | null;
	readonly primary?: CodexRateLimitWindowInput | null;
	readonly secondary?: CodexRateLimitWindowInput | null;
	readonly individualLimit?: {
		readonly remainingPercent: number;
		readonly resetsAt: number;
	} | null;
}

export type NormalizedUsageWindowKind = "session" | "weekly" | "monthly";

export interface NormalizedCodexUsageWindow {
	readonly id: "primary" | "secondary" | "individual";
	readonly kind: NormalizedUsageWindowKind;
	readonly label: string;
	readonly usedPercent: number;
	readonly windowDurationMins?: number;
	readonly resetsAt?: string;
}

export interface NormalizedCodexUsageLimits {
	readonly planType?: string;
	readonly rateLimitReachedType?: string;
	readonly updatedAt: string;
	readonly windows: readonly NormalizedCodexUsageWindow[];
}

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;

function clampPercent(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function isoFromEpochSeconds(value: number | null | undefined): string | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	const ms = value > 1e12 ? value : value * 1000;
	const date = new Date(ms);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function kindForDuration(mins: number): NormalizedUsageWindowKind {
	if (mins >= MONTH_MINS) return "monthly";
	if (mins >= WEEK_MINS) return "weekly";
	return "session";
}

function labelForKind(kind: NormalizedUsageWindowKind): string {
	return kind === "session" ? "Session" : kind === "weekly" ? "Weekly" : "Monthly";
}

/**
 * Normalizes a Codex rate-limit snapshot into standardized session / weekly / monthly windows.
 * Filters out model-specific limit rows when `limitId` is present and not `"codex"`.
 */
export function normalizeCodexUsageLimits(
	snapshot: CodexRateLimitSnapshotInput,
): NormalizedCodexUsageLimits | undefined {
	if (snapshot.limitId && snapshot.limitId !== "codex") return undefined;
	const isMonthlyPlan = snapshot.planType === "free" || snapshot.planType === "go";
	const positions = [
		["primary", snapshot.primary, isMonthlyPlan ? MONTH_MINS : SESSION_MINS],
		["secondary", snapshot.secondary, WEEK_MINS],
	] as const;

	const windows: NormalizedCodexUsageWindow[] = [];
	for (const [id, win, fallbackMins] of positions) {
		if (!win || typeof win.usedPercent !== "number" || !Number.isFinite(win.usedPercent)) continue;
		const windowDurationMins =
			typeof win.windowDurationMins === "number" && win.windowDurationMins > 0
				? win.windowDurationMins
				: fallbackMins;
		const kind = kindForDuration(windowDurationMins);
		const resetsAt = isoFromEpochSeconds(win.resetsAt);
		windows.push({
			id,
			kind,
			label: labelForKind(kind),
			usedPercent: clampPercent(win.usedPercent),
			windowDurationMins,
			...(resetsAt ? { resetsAt } : {}),
		});
	}

	const individual = snapshot.individualLimit;
	if (individual && typeof individual.remainingPercent === "number" && Number.isFinite(individual.remainingPercent)) {
		const resetsAt = isoFromEpochSeconds(individual.resetsAt);
		windows.push({
			id: "individual",
			kind: "monthly",
			label: "Monthly credit limit",
			usedPercent: clampPercent(100 - individual.remainingPercent),
			...(resetsAt ? { resetsAt } : {}),
		});
	}

	return {
		...(snapshot.planType ? { planType: snapshot.planType } : {}),
		...(snapshot.rateLimitReachedType ? { rateLimitReachedType: snapshot.rateLimitReachedType } : {}),
		updatedAt: new Date().toISOString(),
		windows,
	};
}
