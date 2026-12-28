import { type Static, Type } from "typebox";

export const HARNESS_MODES = ["standard", "minimal"] as const;
export type BuiltinHarnessMode = (typeof HARNESS_MODES)[number];
export type HarnessMode = BuiltinHarnessMode | (string & {});

const HARNESS_MODE_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

export const harnessModeSchema = Type.String({
	minLength: 1,
	maxLength: 64,
	pattern: "^[a-z][a-z0-9-]*$",
});

export function isValidHarnessModeId(value: string): boolean {
	return value.length >= 1 && value.length <= 64 && HARNESS_MODE_ID_PATTERN.test(value);
}

export const DEFAULT_MINIMAL_TOOLS: readonly string[] = ["bash"];

export interface MinimalToolOption {
	readonly id: string;
	readonly label: string;
	readonly description: string;
}

/** Tool calls selectable in native Minimal mode, in display order. */
export const MINIMAL_TOOL_CATALOG: readonly MinimalToolOption[] = [
	{ id: "bash", label: "bash", description: "シェルコマンドを実行（既定）" },
	{ id: "read", label: "read", description: "ファイル内容を読み取る" },
	{ id: "edit", label: "edit", description: "ファイルを部分編集する" },
	{ id: "write", label: "write", description: "ファイルを作成・上書きする" },
	{ id: "grep", label: "grep", description: "ファイル内のテキストを検索する" },
	{ id: "find", label: "find", description: "ファイルパスを検索する" },
	{ id: "ls", label: "ls", description: "ディレクトリ一覧を表示する" },
	{ id: "shell_process", label: "shell_process", description: "バックグラウンドプロセスを管理する" },
	{ id: "web_search", label: "web_search", description: "Web 検索を実行する" },
	{ id: "browser", label: "browser", description: "内蔵ブラウザを操作する" },
	{ id: "computer", label: "computer", description: "デスクトップ画面を操作する" },
	{ id: "team", label: "team", description: "チーム・サブエージェントを呼び出す" },
	{ id: "action_plan", label: "action_plan", description: "実行計画カードを作成する" },
];

export const MINIMAL_TOOL_IDS = new Set<string>(MINIMAL_TOOL_CATALOG.map((tool) => tool.id));

export const minimalModeSettingsSchema = Type.Object(
	{
		tools: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 32 }),
	},
	{ additionalProperties: false },
);

export type MinimalModeSettings = Static<typeof minimalModeSettingsSchema>;

/** Normalize tool list against the known catalog in deterministic catalog order. */
export function normalizeMinimalTools(tools: readonly string[] | undefined): string[] {
	if (tools === undefined) return [...DEFAULT_MINIMAL_TOOLS];
	const selected = new Set(tools);
	return MINIMAL_TOOL_CATALOG.filter((tool) => selected.has(tool.id)).map((tool) => tool.id);
}

export function sameMinimalTools(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	const left = normalizeMinimalTools(a);
	const right = normalizeMinimalTools(b);
	if (left.length !== right.length) return false;
	const rightSet = new Set(right);
	return left.every((id) => rightSet.has(id));
}
