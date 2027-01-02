import { type Static, Type } from "typebox";

export const SUDO_AUTH_SURFACE_TYPE = "sudo_auth";

export const DEFAULT_SUDO_TIMEOUT_SECONDS = 120;
export const DEFAULT_SUDO_CACHE_TTL_SECONDS = 300;
export const MIN_SUDO_TIMEOUT_SECONDS = 10;
export const MAX_SUDO_TIMEOUT_SECONDS = 600;
export const MIN_SUDO_CACHE_TTL_SECONDS = 30;
export const MAX_SUDO_CACHE_TTL_SECONDS = 1800;

export const sudoAskpassConfigSchema = Type.Object(
	{
		timeoutSeconds: Type.Optional(
			Type.Integer({ minimum: MIN_SUDO_TIMEOUT_SECONDS, maximum: MAX_SUDO_TIMEOUT_SECONDS }),
		),
		cacheTtlSeconds: Type.Optional(
			Type.Integer({ minimum: MIN_SUDO_CACHE_TTL_SECONDS, maximum: MAX_SUDO_CACHE_TTL_SECONDS }),
		),
	},
	{ additionalProperties: false },
);

export type SudoAskpassConfigInput = Static<typeof sudoAskpassConfigSchema>;

export interface SudoAskpassConfig {
	readonly timeoutSeconds: number;
	readonly cacheTtlSeconds: number;
}

export interface SudoAuthSurfacePayload {
	readonly command: string;
	readonly cwd: string;
	readonly attempt: number;
	readonly prompt?: string;
	readonly retryMessage?: string;
	readonly cacheTtlSeconds: number;
	readonly timeoutSeconds: number;
	readonly remembered?: boolean;
	readonly cancelReason?: string;
	readonly completedAt?: string;
}

export function normalizeSudoAskpassConfig(raw: unknown): SudoAskpassConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return {
			timeoutSeconds: DEFAULT_SUDO_TIMEOUT_SECONDS,
			cacheTtlSeconds: DEFAULT_SUDO_CACHE_TTL_SECONDS,
		};
	}
	const rec = raw as Record<string, unknown>;
	const timeoutRaw =
		typeof rec.timeoutSeconds === "number" ? Math.round(rec.timeoutSeconds) : DEFAULT_SUDO_TIMEOUT_SECONDS;
	const cacheRaw =
		typeof rec.cacheTtlSeconds === "number" ? Math.round(rec.cacheTtlSeconds) : DEFAULT_SUDO_CACHE_TTL_SECONDS;
	return {
		timeoutSeconds: Math.max(MIN_SUDO_TIMEOUT_SECONDS, Math.min(MAX_SUDO_TIMEOUT_SECONDS, timeoutRaw)),
		cacheTtlSeconds: Math.max(MIN_SUDO_CACHE_TTL_SECONDS, Math.min(MAX_SUDO_CACHE_TTL_SECONDS, cacheRaw)),
	};
}

export function parseSudoAuthPayload(payload: Record<string, unknown>): SudoAuthSurfacePayload {
	return {
		command: typeof payload.command === "string" ? payload.command : "sudo",
		cwd: typeof payload.cwd === "string" ? payload.cwd : "",
		attempt: typeof payload.attempt === "number" && Number.isFinite(payload.attempt) ? payload.attempt : 1,
		...(typeof payload.prompt === "string" && payload.prompt ? { prompt: payload.prompt } : {}),
		...(typeof payload.retryMessage === "string" && payload.retryMessage
			? { retryMessage: payload.retryMessage }
			: {}),
		cacheTtlSeconds:
			typeof payload.cacheTtlSeconds === "number" && Number.isFinite(payload.cacheTtlSeconds)
				? payload.cacheTtlSeconds
				: DEFAULT_SUDO_CACHE_TTL_SECONDS,
		timeoutSeconds:
			typeof payload.timeoutSeconds === "number" && Number.isFinite(payload.timeoutSeconds)
				? payload.timeoutSeconds
				: DEFAULT_SUDO_TIMEOUT_SECONDS,
		...(typeof payload.remembered === "boolean" ? { remembered: payload.remembered } : {}),
		...(typeof payload.cancelReason === "string" && payload.cancelReason
			? { cancelReason: payload.cancelReason }
			: {}),
		...(typeof payload.completedAt === "string" && payload.completedAt ? { completedAt: payload.completedAt } : {}),
	};
}
