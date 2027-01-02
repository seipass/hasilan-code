import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { ATTACHMENT_LIMITS, isDraftAttachments } from "./attachments.ts";
import { externalApprovalModeSchema } from "./external-agents.ts";
import { harnessModeSchema } from "./harness-mode.ts";

const paneSchema = Type.Union([Type.Literal(0), Type.Literal(1)]);
const tabBase = { id: Type.String({ minLength: 1, maxLength: 128 }), pane: paneSchema };
export const savedDetailTabsSchema = Type.Object(
	{
		tabs: Type.Array(
			Type.Union([
				Type.Object({ ...tabBase, kind: Type.Literal("new") }, { additionalProperties: false }),
				Type.Object(
					{
						...tabBase,
						kind: Type.Literal("file"),
						file: Type.Optional(
							Type.Object(
								{
									path: Type.String({ minLength: 1, maxLength: 4096 }),
									offset: Type.Integer({ minimum: 1 }),
									line: Type.Optional(Type.Integer({ minimum: 1 })),
									mode: Type.Optional(Type.Union([Type.Literal("source"), Type.Literal("rendered")])),
									readOnly: Type.Optional(Type.Boolean()),
								},
								{ additionalProperties: false },
							),
						),
					},
					{ additionalProperties: false },
				),
				Type.Object(
					{
						...tabBase,
						kind: Type.Literal("terminal"),
						terminalId: Type.String({ minLength: 1, maxLength: 128 }),
						number: Type.Integer({ minimum: 1 }),
					},
					{ additionalProperties: false },
				),
				Type.Object(
					{
						...tabBase,
						kind: Type.Literal("plugin"),
						tabType: Type.String({ minLength: 1, maxLength: 128 }),
						title: Type.Optional(Type.String({ maxLength: 200 })),
						state: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
					},
					{ additionalProperties: false },
				),
			]),
			{ maxItems: 200 },
		),
		selected: Type.Array(Type.Union([Type.String({ maxLength: 128 }), Type.Null()]), { minItems: 2, maxItems: 2 }),
		focused: paneSchema,
		mode: Type.Union([Type.Literal("single"), Type.Literal("columns"), Type.Literal("rows")]),
	},
	{ additionalProperties: false },
);
export type SavedDetailTabs = Static<typeof savedDetailTabsSchema>;

export const musicPreferencesSchema = Type.Object(
	{
		volume: Type.Number({ minimum: 0, maximum: 1 }),
		muted: Type.Boolean(),
		positions: Type.Record(Type.String({ maxLength: 8192 }), Type.Number({ minimum: 0 })),
	},
	{ additionalProperties: false },
);
export type MusicPreferences = Static<typeof musicPreferencesSchema>;

const modelSelectionSchema = Type.Object(
	{
		model: Type.Optional(
			Type.Object(
				{
					provider: Type.String({ minLength: 1, maxLength: 256 }),
					id: Type.String({ minLength: 1, maxLength: 1024 }),
				},
				{ additionalProperties: false },
			),
		),
		thinkingLevel: Type.Optional(
			Type.Union(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => Type.Literal(level))),
		),
		approvalMode: Type.Optional(externalApprovalModeSchema),
		externalMode: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
		serviceTier: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
		harnessMode: Type.Optional(harnessModeSchema),
	},
	{ additionalProperties: false },
);
const treePreferencesSchema = Type.Object(
	{
		width: Type.Number({ minimum: 0, maximum: 480 }),
		open: Type.Array(Type.String({ maxLength: 4096 }), { maxItems: 5000, uniqueItems: true }),
	},
	{ additionalProperties: false },
);
const keybindingsSchema = Type.Record(
	Type.String({ minLength: 1, maxLength: 128 }),
	Type.Array(Type.String({ maxLength: 100 }), { maxItems: 20 }),
);
export const themeVariantSchema = Type.Object(
	{
		background: Type.String({ pattern: "^#[0-9a-fA-F]{6}$" }),
		foreground: Type.String({ pattern: "^#[0-9a-fA-F]{6}$" }),
		accent: Type.String({ pattern: "^#[0-9a-fA-F]{6}$" }),
		contrast: Type.Integer({ minimum: 0, maximum: 100 }),
	},
	{ additionalProperties: false },
);
export const appearanceSchema = Type.Object(
	{
		paletteVersion: Type.Optional(Type.Union([Type.Literal(2), Type.Literal(3), Type.Literal(4), Type.Literal(5)])),
		mode: Type.Union([Type.Literal("system"), Type.Literal("dark"), Type.Literal("light")]),
		dark: themeVariantSchema,
		light: themeVariantSchema,
		codeTheme: Type.Union([Type.Literal("auto"), Type.Literal("dark"), Type.Literal("light")]),
		contentFont: Type.String({ maxLength: 200, pattern: "^[^\\u0000-\\u001f\\u007f]*$" }),
		codeFont: Type.String({ maxLength: 200, pattern: "^[^\\u0000-\\u001f\\u007f]*$" }),
		uiSize: Type.Integer({ minimum: 11, maximum: 20 }),
		codeSize: Type.Integer({ minimum: 10, maximum: 24 }),
		translucentSidebar: Type.Boolean(),
		themeId: Type.Optional(Type.String({ pattern: "^[a-z0-9][a-z0-9._-]{0,127}$" })),
	},
	{ additionalProperties: false },
);
export type Appearance = Static<typeof appearanceSchema>;

/** Keys are explicit so this store cannot become a second credentials/settings API. */
export function uiPreferenceLimit(key: string): number | undefined {
	if (key.length > 256) return undefined;
	if (key === "hasilan-home-background") return 1_402_000;
	if (key === "hasilan-widgets-v1") return 500_000;
	if (["pi-web-model-selection", "pi-web-keybindings", "pi-web-expanded-workspaces"].includes(key)) return 64_000;
	if (key === "pi-web-music" || key === "pi-web-session-order") return 500_000;
	if (key === "pi-web-browser-history") return 500_000;
	if (
		[
			"pi-web-selected-session",
			"pi-web-workspace",
			"pi-web-sidebar-open",
			"pi-web-right-open",
			"pi-web-right-tab",
			"pi-web-right-width",
			"pi-web-chat-width",
			"pi-web-session-overview-collapsed",
			"pi-web-notifications",
			"pi-web-auto-update-check",
			"pi-web-beta-turn-activity",
			"pi-web-editor-wrap",
			"pi-web-home-dashboard",
			"pi-web-ui-font",
			"pi-web-appearance",
		].includes(key)
	)
		return 4096;
	if (/^pi-web-dismissed-goal:[a-zA-Z0-9_-]+$/.test(key)) return 128;
	if (/^pi-web-dismissed-questionnaire:[a-zA-Z0-9_-]+$/.test(key)) return 128;
	if (/^plugin:[a-z0-9][a-z0-9._-]{0,127}:[a-zA-Z0-9._:-]{1,128}$/.test(key)) return 65_536;
	if (/^pi-web-draft:(?:new:)?[a-zA-Z0-9_-]+$/.test(key)) return 1_000_000;
	if (/^pi-web-attachments:(?:new:)?[a-zA-Z0-9_-]+$/.test(key)) return ATTACHMENT_LIMITS.requestBytes - 4096;
	if (/^pi-web-(?:tabs|tree|split):[a-zA-Z0-9_-]+$/.test(key)) return 500_000;
	return undefined;
}

export function validUiPreference(key: string, value: unknown): value is string | null {
	const limit = uiPreferenceLimit(key);
	if (limit === undefined) return false;
	if (value === null) return true;
	if (typeof value !== "string" || value.length > limit) return false;
	if (key.startsWith("pi-web-draft:") || key === "pi-web-selected-session" || key === "pi-web-workspace") return true;
	try {
		const parsed: unknown = JSON.parse(value);
		if (key === "pi-web-appearance") return Check(appearanceSchema, parsed);
		if (key === "pi-web-browser-history")
			return Check(
				Type.Array(
					Type.Object(
						{
							url: Type.String({ maxLength: 8192 }),
							title: Type.String({ maxLength: 512 }),
							visitedAt: Type.Number(),
						},
						{ additionalProperties: false },
					),
					{ maxItems: 200 },
				),
				parsed,
			);
		if (key === "pi-web-ui-font")
			return typeof parsed === "string" && parsed.length <= 200 && !/[\u0000-\u001f\u007f]/.test(parsed);
		if (
			key === "pi-web-sidebar-open" ||
			key === "pi-web-right-open" ||
			key === "pi-web-session-overview-collapsed" ||
			key === "pi-web-notifications" ||
			key === "pi-web-auto-update-check" ||
			key === "pi-web-home-dashboard" ||
			key === "pi-web-beta-turn-activity" ||
			key === "pi-web-editor-wrap"
		)
			return typeof parsed === "boolean";
		if (key === "pi-web-right-width") return typeof parsed === "number" && parsed >= 320 && parsed <= 10_000;
		if (key === "pi-web-chat-width") return typeof parsed === "number" && parsed >= 320 && parsed <= 3000;
		if (key.startsWith("pi-web-dismissed-goal:"))
			return parsed === null || (typeof parsed === "string" && /^[a-f0-9]{16}$/.test(parsed));
		if (key.startsWith("pi-web-dismissed-questionnaire:"))
			return parsed === null || (typeof parsed === "string" && /^[a-f0-9]{16}$/.test(parsed));
		if (key.startsWith("plugin:")) return true;
		if (key === "pi-web-right-tab") return typeof parsed === "string" && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(parsed);
		if (key === "pi-web-model-selection") return Check(modelSelectionSchema, parsed);
		if (key === "pi-web-expanded-workspaces") return Check(Type.Record(Type.String(), Type.Boolean()), parsed);
		if (key === "pi-web-session-order") return Check(Type.Record(Type.String(), Type.Array(Type.String())), parsed);
		if (key === "pi-web-keybindings") return Check(keybindingsSchema, parsed);
		if (key.startsWith("pi-web-tree:")) return Check(treePreferencesSchema, parsed);
		if (key.startsWith("pi-web-tabs:")) return Check(savedDetailTabsSchema, parsed);
		if (key.startsWith("pi-web-attachments:")) return isDraftAttachments(parsed);
		if (key === "pi-web-music") return Check(musicPreferencesSchema, parsed);
		if (key.startsWith("pi-web-split:")) return typeof parsed === "number" && parsed >= 15 && parsed <= 85;
		return parsed !== null && typeof parsed === "object";
	} catch {
		return false;
	}
}

export const uiPreferencesPatchSchema = Type.Object(
	{
		entries: Type.Array(
			Type.Object(
				{
					key: Type.String({ minLength: 1, maxLength: 256 }),
					value: Type.Union([Type.String({ maxLength: ATTACHMENT_LIMITS.requestBytes }), Type.Null()]),
					onlyIfMissing: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
			{ maxItems: 128 },
		),
	},
	{ additionalProperties: false },
);
export type UiPreferencesPatch = Static<typeof uiPreferencesPatchSchema>;

export interface UiPreferencesSnapshot {
	revision: string;
	values: Record<string, string | null>;
	/** Large attachment drafts are fetched only when their composer is opened. */
	attachments: Record<string, string>;
}
