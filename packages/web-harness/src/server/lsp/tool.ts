import path from "node:path";
import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { LspLocation, LspSymbol } from "../../shared/lsp.ts";
import type { FileChange, WorkspaceFiles } from "../workspace-files.ts";
import { applyTextEdits, filePathToUri, workspaceEditToFileChanges } from "./client.ts";
import { formatDiagnostics, type LspManager, resolveSymbolColumn } from "./manager.ts";

const lspParamsSchema = Type.Object({
	action: Type.Union([
		Type.Literal("status"),
		Type.Literal("diagnostics"),
		Type.Literal("hover"),
		Type.Literal("definition"),
		Type.Literal("type_definition"),
		Type.Literal("implementation"),
		Type.Literal("references"),
		Type.Literal("symbols"),
		Type.Literal("code_actions"),
		Type.Literal("rename"),
		Type.Literal("rename_file"),
		Type.Literal("format"),
	]),
	path: Type.Optional(Type.String({ description: "Workspace-relative file path" })),
	line: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed line number" })),
	column: Type.Optional(
		Type.Integer({ minimum: 1, description: "1-indexed column number (optional if symbol given)" }),
	),
	symbol: Type.Optional(
		Type.String({ description: "Symbol text on the target line, e.g. 'foo' or 'foo#2' for the 2nd occurrence" }),
	),
	endLine: Type.Optional(Type.Integer({ minimum: 1 })),
	endColumn: Type.Optional(Type.Integer({ minimum: 1 })),
	query: Type.Optional(Type.String({ description: "Search query for workspace symbols" })),
	newName: Type.Optional(Type.String({ description: "New identifier name for rename" })),
	newPath: Type.Optional(Type.String({ description: "Destination workspace-relative path for rename_file" })),
	apply: Type.Optional(Type.Boolean({ description: "Apply code action edit (defaults to false)" })),
	actionIndex: Type.Optional(Type.Integer({ minimum: 0, description: "Index of code action to apply" })),
	includeDeclaration: Type.Optional(Type.Boolean()),
});

type LspToolParams = Static<typeof lspParamsSchema>;

function formatLocations(locations: readonly LspLocation[]): string {
	if (locations.length === 0) return "No locations found.";
	return locations
		.map((loc) => `${loc.path}:${loc.line}:${loc.column}${loc.preview ? `  ${loc.preview}` : ""}`)
		.join("\n");
}

function flattenSymbols(symbols: readonly LspSymbol[], depth = 0): string[] {
	const lines: string[] = [];
	const indent = "  ".repeat(depth);
	for (const sym of symbols) {
		const loc = sym.path ? `${sym.path}:${sym.line}` : `L${sym.line}`;
		const container = sym.containerName ? ` (${sym.containerName})` : "";
		lines.push(`${indent}${sym.kind} ${sym.name}${container} [${loc}]`);
		if (sym.children?.length) {
			lines.push(...flattenSymbols(sym.children, depth + 1));
		}
	}
	return lines;
}

async function resolvePosition(
	files: WorkspaceFiles,
	workspaceId: string,
	relPath: string,
	line: number | undefined,
	column: number | undefined,
	symbol: string | undefined,
): Promise<{ line: number; column: number }> {
	if (!line) throw new Error("`line` (1-indexed) is required for this LSP action");
	if (column) return { line, column };
	if (symbol) {
		const snapshot = await files.read(workspaceId, relPath);
		const text = snapshot.bytes.toString("utf8");
		const resolved = resolveSymbolColumn(text, line, symbol);
		if (!resolved) {
			throw new Error(`Symbol "${symbol}" was not found on line ${line} of ${relPath}`);
		}
		return { line, column: resolved };
	}
	return { line, column: 1 };
}

function summarizeCommit(changes: readonly FileChange[]): string {
	const lines: string[] = [];
	for (const change of changes) {
		if (change.operation === "move") lines.push(`moved ${change.path} -> ${change.moveDest}`);
		else if (change.operation === "delete") lines.push(`deleted ${change.path}`);
		else lines.push(`updated ${change.path}`);
	}
	return lines.join("\n");
}

export function createLspTool(
	manager: LspManager,
	files: WorkspaceFiles,
	workspaceId: string,
	rootDir: string,
): ToolDefinition<typeof lspParamsSchema> {
	return {
		name: "lsp",
		label: "LSP",
		description:
			"Code intelligence via Language Server Protocol: diagnostics, hover, definition, type_definition, implementation, references, symbols, code_actions, rename, rename_file, format, status. Positions are 1-indexed; pass `symbol` (e.g. 'foo' or 'foo#2') instead of `column` when convenient. Mutating actions commit atomically.",
		parameters: lspParamsSchema,
		async execute(_toolCallId, params: LspToolParams) {
			if (params.action === "status") {
				const statuses = manager.getStatuses(rootDir);
				if (statuses.length === 0) {
					return {
						content: [{ type: "text", text: "No LSP servers detected for this workspace." }],
						details: { servers: [] },
					};
				}
				const text = statuses
					.map(
						(s) =>
							`${s.id} (${s.state}) [${s.extensions.join(", ")}] open=${s.openFiles} diagFiles=${s.diagnosticFiles}${s.lastError ? ` error=${s.lastError}` : ""}`,
					)
					.join("\n");
				return { content: [{ type: "text", text }], details: { servers: statuses } };
			}

			if (params.action === "diagnostics") {
				const diagnostics = await manager.getDiagnostics(rootDir, params.path);
				const text = diagnostics.length === 0 ? "No diagnostics." : formatDiagnostics(diagnostics, 50);
				return { content: [{ type: "text", text }], details: { diagnostics } };
			}

			if (params.action === "symbols") {
				const symbols = await manager.symbols(rootDir, params.path, params.query ?? "");
				const text = symbols.length === 0 ? "No symbols found." : flattenSymbols(symbols).join("\n");
				return { content: [{ type: "text", text }], details: { symbols } };
			}

			if (!params.path) {
				throw new Error(`\`path\` is required for LSP action "${params.action}"`);
			}
			const relPath = files.normalizePath(params.path);

			if (params.action === "hover") {
				const pos = await resolvePosition(files, workspaceId, relPath, params.line, params.column, params.symbol);
				const result = await manager.hover(rootDir, relPath, pos.line, pos.column);
				return {
					content: [{ type: "text", text: result?.contents ?? "No hover information." }],
					details: { hover: result ?? null },
				};
			}

			if (
				params.action === "definition" ||
				params.action === "type_definition" ||
				params.action === "implementation"
			) {
				const pos = await resolvePosition(files, workspaceId, relPath, params.line, params.column, params.symbol);
				const locations = await manager.locations(rootDir, relPath, pos.line, pos.column, params.action);
				return {
					content: [{ type: "text", text: formatLocations(locations) }],
					details: { locations },
				};
			}

			if (params.action === "references") {
				const pos = await resolvePosition(files, workspaceId, relPath, params.line, params.column, params.symbol);
				const locations = await manager.references(
					rootDir,
					relPath,
					pos.line,
					pos.column,
					params.includeDeclaration ?? true,
				);
				return {
					content: [{ type: "text", text: formatLocations(locations) }],
					details: { locations },
				};
			}

			if (params.action === "code_actions") {
				const pos = await resolvePosition(files, workspaceId, relPath, params.line, params.column, params.symbol);
				const actions = await manager.codeActions(
					rootDir,
					relPath,
					pos.line,
					pos.column,
					params.endLine,
					params.endColumn,
				);
				if (params.apply === true) {
					const idx = params.actionIndex ?? 0;
					const chosen = actions[idx];
					if (!chosen) throw new Error(`No code action at index ${idx}`);
					if (!chosen.edit) throw new Error(`Code action "${chosen.title}" has no workspace edit to apply`);
					const changes = await workspaceEditToFileChanges(files, workspaceId, rootDir, chosen.edit);
					if (changes.length === 0) {
						return {
							content: [{ type: "text", text: `Code action "${chosen.title}" produced no changes.` }],
							details: { applied: false, action: chosen.title },
						};
					}
					const result = await files.commit(workspaceId, changes);
					return {
						content: [{ type: "text", text: `Applied "${chosen.title}":\n${summarizeCommit(changes)}` }],
						details: { applied: true, action: chosen.title, commit: result },
					};
				}
				const text =
					actions.length === 0
						? "No code actions available."
						: actions
								.map((a, i) => `[${i}] ${a.title}${a.kind ? ` (${a.kind})` : ""}${a.edit ? " [editable]" : ""}`)
								.join("\n");
				return {
					content: [{ type: "text", text }],
					details: { actions: actions.map((a) => ({ title: a.title, kind: a.kind, hasEdit: !!a.edit })) },
				};
			}

			if (params.action === "rename") {
				if (!params.newName?.trim()) throw new Error("`newName` is required for LSP rename");
				const pos = await resolvePosition(files, workspaceId, relPath, params.line, params.column, params.symbol);
				const edit = await manager.rename(rootDir, relPath, pos.line, pos.column, params.newName);
				if (!edit) {
					return {
						content: [{ type: "text", text: "LSP server returned no rename edits." }],
						details: { applied: false },
					};
				}
				const changes = await workspaceEditToFileChanges(files, workspaceId, rootDir, edit);
				if (changes.length === 0) {
					return {
						content: [{ type: "text", text: "Rename produced no file changes." }],
						details: { applied: false },
					};
				}
				const result = await files.commit(workspaceId, changes);
				return {
					content: [{ type: "text", text: `Renamed to "${params.newName}":\n${summarizeCommit(changes)}` }],
					details: { applied: true, commit: result },
				};
			}

			if (params.action === "rename_file") {
				if (!params.newPath?.trim()) throw new Error("`newPath` is required for LSP rename_file");
				const newRel = files.normalizePath(params.newPath);
				const willRenameEdit = await manager.willRenameFile(rootDir, relPath, newRel);
				const oldUri = filePathToUri(path.resolve(rootDir, relPath));
				const newUri = filePathToUri(path.resolve(rootDir, newRel));
				const mergedEdit = {
					changes: willRenameEdit?.changes,
					documentChanges: [
						...(willRenameEdit?.documentChanges ?? []),
						{ kind: "rename" as const, oldUri, newUri },
					],
				};
				const changes = await workspaceEditToFileChanges(files, workspaceId, rootDir, mergedEdit);
				const result = await files.commit(workspaceId, changes);
				await manager.closeDocument(rootDir, relPath);
				return {
					content: [{ type: "text", text: `Renamed file:\n${summarizeCommit(changes)}` }],
					details: { applied: true, commit: result },
				};
			}

			if (params.action === "format") {
				const edits = await manager.format(rootDir, relPath);
				if (edits.length === 0) {
					return {
						content: [{ type: "text", text: `No formatting changes for ${relPath}.` }],
						details: { applied: false },
					};
				}
				const snapshot = await files.read(workspaceId, relPath);
				const afterText = applyTextEdits(snapshot.bytes.toString("utf8"), edits);
				const afterBytes = Buffer.from(afterText, "utf8");
				if (afterBytes.equals(snapshot.bytes)) {
					return {
						content: [{ type: "text", text: `No formatting changes for ${relPath}.` }],
						details: { applied: false },
					};
				}
				const result = await files.commit(workspaceId, [
					{
						path: snapshot.path,
						expectedRevision: snapshot.revision,
						beforeBytes: snapshot.bytes,
						afterBytes,
						operation: "update",
					},
				]);
				return {
					content: [{ type: "text", text: `Formatted ${relPath} (${edits.length} edit(s)).` }],
					details: { applied: true, edits: edits.length, commit: result },
				};
			}

			throw new Error(`Unsupported LSP action: ${String(params.action)}`);
		},
	};
}
