import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
	ACP_AGENT_ID_PATTERN,
	type AcpBinaryDistributionTarget,
	type AcpInstallMethod,
	type AcpPackageDistributionSpec,
	type AcpRegistryDistribution,
	type AcpRegistryEntry,
	type AcpStoreCatalog,
	type AcpStoreItem,
	DEFAULT_ACP_REGISTRY_URL,
	type ExternalAgentsConfig,
	type ExternalApprovalMode,
} from "../../shared/external-agents.ts";
import { asRecord } from "./message-builder.ts";
import { type ExternalAgentsService, ExternalAgentsValidationError } from "./store.ts";

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const EXTRACT_MAX_BUFFER = 16 * 1024 * 1024;
const MAX_ICON_BYTES = 512 * 1024;

interface RegistryCacheFile {
	fetchedAt: string;
	version: string;
	agents: AcpRegistryEntry[];
}

export interface AcpRegistryServiceOptions {
	agentDir: string;
	store: ExternalAgentsService;
	registryUrl?: string;
	maxDownloadBytes?: number;
}

export function currentAcpPlatformCandidates(): string[] {
	const platform = process.platform;
	const arch = process.arch;
	if (platform === "darwin" && arch === "arm64") return ["darwin-aarch64"];
	if (platform === "darwin" && arch === "x64") return ["darwin-x86_64"];
	if (platform === "linux" && arch === "x64") return ["linux-x86_64", "linux-x86_64-musl"];
	if (platform === "linux" && arch === "arm64") return ["linux-aarch64", "linux-aarch64-musl"];
	if (platform === "win32" && arch === "x64") return ["windows-x86_64"];
	if (platform === "win32" && arch === "arm64") return ["windows-aarch64"];
	return [`${platform}-${arch}`];
}

function assertSafeHttpUrl(rawUrl: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new ExternalAgentsValidationError(`不正な URL です: ${rawUrl}`);
	}
	if (parsed.protocol === "https:") return parsed;
	if (
		parsed.protocol === "http:" &&
		(parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
	) {
		return parsed;
	}
	throw new ExternalAgentsValidationError(`許可されていないプロトコルです (${parsed.protocol}): ${rawUrl}`);
}

function parseBinaryTarget(raw: unknown): AcpBinaryDistributionTarget | undefined {
	const rec = asRecord(raw);
	if (!rec || typeof rec.archive !== "string" || typeof rec.cmd !== "string") return undefined;
	if (!rec.archive.trim() || !rec.cmd.trim()) return undefined;
	const args = Array.isArray(rec.args)
		? rec.args.filter((item): item is string => typeof item === "string")
		: undefined;
	let env: Record<string, string> | undefined;
	const rawEnv = asRecord(rec.env);
	if (rawEnv) {
		env = {};
		for (const [k, v] of Object.entries(rawEnv)) {
			if (k && typeof v === "string") env[k] = v;
		}
		if (Object.keys(env).length === 0) env = undefined;
	}
	return {
		archive: rec.archive.trim(),
		cmd: rec.cmd.trim(),
		...(args?.length ? { args } : {}),
		...(env ? { env } : {}),
		...(typeof rec.sha256 === "string" && rec.sha256.trim() ? { sha256: rec.sha256.trim().toLowerCase() } : {}),
	};
}

function parsePackageSpec(raw: unknown): AcpPackageDistributionSpec | undefined {
	const rec = asRecord(raw);
	if (!rec || typeof rec.package !== "string" || !rec.package.trim()) return undefined;
	const args = Array.isArray(rec.args)
		? rec.args.filter((item): item is string => typeof item === "string")
		: undefined;
	let env: Record<string, string> | undefined;
	const rawEnv = asRecord(rec.env);
	if (rawEnv) {
		env = {};
		for (const [k, v] of Object.entries(rawEnv)) {
			if (k && typeof v === "string") env[k] = v;
		}
		if (Object.keys(env).length === 0) env = undefined;
	}
	return {
		package: rec.package.trim(),
		...(args?.length ? { args } : {}),
		...(env ? { env } : {}),
	};
}

function parseRegistryEntry(raw: unknown): AcpRegistryEntry | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const id = typeof rec.id === "string" ? rec.id.trim() : "";
	const name = typeof rec.name === "string" ? rec.name.trim() : "";
	const version = typeof rec.version === "string" ? rec.version.trim() : "";
	if (!id || !ACP_AGENT_ID_PATTERN.test(id) || !name || !version) return undefined;
	const rawDist = asRecord(rec.distribution);
	if (!rawDist) return undefined;

	const distribution: AcpRegistryDistribution = {};
	const rawBinary = asRecord(rawDist.binary);
	if (rawBinary) {
		const binary: Record<string, AcpBinaryDistributionTarget> = {};
		for (const [platformKey, spec] of Object.entries(rawBinary)) {
			const parsed = parseBinaryTarget(spec);
			if (parsed) binary[platformKey] = parsed;
		}
		if (Object.keys(binary).length > 0) distribution.binary = binary;
	}
	const npx = parsePackageSpec(rawDist.npx);
	if (npx) distribution.npx = npx;
	const uvx = parsePackageSpec(rawDist.uvx);
	if (uvx) distribution.uvx = uvx;
	if (!distribution.binary && !distribution.npx && !distribution.uvx) return undefined;

	const authors = Array.isArray(rec.authors)
		? rec.authors.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		: undefined;

	return {
		id,
		name,
		version,
		description: typeof rec.description === "string" ? rec.description.trim() : "",
		...(typeof rec.repository === "string" ? { repository: rec.repository } : {}),
		...(typeof rec.website === "string" ? { website: rec.website } : {}),
		...(authors?.length ? { authors } : {}),
		...(typeof rec.license === "string" ? { license: rec.license } : {}),
		...(typeof rec.license_url === "string" ? { license_url: rec.license_url } : {}),
		...(typeof rec.icon === "string" ? { icon: rec.icon } : {}),
		distribution,
	};
}

function supportedMethodsFor(entry: AcpRegistryEntry, platformCandidates: readonly string[]): AcpInstallMethod[] {
	const methods: AcpInstallMethod[] = [];
	if (entry.distribution.binary && platformCandidates.some((plat) => entry.distribution.binary?.[plat])) {
		methods.push("binary");
	}
	if (entry.distribution.npx) methods.push("npx");
	if (entry.distribution.uvx) methods.push("uvx");
	return methods;
}

function pickBinaryTarget(
	binary: Record<string, AcpBinaryDistributionTarget> | undefined,
	platformCandidates: readonly string[],
): AcpBinaryDistributionTarget | undefined {
	if (!binary) return undefined;
	for (const key of platformCandidates) {
		if (binary[key]) return binary[key];
	}
	return undefined;
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<Buffer> {
	const contentLength = Number(response.headers.get("content-length") ?? "0");
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		throw new ExternalAgentsValidationError(`ファイルサイズが上限 (${maxBytes} bytes) を超えています。`);
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = response.body?.getReader();
	if (!reader) {
		const buf = Buffer.from(await response.arrayBuffer());
		if (buf.length > maxBytes) {
			throw new ExternalAgentsValidationError(`ファイルサイズが上限 (${maxBytes} bytes) を超えています。`);
		}
		return buf;
	}
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw new ExternalAgentsValidationError(`ファイルサイズが上限 (${maxBytes} bytes) を超えています。`);
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

function formatDownloadLimit(maxBytes: number): string {
	if (maxBytes >= 1024 * 1024) return `${Math.round(maxBytes / (1024 * 1024))} MB`;
	if (maxBytes >= 1024) return `${Math.round(maxBytes / 1024)} KB`;
	return `${maxBytes} bytes`;
}

async function streamDownloadToFile(
	response: Response,
	destPath: string,
	maxBytes: number,
): Promise<{ totalBytes: number; sha256: string; headerBytes: Buffer }> {
	const contentLength = Number(response.headers.get("content-length") ?? "0");
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		throw new ExternalAgentsValidationError(
			`ファイルサイズが上限 (${formatDownloadLimit(maxBytes)}) を超えています。`,
		);
	}
	const hash = createHash("sha256");
	const headerChunks: Buffer[] = [];
	let headerCollected = 0;
	let totalBytes = 0;

	await mkdir(dirname(destPath), { recursive: true });
	const out = createWriteStream(destPath, { mode: 0o600 });

	const writeChunk = (chunk: Uint8Array) =>
		new Promise<void>((resolveWrite, rejectWrite) => {
			if (out.write(chunk)) {
				resolveWrite();
				return;
			}
			const onDrain = () => {
				out.off("error", onError);
				resolveWrite();
			};
			const onError = (err: Error) => {
				out.off("drain", onDrain);
				rejectWrite(err);
			};
			out.once("drain", onDrain);
			out.once("error", onError);
		});

	try {
		const reader = response.body?.getReader();
		if (!reader) {
			const buf = Buffer.from(await response.arrayBuffer());
			if (buf.length > maxBytes) {
				throw new ExternalAgentsValidationError(
					`ファイルサイズが上限 (${formatDownloadLimit(maxBytes)}) を超えています。`,
				);
			}
			hash.update(buf);
			await writeChunk(buf);
			headerChunks.push(buf.subarray(0, 16));
			totalBytes = buf.length;
		} else {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				totalBytes += value.byteLength;
				if (totalBytes > maxBytes) {
					await reader.cancel().catch(() => undefined);
					throw new ExternalAgentsValidationError(
						`ファイルサイズが上限 (${formatDownloadLimit(maxBytes)}) を超えています。`,
					);
				}
				const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
				if (headerCollected < 16) {
					const take = buf.subarray(0, 16 - headerCollected);
					headerChunks.push(take);
					headerCollected += take.length;
				}
				hash.update(buf);
				await writeChunk(buf);
			}
		}
		await new Promise<void>((resolveEnd, rejectEnd) => {
			out.on("error", rejectEnd);
			out.end(() => resolveEnd());
		});
		return {
			totalBytes,
			sha256: hash.digest("hex").toLowerCase(),
			headerBytes: Buffer.concat(headerChunks),
		};
	} catch (error) {
		out.destroy();
		await new Promise<void>((resolveClose) => (out.closed ? resolveClose() : out.once("close", resolveClose)));
		throw error;
	}
}

function assertSafeArchiveEntryPath(rawEntry: string): void {
	const trimmed = rawEntry.replace(/\r$/, "").trim();
	if (!trimmed) return;
	const normalized = trimmed.replace(/\\/g, "/");
	if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
		throw new ExternalAgentsValidationError(`アーカイブに不正な絶対パスが含まれています: ${trimmed}`);
	}
	const segments = normalized.split("/");
	if (segments.some((seg) => seg === "..")) {
		throw new ExternalAgentsValidationError(`アーカイブにディレクトリトラバーサルが含まれています: ${trimmed}`);
	}
}

async function assertExtractedTreeConfined(rootDir: string): Promise<void> {
	const rootReal = await realpath(rootDir);
	const walk = async (dir: string): Promise<void> => {
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = join(dir, entry.name);
			const info = await lstat(fullPath);
			if (info.isSymbolicLink()) {
				const targetReal = await realpath(fullPath).catch(() => undefined);
				if (!targetReal) {
					throw new ExternalAgentsValidationError(
						`アーカイブ内のシンボリックリンクが解決できません: ${entry.name}`,
					);
				}
				const rel = relative(rootReal, targetReal);
				if (rel.startsWith("..") || isAbsolute(rel)) {
					throw new ExternalAgentsValidationError(
						`アーカイブ内のシンボリックリンクがインストール先の外を参照しています: ${entry.name}`,
					);
				}
			} else if (info.isDirectory()) {
				await walk(fullPath);
			}
		}
	};
	await walk(rootReal);
}

async function validateTarArchiveEntries(compressionFlag: "z" | "j" | "J", archivePath: string): Promise<void> {
	const { stdout: names } = await execFileAsync("tar", [`-t${compressionFlag}f`, archivePath], {
		maxBuffer: EXTRACT_MAX_BUFFER,
	});
	for (const line of names.split("\n")) {
		assertSafeArchiveEntryPath(line);
	}
	const { stdout: verbose } = await execFileAsync("tar", [`-tv${compressionFlag}f`, archivePath], {
		maxBuffer: EXTRACT_MAX_BUFFER,
	});
	for (const rawLine of verbose.split("\n")) {
		const line = rawLine.trim();
		if (!line) continue;
		const typeChar = line[0];
		if (typeChar === "l" || typeChar === "h") {
			throw new ExternalAgentsValidationError("アーカイブ内にリンクエントリが含まれているため展開を中止しました。");
		}
		if (typeChar !== "-" && typeChar !== "d") {
			throw new ExternalAgentsValidationError(
				`アーカイブ内に許可されていないファイル種別 (${typeChar}) が含まれています。`,
			);
		}
	}
}

async function validateZipArchiveEntries(archivePath: string): Promise<void> {
	if (process.platform === "win32") {
		try {
			const { stdout } = await execFileAsync("tar", ["-tf", archivePath], { maxBuffer: EXTRACT_MAX_BUFFER });
			for (const line of stdout.split("\n")) assertSafeArchiveEntryPath(line);
			return;
		} catch {
			try {
				const { stdout } = await execFileAsync(
					"powershell.exe",
					[
						"-NoProfile",
						"-NonInteractive",
						"-Command",
						"Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::OpenRead($env:HSC_ZIP_SRC); try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }",
					],
					{
						maxBuffer: EXTRACT_MAX_BUFFER,
						env: { ...process.env, HSC_ZIP_SRC: archivePath },
					},
				);
				for (const line of stdout.split("\n")) assertSafeArchiveEntryPath(line);
				return;
			} catch (error) {
				throw new ExternalAgentsValidationError(
					`ZIP アーカイブの内容を事前検証できませんでした: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}
	try {
		const { stdout } = await execFileAsync("unzip", ["-Z1", archivePath], { maxBuffer: EXTRACT_MAX_BUFFER });
		for (const line of stdout.split("\n")) assertSafeArchiveEntryPath(line);
		const { stdout: details } = await execFileAsync("unzip", ["-Z", archivePath], { maxBuffer: EXTRACT_MAX_BUFFER });
		for (const rawLine of details.split("\n")) {
			const line = rawLine.trim();
			if (/^l[rwxst-]{9}\s/i.test(line)) {
				throw new ExternalAgentsValidationError(
					"ZIP アーカイブ内にシンボリックリンクが含まれているため展開を中止しました。",
				);
			}
		}
	} catch (error) {
		if (error instanceof ExternalAgentsValidationError) throw error;
		const { stdout } = await execFileAsync(
			"python3",
			[
				"-c",
				"import sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); [sys.exit(2) if ((i.external_attr >> 16) & 0o170000) == 0o120000 else print(i.filename) for i in z.infolist()]",
				archivePath,
			],
			{ maxBuffer: EXTRACT_MAX_BUFFER },
		).catch((pyError: unknown) => {
			if (pyError && typeof pyError === "object" && "code" in pyError && pyError.code === 2) {
				throw new ExternalAgentsValidationError(
					"ZIP アーカイブ内にシンボリックリンクが含まれているため展開を中止しました。",
				);
			}
			throw new ExternalAgentsValidationError(
				`ZIP アーカイブの内容を事前検証できませんでした: ${pyError instanceof Error ? pyError.message : String(pyError)}`,
			);
		});
		for (const line of stdout.split("\n")) assertSafeArchiveEntryPath(line);
	}
}

async function resolveConfinedBinary(installDir: string, cmdRelative: string): Promise<string> {
	const rootReal = await realpath(installDir);
	const normalizedRel = cmdRelative.replace(/^\.[\\/]/, "");
	const candidates = [resolve(rootReal, normalizedRel)];

	// Some release tarballs nest files under a single top-level directory even if cmd lacks it.
	const entries = await readdir(rootReal, { withFileTypes: true });
	const subdirs = entries.filter((entry) => entry.isDirectory());
	if (subdirs.length === 1) {
		candidates.push(resolve(rootReal, subdirs[0].name, normalizedRel));
	}
	const cmdBase = basename(normalizedRel);
	if (cmdBase) {
		candidates.push(resolve(rootReal, cmdBase));
	}

	for (const candidate of candidates) {
		if (!existsSync(candidate)) continue;
		const realCandidate = await realpath(candidate);
		const rel = relative(rootReal, realCandidate);
		if (rel.startsWith("..") || isAbsolute(rel)) {
			throw new ExternalAgentsValidationError(
				`バイナリパスがインストール先ディレクトリの外を参照しています: ${cmdRelative}`,
			);
		}
		return realCandidate;
	}
	throw new ExternalAgentsValidationError(`展開後のコマンドが見つかりません: ${cmdRelative}`);
}

export class AcpRegistryService {
	private readonly baseDir: string;
	private readonly cachePath: string;
	private readonly iconsDir: string;
	private readonly agentsRootDir: string;
	private readonly store: ExternalAgentsService;
	private readonly registryUrl: string;
	private readonly maxDownloadBytes: number;
	private memoryCache?: RegistryCacheFile;

	constructor(options: AcpRegistryServiceOptions) {
		this.baseDir = join(options.agentDir, "web-harness");
		this.cachePath = join(this.baseDir, "acp-registry-cache.json");
		this.iconsDir = join(this.baseDir, "acp-registry-icons");
		this.agentsRootDir = join(this.baseDir, "acp-agents");
		this.store = options.store;
		this.registryUrl = options.registryUrl ?? process.env.HSC_ACP_REGISTRY_URL ?? DEFAULT_ACP_REGISTRY_URL;
		this.maxDownloadBytes = options.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES;
	}

	private async readDiskCache(): Promise<RegistryCacheFile | undefined> {
		if (this.memoryCache) return this.memoryCache;
		try {
			const raw = JSON.parse(await readFile(this.cachePath, "utf8")) as Partial<RegistryCacheFile>;
			if (typeof raw.fetchedAt === "string" && typeof raw.version === "string" && Array.isArray(raw.agents)) {
				const parsed: RegistryCacheFile = {
					fetchedAt: raw.fetchedAt,
					version: raw.version,
					agents: raw.agents
						.map((entry) => parseRegistryEntry(entry))
						.filter((entry): entry is AcpRegistryEntry => entry !== undefined),
				};
				this.memoryCache = parsed;
				return parsed;
			}
		} catch {
			// Ignore missing or unreadable cache file.
		}
		return undefined;
	}

	private inflightFetch?: Promise<RegistryCacheFile>;

	private async fetchUpstream(): Promise<RegistryCacheFile> {
		if (this.inflightFetch) return this.inflightFetch;
		const task = (async () => {
			const url = assertSafeHttpUrl(this.registryUrl);
			const response = await fetch(url.href, {
				headers: { Accept: "application/json" },
				signal: AbortSignal.timeout(12_000),
			});
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}`);
			}
			const payload = asRecord(JSON.parse((await readBoundedResponse(response, 8 * 1024 * 1024)).toString("utf8")));
			const rawAgents = Array.isArray(payload?.agents) ? payload.agents : [];
			const parsed: RegistryCacheFile = {
				fetchedAt: new Date().toISOString(),
				version: typeof payload?.version === "string" ? payload.version : "1.0.0",
				agents: rawAgents
					.map((entry) => parseRegistryEntry(entry))
					.filter((entry): entry is AcpRegistryEntry => entry !== undefined),
			};
			await mkdir(this.baseDir, { recursive: true });
			const tmp = `${this.cachePath}.${randomUUID()}.tmp`;
			await writeFile(tmp, `${JSON.stringify(parsed)}\n`, { mode: 0o600 });
			await rename(tmp, this.cachePath);
			this.memoryCache = parsed;
			return parsed;
		})().finally(() => {
			if (this.inflightFetch === task) this.inflightFetch = undefined;
		});
		this.inflightFetch = task;
		return task;
	}

	private async loadRegistry(options?: { refresh?: boolean }): Promise<{
		cache: RegistryCacheFile;
		stale?: boolean;
		error?: string;
	}> {
		const existing = await this.readDiskCache();
		const isFresh =
			!options?.refresh &&
			existing &&
			Date.now() - Date.parse(existing.fetchedAt) < CACHE_TTL_MS &&
			existing.agents.length > 0;
		if (isFresh && existing) {
			return { cache: existing };
		}
		try {
			const fresh = await this.fetchUpstream();
			return { cache: fresh };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (existing) {
				return {
					cache: existing,
					stale: true,
					error: `レジストリの最新取得に失敗したためキャッシュを表示しています: ${message}`,
				};
			}
			return {
				cache: { fetchedAt: new Date().toISOString(), version: "1.0.0", agents: [] },
				stale: true,
				error: `ACP レジストリを取得できませんでした: ${message}`,
			};
		}
	}

	async getStoreCatalog(options?: { refresh?: boolean }): Promise<AcpStoreCatalog> {
		const { cache, stale, error } = await this.loadRegistry(options);
		const platformCandidates = currentAcpPlatformCandidates();
		const installedById = new Map(this.store.getConfig().acp.map((agent) => [agent.id, agent]));

		const agents: AcpStoreItem[] = cache.agents.map((entry) => {
			const supportedMethods = supportedMethodsFor(entry, platformCandidates);
			const installed = installedById.get(entry.id);
			const installedVersion = installed?.version;
			return {
				id: entry.id,
				name: entry.name,
				version: entry.version,
				description: entry.description,
				...(entry.repository ? { repository: entry.repository } : {}),
				...(entry.website ? { website: entry.website } : {}),
				...(entry.authors ? { authors: [...entry.authors] } : {}),
				...(entry.license ? { license: entry.license } : {}),
				hasIcon: Boolean(entry.icon),
				supportedMethods,
				...(supportedMethods[0] ? { preferredMethod: supportedMethods[0] } : {}),
				installed: Boolean(installed),
				...(installedVersion ? { installedVersion } : {}),
				...(installed?.installMethod ? { installedMethod: installed.installMethod } : {}),
				...(installed ? { enabled: installed.enabled } : {}),
				updateAvailable: Boolean(
					installed &&
						installed.installSource === "registry" &&
						installedVersion &&
						installedVersion !== entry.version,
				),
			};
		});

		return {
			sourceUrl: this.registryUrl,
			fetchedAt: cache.fetchedAt,
			version: cache.version,
			currentPlatform: platformCandidates[0],
			...(stale ? { stale: true } : {}),
			...(error ? { error } : {}),
			agents,
		};
	}

	async getIcon(agentId: string): Promise<{ bytes: Buffer; contentType: string } | undefined> {
		if (!ACP_AGENT_ID_PATTERN.test(agentId)) return undefined;
		const cachedFormats: ReadonlyArray<{ ext: string; contentType: string }> = [
			{ ext: "svg", contentType: "image/svg+xml; charset=utf-8" },
			{ ext: "png", contentType: "image/png" },
			{ ext: "webp", contentType: "image/webp" },
			{ ext: "jpg", contentType: "image/jpeg" },
			{ ext: "ico", contentType: "image/x-icon" },
		];
		for (const fmt of cachedFormats) {
			const cachedPath = join(this.iconsDir, `${agentId}.${fmt.ext}`);
			if (existsSync(cachedPath)) {
				return { bytes: await readFile(cachedPath), contentType: fmt.contentType };
			}
		}

		const { cache } = await this.loadRegistry();
		const entry = cache.agents.find((item) => item.id === agentId);
		if (!entry?.icon) return undefined;

		let url: URL;
		try {
			url = assertSafeHttpUrl(entry.icon);
		} catch {
			return undefined;
		}
		try {
			const response = await fetch(url.href, { signal: AbortSignal.timeout(8_000) });
			if (!response.ok) return undefined;
			const bytes = await readBoundedResponse(response, MAX_ICON_BYTES);
			const rawType = response.headers.get("content-type")?.toLowerCase() ?? "";
			const lowerUrl = url.pathname.toLowerCase();
			let ext = "png";
			let contentType = "image/png";
			if (rawType.includes("svg") || lowerUrl.endsWith(".svg")) {
				ext = "svg";
				contentType = "image/svg+xml; charset=utf-8";
			} else if (rawType.includes("webp") || lowerUrl.endsWith(".webp")) {
				ext = "webp";
				contentType = "image/webp";
			} else if (
				rawType.includes("jpeg") ||
				rawType.includes("jpg") ||
				lowerUrl.endsWith(".jpg") ||
				lowerUrl.endsWith(".jpeg")
			) {
				ext = "jpg";
				contentType = "image/jpeg";
			} else if (rawType.includes("icon") || lowerUrl.endsWith(".ico")) {
				ext = "ico";
				contentType = "image/x-icon";
			}
			await mkdir(this.iconsDir, { recursive: true });
			const dest = join(this.iconsDir, `${agentId}.${ext}`);
			const tmp = `${dest}.${randomUUID()}.tmp`;
			await writeFile(tmp, bytes);
			await rename(tmp, dest);
			return { bytes, contentType };
		} catch {
			return undefined;
		}
	}

	async installAgent(input: {
		agentId: string;
		method?: AcpInstallMethod;
		defaultApprovalMode?: ExternalApprovalMode;
		allowUnverified?: boolean;
	}): Promise<ExternalAgentsConfig> {
		const { cache } = await this.loadRegistry();
		let entry = cache.agents.find((item) => item.id === input.agentId);
		if (!entry) {
			const refreshed = await this.loadRegistry({ refresh: true });
			entry = refreshed.cache.agents.find((item) => item.id === input.agentId);
		}
		if (!entry) {
			throw new ExternalAgentsValidationError(`レジストリに ACP エージェントが見つかりません: ${input.agentId}`);
		}

		const platformCandidates = currentAcpPlatformCandidates();
		const supported = supportedMethodsFor(entry, platformCandidates);
		const method = input.method ?? supported[0];
		if (!method || !supported.includes(method)) {
			throw new ExternalAgentsValidationError(
				`${entry.name} は現在のプラットフォーム (${platformCandidates[0]}) での自動インストールに対応していません。`,
			);
		}

		const existing = this.store.getAcpAgent(entry.id);
		const approvalMode = input.defaultApprovalMode ?? existing?.defaultApprovalMode ?? "ask";
		let command: string;
		let args: string[];
		let env: Record<string, string> | undefined;
		let installDir: string | undefined;

		if (method === "binary") {
			const target = pickBinaryTarget(entry.distribution.binary, platformCandidates);
			if (!target) {
				throw new ExternalAgentsValidationError(`${entry.name} のバイナリ配布情報が見つかりません。`);
			}
			const installed = await this.downloadAndExtractBinary(entry.id, entry.version, target, {
				allowUnverified: input.allowUnverified,
			});
			command = installed.commandPath;
			args = target.args ?? [];
			env = target.env;
			installDir = installed.installDir;
		} else if (method === "npx") {
			const spec = entry.distribution.npx;
			if (!spec) throw new ExternalAgentsValidationError("npx 配布情報がありません。");
			command = process.platform === "win32" ? "npx.cmd" : "npx";
			args = ["-y", spec.package, ...(spec.args ?? [])];
			env = spec.env;
		} else {
			const spec = entry.distribution.uvx;
			if (!spec) throw new ExternalAgentsValidationError("uvx 配布情報がありません。");
			command = "uvx";
			args = [spec.package, ...(spec.args ?? [])];
			env = spec.env;
		}

		const config = await this.store.upsertAcpAgent({
			id: entry.id,
			name: entry.name,
			enabled: true,
			command,
			args,
			...(env ? { env } : {}),
			defaultApprovalMode: approvalMode,
			version: entry.version,
			description: entry.description,
			...(entry.icon ? { icon: entry.icon } : {}),
			...(entry.website ? { website: entry.website } : {}),
			...(entry.repository ? { repository: entry.repository } : {}),
			...(entry.authors ? { authors: entry.authors } : {}),
			...(entry.license ? { license: entry.license } : {}),
			installSource: "registry",
			installMethod: method,
			...(installDir ? { installDir } : {}),
		});

		if (existing?.installDir && existing.installDir !== installDir) {
			const prevResolved = resolve(existing.installDir);
			const rootResolved = resolve(this.agentsRootDir);
			const rel = relative(rootResolved, prevResolved);
			if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
				await rm(prevResolved, { recursive: true, force: true }).catch(() => undefined);
			}
		}

		return config;
	}

	private async downloadAndExtractBinary(
		agentId: string,
		version: string,
		target: AcpBinaryDistributionTarget,
		options: { allowUnverified?: boolean } = {},
	): Promise<{ installDir: string; commandPath: string }> {
		const url = assertSafeHttpUrl(target.archive);
		if (!target.sha256) {
			if (!options.allowUnverified) {
				throw new ExternalAgentsValidationError(
					"バイナリアーカイブに SHA-256 チェックサムが指定されていないため、インストールを中止しました。",
				);
			}
		} else if (!/^[a-f0-9]{64}$/.test(target.sha256)) {
			throw new ExternalAgentsValidationError(`SHA-256 チェックサムの形式が不正です: ${target.sha256}`);
		}
		const safeVersion = version.replace(/[^a-zA-Z0-9._-]/g, "_") || "latest";
		const installDir = join(this.agentsRootDir, agentId, safeVersion);
		const stagingDir = join(this.agentsRootDir, `.staging-${agentId}-${randomUUID()}`);
		const tempFile = join(this.agentsRootDir, `.download-${agentId}-${randomUUID()}`);

		await mkdir(this.agentsRootDir, { recursive: true });
		try {
			const response = await fetch(url.href, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
			if (!response.ok) {
				throw new ExternalAgentsValidationError(
					`ダウンロードに失敗しました (HTTP ${response.status}): ${url.href}`,
				);
			}
			const downloaded = await streamDownloadToFile(response, tempFile, this.maxDownloadBytes);
			if (target.sha256 && downloaded.sha256 !== target.sha256) {
				throw new ExternalAgentsValidationError(
					`SHA-256 チェックサムが一致しません (expected ${target.sha256}, got ${downloaded.sha256})`,
				);
			}

			await mkdir(stagingDir, { recursive: true });

			const magic = downloaded.headerBytes;
			const lowerPath = url.pathname.toLowerCase();
			const isGzip =
				(magic.length >= 2 && magic[0] === 0x1f && magic[1] === 0x8b) ||
				lowerPath.endsWith(".tar.gz") ||
				lowerPath.endsWith(".tgz");
			const isBzip2 =
				(magic.length >= 3 && magic[0] === 0x42 && magic[1] === 0x5a && magic[2] === 0x68) ||
				lowerPath.endsWith(".tar.bz2") ||
				lowerPath.endsWith(".tbz2");
			const isXz =
				(magic.length >= 6 &&
					magic[0] === 0xfd &&
					magic[1] === 0x37 &&
					magic[2] === 0x7a &&
					magic[3] === 0x58 &&
					magic[4] === 0x5a &&
					magic[5] === 0x00) ||
				lowerPath.endsWith(".tar.xz");
			const isZip = (magic.length >= 4 && magic[0] === 0x50 && magic[1] === 0x4b) || lowerPath.endsWith(".zip");

			if (isGzip) {
				await validateTarArchiveEntries("z", tempFile);
				await execFileAsync("tar", ["-xzf", tempFile, "-C", stagingDir], { maxBuffer: EXTRACT_MAX_BUFFER });
			} else if (isBzip2) {
				await validateTarArchiveEntries("j", tempFile);
				await execFileAsync("tar", ["-xjf", tempFile, "-C", stagingDir], { maxBuffer: EXTRACT_MAX_BUFFER });
			} else if (isXz) {
				await validateTarArchiveEntries("J", tempFile);
				await execFileAsync("tar", ["-xJf", tempFile, "-C", stagingDir], { maxBuffer: EXTRACT_MAX_BUFFER });
			} else if (isZip) {
				await validateZipArchiveEntries(tempFile);
				if (process.platform === "win32") {
					try {
						await execFileAsync("tar", ["-xf", tempFile, "-C", stagingDir], { maxBuffer: EXTRACT_MAX_BUFFER });
					} catch {
						const zipPath = `${tempFile}.zip`;
						await copyFile(tempFile, zipPath);
						try {
							await execFileAsync(
								"powershell.exe",
								[
									"-NoProfile",
									"-NonInteractive",
									"-Command",
									"Expand-Archive -LiteralPath $env:HSC_ZIP_SRC -DestinationPath $env:HSC_ZIP_DST -Force",
								],
								{
									maxBuffer: EXTRACT_MAX_BUFFER,
									env: { ...process.env, HSC_ZIP_SRC: zipPath, HSC_ZIP_DST: stagingDir },
								},
							);
						} finally {
							await rm(zipPath, { force: true }).catch(() => undefined);
						}
					}
				} else {
					try {
						await execFileAsync("unzip", ["-oq", tempFile, "-d", stagingDir], { maxBuffer: EXTRACT_MAX_BUFFER });
					} catch {
						await execFileAsync("python3", ["-m", "zipfile", "-e", tempFile, stagingDir], {
							maxBuffer: EXTRACT_MAX_BUFFER,
						});
					}
				}
			} else {
				const destName = basename(target.cmd.replace(/^\.[\\/]/, "")) || agentId;
				await copyFile(tempFile, join(stagingDir, destName));
			}

			await assertExtractedTreeConfined(stagingDir);
			const stagedBinary = await resolveConfinedBinary(stagingDir, target.cmd);
			if (process.platform !== "win32") {
				await chmod(stagedBinary, 0o755);
			}

			await rm(installDir, { recursive: true, force: true });
			await mkdir(dirname(installDir), { recursive: true });
			await rename(stagingDir, installDir);
			const commandPath = await resolveConfinedBinary(installDir, target.cmd);
			return { installDir, commandPath };
		} finally {
			await rm(tempFile, { force: true }).catch(() => undefined);
			await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}
