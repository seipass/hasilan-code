import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { LspDiagnostic, LspHoverResult, LspLocation, LspServerStatus, LspSymbol } from "../../shared/lsp.ts";
import {
	filePathToUri,
	LspClient,
	type LspTextEdit,
	type LspWireLocation,
	type LspWireLocationLink,
	type LspWireWorkspaceEdit,
	uriToFilePath,
} from "./client.ts";
import { detectLspServers, findServerForPath, type LspServerConfig } from "./registry.ts";

const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const IDLE_SWEEP_INTERVAL_MS = 60 * 1000;
const DIAGNOSTICS_DEBOUNCE_MS = 150;
const MAX_REPORTED_DIAGNOSTICS = 20;

const SYMBOL_KIND_NAMES = new Map<number, string>([
	[1, "file"],
	[2, "module"],
	[3, "namespace"],
	[4, "package"],
	[5, "class"],
	[6, "method"],
	[7, "property"],
	[8, "field"],
	[9, "constructor"],
	[10, "enum"],
	[11, "interface"],
	[12, "function"],
	[13, "variable"],
	[14, "constant"],
	[15, "string"],
	[16, "number"],
	[17, "boolean"],
	[18, "array"],
	[19, "object"],
	[20, "key"],
	[21, "null"],
	[22, "enumMember"],
	[23, "struct"],
	[24, "event"],
	[25, "operator"],
	[26, "typeParameter"],
]);

interface WireRange {
	start: { line: number; character: number };
	end: { line: number; character: number };
}

interface WireDocumentSymbol {
	name: string;
	kind: number;
	range: WireRange;
	selectionRange?: WireRange;
	children?: WireDocumentSymbol[];
}

interface WireSymbolInformation {
	name: string;
	kind: number;
	containerName?: string;
	location: { uri: string; range: WireRange };
}

interface WireCommand {
	title: string;
	command: string;
	arguments?: unknown[];
}

export interface LspCodeAction {
	title: string;
	kind?: string;
	isPreferred?: boolean;
	edit?: LspWireWorkspaceEdit;
	command?: WireCommand;
}

interface WireHover {
	contents:
		| string
		| { language: string; value: string }
		| { kind: string; value: string }
		| (string | { language: string; value: string })[];
	range?: WireRange;
}

function comparableRoot(rootDir: string): string {
	const resolved = path.resolve(rootDir);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function poolKey(rootDir: string, serverId: string): string {
	return `${comparableRoot(rootDir)}\0${serverId}`;
}

function isEscapingRelative(rel: string): boolean {
	return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || path.isAbsolute(rel);
}

function isContainedIn(root: string, target: string): boolean {
	const rel = path.relative(comparableRoot(root), comparableRoot(target));
	return !isEscapingRelative(rel);
}

function isEnoent(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function resolveInsideRoot(
	rootDir: string,
	relativePath: string,
	allowMissing = false,
): Promise<{ relative: string; absolute: string }> {
	const canonicalRoot = await realpath(path.resolve(rootDir));
	const absolute = path.isAbsolute(relativePath)
		? path.resolve(relativePath)
		: path.resolve(canonicalRoot, relativePath);
	const rel = path.relative(comparableRoot(canonicalRoot), comparableRoot(absolute));
	if (isEscapingRelative(rel)) {
		throw new Error(`Path escapes workspace: ${relativePath}`);
	}
	let ancestor = absolute;
	while (true) {
		try {
			const canonical = await realpath(ancestor);
			if (!isContainedIn(canonicalRoot, canonical)) {
				throw new Error(`Symlink escapes workspace: ${relativePath}`);
			}
			const resolvedAbs = path.join(canonical, path.relative(ancestor, absolute));
			const resolvedRel = path.relative(comparableRoot(canonicalRoot), comparableRoot(resolvedAbs));
			return { relative: resolvedRel.split(path.sep).join("/"), absolute: resolvedAbs };
		} catch (error) {
			if (!allowMissing || !isEnoent(error)) throw error;
			try {
				if ((await lstat(ancestor)).isSymbolicLink()) {
					throw new Error(`Dangling symlink escapes workspace: ${relativePath}`);
				}
			} catch (entryError) {
				if (!isEnoent(entryError)) throw entryError;
			}
			const parent = path.dirname(ancestor);
			if (parent === ancestor) throw error;
			ancestor = parent;
		}
	}
}

function formatHoverContents(contents: WireHover["contents"]): string {
	if (typeof contents === "string") return contents;
	if (Array.isArray(contents)) {
		return contents
			.map((item) => (typeof item === "string" ? item : `\`\`\`${item.language}\n${item.value}\n\`\`\``))
			.filter(Boolean)
			.join("\n\n");
	}
	if ("language" in contents) {
		return `\`\`\`${contents.language}\n${contents.value}\n\`\`\``;
	}
	return contents.value;
}

function normalizeLocations(rootDir: string, raw: unknown): LspLocation[] {
	if (!raw) return [];
	const items = Array.isArray(raw) ? raw : [raw];
	const out: LspLocation[] = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Partial<LspWireLocation & LspWireLocationLink>;
		const uri = typeof rec.targetUri === "string" ? rec.targetUri : typeof rec.uri === "string" ? rec.uri : undefined;
		const range = rec.targetSelectionRange ?? rec.targetRange ?? rec.range;
		if (!uri || !range?.start || !range?.end) continue;
		let relPath: string;
		try {
			relPath = path.relative(path.resolve(rootDir), uriToFilePath(uri)).split(path.sep).join("/");
		} catch {
			relPath = uri;
		}
		out.push({
			path: relPath,
			line: range.start.line + 1,
			column: range.start.character + 1,
			endLine: range.end.line + 1,
			endColumn: range.end.character + 1,
		});
	}
	return out;
}

async function attachLocationPreviews(rootDir: string, locations: LspLocation[]): Promise<LspLocation[]> {
	const cache = new Map<string, string[] | undefined>();
	const out: LspLocation[] = [];
	for (const loc of locations) {
		let lines = cache.get(loc.path);
		if (lines === undefined && !cache.has(loc.path)) {
			try {
				const abs = (await resolveInsideRoot(rootDir, loc.path)).absolute;
				lines = (await readFile(abs, "utf8")).split(/\r?\n/);
			} catch {
				lines = undefined;
			}
			cache.set(loc.path, lines);
		}
		const preview = lines?.[loc.line - 1]?.trim();
		out.push(preview ? { ...loc, preview } : loc);
	}
	return out;
}

function mapDocumentSymbol(sym: WireDocumentSymbol, relPath: string): LspSymbol {
	const range = sym.selectionRange ?? sym.range;
	return {
		name: sym.name,
		kind: SYMBOL_KIND_NAMES.get(sym.kind) ?? "symbol",
		path: relPath,
		line: range.start.line + 1,
		column: range.start.character + 1,
		endLine: sym.range.end.line + 1,
		endColumn: sym.range.end.character + 1,
		...(sym.children?.length ? { children: sym.children.map((child) => mapDocumentSymbol(child, relPath)) } : {}),
	};
}

function mapSymbolInfo(rootDir: string, sym: WireSymbolInformation): LspSymbol {
	let relPath: string;
	try {
		relPath = path.relative(path.resolve(rootDir), uriToFilePath(sym.location.uri)).split(path.sep).join("/");
	} catch {
		relPath = sym.location.uri;
	}
	return {
		name: sym.name,
		kind: SYMBOL_KIND_NAMES.get(sym.kind) ?? "symbol",
		path: relPath,
		line: sym.location.range.start.line + 1,
		column: sym.location.range.start.character + 1,
		endLine: sym.location.range.end.line + 1,
		endColumn: sym.location.range.end.character + 1,
		...(sym.containerName ? { containerName: sym.containerName } : {}),
	};
}

/**
 * Resolves a 1-indexed column from a symbol spec like `"foo"` or `"foo#2"` on a 1-indexed line.
 */
export function resolveSymbolColumn(text: string, line: number, symbolSpec: string): number | undefined {
	const lines = text.split(/\r?\n/);
	const targetLine = lines[line - 1];
	if (targetLine === undefined) return undefined;
	const hashIndex = symbolSpec.lastIndexOf("#");
	let needle = symbolSpec;
	let occurrence = 1;
	if (hashIndex > 0) {
		const suffix = symbolSpec.slice(hashIndex + 1);
		if (/^\d+$/.test(suffix)) {
			needle = symbolSpec.slice(0, hashIndex);
			occurrence = Math.max(1, Number.parseInt(suffix, 10));
		}
	}
	if (!needle) return undefined;
	let fromIndex = 0;
	for (let i = 1; i <= occurrence; i++) {
		const idx = targetLine.indexOf(needle, fromIndex);
		if (idx === -1) return undefined;
		if (i === occurrence) return idx + 1;
		fromIndex = idx + 1;
	}
	return undefined;
}

export function formatDiagnostics(diagnostics: readonly LspDiagnostic[], maxItems = MAX_REPORTED_DIAGNOSTICS): string {
	const sorted = [...diagnostics].sort((a, b) => {
		const rank = (s: LspDiagnostic["severity"]) => (s === "error" ? 0 : s === "warning" ? 1 : 2);
		return (
			rank(a.severity) - rank(b.severity) || a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column
		);
	});
	const shown = sorted.slice(0, maxItems);
	const lines = shown.map((d) => {
		const sev = d.severity.toUpperCase();
		const code = d.code !== undefined ? ` [${d.code}]` : "";
		const source = d.source ? ` (${d.source})` : "";
		return `${d.path}:${d.line}:${d.column} ${sev}${code}: ${d.message}${source}`;
	});
	if (sorted.length > maxItems) {
		lines.push(`... and ${sorted.length - maxItems} more diagnostic(s)`);
	}
	return lines.join("\n");
}

function selectErrorAndBoundedWarnings(
	diagnostics: readonly LspDiagnostic[],
	maxTotal = MAX_REPORTED_DIAGNOSTICS,
): LspDiagnostic[] {
	const errors = diagnostics.filter((d) => d.severity === "error");
	const warnings = diagnostics.filter((d) => d.severity === "warning");
	const out = [...errors.slice(0, maxTotal)];
	const remaining = Math.max(0, maxTotal - out.length);
	if (remaining > 0) {
		out.push(...warnings.slice(0, Math.min(remaining, 5)));
	}
	return out;
}

export interface LspManagerOptions {
	agentDir?: string;
	idleTimeoutMs?: number;
	requestTimeoutMs?: number;
}

export class LspManager {
	private readonly agentDir: string | undefined;
	private readonly idleTimeoutMs: number;
	private readonly requestTimeoutMs: number | undefined;
	private readonly clients = new Map<string, LspClient>();
	private readonly sweepTimer: ReturnType<typeof setInterval>;
	private disposed = false;

	constructor(options: LspManagerOptions = {}) {
		this.agentDir = options.agentDir;
		this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
		this.requestTimeoutMs = options.requestTimeoutMs;
		this.sweepTimer = setInterval(() => {
			void this.reapIdleClients();
		}, IDLE_SWEEP_INTERVAL_MS);
		this.sweepTimer.unref?.();
	}

	private async reapIdleClients(): Promise<void> {
		for (const [key, client] of [...this.clients]) {
			if (client.idleMs >= this.idleTimeoutMs) {
				this.clients.delete(key);
				await client.dispose();
			}
		}
	}

	private getOrCreateClient(rootDir: string, config: LspServerConfig): LspClient {
		const key = poolKey(rootDir, config.id);
		const existing = this.clients.get(key);
		if (existing && existing.config.command === config.command) {
			return existing;
		}
		if (existing) {
			this.clients.delete(key);
			void existing.dispose();
		}
		const client = new LspClient(config, rootDir, {
			...(this.requestTimeoutMs !== undefined ? { timeoutMs: this.requestTimeoutMs } : {}),
		});
		this.clients.set(key, client);
		return client;
	}

	async getClientForPath(rootDir: string, relativePath: string): Promise<LspClient | undefined> {
		if (this.disposed) return undefined;
		const config = findServerForPath(rootDir, relativePath, this.agentDir);
		if (!config) return undefined;
		const client = this.getOrCreateClient(rootDir, config);
		await client.ensureStarted();
		return client;
	}

	private async syncFromDiskOrText(
		client: LspClient,
		rootDir: string,
		relativePath: string,
		content?: string,
		notifySave = false,
	): Promise<{ uri: string; text: string; relative: string; absolute: string }> {
		const resolved = await resolveInsideRoot(rootDir, relativePath);
		const text = content ?? (await readFile(resolved.absolute, "utf8"));
		const uri = await client.syncDocument(resolved.absolute, text, notifySave);
		return { uri, text, relative: resolved.relative, absolute: resolved.absolute };
	}

	private waitForDiagnostics(
		client: LspClient,
		uri: string,
		waitMs: number,
		debounceMs = DIAGNOSTICS_DEBOUNCE_MS,
	): Promise<{ diagnostics: LspDiagnostic[]; received: boolean }> {
		return new Promise((resolve) => {
			let settled = false;
			let received = false;
			let debounceTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(deadlineTimer);
				if (debounceTimer) clearTimeout(debounceTimer);
				unsubscribe();
				resolve({ diagnostics: client.getDiagnosticsForUri(uri), received });
			};
			const unsubscribe = client.onDiagnostics((updatedUri) => {
				if (updatedUri !== uri) return;
				received = true;
				if (debounceTimer) clearTimeout(debounceTimer);
				debounceTimer = setTimeout(finish, debounceMs);
				debounceTimer.unref?.();
			});
			const deadlineTimer = setTimeout(finish, Math.max(50, waitMs));
			deadlineTimer.unref?.();
		});
	}

	getStatuses(rootDir?: string): LspServerStatus[] {
		const out: LspServerStatus[] = [];
		const seenKeys = new Set<string>();

		if (rootDir) {
			const resolvedRoot = path.resolve(rootDir);
			for (const config of detectLspServers(resolvedRoot, this.agentDir)) {
				const key = poolKey(resolvedRoot, config.id);
				seenKeys.add(key);
				const active = this.clients.get(key);
				out.push({
					id: config.id,
					label: config.label,
					rootDir: resolvedRoot,
					state: active ? active.state : "available",
					command: config.command,
					args: config.args,
					extensions: config.extensions,
					openFiles: active?.openFileCount ?? 0,
					diagnosticFiles: active?.diagnosticFileCount ?? 0,
					restarts: active?.restarts ?? 0,
					...(active?.lastError ? { lastError: active.lastError } : {}),
				});
			}
		}

		for (const [key, client] of this.clients) {
			if (seenKeys.has(key)) continue;
			if (rootDir && comparableRoot(client.rootDir) !== comparableRoot(rootDir)) continue;
			out.push({
				id: client.config.id,
				label: client.config.label,
				rootDir: client.rootDir,
				state: client.state,
				command: client.config.command,
				args: client.config.args,
				extensions: client.config.extensions,
				openFiles: client.openFileCount,
				diagnosticFiles: client.diagnosticFileCount,
				restarts: client.restarts,
				...(client.lastError ? { lastError: client.lastError } : {}),
			});
		}

		return out;
	}

	async notifyFileChangedAndCollectDiagnostics(
		rootDir: string,
		relativePath: string,
		content?: string,
		waitMs = 1500,
	): Promise<LspDiagnostic[]> {
		const config = findServerForPath(rootDir, relativePath, this.agentDir);
		if (!config) return [];
		const client = this.getOrCreateClient(rootDir, config);
		await client.ensureStarted();
		const resolved = await resolveInsideRoot(rootDir, relativePath);
		const uri = filePathToUri(resolved.absolute);
		const diagPromise = this.waitForDiagnostics(client, uri, waitMs);
		await this.syncFromDiskOrText(client, rootDir, resolved.relative, content, true);
		const { diagnostics } = await diagPromise;
		return selectErrorAndBoundedWarnings(diagnostics);
	}

	async getDiagnostics(rootDir: string, relativePath?: string, waitMs = 1000): Promise<LspDiagnostic[]> {
		if (!relativePath) {
			const resolvedRoot = comparableRoot(rootDir);
			const out: LspDiagnostic[] = [];
			for (const client of this.clients.values()) {
				if (comparableRoot(client.rootDir) === resolvedRoot) {
					out.push(...client.getAllDiagnostics());
				}
			}
			return out;
		}
		const config = findServerForPath(rootDir, relativePath, this.agentDir);
		if (!config) return [];
		const client = this.getOrCreateClient(rootDir, config);
		await client.ensureStarted();
		const resolved = await resolveInsideRoot(rootDir, relativePath);
		const uri = filePathToUri(resolved.absolute);
		const existing = client.getDiagnosticsForUri(uri);
		const diagPromise = this.waitForDiagnostics(client, uri, waitMs);
		await this.syncFromDiskOrText(client, rootDir, resolved.relative);
		const { diagnostics: updated, received } = await diagPromise;
		return received ? updated : existing;
	}

	async hover(
		rootDir: string,
		relativePath: string,
		line: number,
		column: number,
	): Promise<LspHoverResult | undefined> {
		const client = await this.getClientForPath(rootDir, relativePath);
		if (!client) return undefined;
		const { uri } = await this.syncFromDiskOrText(client, rootDir, relativePath);
		const raw = await client.request<WireHover | null>("textDocument/hover", {
			textDocument: { uri },
			position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
		});
		if (!raw) return undefined;
		const contents = formatHoverContents(raw.contents).trim();
		if (!contents) return undefined;
		return {
			contents,
			...(raw.range
				? {
						line: raw.range.start.line + 1,
						column: raw.range.start.character + 1,
						endLine: raw.range.end.line + 1,
						endColumn: raw.range.end.character + 1,
					}
				: {}),
		};
	}

	async locations(
		rootDir: string,
		relativePath: string,
		line: number,
		column: number,
		kind: "definition" | "type_definition" | "implementation",
	): Promise<LspLocation[]> {
		const client = await this.getClientForPath(rootDir, relativePath);
		if (!client) return [];
		const { uri } = await this.syncFromDiskOrText(client, rootDir, relativePath);
		const method =
			kind === "type_definition"
				? "textDocument/typeDefinition"
				: kind === "implementation"
					? "textDocument/implementation"
					: "textDocument/definition";
		const raw = await client.request<unknown>(method, {
			textDocument: { uri },
			position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
		});
		return attachLocationPreviews(rootDir, normalizeLocations(rootDir, raw));
	}

	async references(
		rootDir: string,
		relativePath: string,
		line: number,
		column: number,
		includeDeclaration = true,
	): Promise<LspLocation[]> {
		const client = await this.getClientForPath(rootDir, relativePath);
		if (!client) return [];
		const { uri } = await this.syncFromDiskOrText(client, rootDir, relativePath);
		const raw = await client.request<unknown>("textDocument/references", {
			textDocument: { uri },
			position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
			context: { includeDeclaration },
		});
		return attachLocationPreviews(rootDir, normalizeLocations(rootDir, raw));
	}

	async symbols(rootDir: string, relativePath?: string, query = ""): Promise<LspSymbol[]> {
		if (relativePath) {
			const client = await this.getClientForPath(rootDir, relativePath);
			if (!client) return [];
			const { uri, relative } = await this.syncFromDiskOrText(client, rootDir, relativePath);
			const raw = await client.request<(WireDocumentSymbol | WireSymbolInformation)[] | null>(
				"textDocument/documentSymbol",
				{ textDocument: { uri } },
			);
			if (!Array.isArray(raw)) return [];
			return raw.map((item) => {
				// Frozen LSP wire union: SymbolInformation carries `location`, DocumentSymbol carries `range`.
				if ("location" in item) return mapSymbolInfo(rootDir, item);
				return mapDocumentSymbol(item, relative);
			});
		}

		const resolvedRoot = comparableRoot(rootDir);
		const results: LspSymbol[] = [];
		const servers = detectLspServers(rootDir, this.agentDir);
		const activeClients = [...this.clients.values()].filter((c) => comparableRoot(c.rootDir) === resolvedRoot);
		const targets =
			activeClients.length > 0
				? activeClients
				: servers.length > 0
					? [await this.getOrCreateClient(rootDir, servers[0])]
					: [];

		for (const client of targets) {
			await client.ensureStarted();
			const raw = await client.request<WireSymbolInformation[] | null>("workspace/symbol", { query });
			if (Array.isArray(raw)) {
				results.push(...raw.map((item) => mapSymbolInfo(rootDir, item)));
			}
		}
		return results;
	}

	async codeActions(
		rootDir: string,
		relativePath: string,
		line: number,
		column: number,
		endLine?: number,
		endColumn?: number,
	): Promise<LspCodeAction[]> {
		const client = await this.getClientForPath(rootDir, relativePath);
		if (!client) return [];
		const { uri } = await this.syncFromDiskOrText(client, rootDir, relativePath);
		const diagnostics = client
			.getDiagnosticsForUri(uri)
			.filter((d) => d.line <= (endLine ?? line) && d.endLine >= line)
			.map((d) => ({
				range: {
					start: { line: d.line - 1, character: d.column - 1 },
					end: { line: d.endLine - 1, character: d.endColumn - 1 },
				},
				severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : d.severity === "information" ? 3 : 4,
				message: d.message,
				...(d.source ? { source: d.source } : {}),
				...(d.code !== undefined ? { code: d.code } : {}),
			}));
		const raw = await client.request<(LspCodeAction | WireCommand)[] | null>("textDocument/codeAction", {
			textDocument: { uri },
			range: {
				start: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
				end: { line: Math.max(0, (endLine ?? line) - 1), character: Math.max(0, (endColumn ?? column) - 1) },
			},
			context: { diagnostics },
		});
		if (!Array.isArray(raw)) return [];
		return raw.map((item) => {
			if (typeof item.command === "string") {
				return { title: item.title, command: item as WireCommand };
			}
			return item as LspCodeAction;
		});
	}

	async rename(
		rootDir: string,
		relativePath: string,
		line: number,
		column: number,
		newName: string,
	): Promise<LspWireWorkspaceEdit | undefined> {
		const client = await this.getClientForPath(rootDir, relativePath);
		if (!client) return undefined;
		const { uri } = await this.syncFromDiskOrText(client, rootDir, relativePath);
		const edit = await client.request<LspWireWorkspaceEdit | null>("textDocument/rename", {
			textDocument: { uri },
			position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
			newName,
		});
		return edit ?? undefined;
	}

	async willRenameFile(
		rootDir: string,
		relativePath: string,
		newRelativePath: string,
	): Promise<LspWireWorkspaceEdit | undefined> {
		const client = await this.getClientForPath(rootDir, relativePath);
		if (!client) return undefined;
		const oldResolved = await resolveInsideRoot(rootDir, relativePath);
		const newResolved = await resolveInsideRoot(rootDir, newRelativePath, true);
		try {
			const edit = await client.request<LspWireWorkspaceEdit | null>("workspace/willRenameFiles", {
				files: [
					{
						oldUri: filePathToUri(oldResolved.absolute),
						newUri: filePathToUri(newResolved.absolute),
					},
				],
			});
			return edit ?? undefined;
		} catch {
			// Many LSP servers do not implement workspace/willRenameFiles; proceed with plain move.
			return undefined;
		}
	}

	async format(
		rootDir: string,
		relativePath: string,
		options?: { tabSize?: number; insertSpaces?: boolean },
	): Promise<LspTextEdit[]> {
		const client = await this.getClientForPath(rootDir, relativePath);
		if (!client) return [];
		const { uri } = await this.syncFromDiskOrText(client, rootDir, relativePath);
		const edits = await client.request<LspTextEdit[] | null>("textDocument/formatting", {
			textDocument: { uri },
			options: {
				tabSize: options?.tabSize ?? 2,
				insertSpaces: options?.insertSpaces ?? false,
			},
		});
		return Array.isArray(edits) ? edits : [];
	}

	async closeDocument(rootDir: string, relativePath: string): Promise<void> {
		const config = findServerForPath(rootDir, relativePath, this.agentDir);
		if (!config) return;
		const client = this.clients.get(poolKey(rootDir, config.id));
		if (!client) return;
		const resolved = await resolveInsideRoot(rootDir, relativePath, true);
		await client.closeDocument(resolved.absolute);
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		clearInterval(this.sweepTimer);
		const pending = [...this.clients.values()];
		this.clients.clear();
		await Promise.all(pending.map((client) => client.dispose()));
	}
}
