import { describe, expect, it } from "vitest";
import { countDiffStats } from "../src/client/diff-utils.ts";
import { applyMention, findActiveMention, splitRelativePath } from "../src/client/mention.ts";
import { extractQuestionnaire } from "../src/client/questionnaire.ts";
import { computeRunTimings, formatDurationCompact } from "../src/client/turn-timings.ts";
import type { ChatMessage, Run, TeamAgent } from "../src/client/types.ts";

describe("@ mention parsing and insertion", () => {
	it("detects an active @query token at start or after whitespace", () => {
		expect(findActiveMention("@App", 4)).toEqual({ start: 0, end: 4, query: "App" });
		expect(findActiveMention("Look at @src/App", 16)).toEqual({ start: 8, end: 16, query: "src/App" });
		expect(findActiveMention("@", 1)).toEqual({ start: 0, end: 1, query: "" });
	});

	it("ignores email addresses and tokens separated by whitespace", () => {
		expect(findActiveMention("mail user@example.com", 21)).toBeUndefined();
		expect(findActiveMention("@src/App.tsx next", 17)).toBeUndefined();
	});

	it("replaces only the active @token and advances the caret", () => {
		const mention = findActiveMention("Check @App please", 10);
		expect(mention).toBeDefined();
		const applied = applyMention("Check @App please", mention!, "src/client/App.tsx");
		expect(applied.text).toBe("Check @src/client/App.tsx  please");
		expect(applied.caret).toBe("Check @src/client/App.tsx ".length);
	});

	it("splits relative paths into filename and directory prefix", () => {
		expect(splitRelativePath("packages/web-harness/src/client/App.tsx")).toEqual({
			name: "App.tsx",
			dir: "packages/web-harness/src/client",
		});
		expect(splitRelativePath("README.md")).toEqual({ name: "README.md", dir: "" });
	});
});

describe("diff stats", () => {
	it("counts additions and deletions while ignoring +++ and --- headers", () => {
		const patch = [
			"diff --git a/a.ts b/a.ts",
			"--- a/a.ts",
			"+++ b/a.ts",
			"@@ -1,3 +1,4 @@",
			" const a = 1;",
			"-const b = 2;",
			"+const b = 3;",
			"+const c = 4;",
		].join("\n");
		expect(countDiffStats(patch)).toEqual({ additions: 2, deletions: 1 });
	});
});

describe("questionnaire extraction", () => {
	it("extracts numbered options from the latest completed assistant message", () => {
		const messages: ChatMessage[] = [
			{
				messageId: "m1",
				role: "assistant",
				partial: false,
				content:
					"どの方針で進めますか？\n\n1. **最小変更**: 既存APIを維持する\n2. **全面刷新**: 新設計に置き換える",
			},
		];
		const detected = extractQuestionnaire(messages);
		expect(detected).toEqual({
			messageId: "m1",
			prompt: "どの方針で進めますか？",
			options: [
				{ key: "1", label: "最小変更", description: "既存APIを維持する" },
				{ key: "2", label: "全面刷新", description: "新設計に置き換える" },
			],
		});
	});

	it("does not split option labels on colons inside parentheses or brackets", () => {
		const messages: ChatMessage[] = [
			{
				messageId: "m1b",
				role: "assistant",
				partial: false,
				content:
					"詳細を教えてください？\n1. 何をするプラグインか（例：「天気取得ツール」「メモ帳パネル」）\n2. 対象範囲（例: サーバーのみ / UI 付き）",
			},
		];
		const detected = extractQuestionnaire(messages);
		expect(detected?.options).toEqual([
			{ key: "1", label: "何をするプラグインか（例：「天気取得ツール」「メモ帳パネル」）" },
			{ key: "2", label: "対象範囲（例: サーバーのみ / UI 付き）" },
		]);
	});

	it("ignores numbered summary lists that are not choices", () => {
		const messages: ChatMessage[] = [
			{
				messageId: "m5",
				role: "assistant",
				partial: false,
				content:
					"## 見つけたバグ\n\n1. **cache: n/a の誤判定**: 再起動直後のターンで誤表示される\n2. **再起動で transcript 編集が消える**: 起動時に raw から作り直される\n\nどちらもユニットテスト追加（21 passed）。もう一度再起動してテストしますか？",
			},
		];
		expect(extractQuestionnaire(messages)).toBeUndefined();
		// A heading above the list is not a question either, even if a later line has a question mark.
		expect(
			extractQuestionnaire([
				{
					messageId: "m6",
					role: "assistant",
					partial: false,
					content: "## まだやっていない（将来案）\n\n1. 未着手A\n2. 未着手B\n\nどうしますか？",
				},
			]),
		).toBeUndefined();
	});

	it("ignores partial messages, user messages, and code blocks", () => {
		expect(
			extractQuestionnaire([
				{ messageId: "m2", role: "assistant", partial: true, content: "どれにしますか？\n1. A\n2. B" },
			]),
		).toBeUndefined();
		expect(
			extractQuestionnaire([
				{
					messageId: "m3",
					role: "assistant",
					partial: false,
					content: "どれにしますか？\n```\n1. code\n2. block\n```",
				},
			]),
		).toBeUndefined();
		expect(
			extractQuestionnaire([{ messageId: "m4", role: "user", partial: false, content: "どれ？\n1. A\n2. B" }]),
		).toBeUndefined();
	});
});

describe("turn timings bar computation", () => {
	it("normalizes run durations into percentage segments summing to 100%", () => {
		const agents: TeamAgent[] = [
			{ agentId: "a1", teamId: "t1", sessionId: "s1", name: "Root", role: "manager" },
			{ agentId: "a2", teamId: "t1", sessionId: "s2", name: "UI Worker", role: "worker", parentAgentId: "a1" },
		];
		const runs: Run[] = [
			{
				runId: "r1",
				agentId: "a1",
				status: "completed",
				task: "plan",
				startedAt: "2026-12-01T00:00:00.000Z",
				settledAt: "2026-12-01T00:00:30.000Z",
			},
			{
				runId: "r2",
				agentId: "a2",
				status: "running",
				task: "implement",
				startedAt: "2026-12-01T00:00:30.000Z",
			},
		];
		const now = Date.parse("2026-12-01T00:01:30.000Z");
		const summary = computeRunTimings(runs, agents, now);
		expect(summary.totalMs).toBe(90_000);
		expect(summary.segments).toHaveLength(2);
		expect(summary.segments[0]).toMatchObject({ label: "親AI", tone: "completed", leftPercent: 0 });
		expect(summary.segments[1]).toMatchObject({ label: "UI Worker", tone: "running" });
		expect(Math.round(summary.segments[0].percent + summary.segments[1].percent)).toBe(100);
		expect(formatDurationCompact(summary.totalMs)).toBe("1m 30s");
	});
});
