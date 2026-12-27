import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { applyTextEdits, uriToFilePath } from "../src/server/lsp/client.ts";
import { resolveSymbolColumn } from "../src/server/lsp/manager.ts";
import { createBuiltinPluginCatalog } from "../src/server/plugins/builtin-catalog.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import { loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { LSP_TOOLS_ID } from "../src/shared/plugin-profile.ts";

const MOCK_LSP_SERVER = `
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";

let buffer = Buffer.alloc(0);
let rootDir = process.cwd();
const docs = new Map();

function send(msg) {
	const body = Buffer.from(JSON.stringify(msg), "utf8");
	const header = Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "ascii");
	process.stdout.write(Buffer.concat([header, body]));
}

function publishFor(uri, text) {
	const diagnostics = [];
	const lines = text.split(/\\r?\\n/);
	for (let i = 0; i < lines.length; i++) {
		const idx = lines[i].indexOf("ERROR_HERE");
		if (idx !== -1) {
			diagnostics.push({
				range: { start: { line: i, character: idx }, end: { line: i, character: idx + 10 } },
				severity: 1,
				source: "mock-lsp",
				code: "E001",
				message: "型エラー: ERROR_HERE は許可されていません",
			});
		}
		const widx = lines[i].indexOf("WARN_HERE");
		if (widx !== -1) {
			diagnostics.push({
				range: { start: { line: i, character: widx }, end: { line: i, character: widx + 9 } },
				severity: 2,
				source: "mock-lsp",
				code: "W001",
				message: "未使用の警告",
			});
		}
	}
	send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
}

function handle(msg) {
	if (msg.method === "initialize") {
		if (msg.params?.rootPath) rootDir = msg.params.rootPath;
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				capabilities: {
					textDocumentSync: 1,
					hoverProvider: true,
					definitionProvider: true,
					typeDefinitionProvider: true,
					implementationProvider: true,
					referencesProvider: true,
					documentSymbolProvider: true,
					workspaceSymbolProvider: true,
					codeActionProvider: true,
					renameProvider: true,
					documentFormattingProvider: true,
				},
			},
		});
		return;
	}
	if (msg.method === "initialized" || msg.method === "exit") {
		if (msg.method === "exit") process.exit(0);
		return;
	}
	if (msg.method === "shutdown") {
		send({ jsonrpc: "2.0", id: msg.id, result: null });
		return;
	}
	if (msg.method === "textDocument/didOpen") {
		const td = msg.params.textDocument;
		docs.set(td.uri, td.text);
		publishFor(td.uri, td.text);
		return;
	}
	if (msg.method === "textDocument/didChange") {
		const uri = msg.params.textDocument.uri;
		const text = msg.params.contentChanges[0].text;
		docs.set(uri, text);
		publishFor(uri, text);
		return;
	}
	if (msg.method === "textDocument/didSave") {
		const uri = msg.params.textDocument.uri;
		const text = msg.params.text ?? docs.get(uri) ?? "";
		publishFor(uri, text);
		return;
	}
	if (msg.method === "textDocument/didClose") {
		docs.delete(msg.params.textDocument.uri);
		return;
	}
	if (msg.method === "textDocument/hover") {
		const { position, textDocument } = msg.params;
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				contents: { kind: "markdown", value: "function greet(name: string): string at " + (position.line + 1) + ":" + (position.character + 1) },
				range: { start: position, end: { line: position.line, character: position.character + 5 } },
			},
		});
		return;
	}
	if (
		msg.method === "textDocument/definition" ||
		msg.method === "textDocument/typeDefinition" ||
		msg.method === "textDocument/implementation"
	) {
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: [{ uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } } }],
		});
		return;
	}
	if (msg.method === "textDocument/references") {
		const otherUri = pathToFileURL(path.join(rootDir, "caller.mock")).href;
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: [
				{ uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } } },
				{ uri: otherUri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } },
			],
		});
		return;
	}
	if (msg.method === "textDocument/documentSymbol") {
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: [
				{
					name: "greet",
					kind: 12,
					range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
					selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } },
				},
			],
		});
		return;
	}
	if (msg.method === "workspace/symbol") {
		const uri = pathToFileURL(path.join(rootDir, "main.mock")).href;
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: [
				{
					name: "greet",
					kind: 12,
					containerName: "main",
					location: { uri, range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } } },
				},
			],
		});
		return;
	}
	if (msg.method === "textDocument/codeAction") {
		const uri = msg.params.textDocument.uri;
		const text = docs.get(uri) ?? "";
		const lines = text.split(/\\r?\\n/);
		const idx = (lines[0] ?? "").indexOf("ERROR_HERE");
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: [
				{
					title: "Replace ERROR_HERE with OK_VALUE",
					kind: "quickfix",
					edit: {
						changes: {
							[uri]: [
								{
									range: {
										start: { line: 0, character: Math.max(0, idx) },
										end: { line: 0, character: Math.max(0, idx) + 10 },
									},
									newText: "OK_VALUE",
								},
							],
						},
					},
				},
			],
		});
		return;
	}
	if (msg.method === "textDocument/rename") {
		const mainUri = msg.params.textDocument.uri;
		const callerUri = pathToFileURL(path.join(rootDir, "caller.mock")).href;
		const newName = msg.params.newName;
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				changes: {
					[mainUri]: [{ range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } }, newText: newName }],
					[callerUri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: newName }],
				},
			},
		});
		return;
	}
	if (msg.method === "workspace/willRenameFiles") {
		const callerUri = pathToFileURL(path.join(rootDir, "caller.mock")).href;
		const movedFile = path.basename(fileURLToPath(msg.params.files[0].newUri));
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				documentChanges: [
					{
						textDocument: { uri: callerUri, version: 1 },
						edits: [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 9 } }, newText: movedFile }],
					},
				],
			},
		});
		return;
	}
	if (msg.method === "textDocument/formatting") {
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "  " }],
		});
		return;
	}
	if (msg.id !== undefined) {
		send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unhandled: " + msg.method } });
	}
}

process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	while (true) {
		const sep = buffer.indexOf("\\r\\n\\r\\n");
		if (sep === -1) return;
		const header = buffer.subarray(0, sep).toString("ascii");
		const m = /content-length:\\s*(\\d+)/i.exec(header);
		if (!m) { buffer = buffer.subarray(sep + 4); continue; }
		const len = parseInt(m[1], 10);
		if (buffer.length < sep + 4 + len) return;
		const body = buffer.subarray(sep + 4, sep + 4 + len).toString("utf8");
		buffer = buffer.subarray(sep + 4 + len);
		handle(JSON.parse(body));
	}
});
`;

async function createMockRequest(method: string, urlPath: string, body?: unknown): Promise<IncomingMessage> {
	const chunks = body !== undefined ? [Buffer.from(JSON.stringify(body), "utf8")] : [];
	const req = Readable.from(chunks) as unknown as IncomingMessage;
	req.method = method;
	req.url = urlPath;
	req.headers = {
		host: "127.0.0.1:3000",
		...(body !== undefined ? { "content-type": "application/json" } : {}),
	};
	return req;
}

function captureResponse(): { res: ServerResponse; status: () => number; json: () => unknown } {
	let statusCode = 200;
	let sent = false;
	const chunks: Buffer[] = [];
	const res = {
		statusCode: 200,
		get headersSent() {
			return sent;
		},
		setHeader() {},
		getHeader() {
			return undefined;
		},
		writeHead(code: number) {
			statusCode = code;
			return res;
		},
		write(chunk: Buffer | string) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			return true;
		},
		end(chunk?: Buffer | string) {
			if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			sent = true;
			return res;
		},
	} as unknown as ServerResponse;
	return {
		res,
		status: () => statusCode,
		json: () => JSON.parse(Buffer.concat(chunks).toString("utf8")),
	};
}

describe("lsp-tools plugin", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		while (tempDirs.length) {
			const dir = tempDirs.pop();
			if (dir) await rm(dir, { recursive: true, force: true });
		}
	});

	async function setupHarness() {
		const agentDir = await mkdtemp(path.join(tmpdir(), "hcode-lsp-agent-"));
		const workDir = await mkdtemp(path.join(tmpdir(), "hcode-lsp-ws-"));
		tempDirs.push(agentDir, workDir);

		const serverScript = path.join(agentDir, "mock-lsp-server.mjs");
		await writeFile(serverScript, MOCK_LSP_SERVER, "utf8");
		// Executable wrapper or direct node command via lsp.json
		await mkdir(path.join(workDir, ".hasilan-code"), { recursive: true });
		await writeFile(
			path.join(workDir, ".hasilan-code", "lsp.json"),
			JSON.stringify({
				mock: {
					label: "Mock LSP",
					command: process.execPath,
					args: [serverScript],
					extensions: [".mock"],
					rootMarkers: [],
				},
			}),
			"utf8",
		);
		await writeFile(path.join(workDir, "main.mock"), "function greet(name) {\n  return name;\n}\n", "utf8");
		await writeFile(path.join(workDir, "caller.mock"), "greet('hi');\nmain.mock\n", "utf8");
		await writeFile(path.join(workDir, "broken.mock"), "const x = ERROR_HERE; // WARN_HERE\n", "utf8");

		// Only enable lsp-tools for isolated test.
		const files = new WorkspaceFiles();
		const ws = await files.register(workDir, "ws-test");
		const isolatedFiles = new WorkspaceFiles();

		let runtimeRef: Awaited<ReturnType<typeof loadServerProfile>>;
		const catalog = createBuiltinPluginCatalog(agentDir, () => runtimeRef);
		const restrictedCatalog = new Map([[LSP_TOOLS_ID, catalog.get(LSP_TOOLS_ID)!]]);

		runtimeRef = await loadServerProfile(agentDir, restrictedCatalog, {
			initialServices(services) {
				services.provide(CORE_SERVICES.cwd, workDir);
				services.provide(CORE_SERVICES.agentDir, agentDir);
				services.provide(CORE_SERVICES.files, files);
				services.provide(CORE_SERVICES.isolatedFiles, isolatedFiles);
			},
		});

		const session = {
			sessionId: "s-1",
			workspaceId: ws.id,
			cwd: ws.path,
		};
		const tools = runtimeRef.toolsForSession(session);
		const lspTool = tools.find((t) => t.name === "lsp");
		expect(lspTool).toBeDefined();

		return { runtime: runtimeRef, lspTool: lspTool!, session, ws, workDir, serverScript };
	}

	it("handles pure text edit and symbol column helpers", () => {
		expect(resolveSymbolColumn("foo() + foo()", 1, "foo")).toBe(1);
		expect(resolveSymbolColumn("foo() + foo()", 1, "foo#2")).toBe(9);
		expect(resolveSymbolColumn("日本語 greet()", 1, "greet")).toBe(5);
		expect(
			applyTextEdits("hello world", [
				{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "hi" },
				{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } }, newText: "LSP" },
			]),
		).toBe("hi LSP");
	});

	it("runs status, diagnostics, hover, definition, references, symbols, rename, rename_file, code_actions, format, API, hooks, and clean disposal", async () => {
		const { runtime, lspTool, session, ws, workDir } = await setupHarness();
		try {
			// 1. status
			const statusRes = await lspTool.execute("t1", { action: "status" }, undefined, undefined, undefined as never);
			expect(statusRes.content[0].type).toBe("text");
			if (statusRes.content[0].type === "text") {
				expect(statusRes.content[0].text).toContain("mock (available)");
			}

			// 2. diagnostics (multibyte UTF-8 message)
			const diagRes = await lspTool.execute(
				"t2",
				{ action: "diagnostics", path: "broken.mock" },
				undefined,
				undefined,
				undefined as never,
			);
			if (diagRes.content[0].type === "text") {
				expect(diagRes.content[0].text).toContain("型エラー: ERROR_HERE は許可されていません");
				expect(diagRes.content[0].text).toContain("E001");
			}

			// 3. hover with symbol resolution
			const hoverRes = await lspTool.execute(
				"t3",
				{ action: "hover", path: "main.mock", line: 1, symbol: "greet" },
				undefined,
				undefined,
				undefined as never,
			);
			if (hoverRes.content[0].type === "text") {
				expect(hoverRes.content[0].text).toContain("function greet(name: string): string at 1:10");
			}

			// 4. definition & references
			const defRes = await lspTool.execute(
				"t4",
				{ action: "definition", path: "main.mock", line: 1, column: 10 },
				undefined,
				undefined,
				undefined as never,
			);
			if (defRes.content[0].type === "text") {
				expect(defRes.content[0].text).toContain("main.mock:1:10");
			}
			const refRes = await lspTool.execute(
				"t5",
				{ action: "references", path: "main.mock", line: 1, column: 10 },
				undefined,
				undefined,
				undefined as never,
			);
			if (refRes.content[0].type === "text") {
				expect(refRes.content[0].text).toContain("main.mock:1:10");
				expect(refRes.content[0].text).toContain("caller.mock:1:1");
			}

			// 5. symbols (document & workspace)
			const docSym = await lspTool.execute(
				"t6",
				{ action: "symbols", path: "main.mock" },
				undefined,
				undefined,
				undefined as never,
			);
			if (docSym.content[0].type === "text") {
				expect(docSym.content[0].text).toContain("function greet");
			}
			const wsSym = await lspTool.execute(
				"t7",
				{ action: "symbols", query: "greet" },
				undefined,
				undefined,
				undefined as never,
			);
			if (wsSym.content[0].type === "text") {
				expect(wsSym.content[0].text).toContain("function greet (main)");
			}

			// 6. code_actions (preview vs apply)
			const caPreview = await lspTool.execute(
				"t8",
				{ action: "code_actions", path: "broken.mock", line: 1, column: 11 },
				undefined,
				undefined,
				undefined as never,
			);
			if (caPreview.content[0].type === "text") {
				expect(caPreview.content[0].text).toContain("Replace ERROR_HERE with OK_VALUE");
			}
			expect(await readFile(path.join(workDir, "broken.mock"), "utf8")).toContain("ERROR_HERE");

			await lspTool.execute(
				"t9",
				{ action: "code_actions", path: "broken.mock", line: 1, column: 11, apply: true, actionIndex: 0 },
				undefined,
				undefined,
				undefined as never,
			);
			expect(await readFile(path.join(workDir, "broken.mock"), "utf8")).toContain("OK_VALUE");

			// 7. rename (multi-file via WorkspaceFiles.commit())
			await lspTool.execute(
				"t10",
				{ action: "rename", path: "main.mock", line: 1, symbol: "greet", newName: "hello" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(await readFile(path.join(workDir, "main.mock"), "utf8")).toContain("function hello(");
			expect(await readFile(path.join(workDir, "caller.mock"), "utf8")).toContain("hello('hi');");

			// 8. format
			await writeFile(path.join(workDir, "fmt.mock"), "ab\n", "utf8");
			await lspTool.execute("t11", { action: "format", path: "fmt.mock" }, undefined, undefined, undefined as never);
			expect(await readFile(path.join(workDir, "fmt.mock"), "utf8")).toBe("  \n");

			// 9. rename_file (merges willRenameFiles edit)
			await lspTool.execute(
				"t12",
				{ action: "rename_file", path: "main.mock", newPath: "greet.mock" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(await readFile(path.join(workDir, "greet.mock"), "utf8")).toContain("function hello(");
			expect(await readFile(path.join(workDir, "caller.mock"), "utf8")).toContain("greet.mock");

			// 10. afterToolCall auto-diagnostics (error -> appendText, clean -> empty)
			await writeFile(path.join(workDir, "err.mock"), "ERROR_HERE\n", "utf8");
			const errHook = await runtime.runAfterToolCall(session, "write", false, { path: "err.mock" });
			expect(errHook.appendText).toContain("[LSP Diagnostics]");
			expect(errHook.appendText).toContain("型エラー: ERROR_HERE は許可されていません");

			await writeFile(path.join(workDir, "clean.mock"), "const ok = 1;\n", "utf8");
			const cleanHook = await runtime.runAfterToolCall(session, "edit", false, { path: "clean.mock" });
			expect(cleanHook.appendText).toBeUndefined();

			// 11. HTTP API endpoints
			const diagApiUrl = new URL(`http://127.0.0.1:3000/api/lsp/diagnostics?workspaceId=${ws.id}&path=err.mock`);
			const diagCap = captureResponse();
			const diagHandled = await runtime.handleApi(
				await createMockRequest("GET", diagApiUrl.pathname + diagApiUrl.search),
				diagCap.res,
				diagApiUrl,
				["api", "lsp", "diagnostics"],
			);
			expect(diagHandled).toBe(true);
			expect(diagCap.status()).toBe(200);
			const diagJson = diagCap.json() as { diagnostics: { severity: string }[] };
			expect(diagJson.diagnostics.some((d) => d.severity === "error")).toBe(true);

			const hoverApiUrl = new URL("http://127.0.0.1:3000/api/lsp/hover");
			const hoverCap = captureResponse();
			const hoverHandled = await runtime.handleApi(
				await createMockRequest("POST", hoverApiUrl.pathname, {
					workspaceId: ws.id,
					path: "greet.mock",
					line: 1,
					column: 10,
				}),
				hoverCap.res,
				hoverApiUrl,
				["api", "lsp", "hover"],
			);
			expect(hoverHandled).toBe(true);
			expect(hoverCap.status()).toBe(200);
			const hoverJson = hoverCap.json() as { hover: { contents: string } };
			expect(hoverJson.hover.contents).toContain("function greet");

			const defApiUrl = new URL("http://127.0.0.1:3000/api/lsp/definition");
			const defCap = captureResponse();
			const defHandled = await runtime.handleApi(
				await createMockRequest("POST", defApiUrl.pathname, {
					workspaceId: ws.id,
					path: "greet.mock",
					line: 1,
					column: 10,
				}),
				defCap.res,
				defApiUrl,
				["api", "lsp", "definition"],
			);
			expect(defHandled).toBe(true);
			expect(defCap.status()).toBe(200);
			const defJson = defCap.json() as { locations: { path: string }[] };
			expect(defJson.locations.length).toBeGreaterThan(0);

			// 12. Regression: cleared diagnostics ([]) must not fall back to stale cached errors.
			await writeFile(path.join(workDir, "err.mock"), "const fixed = 1;\n", "utf8");
			const clearedRes = await lspTool.execute(
				"t13",
				{ action: "diagnostics", path: "err.mock" },
				undefined,
				undefined,
				undefined as never,
			);
			if (clearedRes.content[0].type === "text") {
				expect(clearedRes.content[0].text).toBe("No diagnostics.");
			}

			// 13. Regression: filenames starting with ".." inside the workspace must be allowed.
			await writeFile(path.join(workDir, "..foo.mock"), "function greet() {}\n", "utf8");
			const dotdotHover = await lspTool.execute(
				"t14",
				{ action: "hover", path: "..foo.mock", line: 1, symbol: "greet" },
				undefined,
				undefined,
				undefined as never,
			);
			if (dotdotHover.content[0].type === "text") {
				expect(dotdotHover.content[0].text).toContain("function greet");
			}

			// 14. Regression: symlink escaping workspace must be rejected by both symbol resolution and manager reads.
			const outsideDir = await mkdtemp(path.join(tmpdir(), "hcode-lsp-outside-"));
			tempDirs.push(outsideDir);
			const outsideFile = path.join(outsideDir, "secret.mock");
			await writeFile(outsideFile, "function secret() {}\n", "utf8");
			await symlink(outsideFile, path.join(workDir, "escape.mock"));
			await expect(
				lspTool.execute(
					"t15",
					{ action: "hover", path: "escape.mock", line: 1, symbol: "secret" },
					undefined,
					undefined,
					undefined as never,
				),
			).rejects.toThrow(/escapes workspace/i);
			await expect(
				lspTool.execute(
					"t16",
					{ action: "diagnostics", path: "escape.mock" },
					undefined,
					undefined,
					undefined as never,
				),
			).rejects.toThrow(/escapes workspace/i);

			// 15. Regression: uriToFilePath rejects non-file:// URIs.
			expect(() => uriToFilePath("https://example.com/file.ts")).toThrow(/non-file URI/i);
		} finally {
			// 16. Clean EffectScope disposal
			await runtime.close();
		}
	}, 20_000);
});
