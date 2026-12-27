import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { Type } from "typebox";
import {
	AST_DEFAULT_LIMIT,
	AST_MAX_LIMIT,
	type AstEditResult,
	type AstGrepResult,
	astEdit,
	astGrep,
	resolveAstBlock,
	SUPPORTED_AST_EXTENSIONS,
	SUPPORTED_AST_LANGUAGES,
} from "../tools/ast-engine.ts";
import type { WorkspaceFiles } from "../workspace-files.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const AST_TOOLS_META = {
	label: "AST 構造検索・リライト",
	description: "tree-sitter (ast-grep) による構造コード検索・一括リライトと多言語ブロック解決を提供します。",
	category: "tools",
} as const;

const astLanguageHint = `Supported @ast-grep/napi languages: ${SUPPORTED_AST_LANGUAGES.join(", ")} (extensions: ${SUPPORTED_AST_EXTENSIONS.join(", ")}).`;

const astGrepSchema = Type.Object(
	{
		pattern: Type.Optional(Type.String({ minLength: 1 })),
		kind: Type.Optional(Type.String({ minLength: 1 })),
		language: Type.Optional(Type.String({ minLength: 1 })),
		paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: AST_MAX_LIMIT })),
	},
	{ additionalProperties: false },
);

const astEditOpSchema = Type.Object(
	{
		pattern: Type.String({ minLength: 1 }),
		rewrite: Type.String(),
		kind: Type.Optional(Type.String({ minLength: 1 })),
	},
	{ additionalProperties: false },
);

const astEditSchema = Type.Object(
	{
		ops: Type.Array(astEditOpSchema, { minItems: 1 }),
		paths: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
		language: Type.Optional(Type.String({ minLength: 1 })),
		dryRun: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

function formatAstGrepOutput(result: AstGrepResult): string {
	if (!result.matches.length) {
		return `No AST matches found across ${result.filesScanned} file(s).`;
	}
	const lines: string[] = [
		`Found ${result.totalMatched} match(es) across ${result.filesScanned} file(s)${result.truncated ? ` (showing ${result.matches.length}, truncated by ${result.truncationReason})` : ""}.`,
	];
	for (const match of result.matches) {
		const location = `${match.path}:${match.startLine}:${match.startColumn}-${match.endLine}:${match.endColumn}`;
		const captureKeys = Object.keys(match.captures);
		const captureSuffix = captureKeys.length ? ` ${JSON.stringify(match.captures)}` : "";
		lines.push(`\n${location} [${match.kind}]${captureSuffix}\n${match.text}`);
	}
	return lines.join("\n");
}

function formatAstEditOutput(result: AstEditResult): string {
	if (result.filesChanged === 0 && !result.commit) {
		return "No AST changes matched.";
	}
	const header = result.dryRun
		? `Dry run: ${result.totalReplacements} replacement(s) across ${result.filesChanged} file(s) (not written).`
		: result.applied
			? `Applied ${result.totalReplacements} replacement(s) across ${result.filesChanged} file(s).`
			: `AST edit did not fully apply (${result.filesChanged} file(s) applied).`;
	const sections = [header, ...result.diffs.map((entry) => entry.diff)];
	if (result.truncated) sections.push("[Additional diffs truncated to stay within 50 KiB]");
	if (result.commit) {
		const errors = result.commit.files.filter((entry) => entry.error).map((entry) => `${entry.path}: ${entry.error}`);
		if (errors.length) sections.push(...errors);
	}
	return sections.join("\n\n");
}

export function createAstTools(files: WorkspaceFiles, workspaceId: string, cwd: string): ToolDefinition[] {
	const grepTool: ToolDefinition<typeof astGrepSchema, AstGrepResult> = {
		name: "ast_grep",
		label: "ast_grep",
		description: `Search code structurally using ast-grep patterns (e.g. console.log($A), foo($$$ARGS)) and/or AST node kinds (e.g. function_declaration). Respects .gitignore and workspace confinement. Default limit ${AST_DEFAULT_LIMIT}, max ${AST_MAX_LIMIT}, capped at 50 KiB. ${astLanguageHint}`,
		promptSnippet: "Search workspace files by AST pattern or node kind",
		parameters: astGrepSchema,
		execute: async (_id, params, signal) => {
			const result = await astGrep(cwd, params, signal);
			return {
				content: [{ type: "text", text: formatAstGrepOutput(result) }],
				details: result,
			};
		},
	};

	const editTool: ToolDefinition<typeof astEditSchema, AstEditResult> = {
		name: "ast_edit",
		label: "ast_edit",
		description: `Apply ordered structural AST rewrite operations using ast-grep patterns and metavariables ($A, $$$ARGS). Commits atomically via WorkspaceFiles unless dryRun is true. Respects .gitignore and workspace confinement. ${astLanguageHint}`,
		promptSnippet: "Rewrite workspace files structurally with AST patterns",
		parameters: astEditSchema,
		executionMode: "sequential",
		execute: async (_id, params, signal) => {
			const result = await astEdit(files, workspaceId, cwd, params, signal);
			return {
				content: [{ type: "text", text: formatAstEditOutput(result) }],
				details: result,
			};
		},
	};

	return [grepTool, editTool] as unknown as ToolDefinition[];
}

export function astToolsPlugin(filesOverride?: WorkspaceFiles, isolatedFilesOverride?: WorkspaceFiles): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: AST_TOOLS_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.provideService(CORE_SERVICES.astBlockResolver, { resolveBlock: resolveAstBlock });
			ctx.registerTools(({ isolated, sessionId, workspaceId }) => {
				const files = filesOverride ?? ctx.requireService(CORE_SERVICES.files);
				const isolatedFiles = isolatedFilesOverride ?? ctx.requireService(CORE_SERVICES.isolatedFiles);
				const targetFiles = isolated ? isolatedFiles : files;
				const targetWorkspaceId = isolated ? sessionId : workspaceId;
				const targetCwd = targetFiles.getWorkspaceRoot(targetWorkspaceId);
				return createAstTools(targetFiles, targetWorkspaceId, targetCwd);
			});
		},
	});
}
