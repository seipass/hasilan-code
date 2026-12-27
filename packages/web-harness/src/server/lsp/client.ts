import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { LspDiagnostic, LspDiagnosticSeverity } from "../../shared/lsp.ts";
import type { FileChange, WorkspaceFiles } from "../workspace-files.ts";
import type { LspServerConfig } from "./registry.ts";

export interface LspPosition {
	line: number;
	character: number;
}

export interface LspRange {
	start: LspPosition;
	end: LspPosition;
}

export interface LspTextEdit {
	range: LspRange;
	newText: string;
}

export interface LspRawDiagnostic {
	range: LspRange;
	severity?: number;
	code?: string | number;
	source?: string;
	message: string;
}

export interface LspWireLocation {
	uri: string;
	range: LspRange;
}

export interface LspWireLocationLink {
	targetUri: string;
	targetRange: LspRange;
	targetSelectionRange?: LspRange;
}

export interface LspWireTextDocumentEdit {
	textDocument: { uri: string; version?: number | null };
	edits: LspTextEdit[];
}

export interface LspWireCreateFile {
	kind: "create";
	uri: string;
}

export interface LspWireRenameFile {
	kind: "rename";
	oldUri: string;
	newUri: string;
}

export interface LspWireDeleteFile {
	kind: "delete";
	uri: string;
}

export interface LspWireWorkspaceEdit {
	changes?: Record<string, LspTextEdit[]>;
	documentChanges?: (LspWireTextDocumentEdit | LspWireCreateFile | LspWireRenameFile | LspWireDeleteFile)[];
}

interface JsonRpcRequest {
	jsonrpc: "2.0";
	id: number | string;
	method: string;
	params?: unknown;
}

interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: number | string | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

interface JsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
	method: string;
}

interface OpenDocumentState {
	uri: string;
	languageId: string;
	version: number;
	text: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESTARTS = 3;
const HEADER_SEPARATOR = Buffer.from("\r\n\r\n");

export function languageIdForPath(filePath: string): string {
	const ext = path.extname(filePath).toLowerCase();
	switch (ext) {
		case ".ts":
		case ".mts":
		case ".cts":
			return "typescript";
		case ".tsx":
			return "typescriptreact";
		case ".js":
		case ".mjs":
		case ".cjs":
			return "javascript";
		case ".jsx":
			return "javascriptreact";
		case ".py":
		case ".pyi":
			return "python";
		case ".rs":
			return "rust";
		case ".go":
			return "go";
		case ".c":
		case ".h":
			return "c";
		case ".cc":
		case ".cpp":
		case ".cxx":
		case ".hh":
		case ".hpp":
		case ".hxx":
			return "cpp";
		case ".json":
		case ".jsonc":
			return "json";
		case ".css":
			return "css";
		case ".html":
		case ".htm":
			return "html";
		case ".md":
			return "markdown";
		case ".yaml":
		case ".yml":
			return "yaml";
		default:
			return "plaintext";
	}
}

export function filePathToUri(filePath: string): string {
	return pathToFileURL(path.resolve(filePath)).href;
}

export function uriToFilePath(uri: string): string {
	if (!uri.startsWith("file://")) {
		throw new Error(`Unsupported non-file URI: ${uri}`);
	}
	return fileURLToPath(uri);
}

function mapSeverity(code: number | undefined): LspDiagnosticSeverity {
	switch (code) {
		case 1:
			return "error";
		case 2:
			return "warning";
		case 3:
			return "information";
		case 4:
			return "hint";
		default:
			return "error";
	}
}

function offsetAtPosition(text: string, pos: LspPosition): number {
	let line = 0;
	let index = 0;
	while (line < pos.line && index < text.length) {
		const nl = text.indexOf("\n", index);
		if (nl === -1) {
			index = text.length;
			break;
		}
		index = nl + 1;
		line++;
	}
	if (line < pos.line) return text.length;
	let lineEnd = text.indexOf("\n", index);
	if (lineEnd === -1) lineEnd = text.length;
	if (lineEnd > index && text[lineEnd - 1] === "\r") lineEnd--;
	// LSP character offset is UTF-16 code units, matching JavaScript string indices.
	return Math.min(index + Math.max(0, pos.character), lineEnd);
}

export function applyTextEdits(text: string, edits: readonly LspTextEdit[]): string {
	if (edits.length === 0) return text;
	const resolved = edits
		.map((edit, idx) => ({
			idx,
			start: offsetAtPosition(text, edit.range.start),
			end: offsetAtPosition(text, edit.range.end),
			newText: edit.newText,
		}))
		.sort((a, b) => b.start - a.start || b.end - a.end || b.idx - a.idx);

	let result = text;
	for (const edit of resolved) {
		result = result.slice(0, edit.start) + edit.newText + result.slice(edit.end);
	}
	return result;
}

function toRelativeWorkspacePath(rootDir: string, filePath: string): string {
	const rel = path.relative(path.resolve(rootDir), path.resolve(filePath));
	if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || path.isAbsolute(rel)) {
		throw new Error(`LSP edit path escapes workspace: ${filePath}`);
	}
	return rel.split(path.sep).join("/");
}

/**
 * Converts an LSP `WorkspaceEdit` into atomic `FileChange[]` entries for `WorkspaceFiles.commit()`.
 */
export async function workspaceEditToFileChanges(
	files: WorkspaceFiles,
	workspaceId: string,
	rootDir: string,
	edit: LspWireWorkspaceEdit,
): Promise<FileChange[]> {
	const editsByPath = new Map<string, LspTextEdit[]>();
	const moves = new Map<string, string>();
	const deletes = new Set<string>();

	const appendEdits = (uri: string, edits: readonly LspTextEdit[]) => {
		const rel = toRelativeWorkspacePath(rootDir, uriToFilePath(uri));
		const list = editsByPath.get(rel) ?? [];
		list.push(...edits);
		editsByPath.set(rel, list);
	};

	if (edit.changes) {
		for (const [uri, edits] of Object.entries(edit.changes)) {
			appendEdits(uri, edits);
		}
	}

	if (edit.documentChanges) {
		for (const item of edit.documentChanges) {
			// Frozen LSP wire format union (CreateFile / RenameFile / DeleteFile carry `kind`, TextDocumentEdit does not).
			if ("kind" in item) {
				if (item.kind === "rename") {
					const oldRel = toRelativeWorkspacePath(rootDir, uriToFilePath(item.oldUri));
					const newRel = toRelativeWorkspacePath(rootDir, uriToFilePath(item.newUri));
					moves.set(oldRel, newRel);
				} else if (item.kind === "delete") {
					deletes.add(toRelativeWorkspacePath(rootDir, uriToFilePath(item.uri)));
				} else if (item.kind === "create") {
					throw new Error(`Unsupported LSP CreateFile operation in atomic commit: ${item.uri}`);
				}
			} else {
				appendEdits(item.textDocument.uri, item.edits);
			}
		}
	}

	const allPaths = new Set<string>([...editsByPath.keys(), ...moves.keys(), ...deletes]);
	const changes: FileChange[] = [];

	for (const relPath of allPaths) {
		const snapshot = await files.read(workspaceId, relPath);
		const textEdits = editsByPath.get(relPath);
		const moveDest = moves.get(relPath);
		const isDelete = deletes.has(relPath);

		if (isDelete) {
			changes.push({
				path: snapshot.path,
				expectedRevision: snapshot.revision,
				beforeBytes: snapshot.bytes,
				afterBytes: snapshot.bytes,
				operation: "delete",
			});
			continue;
		}

		const afterBytes = textEdits?.length
			? Buffer.from(applyTextEdits(snapshot.bytes.toString("utf8"), textEdits), "utf8")
			: snapshot.bytes;

		if (moveDest) {
			changes.push({
				path: snapshot.path,
				expectedRevision: snapshot.revision,
				beforeBytes: snapshot.bytes,
				afterBytes,
				operation: "move",
				moveDest,
			});
			continue;
		}

		if (afterBytes.equals(snapshot.bytes)) continue;
		changes.push({
			path: snapshot.path,
			expectedRevision: snapshot.revision,
			beforeBytes: snapshot.bytes,
			afterBytes,
			operation: "update",
		});
	}

	return changes;
}

export class LspClient {
	readonly config: LspServerConfig;
	readonly rootDir: string;
	private readonly timeoutMs: number;
	private proc: ChildProcessWithoutNullStreams | undefined;
	private buffer: Buffer = Buffer.alloc(0);
	private nextId = 1;
	private readonly pending = new Map<number | string, PendingRequest>();
	private readonly diagnosticsByUri = new Map<string, LspDiagnostic[]>();
	private readonly diagnosticListeners = new Set<(uri: string, diagnostics: LspDiagnostic[]) => void>();
	private readonly openDocuments = new Map<string, OpenDocumentState>();
	private stateValue: "stopped" | "starting" | "running" | "failed" | "restarting" = "stopped";
	private startPromise: Promise<void> | undefined;
	private disposed = false;
	private restartCount = 0;
	private restartTimer: ReturnType<typeof setTimeout> | undefined;
	private lastErrorMessage: string | undefined;
	private lastUsedAt = Date.now();

	constructor(config: LspServerConfig, rootDir: string, options?: { timeoutMs?: number }) {
		this.config = config;
		this.rootDir = path.resolve(rootDir);
		this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	}

	get state(): "stopped" | "starting" | "running" | "failed" | "restarting" {
		return this.stateValue;
	}

	get restarts(): number {
		return this.restartCount;
	}

	get lastError(): string | undefined {
		return this.lastErrorMessage;
	}

	get openFileCount(): number {
		return this.openDocuments.size;
	}

	get diagnosticFileCount(): number {
		return this.diagnosticsByUri.size;
	}

	get idleMs(): number {
		return Date.now() - this.lastUsedAt;
	}

	touch(): void {
		this.lastUsedAt = Date.now();
	}

	onDiagnostics(listener: (uri: string, diagnostics: LspDiagnostic[]) => void): () => void {
		this.diagnosticListeners.add(listener);
		return () => {
			this.diagnosticListeners.delete(listener);
		};
	}

	getDiagnosticsForUri(uri: string): LspDiagnostic[] {
		return [...(this.diagnosticsByUri.get(uri) ?? [])];
	}

	getAllDiagnostics(): LspDiagnostic[] {
		const out: LspDiagnostic[] = [];
		for (const list of this.diagnosticsByUri.values()) out.push(...list);
		return out;
	}

	async ensureStarted(): Promise<void> {
		this.touch();
		if (this.disposed) throw new Error(`LSP client ${this.config.id} has been disposed`);
		if (this.stateValue === "running" && this.proc) return;
		if (this.startPromise) return this.startPromise;
		this.startPromise = this.spawnAndInitialize().finally(() => {
			this.startPromise = undefined;
		});
		return this.startPromise;
	}

	private async spawnAndInitialize(): Promise<void> {
		this.stateValue = "starting";
		this.buffer = Buffer.alloc(0);
		const proc = spawn(this.config.command, this.config.args, {
			cwd: this.rootDir,
			env: { ...process.env, ...this.config.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc = proc;

		proc.stdin.on("error", () => {
			// Ignore EPIPE / ERR_STREAM_DESTROYED when the child exits mid-write; exit handler manages state/restart.
		});
		proc.stdout.on("data", (chunk: Buffer) => {
			this.onStdoutData(chunk);
		});
		proc.stderr.on("data", () => {
			// Drain stderr so the child process never blocks on a full pipe buffer.
		});
		proc.on("error", (error) => {
			if (this.proc !== proc) return;
			this.handleProcessExit(error);
		});
		proc.on("exit", (code, signal) => {
			if (this.proc !== proc) return;
			const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
			this.handleProcessExit(new Error(`LSP server ${this.config.id} exited with ${reason}`));
		});

		try {
			const rootUri = filePathToUri(this.rootDir);
			await this.sendRequestRaw("initialize", {
				processId: process.pid,
				rootPath: this.rootDir,
				rootUri,
				workspaceFolders: [{ uri: rootUri, name: path.basename(this.rootDir) }],
				capabilities: {
					general: { positionEncodings: ["utf-16"] },
					textDocument: {
						synchronization: { didSave: true, dynamicRegistration: false },
						hover: { contentFormat: ["markdown", "plaintext"] },
						definition: { linkSupport: true },
						typeDefinition: { linkSupport: true },
						implementation: { linkSupport: true },
						references: {},
						documentSymbol: { hierarchicalDocumentSymbolSupport: true },
						codeAction: {
							codeActionLiteralSupport: {
								codeActionKind: { valueSet: ["quickfix", "refactor", "source", "source.organizeImports"] },
							},
						},
						rename: { prepareSupport: false },
						formatting: {},
						publishDiagnostics: { relatedInformation: false },
					},
					workspace: {
						workspaceFolders: true,
						applyEdit: false,
						workspaceEdit: {
							documentChanges: true,
							resourceOperations: ["rename", "delete"],
						},
						symbol: {},
						fileOperations: { willRename: true },
					},
				},
				...(this.config.initializationOptions ? { initializationOptions: this.config.initializationOptions } : {}),
			});
			this.sendNotificationRaw("initialized", {});
			this.stateValue = "running";
			this.restartCount = 0;
			this.lastErrorMessage = undefined;

			// Re-open tracked documents after a crash restart.
			for (const doc of this.openDocuments.values()) {
				this.sendNotificationRaw("textDocument/didOpen", {
					textDocument: {
						uri: doc.uri,
						languageId: doc.languageId,
						version: doc.version,
						text: doc.text,
					},
				});
			}
		} catch (error) {
			this.lastErrorMessage = error instanceof Error ? error.message : String(error);
			// Only mark failed if the exit handler has not already taken ownership (restarting/failed/stopped).
			if (this.proc === proc) {
				this.stateValue = "failed";
				this.killProcess(proc);
				this.proc = undefined;
			}
			this.rejectAllPending(error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
	}

	private handleProcessExit(error: Error): void {
		this.proc = undefined;
		this.rejectAllPending(error);
		if (this.disposed) {
			this.stateValue = "stopped";
			return;
		}
		this.lastErrorMessage = error.message;
		if (this.restartCount < MAX_RESTARTS) {
			const delayMs = 500 * 2 ** this.restartCount;
			this.restartCount++;
			this.stateValue = "restarting";
			this.restartTimer = setTimeout(() => {
				this.restartTimer = undefined;
				if (this.disposed) return;
				void this.ensureStarted().catch(() => {
					// Failure already recorded on client state.
				});
			}, delayMs);
			this.restartTimer.unref?.();
		} else {
			this.stateValue = "failed";
		}
	}

	private rejectAllPending(error: Error): void {
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(error);
		}
		this.pending.clear();
	}

	private onStdoutData(chunk: Buffer): void {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

		while (true) {
			const headerEnd = this.buffer.indexOf(HEADER_SEPARATOR);
			if (headerEnd === -1) return;
			const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
			let contentLength = -1;
			for (const line of headerText.split("\r\n")) {
				const colon = line.indexOf(":");
				if (colon === -1) continue;
				const key = line.slice(0, colon).trim().toLowerCase();
				if (key === "content-length") {
					const parsed = Number.parseInt(line.slice(colon + 1).trim(), 10);
					if (Number.isFinite(parsed) && parsed >= 0) contentLength = parsed;
				}
			}
			if (contentLength === -1) {
				this.buffer = this.buffer.subarray(headerEnd + HEADER_SEPARATOR.length);
				continue;
			}
			const messageStart = headerEnd + HEADER_SEPARATOR.length;
			const messageEnd = messageStart + contentLength;
			if (this.buffer.length < messageEnd) return;

			const payload = this.buffer.subarray(messageStart, messageEnd).toString("utf8");
			this.buffer = this.buffer.subarray(messageEnd);

			let message: unknown;
			try {
				message = JSON.parse(payload) as unknown;
			} catch {
				continue;
			}
			this.handleMessage(message);
		}
	}

	private handleMessage(raw: unknown): void {
		if (!raw || typeof raw !== "object") return;
		const msg = raw as Record<string, unknown>;

		// Response to a client-initiated request (has id, no method).
		if ("id" in msg && msg.id !== undefined && !("method" in msg)) {
			const resp = msg as unknown as JsonRpcResponse;
			if (resp.id === null) return;
			const pending = this.pending.get(resp.id);
			if (!pending) return;
			this.pending.delete(resp.id);
			clearTimeout(pending.timer);
			if (resp.error) {
				pending.reject(new Error(`LSP ${pending.method} failed (${resp.error.code}): ${resp.error.message}`));
			} else {
				pending.resolve(resp.result);
			}
			return;
		}

		// Server-initiated request (has id and method).
		if ("id" in msg && msg.id !== undefined && typeof msg.method === "string") {
			this.handleServerRequest(msg.id as number | string, msg.method, msg.params);
			return;
		}

		// Notification (has method, no id).
		if (typeof msg.method === "string") {
			this.handleNotification(msg.method, msg.params);
		}
	}

	private handleServerRequest(id: number | string, method: string, params: unknown): void {
		if (method === "workspace/configuration") {
			const items =
				params && typeof params === "object" && Array.isArray((params as { items?: unknown }).items)
					? (params as { items: unknown[] }).items
					: [];
			this.writeMessage({ jsonrpc: "2.0", id, result: items.map(() => null) });
			return;
		}
		if (method === "workspace/workspaceFolders") {
			this.writeMessage({
				jsonrpc: "2.0",
				id,
				result: [{ uri: filePathToUri(this.rootDir), name: path.basename(this.rootDir) }],
			});
			return;
		}
		if (method === "window/workDoneProgress/create" || method === "client/registerCapability") {
			this.writeMessage({ jsonrpc: "2.0", id, result: null });
			return;
		}
		if (method === "workspace/applyEdit") {
			// Edits are always applied explicitly through WorkspaceFiles.commit().
			this.writeMessage({ jsonrpc: "2.0", id, result: { applied: false, failureReason: "Managed by hCode" } });
			return;
		}
		this.writeMessage({
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `Method not supported: ${method}` },
		});
	}

	private handleNotification(method: string, params: unknown): void {
		if (method !== "textDocument/publishDiagnostics" || !params || typeof params !== "object") return;
		const rec = params as { uri?: unknown; diagnostics?: unknown };
		if (typeof rec.uri !== "string" || !Array.isArray(rec.diagnostics)) return;
		let relPath: string;
		try {
			relPath = path.relative(this.rootDir, uriToFilePath(rec.uri)).split(path.sep).join("/");
		} catch {
			relPath = rec.uri;
		}
		const mapped: LspDiagnostic[] = [];
		for (const item of rec.diagnostics) {
			if (!item || typeof item !== "object") continue;
			const diag = item as LspRawDiagnostic;
			if (!diag.range?.start || !diag.range?.end || typeof diag.message !== "string") continue;
			mapped.push({
				path: relPath,
				line: diag.range.start.line + 1,
				column: diag.range.start.character + 1,
				endLine: diag.range.end.line + 1,
				endColumn: diag.range.end.character + 1,
				severity: mapSeverity(diag.severity),
				message: diag.message,
				...(typeof diag.source === "string" ? { source: diag.source } : {}),
				...(typeof diag.code === "string" || typeof diag.code === "number" ? { code: diag.code } : {}),
			});
		}
		this.diagnosticsByUri.set(rec.uri, mapped);
		for (const listener of this.diagnosticListeners) {
			listener(rec.uri, mapped);
		}
	}

	private writeMessage(message: JsonRpcRequest | JsonRpcResponse | JsonRpcNotification): void {
		const proc = this.proc;
		if (!proc || proc.stdin.destroyed || !proc.stdin.writable) {
			throw new Error(`LSP server ${this.config.id} stdin is not writable`);
		}
		const body = Buffer.from(JSON.stringify(message), "utf8");
		const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
		proc.stdin.write(Buffer.concat([header, body]));
	}

	private sendRequestRaw<T = unknown>(method: string, params: unknown, timeoutMs = this.timeoutMs): Promise<T> {
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`LSP request ${method} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(id, {
				resolve: resolve as (value: unknown) => void,
				reject,
				timer,
				method,
			});
			try {
				this.writeMessage({ jsonrpc: "2.0", id, method, params });
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	private sendNotificationRaw(method: string, params: unknown): void {
		this.writeMessage({ jsonrpc: "2.0", method, params });
	}

	async request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
		await this.ensureStarted();
		this.touch();
		return this.sendRequestRaw<T>(method, params, timeoutMs);
	}

	async notify(method: string, params: unknown): Promise<void> {
		await this.ensureStarted();
		this.touch();
		this.sendNotificationRaw(method, params);
	}

	async syncDocument(absolutePath: string, text: string, notifySave = false): Promise<string> {
		await this.ensureStarted();
		this.touch();
		const uri = filePathToUri(absolutePath);
		const existing = this.openDocuments.get(uri);
		if (!existing) {
			const state: OpenDocumentState = {
				uri,
				languageId: languageIdForPath(absolutePath),
				version: 1,
				text,
			};
			this.openDocuments.set(uri, state);
			this.sendNotificationRaw("textDocument/didOpen", {
				textDocument: {
					uri,
					languageId: state.languageId,
					version: state.version,
					text,
				},
			});
		} else if (existing.text !== text) {
			existing.version += 1;
			existing.text = text;
			this.sendNotificationRaw("textDocument/didChange", {
				textDocument: { uri, version: existing.version },
				contentChanges: [{ text }],
			});
		}
		if (notifySave) {
			this.sendNotificationRaw("textDocument/didSave", {
				textDocument: { uri },
				text,
			});
		}
		return uri;
	}

	async closeDocument(absolutePath: string): Promise<void> {
		const uri = filePathToUri(absolutePath);
		if (!this.openDocuments.delete(uri)) return;
		if (this.stateValue !== "running" || !this.proc) return;
		try {
			this.sendNotificationRaw("textDocument/didClose", { textDocument: { uri } });
		} catch {
			// Ignore close errors if server already exited.
		}
	}

	private killProcess(proc: ChildProcessWithoutNullStreams): void {
		if (proc.killed || proc.exitCode !== null) return;
		try {
			proc.kill("SIGTERM");
		} catch {
			return;
		}
		const forceTimer = setTimeout(() => {
			if (proc.exitCode === null) {
				try {
					proc.kill("SIGKILL");
				} catch {
					// Already gone.
				}
			}
		}, 1500);
		forceTimer.unref?.();
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		if (this.restartTimer) {
			clearTimeout(this.restartTimer);
			this.restartTimer = undefined;
		}
		const proc = this.proc;
		this.proc = undefined;
		this.stateValue = "stopped";
		this.rejectAllPending(new Error(`LSP client ${this.config.id} disposed`));
		if (!proc) return;

		if (proc.exitCode === null && !proc.stdin.destroyed && proc.stdin.writable) {
			try {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 1000);
					timer.unref?.();
					const id = this.nextId++;
					this.pending.set(id, {
						resolve: () => {
							clearTimeout(timer);
							resolve();
						},
						reject: () => {
							clearTimeout(timer);
							resolve();
						},
						timer,
						method: "shutdown",
					});
					try {
						const body = Buffer.from(
							JSON.stringify({ jsonrpc: "2.0", id, method: "shutdown", params: null }),
							"utf8",
						);
						const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
						proc.stdin.write(Buffer.concat([header, body]));
					} catch {
						clearTimeout(timer);
						resolve();
					}
				});
				const exitBody = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "exit" }), "utf8");
				const exitHeader = Buffer.from(`Content-Length: ${exitBody.length}\r\n\r\n`, "ascii");
				proc.stdin.write(Buffer.concat([exitHeader, exitBody]));
			} catch {
				// Fall through to kill.
			}
		}

		await new Promise<void>((resolve) => {
			if (proc.exitCode !== null) {
				resolve();
				return;
			}
			const timer = setTimeout(() => {
				this.killProcess(proc);
				resolve();
			}, 500);
			timer.unref?.();
			proc.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
}
