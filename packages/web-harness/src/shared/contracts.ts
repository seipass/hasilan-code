import { type Static, Type } from "typebox";
import { ATTACHMENT_LIMITS, attachmentUploadSchema } from "./attachments.ts";
import { externalApprovalModeSchema } from "./external-agents.ts";
import { harnessModeSchema } from "./harness-mode.ts";

export const workspaceCreateSchema = Type.Object(
	{ path: Type.String({ minLength: 1 }) },
	{ additionalProperties: false },
);
export const workspacePickerSchema = Type.Object({}, { additionalProperties: false });
export const modelSchema = Type.Object(
	{ provider: Type.String({ minLength: 1 }), id: Type.String({ minLength: 1 }) },
	{ additionalProperties: false },
);
export const thinkingSchema = Type.Object(
	{
		level: Type.Union([
			Type.Literal("off"),
			Type.Literal("minimal"),
			Type.Literal("low"),
			Type.Literal("medium"),
			Type.Literal("high"),
			Type.Literal("xhigh"),
			Type.Literal("max"),
		]),
	},
	{ additionalProperties: false },
);
export const sessionCreateSchema = Type.Object(
	{
		workspaceId: Type.String({ minLength: 1 }),
		model: Type.Optional(modelSchema),
		thinkingLevel: Type.Optional(thinkingSchema.properties.level),
		approvalMode: Type.Optional(externalApprovalModeSchema),
		externalMode: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
		serviceTier: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 120 }), Type.Null()])),
		harnessMode: Type.Optional(harnessModeSchema),
	},
	{ additionalProperties: false },
);
export const promptSchema = Type.Object(
	{
		text: Type.String({ maxLength: 1024 * 1024 }),
		mode: Type.Union([Type.Literal("prompt"), Type.Literal("steer"), Type.Literal("followUp")]),
		attachments: Type.Optional(Type.Array(attachmentUploadSchema, { maxItems: ATTACHMENT_LIMITS.files })),
		skipSplitCheck: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export const sessionSplitSchema = Type.Object(
	{
		text: Type.String({ minLength: 1, maxLength: 1024 * 1024 }),
		title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
		branchName: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
	},
	{ additionalProperties: false },
);
export const sessionRenameSchema = Type.Object(
	{ title: Type.String({ minLength: 1, maxLength: 200 }) },
	{ additionalProperties: false },
);
export const sessionCompactSchema = Type.Object(
	{ instructions: Type.Optional(Type.String({ maxLength: 16_384 })) },
	{ additionalProperties: false },
);
export const prCreateSchema = Type.Object(
	{
		title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
		baseBranch: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
		commitMessage: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
		draft: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

export const pendingInputActionSchema = Type.Union([
	Type.Object(
		{ type: Type.Literal("edit"), text: Type.String({ minLength: 1, maxLength: 1024 * 1024 }) },
		{ additionalProperties: false },
	),
	Type.Object({ type: Type.Literal("delete") }, { additionalProperties: false }),
	Type.Object({ type: Type.Literal("sendNow") }, { additionalProperties: false }),
]);
export type PendingInputAction = Static<typeof pendingInputActionSchema>;
export const teamMessageSchema = Type.Object(
	{
		agentId: Type.String({ minLength: 1 }),
		message: Type.String({ minLength: 1, maxLength: 1024 * 1024 }),
	},
	{ additionalProperties: false },
);
export const responsibilitySchema = Type.Object(
	{ responsibility: Type.String({ minLength: 1, maxLength: 16384 }) },
	{ additionalProperties: false },
);
export const credentialSchema = Type.Object(
	{ key: Type.String({ minLength: 1, maxLength: 16384 }) },
	{ additionalProperties: false },
);
export const terminalCreateSchema = Type.Object(
	{
		workspaceId: Type.String({ minLength: 1 }),
		cols: Type.Integer({ minimum: 1, maximum: 500 }),
		rows: Type.Integer({ minimum: 1, maximum: 200 }),
	},
	{ additionalProperties: false },
);
export const sessionApprovalModeSchema = Type.Object(
	{
		approvalMode: externalApprovalModeSchema,
	},
	{ additionalProperties: false },
);
export const sessionHarnessModeSchema = Type.Object(
	{
		harnessMode: harnessModeSchema,
	},
	{ additionalProperties: false },
);
export const sessionExternalModeSchema = Type.Object(
	{
		modeId: Type.String({ minLength: 1, maxLength: 120 }),
	},
	{ additionalProperties: false },
);
export const sessionConfigOptionSchema = Type.Object(
	{
		configId: Type.String({ minLength: 1, maxLength: 120 }),
		value: Type.Union([Type.String({ maxLength: 400 }), Type.Boolean()]),
	},
	{ additionalProperties: false },
);
export const sessionServiceTierSchema = Type.Object(
	{
		serviceTier: Type.Union([Type.String({ minLength: 1, maxLength: 120 }), Type.Null()]),
	},
	{ additionalProperties: false },
);
