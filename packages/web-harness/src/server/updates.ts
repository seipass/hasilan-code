import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isNewerVersion, releaseUrlForVersion, type UpdateState } from "../shared/updates.ts";

const GITHUB_LATEST_RELEASE_URL = "https://api.github.com/repos/seipass/hasilan-code/releases/latest";
const CACHE_TTL_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const TAG_PATTERN = /^hasilan-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

export interface PackageVersionInfo {
	version: string;
	piVersion?: string;
}

export function readPackageVersion(): PackageVersionInfo {
	try {
		const root = fileURLToPath(new URL("../../", import.meta.url));
		const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
			version?: unknown;
			hasilanCode?: { piVersion?: unknown };
		};
		return {
			version: typeof manifest.version === "string" && manifest.version ? manifest.version : "0.0.0",
			piVersion: typeof manifest.hasilanCode?.piVersion === "string" ? manifest.hasilanCode.piVersion : undefined,
		};
	} catch {
		return { version: "0.0.0" };
	}
}

export interface LatestReleaseInfo {
	version: string;
	tagName: string;
	releaseUrl: string;
	publishedAt?: string;
	assets: { name: string; browserDownloadUrl: string }[];
}

export async function fetchLatestRelease(
	fetchImpl: typeof fetch = fetch,
	version?: string,
): Promise<LatestReleaseInfo> {
	const url = version
		? `https://api.github.com/repos/seipass/hasilan-code/releases/tags/hasilan-v${version.replace(/^v/, "")}`
		: GITHUB_LATEST_RELEASE_URL;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await fetchImpl(url, {
			headers: {
				accept: "application/vnd.github+json",
				"user-agent": "hasilan-code-updater",
			},
			signal: controller.signal,
		});
		if (!response.ok) throw new Error(`GitHub Release の取得に失敗しました (HTTP ${response.status})`);
		const payload = (await response.json()) as {
			tag_name?: unknown;
			draft?: unknown;
			published_at?: unknown;
			html_url?: unknown;
			assets?: unknown;
		};
		if (typeof payload.tag_name !== "string" || payload.draft === true) {
			throw new Error("有効な Hasilan Code リリースが見つかりませんでした。");
		}
		const match = TAG_PATTERN.exec(payload.tag_name);
		if (!match) throw new Error(`想定外のリリース形式です: ${payload.tag_name}`);
		const assets: { name: string; browserDownloadUrl: string }[] = [];
		if (Array.isArray(payload.assets)) {
			for (const entry of payload.assets) {
				if (
					entry &&
					typeof entry === "object" &&
					"name" in entry &&
					typeof entry.name === "string" &&
					"browser_download_url" in entry &&
					typeof entry.browser_download_url === "string"
				) {
					assets.push({ name: entry.name, browserDownloadUrl: entry.browser_download_url });
				}
			}
		}
		return {
			version: match[1],
			tagName: payload.tag_name,
			releaseUrl:
				typeof payload.html_url === "string" &&
				payload.html_url.startsWith("https://github.com/seipass/hasilan-code/")
					? payload.html_url
					: releaseUrlForVersion(match[1]),
			publishedAt: typeof payload.published_at === "string" ? payload.published_at : undefined,
			assets,
		};
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") {
			throw new Error("更新の確認がタイムアウトしました。ネットワーク接続を確認してください。");
		}
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}

export interface UpdateCheckerOptions {
	currentVersion?: string;
	piVersion?: string;
	fetchImpl?: typeof fetch;
	now?: () => number;
	offline?: () => boolean;
	getAutoUpdate?: () => boolean;
}

export class UpdateChecker {
	private readonly currentVersion: string;
	private readonly piVersion?: string;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => number;
	private readonly offline: () => boolean;
	private readonly getAutoUpdate: () => boolean;
	private state: UpdateState;
	private lastCheckedMs = 0;
	private inFlight?: Promise<UpdateState>;

	constructor(options: UpdateCheckerOptions = {}) {
		const pkg = readPackageVersion();
		this.currentVersion = options.currentVersion ?? pkg.version;
		this.piVersion = options.piVersion ?? pkg.piVersion;
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.now = options.now ?? Date.now;
		this.offline = options.offline ?? (() => process.env.PI_OFFLINE === "1");
		this.getAutoUpdate = options.getAutoUpdate ?? (() => true);
		this.state = {
			runtime: "web",
			currentVersion: this.currentVersion,
			piVersion: this.piVersion,
			status: "idle",
			autoUpdate: this.getAutoUpdate(),
			canAutoInstall: false,
		};
	}

	getState(): UpdateState {
		return { ...this.state, autoUpdate: this.getAutoUpdate() };
	}

	async check(options: { force?: boolean } = {}): Promise<UpdateState> {
		if (this.inFlight) return this.inFlight;
		const now = this.now();
		if (
			!options.force &&
			this.lastCheckedMs > 0 &&
			now - this.lastCheckedMs < CACHE_TTL_MS &&
			(this.state.status === "available" || this.state.status === "up-to-date")
		) {
			return this.getState();
		}
		if (this.offline()) {
			this.state = {
				...this.state,
				autoUpdate: this.getAutoUpdate(),
				status: "error",
				error: "オフラインモード (PI_OFFLINE=1) のため更新を確認できません。",
			};
			return this.getState();
		}
		this.state = {
			...this.state,
			autoUpdate: this.getAutoUpdate(),
			status: "checking",
			error: undefined,
		};
		this.inFlight = this.performCheck().finally(() => {
			this.inFlight = undefined;
		});
		return this.inFlight;
	}

	private async performCheck(): Promise<UpdateState> {
		const checkedAt = new Date(this.now()).toISOString();
		try {
			const release = await fetchLatestRelease(this.fetchImpl);
			this.lastCheckedMs = this.now();
			const hasUpdate = isNewerVersion(this.currentVersion, release.version);
			this.state = {
				runtime: "web",
				currentVersion: this.currentVersion,
				piVersion: this.piVersion,
				status: hasUpdate ? "available" : "up-to-date",
				autoUpdate: this.getAutoUpdate(),
				canAutoInstall: false,
				latestVersion: release.version,
				releaseUrl: release.releaseUrl,
				releaseDate: release.publishedAt,
				lastCheckedAt: checkedAt,
			};
		} catch (error) {
			this.state = {
				...this.state,
				autoUpdate: this.getAutoUpdate(),
				status: "error",
				lastCheckedAt: checkedAt,
				error: error instanceof Error ? error.message : "更新を確認できませんでした。",
			};
		}
		return this.getState();
	}
}
