import type { ExternalApprovalChoice, ExternalApprovalQuestion } from "../../shared/surfaces.ts";
import type { AcpElicitationContentValue, ParsedAcpElicitationForm } from "./acp-elicitation.ts";

export interface AntigravityPlanEntry {
	content: string;
	priority: string;
	status: string;
}

const TOOL_TEXT_LIMIT = 32_000;
const TOOL_TEXT_TRUNCATED = "...[truncated]\n";

const ANTIGRAVITY_COMMAND_INPUT_KEYS = ["CommandLine", "command_line", "commandLine", "command"] as const;
const ANTIGRAVITY_COMMAND_OUTPUT_KEYS = ["commandLine", "command_line"] as const;
const ANTIGRAVITY_CWD_KEYS = ["Cwd", "WorkingDirectory", "working_dir", "workingDir", "cwd"] as const;
const ANTIGRAVITY_EDIT_PATH_KEYS = ["TargetFile", "target_file", "AbsolutePath", "absolute_path", "Path"] as const;
const ANTIGRAVITY_READ_PATH_KEYS = ["AbsolutePath", "absolute_path", "Path", "File", "DirectoryPath"] as const;

const ANTIGRAVITY_SUBAGENT_TITLES = new Set([
	"Running start_subagent",
	"Run start_subagent?",
	"Running invoke_subagent",
	"Run invoke_subagent?",
	"Run invoke_subagent",
]);

const ANTIGRAVITY_SWARM_TITLE_TO_TOOL = new Map<string, string>([
	["Running swarm", "swarm"],
	["Run swarm?", "swarm"],
	["Run swarm", "swarm"],
	["Running post_message", "post_message"],
	["Run post_message?", "post_message"],
	["Run post_message", "post_message"],
	["Running read_board", "read_board"],
	["Run read_board?", "read_board"],
	["Run read_board", "read_board"],
	["Running swarm_wait", "swarm_wait"],
	["Run swarm_wait?", "swarm_wait"],
	["Run swarm_wait", "swarm_wait"],
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function firstNonBlankString(record: unknown, keys: readonly string[]): string | undefined {
	const rec = asRecord(record);
	if (!rec) return undefined;
	for (const key of keys) {
		const value = rec[key];
		if (typeof value === "string" && value.trim().length > 0) return value.trim();
	}
	return undefined;
}

export function isAntigravityAgent(agentId?: string, agentInfoName?: string): boolean {
	const candidates = [agentId, agentInfoName]
		.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		.map((value) => value.trim().toLowerCase());
	return candidates.some(
		(value) =>
			value === "antigravity" || value === "antigravity-acp" || value === "agy" || value.includes("antigravity"),
	);
}

/**
 * Antigravity swaps its native diff edits for whole-file `client_edit_file` when
 * `fs.writeTextFile` is advertised, and disables its native sandboxed shell when
 * `terminal: true` is advertised. Disable both for Antigravity so its native
 * diff edits and sandboxed shell stay active.
 */
export function buildAcpClientCapabilities(isAntigravity: boolean): Record<string, unknown> {
	return {
		fs: isAntigravity ? { readTextFile: false, writeTextFile: false } : { readTextFile: true, writeTextFile: true },
		terminal: !isAntigravity,
		elicitation: { form: {}, url: {} },
		auth: { terminal: true },
		_meta: { "terminal-auth": true },
	};
}

/**
 * When Antigravity advertises `agentCapabilities._meta.antigravity.systemPrompt.append === true`,
 * pass runtime instructions via `_meta.antigravity.systemPrompt.append` on `session/new`.
 */
export function buildAntigravitySessionNewMeta(
	initResult: Record<string, unknown> | undefined,
	systemPromptAppend: string | undefined,
): Record<string, unknown> | undefined {
	const append = systemPromptAppend?.trim();
	if (!append) return undefined;
	const caps = asRecord(initResult?.agentCapabilities);
	const meta = asRecord(caps?._meta);
	const agy = asRecord(meta?.antigravity);
	const sysPrompt = asRecord(agy?.systemPrompt);
	if (sysPrompt?.append !== true) return undefined;
	return {
		antigravity: {
			systemPrompt: {
				append,
			},
		},
	};
}

/**
 * Maps legacy Antigravity 1.3 model IDs (e.g., `gemini-3.8-flash-high`) to their listed
 * 1.4+ base family (`gemini-3.8-flash`) when an exact match is not present.
 */
export function resolveLegacyAntigravityModelFamily(
	listedModelIds: readonly string[],
	requestedModelId: string,
): string | undefined {
	if (!requestedModelId || listedModelIds.includes(requestedModelId)) return undefined;
	let bestMatch: string | undefined;
	for (const listed of listedModelIds) {
		if (!listed) continue;
		if (requestedModelId.startsWith(`${listed}-`)) {
			if (!bestMatch || listed.length > bestMatch.length) {
				bestMatch = listed;
			}
		}
	}
	return bestMatch;
}

/**
 * `agy` CLI rejects `yolo` and `auto_edit` session modes, and sessions without native `auto`
 * reject `auto`. Only send modes that the session actually advertises (or `default`).
 */
export function isAntigravitySessionModeSupported(
	modeId: string,
	availableModes: ReadonlyArray<{ id: string }>,
): boolean {
	if (!modeId) return false;
	if (modeId === "yolo" || modeId === "auto_edit") return false;
	if (availableModes.length === 0) return modeId === "default";
	return availableModes.some((mode) => mode.id === modeId);
}

/**
 * Antigravity sends native user-input questions over `session/request_permission` with
 * `toolCall.toolCallId` starting with `"interaction_"`. These are NOT permission prompts
 * and must never be auto-approved under `auto` or `auto-edits`.
 */
export function isAntigravityUserInputRequest(rec: Record<string, unknown> | undefined): boolean {
	const toolCall = asRecord(rec?.toolCall);
	const toolCallId = typeof toolCall?.toolCallId === "string" ? toolCall.toolCallId : "";
	return toolCallId.startsWith("interaction_");
}

export interface AntigravityUserInputPrompt {
	title: string;
	question: ExternalApprovalQuestion;
	optionIdByLabel: Map<string, string>;
}

export function extractAntigravityUserInputPrompt(
	rec: Record<string, unknown> | undefined,
): AntigravityUserInputPrompt | undefined {
	if (!isAntigravityUserInputRequest(rec)) return undefined;
	const toolCall = asRecord(rec?.toolCall);
	const rawOptions = Array.isArray(rec?.options) ? rec.options : [];
	const parsedOptions: Array<{ optionId: string; label: string; description: string }> = [];
	const optionIdByLabel = new Map<string, string>();

	for (const entry of rawOptions) {
		const o = asRecord(entry);
		if (!o || typeof o.optionId !== "string" || typeof o.name !== "string") continue;
		const label = o.name.trim();
		if (!label) continue;
		const description = typeof o.description === "string" ? o.description.trim() : "";
		parsedOptions.push({ optionId: o.optionId, label, description });
		optionIdByLabel.set(label, o.optionId);
		optionIdByLabel.set(o.optionId, o.optionId);
	}

	if (parsedOptions.length === 0) return undefined;

	const title = (typeof toolCall?.title === "string" && toolCall.title.trim()) || "選択してください";
	const rawInput = asRecord(toolCall?.rawInput);
	const promptText =
		(typeof rawInput?.question === "string" && rawInput.question.trim()) ||
		(typeof rawInput?.prompt === "string" && rawInput.prompt.trim()) ||
		(typeof rawInput?.message === "string" && rawInput.message.trim()) ||
		title;

	const toolCallId =
		typeof toolCall?.toolCallId === "string" && toolCall.toolCallId.trim()
			? toolCall.toolCallId.trim()
			: "interaction";

	const question: ExternalApprovalQuestion = {
		id: toolCallId,
		header: title.slice(0, 48),
		question: promptText,
		options: parsedOptions.map((opt) => ({
			label: opt.label,
			description: opt.description,
		})),
		isOther: false,
	};

	return { title, question, optionIdByLabel };
}

export function makeAntigravityUserInputResponse(
	prompt: AntigravityUserInputPrompt,
	answers: Record<string, string[]> | undefined,
): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } {
	const selected = answers?.[prompt.question.id]?.[0]?.trim();
	if (!selected) return { outcome: { outcome: "cancelled" } };
	const optionId = prompt.optionIdByLabel.get(selected);
	if (!optionId) return { outcome: { outcome: "cancelled" } };
	return { outcome: { outcome: "selected", optionId } };
}

/**
 * Reads `option._meta["agy.security.warning"]` (`{ title?, message? }`) carried on
 * Antigravity `allow_always` choices and formats a concise warning string.
 */
export function extractAntigravitySecurityWarning(rawOption: unknown): string | undefined {
	const rec = asRecord(rawOption);
	const meta = asRecord(rec?._meta);
	const warning = asRecord(meta?.["agy.security.warning"]);
	if (!warning) return undefined;
	const title = typeof warning.title === "string" ? warning.title.trim() : "";
	const message = typeof warning.message === "string" ? warning.message.trim() : "";
	const combined = [title, message].filter(Boolean).join(": ");
	return combined || undefined;
}

export function annotateAntigravityPermissionChoices(
	rawOptions: readonly unknown[],
	choices: ExternalApprovalChoice[],
): { choices: ExternalApprovalChoice[]; warnings: string[] } {
	const warnings: string[] = [];
	const warningByOptionId = new Map<string, string>();
	for (const raw of rawOptions) {
		const rec = asRecord(raw);
		if (!rec || typeof rec.optionId !== "string") continue;
		const warning = extractAntigravitySecurityWarning(rec);
		if (warning) {
			warningByOptionId.set(rec.optionId, warning);
			warnings.push(warning);
		}
	}
	if (warningByOptionId.size === 0) return { choices, warnings };
	return {
		choices: choices.map((choice) => {
			const warning = warningByOptionId.get(choice.id);
			if (!warning) return choice;
			return {
				...choice,
				label: `${choice.label} (注意)`,
			};
		}),
		warnings,
	};
}

/**
 * Parses Antigravity `ask_question` elicitation schemas:
 * - Numeric ordering of `q1, q2, ..., q10` (instead of lexical `q1, q10, q2`)
 * - Folds `qN_other` free-text companion fields for BOTH single-select and multi-select
 * - Uses `field.title` when `field.description` is empty
 */
export function extractAntigravityElicitationForm(
	requestedSchema: unknown,
	fallbackMessage?: string,
): ParsedAcpElicitationForm | undefined {
	const schema = asRecord(requestedSchema);
	const properties = asRecord(schema?.properties);
	if (!properties) return undefined;

	const keys = Object.keys(properties);
	const qKeys = keys.filter((key) => /^q\d+$/i.test(key));
	if (qKeys.length === 0) return undefined;

	// Only take over when all keys follow Antigravity's qN / qN_other pattern.
	const allAntigravityKeys = keys.every((key) => /^q\d+(?:_other)?$/i.test(key));
	if (!allAntigravityKeys) return undefined;

	qKeys.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));

	interface ParsedQField {
		key: string;
		otherKey?: string;
		isMulti: boolean;
		optionValues: Set<string>;
		labelToValue: Map<string, string>;
		question: ExternalApprovalQuestion;
	}

	const fields: ParsedQField[] = [];
	for (const key of qKeys) {
		const field = asRecord(properties[key]);
		if (!field) continue;
		const otherKeyCandidate = `${key}_other`;
		const otherField = asRecord(properties[otherKeyCandidate]);
		const hasOther = otherField?.type === "string";

		const items = asRecord(field.items);
		const isMulti = field.type === "array";
		const optionSource = isMulti ? items : field;

		const options: Array<{ label: string; value: string; description: string }> = [];
		const oneOf = Array.isArray(optionSource?.oneOf)
			? optionSource.oneOf
			: Array.isArray(optionSource?.anyOf)
				? optionSource.anyOf
				: undefined;
		if (oneOf) {
			for (const entry of oneOf) {
				const item = asRecord(entry);
				if (!item || typeof item.const !== "string") continue;
				const label = typeof item.title === "string" && item.title.trim() ? item.title.trim() : item.const;
				const description = typeof item.description === "string" ? item.description.trim() : "";
				options.push({ label, value: item.const, description });
			}
		} else if (Array.isArray(optionSource?.enum)) {
			const enumNames = Array.isArray(optionSource.enumNames) ? optionSource.enumNames : [];
			for (let i = 0; i < optionSource.enum.length; i++) {
				const rawVal = optionSource.enum[i];
				if (typeof rawVal !== "string") continue;
				const rawLabel = enumNames[i];
				const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : rawVal;
				options.push({ label, value: rawVal, description: "" });
			}
		}

		const title = typeof field.title === "string" && field.title.trim() ? field.title.trim() : "";
		const description =
			typeof field.description === "string" && field.description.trim() ? field.description.trim() : "";
		const prompt = description || title || fallbackMessage || key;
		const header = (title || key).slice(0, 48);

		const optionValues = new Set(options.map((opt) => opt.value));
		const labelToValue = new Map<string, string>();
		for (const opt of options) {
			labelToValue.set(opt.label, opt.value);
			labelToValue.set(opt.value, opt.value);
		}

		fields.push({
			key,
			...(hasOther ? { otherKey: otherKeyCandidate } : {}),
			isMulti,
			optionValues,
			labelToValue,
			question: {
				id: key,
				header,
				question: prompt,
				...(options.length > 0
					? { options: options.map((opt) => ({ label: opt.label, description: opt.description })) }
					: {}),
				isOther: hasOther || options.length === 0,
			},
		});
	}

	if (fields.length === 0) return undefined;

	return {
		questions: fields.map((field) => field.question),
		respond: (answers) => {
			const content: Record<string, AcpElicitationContentValue> = {};
			for (const field of fields) {
				const rawValue = answers[field.key];
				const rawAnswers = (Array.isArray(rawValue) ? rawValue : rawValue !== undefined ? [rawValue] : [])
					.map((v) => v.trim())
					.filter(Boolean);
				if (field.isMulti) {
					const selectedValues: string[] = [];
					const customTexts: string[] = [];
					for (const ans of rawAnswers) {
						const mapped = field.labelToValue.get(ans);
						if (mapped !== undefined && field.optionValues.has(mapped)) {
							selectedValues.push(mapped);
						} else {
							customTexts.push(ans);
						}
					}
					if (selectedValues.length > 0) {
						content[field.key] = selectedValues;
					}
					if (field.otherKey && customTexts.length > 0) {
						content[field.otherKey] = customTexts.join(", ");
					} else if (!field.otherKey && selectedValues.length === 0 && customTexts.length > 0) {
						content[field.key] = customTexts;
					}
				} else {
					const first = rawAnswers[0];
					if (first !== undefined) {
						const mapped = field.labelToValue.get(first);
						if (mapped !== undefined && field.optionValues.has(mapped)) {
							content[field.key] = mapped;
						} else if (field.otherKey) {
							content[field.otherKey] = first;
						} else {
							content[field.key] = first;
						}
					}
				}
			}
			return { action: "accept", content };
		},
	};
}

/**
 * Antigravity reports `update_steps` checklists only as tool calls (`Run update_steps`),
 * never as ACP `plan` updates. This tracker converts them into standard plan entries and
 * drops the redundant intermediate tool-call frames.
 */
export class AntigravityUpdateStepsTracker {
	private readonly trackedCallIds = new Set<string>();

	process(
		update: Record<string, unknown>,
	): { handled: false } | { handled: true; planEntries?: AntigravityPlanEntry[] } {
		const sessionUpdate = update.sessionUpdate;
		if (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") {
			return { handled: false };
		}
		const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
		if (!toolCallId) return { handled: false };

		const title = typeof update.title === "string" ? update.title : "";
		const kind = update.kind;
		if (title === "Run update_steps" && (kind === undefined || kind === null || kind === "other")) {
			this.trackedCallIds.add(toolCallId);
		}
		if (!this.trackedCallIds.has(toolCallId)) {
			return { handled: false };
		}
		if (update.status === "completed" || update.status === "failed" || update.status === "cancelled") {
			this.trackedCallIds.delete(toolCallId);
		}

		const rawInput = asRecord(update.rawInput);
		if (!rawInput || !Array.isArray(rawInput.steps)) {
			return { handled: true };
		}
		const planEntries: AntigravityPlanEntry[] = [];
		for (const rawStep of rawInput.steps) {
			const step = asRecord(rawStep);
			if (!step || typeof step.title !== "string" || !step.title.trim()) continue;
			const status =
				step.status === "done"
					? "completed"
					: typeof step.status === "string" && step.status.trim()
						? step.status.trim()
						: "pending";
			planEntries.push({
				content: step.title.trim(),
				priority: "medium",
				status,
			});
		}
		return { handled: true, planEntries };
	}

	clear(): void {
		this.trackedCallIds.clear();
	}
}

export interface AntigravityExtractedToolFields {
	command?: string;
	cwd?: string;
	path?: string;
	combinedOutput?: string;
	exitCode?: number;
	normalizedToolName?: string;
}

export function boundAntigravityToolText(text: string, limit = TOOL_TEXT_LIMIT): string {
	if (text.length <= limit) return text;
	return `${TOOL_TEXT_TRUNCATED}${text.slice(-(limit - TOOL_TEXT_TRUNCATED.length))}`;
}

export function extractAntigravityToolFields(update: Record<string, unknown>): AntigravityExtractedToolFields {
	const rawInput = asRecord(update.rawInput);
	const rawOutput = asRecord(update.rawOutput);

	const command =
		firstNonBlankString(rawInput, ANTIGRAVITY_COMMAND_INPUT_KEYS) ??
		firstNonBlankString(rawOutput, ANTIGRAVITY_COMMAND_OUTPUT_KEYS);

	const cwd =
		firstNonBlankString(rawInput, ANTIGRAVITY_CWD_KEYS) ?? firstNonBlankString(rawOutput, ANTIGRAVITY_CWD_KEYS);

	const kind = typeof update.kind === "string" ? update.kind : undefined;
	const path =
		kind === "edit" || kind === "delete" || kind === "move"
			? firstNonBlankString(rawInput, ANTIGRAVITY_EDIT_PATH_KEYS)
			: (firstNonBlankString(rawInput, ANTIGRAVITY_READ_PATH_KEYS) ??
				firstNonBlankString(rawInput, ANTIGRAVITY_EDIT_PATH_KEYS));

	const rawCombined =
		(typeof rawOutput?.combinedOutput === "string" ? rawOutput.combinedOutput : undefined) ??
		(typeof rawOutput?.combined_output === "string" ? rawOutput.combined_output : undefined);
	const combinedOutput = rawCombined !== undefined ? boundAntigravityToolText(rawCombined) : undefined;

	const rawExitCode = rawOutput?.exitCode ?? rawOutput?.exit_code;
	const exitCode = typeof rawExitCode === "number" && Number.isFinite(rawExitCode) ? rawExitCode : undefined;

	const title = typeof update.title === "string" ? update.title.trim() : "";
	let normalizedToolName: string | undefined;
	if (ANTIGRAVITY_SUBAGENT_TITLES.has(title)) {
		normalizedToolName = "subagent";
	} else {
		const swarmTool = ANTIGRAVITY_SWARM_TITLE_TO_TOOL.get(title);
		if (swarmTool) {
			normalizedToolName = swarmTool;
		}
	}

	return {
		...(command !== undefined ? { command } : {}),
		...(cwd !== undefined ? { cwd } : {}),
		...(path !== undefined ? { path } : {}),
		...(combinedOutput !== undefined ? { combinedOutput } : {}),
		...(exitCode !== undefined ? { exitCode } : {}),
		...(normalizedToolName !== undefined ? { normalizedToolName } : {}),
	};
}

/**
 * Antigravity reports `run_command` as `completed` even when the shell exits non-zero.
 * Flip status to failed when `exitCode !== 0`.
 */
export function isAntigravityToolCallError(status: unknown, kind: unknown, exitCode: number | undefined): boolean {
	if (status === "failed" || status === "cancelled") return true;
	if (kind === "execute" && status === "completed" && exitCode !== undefined && exitCode !== 0) {
		return true;
	}
	return false;
}
