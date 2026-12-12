import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	acpChangedPathsOfToolCall,
	acpPermissionDisposition,
} from "../src/server/external-agents/acp-client-policy.ts";
import {
	filterAutoAnswerablePermissionOptions,
	isCopilotLostSessionError,
	resolveAcpMessageId,
	resolveAcpToolTitle,
	sanitizeAcpStderrExcerpt,
} from "../src/server/external-agents/acp-compat.ts";
import {
	extractDroidElicitationForm,
	extractOmpElicitationForm,
	extractOpenCodeElicitationForm,
	parseAcpElicitationForm,
} from "../src/server/external-agents/acp-elicitation.ts";
import { parseAcpSessionDiscovery } from "../src/server/external-agents/message-builder.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("acp-client-policy", () => {
	it("allows in-workspace edits under auto-edits and asks for outside or symlink escapes", () => {
		const ws = makeTempDir("acp-ws-");
		const outside = makeTempDir("acp-out-");
		const insideFile = join(ws, "src", "app.ts");
		mkdirSync(join(ws, "src"), { recursive: true });
		writeFileSync(insideFile, "export {};\n");
		const linkDir = join(ws, "escape");
		symlinkSync(outside, linkDir);

		expect(
			acpPermissionDisposition({
				approvalMode: "auto-edits",
				cwd: ws,
				toolCall: { kind: "edit", locations: [{ path: "src/app.ts" }] },
			}),
		).toBe("allow");

		expect(
			acpPermissionDisposition({
				approvalMode: "auto-edits",
				cwd: ws,
				toolCall: { kind: "edit", locations: [{ path: "escape/new-file.ts" }] },
			}),
		).toBe("ask");

		expect(
			acpPermissionDisposition({
				approvalMode: "auto-edits",
				cwd: ws,
				toolCall: { kind: "edit", rawInput: { path: "~/secret.txt" } },
			}),
		).toBe("ask");

		expect(
			acpPermissionDisposition({
				approvalMode: "auto-edits",
				cwd: ws,
				subjectType: "command",
				toolCall: { kind: "edit", locations: [{ path: "src/app.ts" }] },
			}),
		).toBe("ask");
	});

	it("extracts v2 diff.changes including move oldPath and fails closed on unknown ops", () => {
		expect(
			acpChangedPathsOfToolCall({
				content: [
					{
						type: "diff",
						changes: [{ operation: "move", oldPath: "a.ts", path: "b.ts" }],
					},
				],
			}),
		).toEqual(["a.ts", "b.ts"]);

		expect(
			acpChangedPathsOfToolCall({
				content: [{ type: "diff", changes: [{ operation: "mystery", path: "a.ts" }] }],
			}),
		).toBe("unknown");
	});
});

describe("acp-elicitation", () => {
	it("folds OpenCode qN + qN_custom companion fields", () => {
		const form = extractOpenCodeElicitationForm({
			properties: {
				q0: {
					type: "string",
					title: "Framework",
					description: "Pick a framework",
					oneOf: [
						{ const: "react", title: "React" },
						{ const: "vue", title: "Vue" },
					],
				},
				q0_custom: { type: "string", description: "Type your own answer" },
			},
		});
		expect(form?.questions).toHaveLength(1);
		expect(form?.respond({ q0: "React" })).toEqual({ action: "accept", content: { q0: "react" } });
		expect(form?.respond({ q0: "Svelte" })).toEqual({ action: "accept", content: { q0_custom: "Svelte" } });
	});

	it("folds Droid question_1 + question_1_other companion fields", () => {
		const form = extractDroidElicitationForm({
			required: ["question_1"],
			properties: {
				question_1: {
					type: "string",
					title: "Target",
					description: "Which target?",
					oneOf: [
						{ const: "option_1", title: "Web" },
						{ const: "other", title: "Other" },
					],
				},
				question_1_other: { type: "string" },
			},
		});
		expect(form?.questions).toHaveLength(1);
		expect(form?.respond({ question_1: "Mobile" })).toEqual({
			action: "accept",
			content: { question_1: "other", question_1_other: "Mobile" },
		});
	});

	it("folds OMP q0 + q0__other companion fields", () => {
		const form = extractOmpElicitationForm({
			properties: {
				q0: {
					type: "string",
					title: "Select mode",
					oneOf: [{ const: "fast", title: "Fast" }],
				},
				q0__other: { type: "string", title: "Other (type your own)" },
			},
		});
		expect(form?.questions).toHaveLength(1);
		expect(form?.respond({ q0: "Custom" })).toEqual({ action: "accept", content: { q0__other: "Custom" } });
	});

	it("parses generic typed fields and folds optional _other companions", () => {
		const form = parseAcpElicitationForm(
			{
				required: ["count", "enabled"],
				properties: {
					count: { type: "integer", title: "Count" },
					enabled: { type: "boolean", title: "Enabled" },
					color: { type: "string", title: "Color", enum: ["red", "blue"] },
					color_other: { type: "string" },
				},
			},
			"Fill form",
		);
		expect(form?.questions.map((q) => q.id)).toEqual(["count", "enabled", "color"]);
		expect(form?.respond({ count: "3", enabled: "はい", color: "green" })).toEqual({
			action: "accept",
			content: { count: 3, enabled: true, color_other: "green" },
		});
	});
});

describe("acp-compat", () => {
	it("redacts secrets, sign-in URLs, and home paths from stderr", () => {
		const out = sanitizeAcpStderrExcerpt(
			"Error in /home/alice/app: Bearer tok_123 sk-abcdef123456 https://accounts.google.com/o/oauth2/v2/auth?foo=1",
			"/home/alice",
			{ HOME: "/home/alice" },
		);
		expect(out).toBe("Error in ~/app: Bearer [redacted] [redacted] [sign-in-url]");
	});

	it("detects Copilot lost-session -32603 errors", () => {
		expect(
			isCopilotLostSessionError({
				code: -32603,
				message: "session event delivery failed: session not found: abc",
			}),
		).toBe(true);
		expect(isCopilotLostSessionError({ code: -32603, message: "other error" })).toBe(false);
	});

	it("resolves Devin messageId, tool title, and filters plan_bypass", () => {
		expect(resolveAcpMessageId({ _meta: { "cognition.ai/streamingMessageId": "m-42" } })).toBe("m-42");
		expect(resolveAcpToolTitle({ title: "Tool", _meta: { "cognition.ai/inferenceToolName": "grep_files" } })).toBe(
			"grep_files",
		);
		expect(filterAutoAnswerablePermissionOptions([{ optionId: "plan_bypass" }, { optionId: "allow_once" }])).toEqual([
			{ optionId: "allow_once" },
		]);
	});

	it("recognizes Mistral Vibe category=thinking select option as thought_level", () => {
		const discovery = parseAcpSessionDiscovery({
			configOptions: [
				{
					id: "reasoning",
					name: "Thinking",
					category: "thinking",
					type: "select",
					currentValue: "high",
					options: [
						{ value: "low", name: "Low" },
						{ value: "high", name: "High" },
					],
				},
			],
		});
		expect(discovery.thoughtConfigId).toBe("reasoning");
		expect(discovery.thinkingLevels).toEqual(["low", "high"]);
		expect(discovery.currentThinkingLevel).toBe("high");
	});
});
