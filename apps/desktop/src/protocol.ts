export interface Activity {
	runs: number;
	queued: number;
	terminals: number;
	activities?: Record<string, number>;
}

export interface DesktopWindowState {
	maximized: boolean;
	fullscreen: boolean;
	focused: boolean;
	canGoBack: boolean;
	canGoForward: boolean;
}

type WindowBounds = { x: number; y: number; width: number; height: number };

export const MIN_WINDOW_WIDTH = 640;
export const MIN_WINDOW_HEIGHT = 480;

export function clampWindowBounds(bounds: WindowBounds, workArea: WindowBounds): WindowBounds {
	const width = Math.max(MIN_WINDOW_WIDTH, Math.min(bounds.width, workArea.width));
	const height = Math.max(MIN_WINDOW_HEIGHT, Math.min(bounds.height, workArea.height));
	return {
		width,
		height,
		x: Math.max(workArea.x, Math.min(bounds.x, workArea.x + workArea.width - width)),
		y: Math.max(workArea.y, Math.min(bounds.y, workArea.y + workArea.height - height)),
	};
}

export type DesktopUpdateStatus =
	| "idle"
	| "checking"
	| "available"
	| "downloading"
	| "downloaded"
	| "up-to-date"
	| "unsupported"
	| "error";

export interface DesktopUpdateProgress {
	percent: number;
	transferred: number;
	total: number;
	bytesPerSecond: number;
}

export interface DesktopUpdateState {
	runtime: "desktop";
	currentVersion: string;
	status: DesktopUpdateStatus;
	autoUpdate: boolean;
	canAutoInstall: boolean;
	latestVersion?: string;
	releaseUrl?: string;
	releaseDate?: string;
	progress?: DesktopUpdateProgress;
	lastCheckedAt?: string;
	error?: string;
	unsupportedReason?: string;
}

export type DesktopUpdateAction =
	| { action: "sync" | "check" | "download" | "install" }
	| { action: "set-auto-update"; enabled: boolean };

export function parseDesktopUpdateAction(value: unknown): DesktopUpdateAction | undefined {
	if (!value || typeof value !== "object") return undefined;
	const data = value as Record<string, unknown>;
	if (data.action === "sync" || data.action === "check" || data.action === "download" || data.action === "install") {
		return { action: data.action };
	}
	if (data.action === "set-auto-update" && typeof data.enabled === "boolean") {
		return { action: "set-auto-update", enabled: data.enabled };
	}
	return undefined;
}

export function readActivity(value: unknown): Activity | undefined {
	if (!value || typeof value !== "object") return undefined;
	const activity = value as Record<string, unknown>;
	if (
		![activity.runs, activity.queued, activity.terminals].every(
			(count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0,
		)
	)
		return undefined;
	let activities: Record<string, number> | undefined;
	if (activity.activities && typeof activity.activities === "object" && !Array.isArray(activity.activities)) {
		const parsed: Record<string, number> = {};
		for (const [key, count] of Object.entries(activity.activities as Record<string, unknown>)) {
			if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
				parsed[key] = count;
			}
		}
		activities = parsed;
	}
	return {
		runs: activity.runs as number,
		queued: activity.queued as number,
		terminals: activity.terminals as number,
		...(activities ? { activities } : {}),
	};
}

export function totalActiveCount(activity: Activity): number {
	const extra = Object.entries(activity.activities ?? {})
		.filter(([key]) => key !== "terminals")
		.reduce((sum, [, count]) => sum + count, 0);
	return activity.runs + activity.queued + activity.terminals + extra;
}

export function localOrigin(value: string): string {
	const url = new URL(value);
	if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password)
		throw new Error("Host did not provide a loopback address");
	return url.origin;
}

export function externalLink(value: string): string | undefined {
	try {
		const url = new URL(value);
		return ["https:", "http:", "mailto:"].includes(url.protocol) && !url.username && !url.password
			? url.href
			: undefined;
	} catch {
		return undefined;
	}
}

export function describeActivity(activity: Activity): string {
	const extra = Object.entries(activity.activities ?? {})
		.filter(([key, count]) => key !== "terminals" && count > 0)
		.map(([key, count]) => `${key} ${count}件`);
	const parts = [
		`実行中のAI作業 ${activity.runs}件`,
		`待機中の入力 ${activity.queued}件`,
		`端末 ${activity.terminals}件`,
		...extra,
	];
	return `${parts.join("、")}があります。終了すると処理を停止します。`;
}

export function readBrowserHistory(
	encoded: string,
): { entries: { url: string; title: string }[]; index: number } | undefined {
	if (encoded.length > 250_000) return;
	try {
		const data = JSON.parse(decodeURIComponent(encoded)) as { entries?: unknown; index?: unknown };
		if (
			!Array.isArray(data.entries) ||
			data.entries.length > 100 ||
			typeof data.index !== "number" ||
			!Number.isInteger(data.index) ||
			data.index < 0 ||
			data.index >= data.entries.length
		)
			return;
		const entries = [];
		for (const entry of data.entries as { url?: unknown; title?: unknown }[]) {
			if (
				!entry ||
				typeof entry.url !== "string" ||
				typeof entry.title !== "string" ||
				(entry.url !== "about:blank" && (!/^https?:\/\//i.test(entry.url) || !externalLink(entry.url)))
			)
				return;
			entries.push({ url: entry.url, title: entry.title });
		}
		return { entries, index: data.index };
	} catch {
		return;
	}
}
