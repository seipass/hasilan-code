import { type Static, Type } from "typebox";

export type LspDiagnosticSeverity = "error" | "warning" | "information" | "hint";

export interface LspDiagnostic {
	path: string;
	/** 1-indexed start line. */
	line: number;
	/** 1-indexed start column (UTF-16 code units). */
	column: number;
	/** 1-indexed end line. */
	endLine: number;
	/** 1-indexed end column (UTF-16 code units). */
	endColumn: number;
	severity: LspDiagnosticSeverity;
	message: string;
	source?: string;
	code?: string | number;
}

export interface LspServerStatus {
	id: string;
	label: string;
	rootDir: string;
	state: "available" | "stopped" | "starting" | "running" | "failed" | "restarting";
	command?: string;
	args?: string[];
	extensions: string[];
	openFiles: number;
	diagnosticFiles: number;
	restarts: number;
	lastError?: string;
}

export interface LspHoverResult {
	contents: string;
	line?: number;
	column?: number;
	endLine?: number;
	endColumn?: number;
}

export interface LspLocation {
	path: string;
	/** 1-indexed start line. */
	line: number;
	/** 1-indexed start column (UTF-16 code units). */
	column: number;
	/** 1-indexed end line. */
	endLine: number;
	/** 1-indexed end column (UTF-16 code units). */
	endColumn: number;
	preview?: string;
}

export interface LspSymbol {
	name: string;
	kind: string;
	path?: string;
	line: number;
	column: number;
	endLine: number;
	endColumn: number;
	containerName?: string;
	children?: LspSymbol[];
}

export const lspPluginConfigSchema = Type.Object(
	{
		autoDiagnostics: Type.Optional(Type.Boolean()),
		formatOnEdit: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

export type LspPluginConfig = Static<typeof lspPluginConfigSchema>;

export interface LspDiagnosticsResponse {
	path: string;
	diagnostics: LspDiagnostic[];
}
