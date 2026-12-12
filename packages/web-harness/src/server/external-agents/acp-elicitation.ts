import type { ExternalApprovalQuestion } from "../../shared/surfaces.ts";

export type AcpElicitationContentValue = string | number | boolean | string[];

export interface AcpElicitationResponse {
	action: "accept" | "decline" | "cancel";
	content?: Record<string, AcpElicitationContentValue>;
}

export interface ParsedAcpElicitationForm {
	questions: ExternalApprovalQuestion[];
	respond: (answers: Record<string, string | string[]>) => AcpElicitationResponse;
}

type Field =
	| { kind: "text"; allowsEmpty: boolean }
	| { kind: "number"; integer: boolean }
	| { kind: "boolean" }
	| { kind: "choice"; values: ReadonlySet<string> }
	| { kind: "multiChoice"; values: ReadonlySet<string>; minItems: number; maxItems: number };

type OptionItem = { label: string; description: string; value: string };

function firstAnswerString(raw: string | string[] | undefined): string | undefined {
	if (typeof raw === "string") return raw;
	if (Array.isArray(raw)) return raw.find((v) => typeof v === "string");
	return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function nonEmptyText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function distinctLabels(options: OptionItem[]): OptionItem[] {
	if (new Set(options.map((o) => o.label)).size === options.length) return options;
	const counts = new Map<string, number>();
	for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1);
	const relabeled = options.map((opt) => {
		if (counts.get(opt.label) === 1) return opt;
		const quoted = JSON.stringify(opt.value);
		return { ...opt, label: quoted, description: opt.description === opt.label ? quoted : opt.description };
	});
	if (new Set(relabeled.map((o) => o.label)).size === relabeled.length) return relabeled;
	return options.map((opt) => {
		const quoted = JSON.stringify(opt.value);
		return { ...opt, label: quoted, description: opt.description === opt.label ? quoted : opt.description };
	});
}

function titledOption(entry: unknown): OptionItem | undefined {
	const opt = asRecord(entry);
	if (typeof opt?.const !== "string") return undefined;
	const label = nonEmptyText(opt.title) ?? nonEmptyText(opt.const) ?? JSON.stringify(opt.const);
	return { label, description: nonEmptyText(opt.description) ?? label, value: opt.const };
}

function choiceOptions(
	entries: unknown,
	toOption: (entry: unknown) => OptionItem | undefined,
): OptionItem[] | undefined {
	if (!Array.isArray(entries) || entries.length === 0) return undefined;
	const mapped = entries.map(toOption);
	return mapped.every((o): o is OptionItem => o !== undefined) ? distinctLabels(mapped) : undefined;
}

function enumOptions(entries: unknown): OptionItem[] | undefined {
	if (
		!Array.isArray(entries) ||
		entries.length === 0 ||
		!entries.every((value): value is string => typeof value === "string")
	) {
		return undefined;
	}
	const counts = new Map<string, number>();
	for (const value of entries) counts.set(value.trim(), (counts.get(value.trim()) ?? 0) + 1);
	const options = entries.map((value) => {
		const plain = value.trim();
		const label = plain !== "" && counts.get(plain) === 1 ? plain : JSON.stringify(value);
		return { label, description: label, value };
	});
	return new Set(options.map((o) => o.label)).size === options.length
		? options
		: options.map((opt) => {
				const quoted = JSON.stringify(opt.value);
				return { label: quoted, description: quoted, value: opt.value };
			});
}

function parseField(property: Record<string, unknown>): { field: Field; options: OptionItem[] } | undefined {
	switch (property.type) {
		case "string": {
			if ((property.enum ?? property.oneOf ?? undefined) === undefined) {
				const allowsEmpty = !(typeof property.minLength === "number" && property.minLength > 0);
				return { field: { kind: "text", allowsEmpty }, options: [] };
			}
			const options = Array.isArray(property.oneOf)
				? choiceOptions(property.oneOf, titledOption)
				: enumOptions(property.enum);
			if (!options) return undefined;
			return {
				field: { kind: "choice", values: new Set(options.map((o) => o.value)) },
				options,
			};
		}
		case "array": {
			const items = asRecord(property.items);
			const options =
				items?.type === "string"
					? enumOptions(items.enum)
					: items !== undefined && items.type === undefined
						? choiceOptions(items.anyOf, titledOption)
						: undefined;
			if (!options) return undefined;
			const values = new Set(options.map((o) => o.value));
			const minItems = typeof property.minItems === "number" ? property.minItems : 0;
			const maxItems = typeof property.maxItems === "number" ? property.maxItems : Number.POSITIVE_INFINITY;
			if (maxItems === 0 || minItems > maxItems || minItems > values.size) return undefined;
			return { field: { kind: "multiChoice", values, minItems, maxItems }, options };
		}
		case "boolean":
			return {
				field: { kind: "boolean" },
				options: [
					{ label: "はい", description: "はい (true)", value: "true" },
					{ label: "いいえ", description: "いいえ (false)", value: "false" },
				],
			};
		case "number":
		case "integer":
			return { field: { kind: "number", integer: property.type === "integer" }, options: [] };
		default:
			return undefined;
	}
}

function matchChoiceValue(options: ReadonlyArray<OptionItem>, raw: string): string | undefined {
	const byValue = options.find((o) => o.value === raw);
	if (byValue) return byValue.value;
	const byLabel = options.find((o) => o.label === raw);
	if (byLabel) return byLabel.value;
	return undefined;
}

function typedAnswer(
	field: Field,
	options: ReadonlyArray<OptionItem>,
	rawAnswer: unknown,
): AcpElicitationContentValue | undefined {
	const scalar = field.kind === "multiChoice" ? rawAnswer : Array.isArray(rawAnswer) ? rawAnswer[0] : rawAnswer;
	switch (field.kind) {
		case "text":
			return typeof scalar === "string" && (scalar !== "" || field.allowsEmpty) ? scalar : undefined;
		case "boolean": {
			if (typeof scalar === "boolean") return scalar;
			if (typeof scalar !== "string") return undefined;
			const low = scalar.trim().toLowerCase();
			if (low === "true" || low === "yes" || low === "1" || scalar.trim() === "はい") return true;
			if (low === "false" || low === "no" || low === "0" || scalar.trim() === "いいえ") return false;
			return undefined;
		}
		case "number": {
			const parsed =
				typeof scalar === "number"
					? scalar
					: typeof scalar === "string" && scalar.trim().length > 0
						? Number(scalar.trim())
						: Number.NaN;
			if (!Number.isFinite(parsed)) return undefined;
			return field.integer && !Number.isInteger(parsed) ? undefined : parsed;
		}
		case "choice": {
			if (typeof scalar !== "string") return undefined;
			if (field.values.has(scalar)) return scalar;
			return matchChoiceValue(options, scalar);
		}
		case "multiChoice": {
			const rawItems = Array.isArray(rawAnswer)
				? rawAnswer
				: typeof rawAnswer === "string"
					? rawAnswer
							.split(/[,\n]/)
							.map((s) => s.trim())
							.filter(Boolean)
					: undefined;
			if (!rawItems) return undefined;
			const selected = [
				...new Set(
					rawItems
						.map((entry) =>
							typeof entry === "string"
								? field.values.has(entry)
									? entry
									: matchChoiceValue(options, entry)
								: undefined,
						)
						.filter((v): v is string => v !== undefined),
				),
			];
			if (selected.length === 0 && rawItems.length > 0) return undefined;
			return selected.length >= field.minItems && selected.length <= field.maxItems ? selected : undefined;
		}
	}
}

/**
 * OpenCode 2.1+ asks through ACP with `qN` choice fields paired with `qN_custom` companion fields.
 */
export function extractOpenCodeElicitationForm(requestedSchema: unknown): ParsedAcpElicitationForm | undefined {
	const schema = asRecord(requestedSchema);
	const properties = asRecord(schema?.properties);
	if (!properties) return undefined;

	const questionIdRe = /^q\d+$/;
	const companionSuffix = "_custom";
	const questions: ExternalApprovalQuestion[] = [];
	const optionMap = new Map<string, OptionItem[]>();
	const withCompanion = new Set<string>();
	let choiceCount = 0;

	for (const [id, rawField] of Object.entries(properties)) {
		if (!questionIdRe.test(id)) {
			const owner = id.endsWith(companionSuffix) ? id.slice(0, -companionSuffix.length) : undefined;
			if (!owner || !questionIdRe.test(owner) || !Object.hasOwn(properties, owner)) return undefined;
			continue;
		}
		const field = asRecord(rawField);
		if (!field || field.type !== "string" || !nonEmptyText(field.title)) return undefined;
		const companion = asRecord(properties[`${id}${companionSuffix}`]);
		const hasCompanion = companion !== undefined;
		if (
			hasCompanion &&
			(companion.type !== "string" ||
				(companion.description !== "Type your own answer" && companion.description !== "Add your own answer"))
		) {
			return undefined;
		}
		const oneOf = Array.isArray(field.oneOf) ? choiceOptions(field.oneOf, titledOption) : undefined;
		if (oneOf === undefined && ("enum" in field || "oneOf" in field || "anyOf" in field || "items" in field)) {
			return undefined;
		}
		const options = oneOf ?? [];
		if (options.length > 0) choiceCount += 1;
		if (hasCompanion) withCompanion.add(id);
		optionMap.set(id, options);
		questions.push({
			id,
			header: String(field.title).trim(),
			question: nonEmptyText(field.description) ?? String(field.title).trim(),
			...(options.length > 0
				? { options: options.map((o) => ({ label: o.label, description: o.description })) }
				: {}),
		});
	}

	if (choiceCount === 0) return undefined;
	return {
		questions,
		respond: (answers) => {
			const entries: Array<[string, AcpElicitationContentValue]> = [];
			for (const question of questions) {
				const answer = Object.hasOwn(answers, question.id) ? firstAnswerString(answers[question.id]) : undefined;
				if (answer === undefined) continue;
				const opts = optionMap.get(question.id) ?? [];
				const exact = matchChoiceValue(opts, answer);
				if (exact !== undefined) {
					entries.push([question.id, exact]);
					continue;
				}
				if (answer.trim().length === 0) return { action: "cancel" };
				if (withCompanion.has(question.id)) {
					entries.push([`${question.id}${companionSuffix}`, answer]);
				} else if (opts.length === 0) {
					entries.push([question.id, answer]);
				} else {
					return { action: "cancel" };
				}
			}
			return { action: "accept", content: Object.fromEntries(entries) };
		},
	};
}

/**
 * Factory Droid pairs each `question_N` (`option_1..` + `"other"`) with `question_N_other`.
 */
export function extractDroidElicitationForm(requestedSchema: unknown): ParsedAcpElicitationForm | undefined {
	const schema = asRecord(requestedSchema);
	const properties = asRecord(schema?.properties);
	const required = Array.isArray(schema?.required)
		? schema.required.filter((k): k is string => typeof k === "string")
		: undefined;
	if (!properties || !required) return undefined;

	const questions: ExternalApprovalQuestion[] = [];
	const optionMap = new Map<string, OptionItem[]>();

	for (const [id, rawField] of Object.entries(properties)) {
		if (!/^question_[1-9]\d*$/.test(id)) continue;
		const field = asRecord(rawField);
		const companion = asRecord(properties[`${id}_other`]);
		if (
			!field ||
			field.type !== "string" ||
			!nonEmptyText(field.title) ||
			!nonEmptyText(field.description) ||
			!Array.isArray(field.oneOf) ||
			!companion ||
			companion.type !== "string"
		) {
			return undefined;
		}
		const allOpts = choiceOptions(field.oneOf, titledOption);
		if (!allOpts || !allOpts.every((o) => /^(?:option_\d+|other)$/.test(o.value))) return undefined;
		if (!allOpts.some((o) => o.value === "other")) return undefined;
		const visibleOpts = allOpts.filter((o) => o.value !== "other");
		if (visibleOpts.length === 0) return undefined;
		optionMap.set(id, visibleOpts);
		questions.push({
			id,
			header: String(field.title).trim(),
			question: String(field.description).trim(),
			options: visibleOpts.map((o) => ({ label: o.label, description: o.description })),
		});
	}

	const requiredIds = new Set(required);
	if (
		questions.length === 0 ||
		Object.keys(properties).length !== questions.length * 2 ||
		requiredIds.size !== questions.length ||
		questions.some((q) => !requiredIds.has(q.id))
	) {
		return undefined;
	}

	return {
		questions,
		respond: (answers) => {
			const entries: Array<[string, AcpElicitationContentValue]> = [];
			for (const question of questions) {
				const answer = Object.hasOwn(answers, question.id) ? firstAnswerString(answers[question.id]) : undefined;
				if (typeof answer !== "string" || answer.trim().length === 0) return { action: "cancel" };
				const opts = optionMap.get(question.id) ?? [];
				const exact = matchChoiceValue(opts, answer);
				if (exact !== undefined) {
					entries.push([question.id, exact]);
				} else {
					entries.push([question.id, "other"], [`${question.id}_other`, answer]);
				}
			}
			return { action: "accept", content: Object.fromEntries(entries) };
		},
	};
}

/**
 * OMP pairs `qN` choices with `qN__other` (title `"Other (type your own)"`) and puts the question in `title`.
 */
export function extractOmpElicitationForm(requestedSchema: unknown): ParsedAcpElicitationForm | undefined {
	const schema = asRecord(requestedSchema);
	const properties = asRecord(schema?.properties);
	if (!properties) return undefined;

	const questions: ExternalApprovalQuestion[] = [];
	const optionMap = new Map<string, OptionItem[]>();

	for (const [id, rawField] of Object.entries(properties)) {
		if (!/^q\d+$/.test(id)) continue;
		const field = asRecord(rawField);
		const companion = asRecord(properties[`${id}__other`]);
		if (
			!field ||
			field.type !== "string" ||
			!nonEmptyText(field.title) ||
			!Array.isArray(field.oneOf) ||
			!companion ||
			companion.type !== "string" ||
			companion.title !== "Other (type your own)"
		) {
			return undefined;
		}
		const opts = choiceOptions(field.oneOf, titledOption);
		if (!opts || opts.length === 0) return undefined;
		optionMap.set(id, opts);
		questions.push({
			id,
			header: nonEmptyText(field.description) ?? `質問 ${questions.length + 1}`,
			question: String(field.title).trim(),
			options: opts.map((o) => ({ label: o.label, description: o.description })),
		});
	}

	if (questions.length === 0 || Object.keys(properties).length !== questions.length * 2) return undefined;
	return {
		questions,
		respond: (answers) => {
			const entries: Array<[string, AcpElicitationContentValue]> = [];
			for (const question of questions) {
				const answer = Object.hasOwn(answers, question.id) ? firstAnswerString(answers[question.id]) : undefined;
				if (answer === undefined) continue;
				if (typeof answer !== "string" || !answer.trim()) return { action: "cancel" };
				const opts = optionMap.get(question.id) ?? [];
				const exact = matchChoiceValue(opts, answer);
				if (exact !== undefined) entries.push([question.id, exact]);
				else entries.push([`${question.id}__other`, answer]);
			}
			return { action: "accept", content: Object.fromEntries(entries) };
		},
	};
}

/**
 * Full ACP JSON-Schema elicitation parser with per-agent companion-field folding
 * (OpenCode, Droid, OMP) and generic `<id>__other` / `<id>_other` folding.
 */
export function parseAcpElicitationForm(
	requestedSchema: unknown,
	fallbackMessage: string,
): ParsedAcpElicitationForm | undefined {
	const specialized =
		extractOpenCodeElicitationForm(requestedSchema) ??
		extractDroidElicitationForm(requestedSchema) ??
		extractOmpElicitationForm(requestedSchema);
	if (specialized) return specialized;

	const schema = asRecord(requestedSchema);
	const properties = asRecord(schema?.properties);
	if (!properties) return undefined;
	const required = new Set(
		Array.isArray(schema?.required) ? schema.required.filter((k): k is string => typeof k === "string") : [],
	);

	const fields = new Map<string, Field>();
	const optionsById = new Map<string, OptionItem[]>();
	const parsedFields: Array<{ id: string; property: Record<string, unknown>; options: OptionItem[] }> = [];

	for (const [id, rawProp] of Object.entries(properties)) {
		const property = asRecord(rawProp);
		const parsed = property ? parseField(property) : undefined;
		if (!property || !parsed || nonEmptyText(id) !== id) continue;
		fields.set(id, parsed.field);
		optionsById.set(id, parsed.options);
		parsedFields.push({ id, property, options: parsed.options });
	}
	if (parsedFields.length === 0) return undefined;

	// Fold optional `<id>__other` or `<id>_other` text fields into their owning optional choice.
	const companions = new Map<string, string>();
	for (const [id, field] of fields) {
		if (field.kind !== "choice" || required.has(id)) continue;
		const companionId = [`${id}__other`, `${id}_other`].find(
			(candidate) => fields.get(candidate)?.kind === "text" && !required.has(candidate),
		);
		if (companionId) companions.set(id, companionId);
	}
	const folded = new Set(companions.values());

	const questions: ExternalApprovalQuestion[] = [];
	for (const { id, property, options } of parsedFields) {
		if (folded.has(id)) continue;
		questions.push({
			id,
			header: nonEmptyText(property.title) ?? `質問 ${questions.length + 1}`,
			question: nonEmptyText(property.description) ?? fallbackMessage,
			...(options.length > 0
				? { options: options.map((o) => ({ label: o.label, description: o.description })) }
				: {}),
		});
	}

	return {
		questions,
		respond: (answers) => {
			const entries: Array<[string, AcpElicitationContentValue]> = [];
			for (const [id, field] of fields) {
				if (folded.has(id)) continue;
				const answer = Object.hasOwn(answers, id) ? answers[id] : undefined;
				const opts = optionsById.get(id) ?? [];
				const typed = answer === undefined ? undefined : typedAnswer(field, opts, answer);
				const companionId = companions.get(id);
				const companionField = companionId ? fields.get(companionId) : undefined;
				if (typed !== undefined) {
					entries.push([id, typed]);
				} else if (companionId && companionField) {
					const comp = typedAnswer(companionField, [], answer);
					if (comp !== undefined) entries.push([companionId, comp]);
				} else if (field.kind === "choice" && firstAnswerString(answer)?.trim()) {
					entries.push([id, firstAnswerString(answer)!]);
				} else if (required.has(id)) {
					return { action: "cancel" };
				}
			}
			return { action: "accept", content: Object.fromEntries(entries) };
		},
	};
}
