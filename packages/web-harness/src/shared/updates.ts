export type UpdateStatus =
	| "idle"
	| "checking"
	| "available"
	| "downloading"
	| "downloaded"
	| "up-to-date"
	| "unsupported"
	| "error";

export interface UpdateProgress {
	percent: number;
	transferred: number;
	total: number;
	bytesPerSecond: number;
}

export interface UpdateState {
	runtime: "desktop" | "web";
	currentVersion: string;
	piVersion?: string;
	status: UpdateStatus;
	autoUpdate: boolean;
	canAutoInstall: boolean;
	latestVersion?: string;
	releaseUrl?: string;
	releaseDate?: string;
	progress?: UpdateProgress;
	lastCheckedAt?: string;
	error?: string;
	unsupportedReason?: string;
}

export type UpdateAction =
	| { type: "hasilan:update-action"; action: "sync" | "check" | "download" | "install" }
	| { type: "hasilan:update-action"; action: "set-auto-update"; enabled: boolean };

const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const VALID_STATUSES: ReadonlySet<string> = new Set([
	"idle",
	"checking",
	"available",
	"downloading",
	"downloaded",
	"up-to-date",
	"unsupported",
	"error",
]);

export function releaseUrlForVersion(version: string): string {
	return `https://github.com/seipass/hasilan-code/releases/tag/hasilan-v${version.replace(/^v/, "")}`;
}

export function compareVersions(left: string, right: string): number {
	const parsedLeft = SEMVER_PATTERN.exec(left.trim());
	const parsedRight = SEMVER_PATTERN.exec(right.trim());
	if (!parsedLeft || !parsedRight) return left.localeCompare(right);
	for (let index = 1; index <= 3; index++) {
		const diff = Number(parsedLeft[index]) - Number(parsedRight[index]);
		if (diff !== 0) return diff > 0 ? 1 : -1;
	}
	const leftPre = parsedLeft[4];
	const rightPre = parsedRight[4];
	if (leftPre === rightPre) return 0;
	if (!leftPre) return 1;
	if (!rightPre) return -1;
	const leftParts = leftPre.split(".");
	const rightParts = rightPre.split(".");
	const length = Math.max(leftParts.length, rightParts.length);
	for (let index = 0; index < length; index++) {
		const a = leftParts[index];
		const b = rightParts[index];
		if (a === b) continue;
		if (a === undefined) return -1;
		if (b === undefined) return 1;
		const aNumeric = /^\d+$/.test(a);
		const bNumeric = /^\d+$/.test(b);
		if (aNumeric && bNumeric) {
			const diff = Number(a) - Number(b);
			if (diff !== 0) return diff > 0 ? 1 : -1;
		} else if (aNumeric !== bNumeric) {
			return aNumeric ? -1 : 1;
		} else {
			return a < b ? -1 : 1;
		}
	}
	return 0;
}

export function isNewerVersion(current: string, candidate: string): boolean {
	if (!SEMVER_PATTERN.test(current.trim()) || !SEMVER_PATTERN.test(candidate.trim())) return false;
	return compareVersions(candidate, current) > 0;
}

export function parseUpdateState(value: unknown): UpdateState | undefined {
	if (!value || typeof value !== "object") return undefined;
	const data = value as Record<string, unknown>;
	if (data.runtime !== "desktop" && data.runtime !== "web") return undefined;
	if (typeof data.currentVersion !== "string" || !data.currentVersion) return undefined;
	if (typeof data.status !== "string" || !VALID_STATUSES.has(data.status)) return undefined;
	if (typeof data.autoUpdate !== "boolean" || typeof data.canAutoInstall !== "boolean") return undefined;
	let progress: UpdateProgress | undefined;
	if (data.progress !== undefined) {
		if (!data.progress || typeof data.progress !== "object") return undefined;
		const p = data.progress as Record<string, unknown>;
		if (
			![p.percent, p.transferred, p.total, p.bytesPerSecond].every(
				(entry) => typeof entry === "number" && Number.isFinite(entry) && entry >= 0,
			)
		)
			return undefined;
		progress = {
			percent: p.percent as number,
			transferred: p.transferred as number,
			total: p.total as number,
			bytesPerSecond: p.bytesPerSecond as number,
		};
	}
	return {
		runtime: data.runtime,
		currentVersion: data.currentVersion,
		piVersion: typeof data.piVersion === "string" ? data.piVersion : undefined,
		status: data.status as UpdateStatus,
		autoUpdate: data.autoUpdate,
		canAutoInstall: data.canAutoInstall,
		latestVersion: typeof data.latestVersion === "string" ? data.latestVersion : undefined,
		releaseUrl: typeof data.releaseUrl === "string" ? data.releaseUrl : undefined,
		releaseDate: typeof data.releaseDate === "string" ? data.releaseDate : undefined,
		progress,
		lastCheckedAt: typeof data.lastCheckedAt === "string" ? data.lastCheckedAt : undefined,
		error: typeof data.error === "string" ? data.error : undefined,
		unsupportedReason: typeof data.unsupportedReason === "string" ? data.unsupportedReason : undefined,
	};
}
