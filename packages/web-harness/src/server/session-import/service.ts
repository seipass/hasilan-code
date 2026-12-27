import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";
import {
	type ImportContent,
	type ImportedTranscript,
	SESSION_IMPORT_SOURCES,
	type SessionDiscovery,
	type SessionDiscoveryRequest,
	type SessionImportCandidate,
	type SessionImportPreview,
	type SessionImportScanRootStatus,
	type SessionImportSource,
	type SessionImportSummary,
	type SessionImportWorkspaceMatch,
} from "../../shared/session-import.ts";
import { HarnessError } from "../session-registry.ts";
import { parseAntigravityTranscript, parseAntigravityWorkspacePaths } from "./antigravity.ts";
import {
	codexUserText,
	contentText,
	type JsonRecord,
	jsonLines,
	record,
	string,
	timestamp,
	workspaceMatch,
} from "./common.ts";
import { parseClaude, parseCodex, parseDeepSeek, parseOhMyPi } from "./jsonl-formats.ts";
import { parseGrok, parseOpenCode } from "./other-formats.ts";

const HEADER_BYTES = 64 * 1024;
/** When line 1 exceeds 64 KiB, stream lines up to these bounds to recover header metadata. */
const HEADER_STREAM_MAX_BYTES = 8 * 1024 * 1024;
const HEADER_STREAM_MAX_LINES = 500;
const OPENCODE_DISCOVERY_MAX_BYTES = 16 * 1024 * 1024;
/** Compressed archives are decoded in memory, so cap the bytes read for a header scan. */
const COMPRESSED_HEAD_BYTES = 4 * 1024 * 1024;
const MAX_CANDIDATES = 500;
const MAX_ROOT_VISITED = 20_000;
const MAX_CACHED_CANDIDATES = 4000;
const DISCOVER_DB_TIMEOUT_MS = 30_000;
const READ_DB_TIMEOUT_MS = 60_000;
const MAX_STDERR_BYTES = 2048;
const CODEX_TITLE_CACHE_TTL_MS = 10_000;
const decompress = promisify(zstdDecompress);
interface CandidateFile {
	path: string;
	modified: number;
}
interface Candidate extends SessionImportCandidate {
	path: string;
	files: CandidateFile[];
	expires: number;
	database?: boolean;
}
interface CodexTitleCacheEntry {
	signature: string;
	expires: number;
	titles: Map<string, string>;
}
export interface SessionImportOptions {
	home?: string;
	env?: NodeJS.ProcessEnv;
}
export interface SessionDatabaseReadOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

export function sessionImportPaths(
	source: SessionImportSource,
	home = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	switch (source) {
		case "antigravity": {
			const roots: string[] = [];
			if (env.ANTIGRAVITY_HOME?.trim()) roots.push(resolve(env.ANTIGRAVITY_HOME.trim()));
			roots.push(join(home, ".gemini", "antigravity-cli"), join(home, ".gemini", "antigravity"));
			return roots;
		}
		case "codex": {
			const root = env.CODEX_HOME || join(home, ".codex");
			return [join(root, "sessions"), join(root, "archived_sessions")];
		}
		case "claude-code":
			return [join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects")];
		case "grok-build":
			return [join(env.GROK_HOME || join(home, ".grok"), "sessions")];
		case "deepseek-harness":
			return [join(env.DSH_HOME || join(home, ".dsh"), "sessions")];
		case "opencode": {
			const root = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode");
			return env.OPENCODE_DB === ":memory:" ? [] : env.OPENCODE_DB ? [resolve(root, env.OPENCODE_DB)] : [root];
		}
		case "oh-my-pi": {
			const profile = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim();
			if (profile && !/^[a-zA-Z0-9_-]+$/.test(profile))
				throw new HarnessError("oh my pi のプロファイル名が不正です。");
			const config = resolve(home, env.PI_CONFIG_DIR || ".omp");
			const agent = profile
				? join(config, "profiles", profile, "agent")
				: env.PI_CODING_AGENT_DIR || join(config, "agent");
			const roots = [join(agent, "sessions")];
			if (env.XDG_DATA_HOME && !env.PI_CODING_AGENT_DIR)
				roots.push(join(env.XDG_DATA_HOME, "omp", ...(profile ? ["profiles", profile] : []), "sessions"));
			return roots;
		}
	}
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}
function within(root: string, path: string): boolean {
	const child = relative(root, path);
	return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`));
}

/** Header reads are bounded for discovery; importing never truncates a transcript. */
async function readHead(file: Awaited<ReturnType<typeof open>>, bytes: number): Promise<Buffer> {
	const buffer = Buffer.alloc(bytes);
	const { bytesRead } = await file.read(buffer, 0, bytes, 0);
	return buffer.subarray(0, bytesRead);
}

async function readTranscript(path: string, head = false): Promise<string> {
	if ((await realpath(path)) !== path || (await lstat(path)).isSymbolicLink())
		throw new HarnessError("履歴の保存先が変更されました。再読み込みしてください。", 409);
	const file = await open(path, "r");
	try {
		const info = await file.stat();
		if (!info.isFile()) throw new HarnessError("履歴にはファイルを指定してください。");
		if (/\.(zst|zstd)$/.test(path)) {
			// Discovery only needs the header: decompressing a multi-hundred-MB archive to read it
			// made listing the Codex history take seconds.
			const source = head ? await readHead(file, Math.min(info.size, COMPRESSED_HEAD_BYTES)) : await file.readFile();
			const chunks: Buffer[] = [];
			let offset = 0;
			let length = 0;
			while (offset < source.length) {
				// Node currently decodes one frame. `info` reports exactly how many input bytes it consumed.
				// Node's declarations omit the info-result overload, so validate its runtime shape here.
				const raw: unknown = await decompress(source.subarray(offset), {
					info: true,
				});
				const decoded = record(raw);
				const consumed = record(decoded.engine).bytesWritten;
				if (
					!Buffer.isBuffer(decoded.buffer) ||
					!Number.isSafeInteger(consumed) ||
					Number(consumed) <= 0 ||
					Number(consumed) > source.length - offset
				)
					throw new HarnessError("圧縮履歴のフレームを読み込めません。");
				length += decoded.buffer.length;
				offset += Number(consumed);
				chunks.push(decoded.buffer);
				if (head && (length >= HEADER_BYTES || chunks.length >= 8)) break;
			}
			return Buffer.concat(chunks)
				.subarray(0, head ? HEADER_BYTES : length)
				.toString("utf8");
		}
		const stream = file.createReadStream({ autoClose: false });
		const chunks: Buffer[] = [];
		let length = 0;
		try {
			for await (const raw of stream) {
				const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
				length += chunk.length;
				chunks.push(chunk);
				if (head && length >= HEADER_BYTES) break;
			}
		} finally {
			stream.destroy();
		}
		return Buffer.concat(chunks)
			.subarray(0, head ? HEADER_BYTES : length)
			.toString("utf8");
	} finally {
		await file.close();
	}
}

async function readHeaderRows(path: string, source: SessionImportSource): Promise<JsonRecord[]> {
	const file = await open(path, "r");
	try {
		const info = await file.stat();
		if (!info.isFile()) return [];
		const stream = file.createReadStream({ autoClose: false });
		let readBytes = 0;
		stream.on("data", (chunk) => {
			readBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
		});
		const lines = createInterface({ input: stream, crlfDelay: Infinity });
		const rows: JsonRecord[] = [];
		let lineCount = 0;
		let foundMeta = false;
		try {
			for await (let line of lines) {
				lineCount++;
				if (lineCount === 1) line = line.replace(/^\uFEFF/, "");
				if (line.trim()) {
					try {
						const entry = record(JSON.parse(line));
						if (Object.keys(entry).length) {
							rows.push(entry);
							if (source === "codex" && entry.type === "session_meta") foundMeta = true;
							else if ((source === "oh-my-pi" || source === "deepseek-harness") && entry.type === "session")
								foundMeta = true;
							else if (
								source === "claude-code" &&
								entry.type === "user" &&
								!entry.isSidechain &&
								string(entry.cwd)
							)
								foundMeta = true;
							else if (source === "grok-build" && string(record(entry.params).sessionId)) foundMeta = true;
						}
					} catch {
						// Ignore truncated/corrupt lines during discovery header fallback.
					}
				}
				if (foundMeta && (readBytes >= HEADER_BYTES || lineCount >= 20)) break;
				if (readBytes >= HEADER_STREAM_MAX_BYTES || lineCount >= HEADER_STREAM_MAX_LINES) break;
			}
		} finally {
			lines.close();
			stream.destroy();
		}
		return rows;
	} finally {
		await file.close();
	}
}

export function readSessionDatabase(
	path: string,
	source: "codex" | "opencode" | "antigravity",
	sessionId?: string,
	options?: SessionDatabaseReadOptions,
): Promise<unknown> {
	return new Promise((resolveRead, reject) => {
		if (options?.signal?.aborted) {
			reject(new HarnessError("セッションのデータベース読み込みが中断されました。", 499));
			return;
		}
		let received = false;
		let settled = false;
		let stderrTail = "";
		const worker = new URL(
			import.meta.url.endsWith(".ts") ? "./sqlite-reader.ts" : "./sqlite-reader.js",
			import.meta.url,
		);
		const child = fork(fileURLToPath(worker), {
			execArgv: ["--disable-warning=ExperimentalWarning"],
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		});
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderrTail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (stderrTail.length > MAX_STDERR_BYTES) stderrTail = stderrTail.slice(-MAX_STDERR_BYTES);
		});
		const timeoutMs = options?.timeoutMs ?? (sessionId ? READ_DB_TIMEOUT_MS : DISCOVER_DB_TIMEOUT_MS);
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = () => {
			child.kill();
			finish(() => reject(new HarnessError("セッションのデータベース読み込みが中断されました。", 499)));
		};
		options?.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => {
			child.kill();
			finish(() =>
				reject(
					new HarnessError(
						sessionId
							? "セッションのデータベース読み込みがタイムアウトしました。"
							: "セッション一覧のデータベース読み込みがタイムアウトしました。",
						408,
					),
				),
			);
		}, timeoutMs);
		child.once("message", (raw: unknown) => {
			received = true;
			const reply = record(raw);
			finish(() => {
				if (string(reply.error)) reject(new HarnessError(String(reply.error)));
				else resolveRead(reply.result);
			});
		});
		child.once("error", (error) => {
			finish(() => reject(error));
		});
		child.once("exit", (code) => {
			if (!received || code !== 0) {
				const detail = stderrTail.trim();
				finish(() =>
					reject(
						new HarnessError(
							detail
								? `セッションのデータベースを読み込めませんでした: ${detail.slice(0, 300)}`
								: "セッションのデータベースを読み込めませんでした。",
						),
					),
				);
			}
		});
		child.send({ path, source, op: sessionId ? "read" : "list", sessionId });
	});
}

export class SessionImportService {
	private readonly options: SessionImportOptions;
	private readonly candidates = new Map<string, Candidate>();
	private readonly codexTitleCache = new Map<string, CodexTitleCacheEntry>();
	constructor(options: SessionImportOptions = {}) {
		this.options = options;
	}
	paths(source: SessionImportSource): string[] {
		return sessionImportPaths(source, this.options.home, this.options.env);
	}
	private codexRootForPath(customPath?: string): string {
		if (!customPath) return dirname(this.paths("codex")[0]);
		let current = resolve(customPath);
		for (let depth = 0; depth < 6; depth++) {
			const name = basename(current);
			if (name === "sessions" || name === "archived_sessions") return dirname(current);
			const parent = dirname(current);
			if (parent === current) break;
			current = parent;
		}
		return dirname(this.paths("codex")[0]);
	}
	private async codexTitles(
		warnings: string[],
		rootOverride?: string,
		signal?: AbortSignal,
	): Promise<Map<string, string>> {
		const root = rootOverride ? resolve(rootOverride) : dirname(this.paths("codex")[0]);
		let databases: string[] = [];
		try {
			databases = (await readdir(root))
				.filter((name) => /^state_\d+\.sqlite$/.test(name))
				.sort((a, b) => Number(/\d+/.exec(b)?.[0]) - Number(/\d+/.exec(a)?.[0]));
		} catch (error) {
			if (missing(error)) return new Map();
		}
		const sigParts: string[] = [];
		for (const name of databases) {
			const info = await stat(join(root, name)).catch(() => undefined);
			if (info) sigParts.push(`${name}:${info.mtimeMs}:${info.size}`);
		}
		const indexPath = join(root, "session_index.jsonl");
		const indexInfo = await stat(indexPath).catch(() => undefined);
		if (indexInfo) sigParts.push(`index:${indexInfo.mtimeMs}:${indexInfo.size}`);
		const signature = sigParts.join("|");
		const cached = this.codexTitleCache.get(root);
		if (cached && cached.signature === signature && cached.expires > Date.now()) {
			return cached.titles;
		}
		const titles = new Map<string, string>();
		const customTitles = new Set<string>();
		let dbReadError = false;
		for (const name of databases) {
			try {
				const rows = await readSessionDatabase(join(root, name), "codex", undefined, { signal });
				if (Array.isArray(rows)) {
					for (const raw of rows) {
						const row = record(raw);
						const id = string(row.id);
						const title = string(row.name) ?? string(row.title);
						if (id && title) titles.set(id, title);
						if (id && string(row.name)) customTitles.add(id);
					}
					dbReadError = false;
					break;
				}
			} catch (error) {
				if (!missing(error)) dbReadError = true;
			}
		}
		if (dbReadError) warnings.push("Codex の会話名データベースを読み込めませんでした。");
		try {
			for (const row of jsonLines(await readTranscript(await realpath(indexPath)), warnings)) {
				const id = string(row.id);
				const title = string(row.thread_name);
				if (id && title && !customTitles.has(id)) titles.set(id, title);
			}
		} catch (error) {
			if (!missing(error)) warnings.push("Codex の会話名インデックスを読み込めませんでした。");
		}
		this.codexTitleCache.set(root, { signature, expires: Date.now() + CODEX_TITLE_CACHE_TTL_MS, titles });
		return titles;
	}
	private pruneCandidates(): void {
		const now = Date.now();
		for (const [id, candidate] of this.candidates) {
			if (candidate.expires < now) this.candidates.delete(id);
		}
		while (this.candidates.size > MAX_CACHED_CANDIDATES) {
			const oldest = this.candidates.keys().next().value;
			if (!oldest) break;
			this.candidates.delete(oldest);
		}
	}
	async discover(
		request: Omit<SessionDiscoveryRequest, "workspaceId">,
		workspacePath?: string,
		options?: { signal?: AbortSignal },
	): Promise<SessionDiscovery> {
		if (request.source === "all") {
			if (request.path) {
				throw new HarnessError("すべてのハーネスを同時に探索する場合は保存先パスを指定できません。", 400);
			}
			const sourceList = SESSION_IMPORT_SOURCES.map((entry) => entry.id);
			const results: SessionDiscovery[] = [];
			let cursor = 0;
			await Promise.all(
				Array.from({ length: Math.min(3, sourceList.length) }, async () => {
					while (cursor < sourceList.length) {
						const source = sourceList[cursor++];
						if (options?.signal?.aborted) break;
						try {
							results.push(
								await this.discover(
									{
										source,
										includeAllWorkspaces: request.includeAllWorkspaces,
									},
									workspacePath,
									options,
								),
							);
						} catch (error) {
							if (options?.signal?.aborted) break;
							const message = error instanceof Error ? error.message : String(error);
							let fallbackPaths: string[] = [];
							try {
								fallbackPaths = this.paths(source);
							} catch {
								// Keep empty paths when source path resolution itself failed (e.g. invalid env profile).
							}
							results.push({
								candidates: [],
								paths: fallbackPaths,
								warnings: [`${source} の探索に失敗しました: ${message}`],
								truncated: false,
								roots: (fallbackPaths.length ? fallbackPaths : [`(${source})`]).map((path) => ({
									source,
									path,
									exists: false,
									readable: false,
									scannedFiles: 0,
									errorCount: 1,
									truncated: false,
									error: message,
								})),
								sourceCounts: {},
							});
						}
					}
				}),
			);
			const allCandidates: SessionImportCandidate[] = [];
			const allPaths: string[] = [];
			const allRoots: SessionImportScanRootStatus[] = [];
			const allWarnings: string[] = [];
			let truncated = false;
			for (const result of results) {
				allPaths.push(...result.paths);
				if (result.roots) allRoots.push(...result.roots);
				allWarnings.push(...result.warnings);
				if (result.truncated) truncated = true;
				for (const candidate of result.candidates) allCandidates.push(candidate);
			}
			const sortedCandidates = allCandidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
			if (sortedCandidates.length > MAX_CANDIDATES) truncated = true;
			const finalCandidates = sortedCandidates.slice(0, MAX_CANDIDATES);
			const sourceCounts: Partial<Record<SessionImportSource, number>> = {};
			for (const candidate of finalCandidates) {
				sourceCounts[candidate.source] = (sourceCounts[candidate.source] ?? 0) + 1;
			}
			if (truncated) {
				allWarnings.unshift(
					workspacePath && !request.includeAllWorkspaces
						? `このワークスペースの最新${MAX_CANDIDATES}件を表示しています。古い会話はハーネスや保存先を絞って再検索してください。`
						: `最新${MAX_CANDIDATES}件を表示しています。古い会話はハーネスや保存先を絞って再検索してください。`,
				);
			}
			return {
				candidates: finalCandidates,
				paths: allPaths,
				warnings: [...new Set(allWarnings)].slice(0, 30),
				truncated,
				roots: allRoots,
				sourceCounts,
			};
		}
		const source = request.source;
		const paths = request.path
			? [
					request.path.startsWith("~/") || request.path.startsWith("~\\")
						? join(this.options.home ?? homedir(), request.path.slice(2))
						: request.path,
				]
			: this.paths(source);
		if (paths.some((path) => !isAbsolute(path)))
			throw new HarnessError("保存先にはサーバー上の絶対パスを指定してください。");
		this.pruneCandidates();
		const criticalWarnings: string[] = [];
		const fileWarnings = new Map<string, string>();
		const roots: SessionImportScanRootStatus[] = [];
		const resolvedWorkspace = workspacePath ? await realpath(workspacePath).catch(() => undefined) : undefined;
		const codexTitles =
			source === "codex"
				? await this.codexTitles(
						criticalWarnings,
						request.path ? this.codexRootForPath(request.path) : undefined,
						options?.signal,
					)
				: undefined;
		const files: CandidateFile[] = [];
		let anyTruncated = false;
		const scanRoot = async (rawRoot: string): Promise<void> => {
			const rootPath = resolve(rawRoot);
			const rootStatus: SessionImportScanRootStatus = {
				source,
				path: rootPath,
				exists: true,
				readable: true,
				scannedFiles: 0,
				errorCount: 0,
				truncated: false,
			};
			roots.push(rootStatus);
			let visited = 0;
			const scan = async (path: string, depth: number): Promise<void> => {
				if (visited >= MAX_ROOT_VISITED || depth > 6) {
					rootStatus.truncated = true;
					anyTruncated = true;
					return;
				}
				visited++;
				let info: Stats;
				try {
					info = await lstat(path);
				} catch (error) {
					if (depth === 0 && missing(error)) {
						rootStatus.exists = false;
						rootStatus.readable = false;
						if (request.path) throw error;
						return;
					}
					rootStatus.errorCount++;
					if (depth === 0) {
						rootStatus.readable = false;
						rootStatus.error = error instanceof Error ? error.message : String(error);
						if (request.path) throw error;
						criticalWarnings.push(`保存先を読み込めません: ${rootPath}`);
					}
					return;
				}
				if (info.isSymbolicLink()) {
					if (depth === 0) {
						rootStatus.readable = false;
						rootStatus.error = "シンボリックリンクの保存先は探索対象外です。";
						criticalWarnings.push(`保存先がシンボリックリンクのためスキップしました: ${rootPath}`);
					}
					return;
				}
				if (info.isDirectory()) {
					let entries: Dirent[];
					try {
						entries = await readdir(path, { withFileTypes: true });
					} catch (error) {
						rootStatus.errorCount++;
						if (depth === 0) {
							rootStatus.readable = false;
							rootStatus.error = error instanceof Error ? error.message : String(error);
							if (request.path) throw error;
							criticalWarnings.push(`保存先を読み込めません: ${rootPath}`);
						}
						return;
					}
					for (const entry of entries) {
						if (
							["node_modules", ".git", "subagents", "compaction_checkpoints", "artifacts"].includes(
								entry.name,
							) ||
							entry.isSymbolicLink() ||
							(source === "antigravity" &&
								entry.isDirectory() &&
								(depth >= 1 ||
									[
										"brain",
										"log",
										"conversations",
										"cache",
										"annotations",
										"crashes",
										"plugin_data",
										"implicit",
										"builtin",
										"updater",
										"bin",
										"lib",
									].includes(entry.name)))
						)
							continue;
						await scan(join(path, entry.name), depth + 1);
						if (visited >= MAX_ROOT_VISITED) {
							rootStatus.truncated = true;
							anyTruncated = true;
							break;
						}
					}
				} else if (info.isFile()) {
					rootStatus.scannedFiles++;
					const name = basename(path);
					const accept =
						source === "grok-build"
							? name === "summary.json" || name === "chat_history.jsonl" || name === "updates.jsonl"
							: source === "antigravity"
								? name === "conversation_summaries.db"
								: source === "opencode"
									? /\.(db|sqlite|sqlite3|json)$/i.test(name) ||
										paths.some((root) => resolve(root) === resolve(path))
									: source === "deepseek-harness"
										? /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(name)
										: /\.jsonl(?:\.zst)?$/.test(name);
					if (accept) {
						try {
							files.push({ path: await realpath(path), modified: info.mtimeMs });
						} catch {
							rootStatus.errorCount++;
						}
					}
				}
			};
			try {
				await scan(rootPath, 0);
			} catch (error) {
				if (request.path) {
					throw new HarnessError(
						`保存先を読み込めません: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				rootStatus.readable = false;
				rootStatus.error = error instanceof Error ? error.message : String(error);
				criticalWarnings.push(`保存先を読み込めません: ${rootPath}`);
			}
			if (rootStatus.truncated) {
				criticalWarnings.push("探索範囲を制限しました。見つからない会話は保存先を絞って再検索してください。");
			}
			if (rootStatus.errorCount > 0 && rootStatus.readable) {
				criticalWarnings.push(
					`一部のディレクトリまたはファイルを読み込めませんでした (${rootPath}: ${rootStatus.errorCount} 件)。`,
				);
			}
		};
		for (const path of paths) await scanRoot(path);
		const grouped = new Map<string, CandidateFile>();
		for (const file of files) {
			const key =
				source === "grok-build"
					? dirname(file.path)
					: source === "deepseek-harness"
						? dirname(file.path)
						: file.path.replace(/\.zst$/, "");
			const previous = grouped.get(key);
			if (!previous) {
				grouped.set(key, file);
				continue;
			}
			if (source === "grok-build") {
				const rank = (path: string) =>
					basename(path) === "summary.json" ? 3 : basename(path) === "updates.jsonl" ? 2 : 1;
				if (rank(file.path) > rank(previous.path)) grouped.set(key, file);
			} else if (source === "deepseek-harness") {
				const version = (path: string) => Number(/session\.v(\d+)/.exec(path)?.[1] ?? 0);
				if (
					version(file.path) > version(previous.path) ||
					(version(file.path) === version(previous.path) && !file.path.endsWith(".zstd"))
				)
					grouped.set(key, file);
			} else if (!file.path.endsWith(".zst")) grouped.set(key, file);
		}
		const sorted = [...grouped.values()].sort((a, b) => b.modified - a.modified);
		const summaries: SessionImportCandidate[] = [];
		const scopedToWorkspace = Boolean(workspacePath && !request.includeAllWorkspaces);
		const inspect = async (file: CandidateFile): Promise<void> => {
			if (summaries.length >= MAX_CANDIDATES) {
				anyTruncated = true;
				return;
			}
			try {
				let database = false;
				if (source === "antigravity") {
					const rows = await readSessionDatabase(file.path, "antigravity", undefined, { signal: options?.signal });
					if (!Array.isArray(rows)) throw new Error("Invalid Antigravity session index");
					for (const raw of rows) {
						const row = record(raw);
						const sessionId = string(row.conversation_id) ?? "";
						if (!sessionId) continue;
						const wsPaths = parseAntigravityWorkspacePaths(row.workspace_uris);
						let matchedCwd: string | undefined = wsPaths[0];
						let wsMatch: SessionImportWorkspaceMatch | undefined;
						if (workspacePath) {
							let bestMatch: SessionImportWorkspaceMatch = "missing";
							for (const candidateCwd of wsPaths) {
								const match = await workspaceMatch(candidateCwd, workspacePath, resolvedWorkspace);
								if (match === "exact") {
									bestMatch = "exact";
									matchedCwd = candidateCwd;
									break;
								}
								if (match === "mismatch" && bestMatch === "missing") {
									bestMatch = "mismatch";
									matchedCwd = candidateCwd;
								}
							}
							wsMatch = bestMatch;
							if (scopedToWorkspace && wsMatch !== "exact") continue;
						}
						if (summaries.length >= MAX_CANDIDATES) {
							anyTruncated = true;
							break;
						}
						this.remember(
							summaries,
							source,
							file,
							[],
							sessionId,
							string(row.title) || string(row.preview),
							matchedCwd,
							row.last_modified_time,
							true,
							wsMatch,
						);
					}
					return;
				}
				if (source === "opencode") {
					const handle = await open(file.path, "r");
					try {
						const signature = Buffer.alloc(16);
						await handle.read(signature, 0, 16, 0);
						database = signature.equals(Buffer.from("SQLite format 3\0"));
					} finally {
						await handle.close();
					}
				}
				if (database) {
					const rows = await readSessionDatabase(file.path, "opencode", undefined, { signal: options?.signal });
					if (!Array.isArray(rows)) throw new Error("Invalid OpenCode session index");
					for (const raw of rows) {
						const row = record(raw);
						const cwdStr = string(row.directory);
						let wsMatch: SessionImportWorkspaceMatch | undefined;
						if (workspacePath) {
							wsMatch = await workspaceMatch(cwdStr, workspacePath, resolvedWorkspace);
							if (scopedToWorkspace && wsMatch !== "exact") continue;
						}
						if (summaries.length >= MAX_CANDIDATES) {
							anyTruncated = true;
							break;
						}
						this.remember(
							summaries,
							source,
							file,
							[],
							string(row.id) ?? "",
							row.title,
							row.directory,
							row.time_updated,
							true,
							wsMatch,
						);
					}
					return;
				}
				const isJson = file.path.endsWith(".json");
				if (isJson) {
					const fileInfo = await stat(file.path);
					if (fileInfo.size > OPENCODE_DISCOVERY_MAX_BYTES) {
						fileWarnings.set(
							file.path,
							`${basename(file.path)}: ファイルが大きすぎるため一覧探索をスキップしました。直接指定してください。`,
						);
						return;
					}
				}
				const head = await readTranscript(file.path, !isJson);
				let meta: JsonRecord = {};
				let title: unknown;
				let cwd: unknown;
				let externalId: unknown;
				if (isJson) {
					const value = record(JSON.parse(head.replace(/^\uFEFF/, "")));
					meta = record(value.info);
					externalId = meta.id;
					title = value.generated_title ?? value.session_summary ?? meta.title;
					cwd = record(meta.location).directory ?? meta.directory ?? meta.cwd;
				} else {
					let rows = jsonLines(head, [], true);
					const extractMeta = (entries: JsonRecord[]) => {
						if (source === "codex") {
							const found = record(entries.find((entry) => entry.type === "session_meta")?.payload);
							return { meta: found, isSubagent: Boolean(record(found.source).subagent) };
						}
						if (source === "oh-my-pi" || source === "deepseek-harness") {
							return { meta: record(entries.find((entry) => entry.type === "session")), isSubagent: false };
						}
						if (source === "claude-code") {
							const firstMain = record(entries.find((entry) => entry.type === "user" && !entry.isSidechain));
							const withCwd = entries.find(
								(entry) => !entry.isSidechain && !entry.teamName && string(entry.cwd),
							);
							return {
								meta: {
									...firstMain,
									...(string(firstMain.cwd) ? {} : withCwd ? { cwd: withCwd.cwd } : {}),
									...(string(firstMain.sessionId)
										? {}
										: withCwd && string(withCwd.sessionId)
											? { sessionId: withCwd.sessionId }
											: {}),
								},
								isSubagent: false,
							};
						}
						if (source === "grok-build") {
							return {
								meta: record(entries.find((entry) => record(entry.params).sessionId)),
								isSubagent: false,
							};
						}
						return { meta: {}, isSubagent: false };
					};
					let extracted = extractMeta(rows);
					if (extracted.isSubagent) return;
					meta = extracted.meta;
					externalId = meta.id ?? meta.sessionId ?? record(meta.params).sessionId;
					cwd = meta.cwd;
					// Fallback: if the first 64 KiB didn't contain session metadata (e.g. >64 KiB line 1), stream further.
					if (
						!string(externalId) &&
						!/\.(zst|zstd)$/.test(file.path) &&
						Buffer.byteLength(head, "utf8") >= HEADER_BYTES
					) {
						rows = await readHeaderRows(file.path, source);
						extracted = extractMeta(rows);
						if (extracted.isSubagent) return;
						meta = extracted.meta;
						externalId = meta.id ?? meta.sessionId ?? record(meta.params).sessionId;
						cwd = meta.cwd;
					}
					title =
						(source === "codex" ? codexTitles?.get(String(externalId)) : undefined) ??
						rows.findLast((entry) => entry.type === "title")?.title ??
						rows.findLast((entry) => entry.type === "title_change")?.title ??
						meta.title ??
						rows.findLast((entry) => entry.type === "custom-title")?.customTitle ??
						(source === "claude-code" ? rows.findLast((entry) => entry.type === "summary")?.summary : undefined);
					if (!title)
						for (const row of rows) {
							const message = record(row.message ?? row.payload ?? row.data);
							if (row.type === "user" || row.type === "user/message" || message.role === "user") {
								const text = contentText(message.content, []);
								title = source === "codex" ? codexUserText(text) : string(text);
								if (title) break;
							}
						}
				}
				if (!string(externalId) && source === "grok-build") externalId = basename(dirname(file.path));
				if (!string(externalId)) return;
				let wsMatch: SessionImportWorkspaceMatch | undefined;
				if (workspacePath) {
					wsMatch = await workspaceMatch(string(cwd), workspacePath, resolvedWorkspace);
					if (scopedToWorkspace && wsMatch !== "exact") return;
				}
				this.remember(
					summaries,
					source,
					file,
					source === "codex" ? sorted : [],
					String(externalId),
					title,
					cwd,
					undefined,
					false,
					wsMatch,
				);
			} catch (error) {
				fileWarnings.set(
					file.path,
					`${basename(file.path)}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		};
		let next = 0;
		await Promise.all(
			Array.from({ length: Math.min(8, sorted.length) }, async () => {
				while (next < sorted.length && summaries.length < MAX_CANDIDATES) {
					const file = sorted[next++];
					await inspect(file);
				}
			}),
		);
		this.pruneCandidates();
		if (summaries.length >= MAX_CANDIDATES && next < sorted.length) anyTruncated = true;
		if (anyTruncated) {
			criticalWarnings.push(
				scopedToWorkspace
					? `このワークスペースの最新${MAX_CANDIDATES}件を表示しています。古い会話は保存先を絞って再検索してください。`
					: `最新${MAX_CANDIDATES}件を表示しています。古い会話は保存先を絞って再検索してください。`,
			);
		}
		const mergedWarnings = [...criticalWarnings, ...fileWarnings.values()];
		const ordered = summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_CANDIDATES);
		return {
			candidates: ordered,
			paths,
			warnings: [...new Set(mergedWarnings)].slice(0, 30),
			truncated: anyTruncated,
			roots,
			sourceCounts: ordered.length ? { [source]: ordered.length } : {},
		};
	}
	private remember(
		summaries: SessionImportCandidate[],
		source: SessionImportSource,
		file: CandidateFile,
		files: CandidateFile[],
		externalId: string,
		title: unknown,
		cwd: unknown,
		modified?: unknown,
		database = false,
		wsMatch?: SessionImportWorkspaceMatch,
	): void {
		const candidateId = createHash("sha256").update(`${source}\0${file.path}\0${externalId}`).digest("hex");
		const ms = timestamp(modified) ?? file.modified;
		const safeIso =
			Number.isFinite(ms) && Math.abs(ms) <= 8_640_000_000_000_000
				? new Date(ms).toISOString()
				: new Date().toISOString();
		const summary: SessionImportCandidate = {
			candidateId,
			source,
			sourceSessionId: externalId,
			title: (string(title) ?? externalId).replace(/\s+/g, " ").slice(0, 200),
			cwd: string(cwd),
			updatedAt: safeIso,
			...(wsMatch ? { workspaceMatch: wsMatch } : {}),
		};
		this.candidates.delete(candidateId);
		this.candidates.set(candidateId, {
			...summary,
			path: file.path,
			files,
			expires: Date.now() + 30 * 60 * 1000,
			database,
		});
		summaries.push(summary);
	}
	private candidate(id: string): Candidate {
		const candidate = this.candidates.get(id);
		if (!candidate || candidate.expires < Date.now()) {
			if (candidate) this.candidates.delete(id);
			throw new HarnessError("履歴一覧の有効期限が切れました。再読み込みしてください。", 404);
		}
		// Touch for LRU ordering so active previews are not evicted by unrelated discoveries.
		this.candidates.delete(id);
		this.candidates.set(id, candidate);
		return candidate;
	}
	private sanitizePreviewContent(blocks: ImportContent[] | undefined): ImportContent[] | undefined {
		if (!blocks?.length) return undefined;
		return blocks.map((block): ImportContent => {
			if (block.type === "attachment") {
				return {
					type: "attachment",
					kind: block.kind,
					name: block.name,
					mimeType: block.mimeType,
					...(block.referenceId ? { referenceId: block.referenceId } : {}),
					...(block.unavailable ? { unavailable: block.unavailable } : {}),
					...(block.url && /^https?:\/\//i.test(block.url) ? { url: block.url } : {}),
				};
			}
			if (block.type === "toolResult") {
				return {
					...block,
					content: this.sanitizePreviewContent(block.content) ?? [],
				};
			}
			if (block.type === "text" && block.text.length > 4000) {
				return { type: "text", text: block.text.slice(0, 4000) };
			}
			if (block.type === "thinking" && block.thinking.length > 4000) {
				return { ...block, thinking: block.thinking.slice(0, 4000) };
			}
			return block;
		});
	}
	async preview(id: string, options?: { signal?: AbortSignal }): Promise<SessionImportPreview> {
		const candidate = this.candidate(id);
		const { data, revision } = await this.read(id, undefined, options?.signal);
		let userMessageCount = 0;
		let assistantMessageCount = 0;
		let contextMessageCount = 0;
		let toolCallCount = 0;
		let attachmentCount = 0;
		let unavailableAttachmentCount = 0;
		const countBlocks = (blocks: ImportContent[] | undefined) => {
			if (!blocks) return;
			for (const block of blocks) {
				if (block.type === "toolCall") toolCallCount++;
				else if (block.type === "attachment") {
					attachmentCount++;
					const hasResolvableUrl =
						typeof block.url === "string" &&
						(/^data:([^;,]*)(;base64)?,([\s\S]*)$/.test(block.url) ||
							block.url.startsWith("file:") ||
							(block.url.length > 0 && !/^[a-z][a-z0-9+.-]*:/i.test(block.url)));
					if (
						block.unavailable ||
						(!block.data && !block.path && block.text === undefined && !block.referenceId && !hasResolvableUrl)
					) {
						unavailableAttachmentCount++;
					}
				} else if (block.type === "toolResult") {
					countBlocks(block.content);
				}
			}
		};
		for (const message of data.messages) {
			if (message.role === "user") userMessageCount++;
			else if (message.role === "assistant") assistantMessageCount++;
			else contextMessageCount++;
			countBlocks(message.content);
		}
		const archivedMessageCount =
			data.records?.reduce((count, entry) => count + entry.messages.length, 0) ?? data.messages.length;
		const nonContext = data.messages.filter((message) => message.role !== "context");
		const sliced = nonContext.slice(-12);
		const previewTruncated =
			nonContext.length > sliced.length || sliced.some((message) => message.text.length > 4000);
		const summary: SessionImportSummary = {
			activeMessageCount: data.messages.length,
			archivedMessageCount,
			userMessageCount,
			assistantMessageCount,
			contextMessageCount,
			toolCallCount,
			attachmentCount,
			unavailableAttachmentCount,
			previewTruncated,
		};
		return {
			candidateId: id,
			source: data.source,
			sourceSessionId: data.sourceSessionId,
			title: data.title,
			cwd: data.cwd,
			updatedAt: candidate.updatedAt,
			...(candidate.workspaceMatch ? { workspaceMatch: candidate.workspaceMatch } : {}),
			revision,
			messageCount: archivedMessageCount,
			messages: sliced.map((message) => ({
				role: message.role,
				timestamp: message.timestamp,
				text: message.text.slice(0, 4000),
				...(message.content?.length ? { content: this.sanitizePreviewContent(message.content) } : {}),
			})),
			warnings: data.warnings,
			summary,
		};
	}
	async read(
		id: string,
		expectedRevision?: string,
		signal?: AbortSignal,
	): Promise<{ data: ImportedTranscript; revision: string }> {
		const candidate = this.candidate(id);
		const warnings: string[] = [];
		const digest = createHash("sha256");
		const read = async (path: string): Promise<string> => {
			const text = await readTranscript(path);
			digest.update(path).update("\0").update(text);
			return text;
		};
		const readEntries = async (path: string): Promise<JsonRecord[]> => {
			if (/\.(zst|zstd)$/.test(path)) return jsonLines(await read(path), warnings);
			if ((await realpath(path)) !== path || (await lstat(path)).isSymbolicLink())
				throw new HarnessError("履歴の保存先が変更されました。再読み込みしてください。", 409);
			const file = await open(path, "r");
			try {
				if (!(await file.stat()).isFile()) throw new HarnessError("履歴にはファイルを指定してください。");
				digest.update(path).update("\0");
				const stream = file.createReadStream({ autoClose: false });
				let endsWithNewline = false;
				stream.on("data", (chunk) => {
					const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
					digest.update(bytes);
					if (bytes.length) endsWithNewline = bytes[bytes.length - 1] === 10;
				});
				const lines = createInterface({ input: stream, crlfDelay: Infinity });
				const entries: JsonRecord[] = [];
				let previous: string | undefined;
				let lineNumber = 0;
				const append = (line: string, last = false) => {
					lineNumber++;
					if (lineNumber === 1) line = line.replace(/^\uFEFF/, "");
					if (!line.trim()) return;
					try {
						const value = record(JSON.parse(line));
						if (!Object.keys(value).length) throw new Error("Expected a record");
						entries.push(value);
					} catch {
						if (last && !endsWithNewline) {
							warnings.push(
								"書き込み途中の最終行を除外しました。元のハーネスで保存を終えてから再読み込みできます。",
							);
							return;
						}
						throw new Error(`履歴の ${lineNumber} 行目が不正な JSON です。`);
					}
				};
				try {
					for await (const line of lines) {
						if (previous !== undefined) append(previous);
						previous = line;
					}
					if (previous !== undefined) append(previous, true);
				} finally {
					lines.close();
					stream.destroy();
				}
				return entries;
			} finally {
				await file.close();
			}
		};
		let data: ImportedTranscript;
		if (candidate.database) {
			if ((await realpath(candidate.path)) !== candidate.path)
				throw new HarnessError("保存先が変更されました。再読み込みしてください。", 409);
			if (candidate.source === "antigravity") {
				const snapshot = await readSessionDatabase(candidate.path, "antigravity", candidate.sourceSessionId, {
					signal,
				});
				digest.update(JSON.stringify(snapshot));
				data = parseAntigravityTranscript(snapshot, candidate.sourceSessionId, warnings);
			} else {
				const snapshot = await readSessionDatabase(candidate.path, "opencode", candidate.sourceSessionId, {
					signal,
				});
				const snapRecord = record(snapshot);
				if (Array.isArray(snapRecord.warnings)) {
					for (const item of snapRecord.warnings) {
						if (typeof item === "string" && item) warnings.push(item);
					}
				}
				digest.update(JSON.stringify(snapshot));
				data = parseOpenCode(snapshot, candidate.sourceSessionId, warnings);
			}
		} else if (candidate.source === "grok-build") {
			const root = dirname(candidate.path);
			const optional = async (name: string): Promise<string> => {
				try {
					return await read(join(root, name));
				} catch (error) {
					if (missing(error)) return "";
					throw error;
				}
			};
			const summary = record(JSON.parse(((await optional("summary.json")) || "{}").replace(/^\uFEFF/, "")));
			const updates = jsonLines(await optional("updates.jsonl"), warnings);
			const checkpoints = new Map<string, JsonRecord>();
			for (const entry of updates) {
				const update = record(record(entry.params).update ?? entry.update);
				if (update.sessionUpdate !== "compaction_checkpoint") continue;
				const path = string(update.checkpoint_file);
				if (
					!path ||
					!/^compaction_checkpoints\/[a-zA-Z0-9_-]+\.json$/.test(path) ||
					!within(root, resolve(root, path))
				)
					throw new HarnessError("Grok Build のチェックポイントのパスが不正です。");
				try {
					checkpoints.set(path, record(JSON.parse((await read(resolve(root, path))).replace(/^\uFEFF/, ""))));
				} catch (error) {
					if (!missing(error)) throw error;
					warnings.push(
						`Grok Build の以前のチェックポイント ${path} は本体が見つかりません。参照記録を保持します。`,
					);
				}
			}
			data = parseGrok(
				updates,
				summary,
				updates.length ? [] : jsonLines(await optional("chat_history.jsonl"), warnings),
				checkpoints,
				candidate.sourceSessionId,
				warnings,
			);
		} else if (candidate.source === "opencode")
			data = parseOpenCode(
				JSON.parse((await read(candidate.path)).replace(/^\uFEFF/, "")),
				candidate.sourceSessionId,
				warnings,
			);
		else {
			let entries = await readEntries(candidate.path);
			if (candidate.source === "codex") {
				const seen = new Set<string>([candidate.path]);
				let meta = record(entries.find((entry) => entry.type === "session_meta")?.payload);
				while (meta.history_base) {
					const base = record(meta.history_base);
					const parentId = string(base.thread_id);
					if (!parentId || !/^[a-zA-Z0-9-]+$/.test(parentId) || !Number.isSafeInteger(base.end_ordinal_exclusive))
						throw new HarnessError("Codex の継承元の指定が不正です。");
					const parent = candidate.files.find((file) => basename(file.path).includes(parentId));
					if (!parent || seen.has(parent.path))
						throw new HarnessError(
							"Codex の継承元が見つかりません。親セッションを含む保存フォルダーを指定してください。",
						);
					seen.add(parent.path);
					const prefix = (await readEntries(parent.path)).filter(
						(entry, index) => Number(entry.ordinal ?? index) < Number(base.end_ordinal_exclusive),
					);
					meta = record(prefix.find((entry) => entry.type === "session_meta")?.payload);
					entries = [
						...entries.filter((entry) => entry.type === "session_meta"),
						...prefix.filter((entry) => entry.type !== "session_meta"),
						...entries.filter((entry) => entry.type !== "session_meta"),
					];
				}
				data = parseCodex(entries, candidate.sourceSessionId, warnings);
				data.title =
					(await this.codexTitles(warnings, this.codexRootForPath(candidate.path), signal)).get(
						data.sourceSessionId,
					) ?? data.title;
				digest.update(data.title);
			} else if (candidate.source === "claude-code")
				data = parseClaude(entries, candidate.sourceSessionId, warnings);
			else if (candidate.source === "oh-my-pi") data = parseOhMyPi(entries, candidate.sourceSessionId, warnings);
			else data = parseDeepSeek(entries, candidate.sourceSessionId, warnings);
		}
		if (!data.messages.length) throw new HarnessError("取り込める会話メッセージがありません。");
		if (candidate.source === "deepseek-harness")
			data.attachmentRoot = join(dirname(this.paths("deepseek-harness")[0]), "attachments", "v1");
		data.warnings = [...new Set([...data.warnings, ...warnings])];
		const revision = digest.digest("hex");
		if (expectedRevision && revision !== expectedRevision)
			throw new HarnessError(
				"元のセッションが更新されました。プレビューを再読み込みしてから引き継いでください。",
				409,
			);
		return { data, revision };
	}
}
