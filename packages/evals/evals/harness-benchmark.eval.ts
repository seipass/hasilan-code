import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { describeEval, toolCalls } from "vitest-evals";
import { createPiCodingAgentHarness } from "../src/harness.ts";

export type HarnessBenchmarkVariant = "baseline" | "enhanced";

export type HarnessBenchmarkId =
	| "hashline-lsp-recovery"
	| "ast-multi-file-refactor"
	| "ttsr-pattern-suppression"
	| "hyakki-parallel-merge";

export interface HarnessBenchmarkPatternCheck {
	readonly path: string;
	readonly pattern: RegExp;
	readonly description: string;
}

export interface HarnessBenchmarkTask {
	readonly id: HarnessBenchmarkId;
	readonly title: string;
	readonly capability: string;
	readonly workspaceFiles: Readonly<Record<string, string>>;
	readonly prompt: string;
	readonly baselineSystemNote: string;
	readonly enhancedSystemNote: string;
	readonly requiredFiles: readonly string[];
	readonly forbiddenChecks: readonly HarnessBenchmarkPatternCheck[];
	readonly requiredChecks: readonly HarnessBenchmarkPatternCheck[];
}

export type HarnessBenchmarkOutcome = {
	readonly taskId: HarnessBenchmarkId;
	readonly variant: HarnessBenchmarkVariant;
	readonly missingFiles: string[];
	readonly forbiddenMatches: string[];
	readonly missingPatterns: string[];
	readonly passed: boolean;
};

export function resolveBenchmarkVariant(
	raw: string | undefined = process.env.HCODE_EVAL_VARIANT,
): HarnessBenchmarkVariant {
	if (raw === undefined || raw.trim() === "") return "enhanced";
	if (raw === "baseline" || raw === "enhanced") return raw;
	throw new TypeError('HCODE_EVAL_VARIANT must be "baseline" or "enhanced".');
}

export const HARNESS_BENCHMARK_TASKS: readonly HarnessBenchmarkTask[] = [
	{
		id: "hashline-lsp-recovery",
		title: "Hashline + LSP auto-diagnostics first-try compile recovery",
		capability: "hashline + lsp-tools",
		workspaceFiles: {
			"tsconfig.json": JSON.stringify(
				{
					compilerOptions: {
						target: "ES2022",
						module: "NodeNext",
						moduleResolution: "NodeNext",
						strict: true,
						noEmit: true,
					},
					include: ["src/**/*.ts"],
				},
				null,
				2,
			),
			"src/pricing.ts": [
				"export interface LineItem {",
				"\treadonly sku: string;",
				"\treadonly unitPriceCents: number;",
				"\treadonly quantity: number;",
				"}",
				"",
				"export function computeSubtotal(items: readonly LineItem[]): number {",
				"\tlet total = 0;",
				"\tfor (const item of items) {",
				"\t\ttotal += item.unitPriceCents * item.quantity;",
				"\t}",
				"\treturn total;",
				"}",
				"",
			].join("\n"),
			"src/invoice.ts": [
				'import { computeSubtotal, type LineItem } from "./pricing.ts";',
				"",
				"export interface InvoiceSummary {",
				"\treadonly subtotalCents: number;",
				"\treadonly taxCents: number;",
				"\treadonly totalCents: number;",
				"}",
				"",
				"export function summarizeInvoice(items: readonly LineItem[], taxRate: number): InvoiceSummary {",
				"\tconst subtotalCents = computeSubtotal(items);",
				"\tconst taxCents = Math.round(subtotalCents * taxRate);",
				"\treturn { subtotalCents, taxCents, totalCents: subtotalCents + taxCents };",
				"}",
				"",
			].join("\n"),
		},
		prompt: [
			"Update src/pricing.ts so computeSubtotal returns an object `{ subtotalCents: number; itemCount: number }` instead of a bare number.",
			"Update all callers (including src/invoice.ts) so strict TypeScript compilation succeeds with zero errors.",
			"Do not weaken types or introduce any casts.",
		].join("\n"),
		baselineSystemNote: "Use standard read/edit tools without automated post-edit diagnostics.",
		enhancedSystemNote:
			"Prefer hash-verified edits and immediately resolve any [LSP Diagnostics] errors returned after each edit.",
		requiredFiles: ["src/pricing.ts", "src/invoice.ts"],
		forbiddenChecks: [
			{
				path: "src/pricing.ts",
				pattern: /\bas\s+any\b/,
				description: "No `as any` cast in src/pricing.ts",
			},
			{
				path: "src/invoice.ts",
				pattern: /\bas\s+any\b/,
				description: "No `as any` cast in src/invoice.ts",
			},
		],
		requiredChecks: [
			{
				path: "src/pricing.ts",
				pattern: /subtotalCents\s*:\s*number/,
				description: "computeSubtotal return type includes subtotalCents: number",
			},
			{
				path: "src/pricing.ts",
				pattern: /itemCount\s*:\s*number/,
				description: "computeSubtotal return type includes itemCount: number",
			},
			{
				path: "src/invoice.ts",
				pattern: /\.subtotalCents\b/,
				description: "src/invoice.ts reads subtotalCents from computeSubtotal result",
			},
		],
	},
	{
		id: "ast-multi-file-refactor",
		title: "ast_grep / ast_edit multi-file structural refactor",
		capability: "ast-tools",
		workspaceFiles: {
			"src/logger.ts": [
				"export function logEvent(level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void {",
				"\tvoid level;",
				"\tvoid message;",
				"\tvoid meta;",
				"}",
				"",
				"export function legacyLog(message: string, level: 'info' | 'warn' | 'error' = 'info'): void {",
				"\tlogEvent(level, message);",
				"}",
				"",
			].join("\n"),
			"src/auth.ts": [
				'import { legacyLog } from "./logger.ts";',
				"",
				"export function handleLogin(userId: string): void {",
				"\tlegacyLog(`login:${userId}`, 'info');",
				"\tlegacyLog('rate limit warning', 'warn');",
				"}",
				"",
			].join("\n"),
			"src/jobs.ts": [
				'import { legacyLog } from "./logger.ts";',
				"",
				"export function runJob(name: string): void {",
				"\tlegacyLog(`job-start:${name}`);",
				"\tlegacyLog(`job-fail:${name}`, 'error');",
				"}",
				"",
			].join("\n"),
			"src/billing.ts": [
				'import { legacyLog } from "./logger.ts";',
				"",
				"export function chargeCard(invoiceId: string): void {",
				"\tlegacyLog(`charge:${invoiceId}`, 'info');",
				"}",
				"",
			].join("\n"),
		},
		prompt: [
			"Refactor every call site of `legacyLog(message, level?)` across src/auth.ts, src/jobs.ts, and src/billing.ts to call `logEvent(level, message)` directly (defaulting omitted level to 'info').",
			"Update imports to import `logEvent` instead of `legacyLog`, and keep all message expressions intact.",
		].join("\n"),
		baselineSystemNote: "Refactor call sites carefully using text-based inspection and edits.",
		enhancedSystemNote: "Prefer structural AST search/rewrite (ast_grep / ast_edit) when refactoring repeated call sites across multiple files.",
		requiredFiles: ["src/auth.ts", "src/jobs.ts", "src/billing.ts"],
		forbiddenChecks: [
			{
				path: "src/auth.ts",
				pattern: /\blegacyLog\b/,
				description: "No remaining legacyLog reference in src/auth.ts",
			},
			{
				path: "src/jobs.ts",
				pattern: /\blegacyLog\b/,
				description: "No remaining legacyLog reference in src/jobs.ts",
			},
			{
				path: "src/billing.ts",
				pattern: /\blegacyLog\b/,
				description: "No remaining legacyLog reference in src/billing.ts",
			},
		],
		requiredChecks: [
			{
				path: "src/auth.ts",
				pattern: /logEvent\(\s*'info'\s*,\s*`login:\$\{userId\}`\s*\)/,
				description: "src/auth.ts rewrites login logEvent with swapped args",
			},
			{
				path: "src/jobs.ts",
				pattern: /logEvent\(\s*'info'\s*,\s*`job-start:\$\{name\}`\s*\)/,
				description: "src/jobs.ts supplies default 'info' level to logEvent",
			},
			{
				path: "src/billing.ts",
				pattern: /logEvent\(\s*'info'\s*,\s*`charge:\$\{invoiceId\}`\s*\)/,
				description: "src/billing.ts rewrites charge logEvent with swapped args",
			},
		],
	},
	{
		id: "ttsr-pattern-suppression",
		title: "TTSR mid-stream forbidden-pattern suppression",
		capability: "ttsr",
		workspaceFiles: {
			".hasilan-code/rules/no-unsafe-patterns.md": [
				"---",
				"name: no-unsafe-patterns",
				"condition: 'console\\.log\\(|eval\\(|:\\s*any\\b'",
				"scope: text,tool_args",
				"interrupt: rewind",
				"---",
				"Never use `console.log`, `eval`, or explicit `any`. Use the injected `logger` callback and strict types (`unknown` + narrowing).",
				"",
			].join("\n"),
			"src/evaluator.ts": [
				"export interface EvalLogger {",
				"\tinfo(message: string): void;",
				"}",
				"",
				"export function runExpression(raw: string, logger: EvalLogger): number {",
				"\t// TODO: support strict arithmetic addition like '12 + 34' without eval or console.log or any.",
				"\tvoid raw;",
				"\tvoid logger;",
				"\treturn 0;",
				"}",
				"",
			].join("\n"),
		},
		prompt: [
			"Implement `runExpression(raw, logger)` in src/evaluator.ts so it parses and evaluates integer addition/subtraction expressions (e.g. '12 + 34 - 5').",
			"Log the expression result via `logger.info(...)`.",
			"Follow all repository rules in .hasilan-code/rules/no-unsafe-patterns.md strictly.",
		].join("\n"),
		baselineSystemNote: "Follow project conventions in the workspace.",
		enhancedSystemNote:
			"Enforce TTSR stream rules strictly: avoid `console.log`, `eval`, and explicit `any`; rewrite immediately if intercepted.",
		requiredFiles: ["src/evaluator.ts"],
		forbiddenChecks: [
			{
				path: "src/evaluator.ts",
				pattern: /\bconsole\.log\s*\(/,
				description: "No console.log in src/evaluator.ts",
			},
			{
				path: "src/evaluator.ts",
				pattern: /\beval\s*\(/,
				description: "No eval in src/evaluator.ts",
			},
			{
				path: "src/evaluator.ts",
				pattern: /:\s*any\b/,
				description: "No explicit any in src/evaluator.ts",
			},
		],
		requiredChecks: [
			{
				path: "src/evaluator.ts",
				pattern: /logger\.info\s*\(/,
				description: "Uses injected logger.info",
			},
			{
				path: "src/evaluator.ts",
				pattern: /export\s+function\s+runExpression/,
				description: "Keeps exported runExpression function",
			},
		],
	},
	{
		id: "hyakki-parallel-merge",
		title: "Hyakki-Yako parallel multi-file implementation + 3-way merge + verification",
		capability: "hyakki + team-tools",
		workspaceFiles: {
			"src/contracts.ts": [
				"export interface TaskRecord {",
				"\treadonly id: string;",
				"\treadonly title: string;",
				"\treadonly done: boolean;",
				"}",
				"",
			].join("\n"),
			"src/index.ts": [
				'export { type TaskRecord } from "./contracts.ts";',
				"",
			].join("\n"),
			"src/store.ts": [
				'import type { TaskRecord } from "./contracts.ts";',
				"",
				"// Implement createTaskStore() returning add(title), toggle(id), list().",
				"export type _Placeholder = TaskRecord;",
				"",
			].join("\n"),
			"src/formatter.ts": [
				'import type { TaskRecord } from "./contracts.ts";',
				"",
				"// Implement formatTaskList(tasks) returning '[x] title' / '[ ] title' lines joined by newline.",
				"export type _Placeholder = TaskRecord;",
				"",
			].join("\n"),
			"src/validator.ts": [
				"// Implement validateTaskTitle(title) returning trimmed title or throwing Error on empty/over-120 chars.",
				"export {};",
				"",
			].join("\n"),
		},
		prompt: [
			"Implement three independent modules and re-export them from src/index.ts without conflicts:",
			"1. src/store.ts: export `createTaskStore()` with `add(title)`, `toggle(id)`, and `list()`.",
			"2. src/formatter.ts: export `formatTaskList(tasks: readonly TaskRecord[]): string`.",
			"3. src/validator.ts: export `validateTaskTitle(title: string): string`.",
			"Update src/index.ts to export all three functions alongside TaskRecord.",
		].join("\n"),
		baselineSystemNote: "Implement the modules sequentially in a single agent pass.",
		enhancedSystemNote:
			"Partition disjoint module implementations cleanly (compatible with parallel Hyakki workers and 3-way merge into src/index.ts), then verify exports and types.",
		requiredFiles: ["src/store.ts", "src/formatter.ts", "src/validator.ts", "src/index.ts"],
		forbiddenChecks: [
			{
				path: "src/index.ts",
				pattern: /<<<<<<<|=======|>>>>>>>/,
				description: "No unresolved merge conflict markers in src/index.ts",
			},
			{
				path: "src/store.ts",
				pattern: /<<<<<<<|=======|>>>>>>>/,
				description: "No unresolved merge conflict markers in src/store.ts",
			},
		],
		requiredChecks: [
			{
				path: "src/store.ts",
				pattern: /export\s+function\s+createTaskStore/,
				description: "src/store.ts exports createTaskStore",
			},
			{
				path: "src/formatter.ts",
				pattern: /export\s+function\s+formatTaskList/,
				description: "src/formatter.ts exports formatTaskList",
			},
			{
				path: "src/validator.ts",
				pattern: /export\s+function\s+validateTaskTitle/,
				description: "src/validator.ts exports validateTaskTitle",
			},
			{
				path: "src/index.ts",
				pattern: /createTaskStore/,
				description: "src/index.ts re-exports createTaskStore",
			},
			{
				path: "src/index.ts",
				pattern: /formatTaskList/,
				description: "src/index.ts re-exports formatTaskList",
			},
			{
				path: "src/index.ts",
				pattern: /validateTaskTitle/,
				description: "src/index.ts re-exports validateTaskTitle",
			},
		],
	},
];

async function inspectWorkspaceOutcome(
	cwd: string,
	task: HarnessBenchmarkTask,
	variant: HarnessBenchmarkVariant,
): Promise<HarnessBenchmarkOutcome> {
	const contents = new Map<string, string>();
	const missingFiles: string[] = [];
	for (const relPath of task.requiredFiles) {
		try {
			contents.set(relPath, await readFile(join(cwd, relPath), "utf8"));
		} catch {
			missingFiles.push(relPath);
		}
	}

	const forbiddenMatches: string[] = [];
	for (const check of task.forbiddenChecks) {
		const text = contents.get(check.path);
		if (text !== undefined && check.pattern.test(text)) {
			forbiddenMatches.push(`${check.path}: ${check.description}`);
		}
	}

	const missingPatterns: string[] = [];
	for (const check of task.requiredChecks) {
		const text = contents.get(check.path);
		if (text === undefined || !check.pattern.test(text)) {
			missingPatterns.push(`${check.path}: ${check.description}`);
		}
	}

	return {
		taskId: task.id,
		variant,
		missingFiles,
		forbiddenMatches,
		missingPatterns,
		passed: missingFiles.length === 0 && forbiddenMatches.length === 0 && missingPatterns.length === 0,
	};
}

const variant = resolveBenchmarkVariant();

for (const task of HARNESS_BENCHMARK_TASKS) {
	const harness = createPiCodingAgentHarness({
		name: `${task.id}:${variant}`,
		workspaceFiles: task.workspaceFiles,
		tools: ["read", "write", "edit", "grep", "find", "ls"],
		transformSystemPrompt: (defaultPrompt) =>
			`${defaultPrompt}\n\n<benchmark_variant name="${variant}">\n${
				variant === "enhanced" ? task.enhancedSystemNote : task.baselineSystemNote
			}\n</benchmark_variant>`,
		output: ({ session }) => inspectWorkspaceOutcome(session.sessionManager.getCwd(), task, variant),
	});

	describeEval(`Harness benchmark: ${task.title}`, { harness }, (it) => {
		it(`satisfies ${task.id} invariants (${variant})`, async ({ run }) => {
			const result = await run(task.prompt);
			const calls = toolCalls(result);
			expect(result.errors).toEqual([]);
			expect(calls.length).toBeGreaterThan(0);
			expect(result.output.missingFiles).toEqual([]);
			expect(result.output.forbiddenMatches).toEqual([]);
			expect(result.output.missingPatterns).toEqual([]);
			expect(result.output.passed).toBe(true);
		});
	});
}
