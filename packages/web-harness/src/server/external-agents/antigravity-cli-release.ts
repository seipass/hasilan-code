export const ANTIGRAVITY_CLI_MANIFEST_BASE =
	"https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

export interface AntigravityCliReleaseAsset {
	readonly version: string;
	readonly url: string;
	readonly sha512: string;
	readonly executable: { readonly name: string };
	readonly format: "tar.gz" | "executable";
}

export interface AntigravityCliUpdateStatus {
	readonly currentVersion?: string;
	readonly latestVersion?: string;
	readonly updateAvailable: boolean;
	readonly asset?: AntigravityCliReleaseAsset;
	readonly error?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function compareSemver(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

export function antigravityCliTarget(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
	musl = false,
): string | null {
	if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) {
		return null;
	}
	const os = platform === "win32" ? "windows" : platform;
	return `${os}_${arch === "x64" ? "amd64" : arch}${platform === "linux" && musl ? "_musl" : ""}`;
}

export function parseAntigravityCliRelease(
	value: unknown,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
	musl = false,
): AntigravityCliReleaseAsset | null {
	const rec = asRecord(value);
	if (!rec) return null;
	const version = typeof rec.version === "string" ? rec.version.trim() : "";
	const url = typeof rec.url === "string" ? rec.url.trim() : "";
	const sha512 = typeof rec.sha512 === "string" ? rec.sha512.trim() : "";
	if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[a-fA-F0-9]{128}$/.test(sha512)) {
		return null;
	}
	if (antigravityCliTarget(platform, arch, musl) === null) return null;

	const os = platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "linux";
	const cpu = arch === "x64" ? "x64" : "arm64";
	const suffix = platform === "linux" && musl ? "_musl" : "";
	const extension = platform === "win32" ? "exe" : "tar.gz";
	const folder = `${platform === "win32" ? "windows" : platform}-${arch === "arm64" ? "arm" : "x64"}${suffix ? "-musl" : ""}`;
	const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-`;
	const rest = url.startsWith(prefix) ? url.slice(prefix.length) : "";
	if (!/^\d+\//.test(rest) || rest.replace(/^\d+\//, "") !== `${folder}/cli_${os}_${cpu}${suffix}.${extension}`) {
		return null;
	}
	return {
		version,
		url,
		sha512: sha512.toLowerCase(),
		executable: { name: platform === "win32" ? "agy.exe" : "antigravity" },
		format: platform === "win32" ? "executable" : "tar.gz",
	};
}

export async function checkAntigravityCliUpdate(options?: {
	currentVersion?: string;
	platform?: NodeJS.Platform;
	arch?: string;
	musl?: boolean;
	fetchImpl?: typeof fetch;
}): Promise<AntigravityCliUpdateStatus> {
	const platform = options?.platform ?? process.platform;
	const arch = options?.arch ?? process.arch;
	const musl = options?.musl ?? false;
	const target = antigravityCliTarget(platform, arch, musl);
	if (!target) {
		return {
			...(options?.currentVersion ? { currentVersion: options.currentVersion } : {}),
			updateAvailable: false,
			error: `未対応のプラットフォームです (${platform}/${arch})`,
		};
	}

	const fetchFn = options?.fetchImpl ?? fetch;
	try {
		const response = await fetchFn(`${ANTIGRAVITY_CLI_MANIFEST_BASE}/${target}.json`, {
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) {
			return {
				...(options?.currentVersion ? { currentVersion: options.currentVersion } : {}),
				updateAvailable: false,
				error: `マニフェスト取得に失敗しました (HTTP ${response.status})`,
			};
		}
		const asset = parseAntigravityCliRelease(await response.json(), platform, arch, musl);
		if (!asset) {
			return {
				...(options?.currentVersion ? { currentVersion: options.currentVersion } : {}),
				updateAvailable: false,
				error: "リリースマニフェストの形式が不正です。",
			};
		}
		const currentClean = options?.currentVersion?.match(/\d+\.\d+\.\d+/)?.[0];
		const updateAvailable = currentClean ? compareSemver(asset.version, currentClean) > 0 : false;
		return {
			...(currentClean ? { currentVersion: currentClean } : {}),
			latestVersion: asset.version,
			updateAvailable,
			asset,
		};
	} catch (err) {
		return {
			...(options?.currentVersion ? { currentVersion: options.currentVersion } : {}),
			updateAvailable: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
