import type { ExternalApprovalChoice } from "../../shared/surfaces.ts";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseSemverTuple(version: string | null | undefined): [number, number, number] | undefined {
	if (!version) return undefined;
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (!match) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeastSemver(version: string | null | undefined, min: [number, number, number]): boolean {
	const parsed = parseSemverTuple(version);
	if (!parsed) return false;
	for (let i = 0; i < 3; i++) {
		if (parsed[i]! > min[i]!) return true;
		if (parsed[i]! < min[i]!) return false;
	}
	return true;
}

/**
 * Mirrors T3 Code's `codexAppServerArgs`: injects `-c thread_unload_delay_secs=0`
 * unless `--strict-config` is used on an older/unknown Codex version (< 0.154.0)
 * or the user already configured `thread_unload_delay_secs`.
 */
export function buildCodexAppServerArgs(configArgs: readonly string[], codexVersion?: string | null): string[] {
	const hasStrictConfig = configArgs.includes("--strict-config");
	const hasExplicitUnloadDelay = configArgs.some((arg) => arg.includes("thread_unload_delay_secs"));
	const setUnloadDelay = !hasExplicitUnloadDelay && (!hasStrictConfig || isAtLeastSemver(codexVersion, [0, 154, 0]));

	return [...configArgs, "app-server", ...(setUnloadDelay ? ["-c", "thread_unload_delay_secs=0"] : []), "--stdio"];
}

export type CodexMcpElicitationDecision = "accept" | "acceptForSession" | "acceptAlways" | "decline" | "cancel";

type PersistenceDecision = "acceptForSession" | "acceptAlways";

function persistenceDecisionForString(value: string): PersistenceDecision | undefined {
	const normalized = value.toLowerCase();
	if (normalized.includes("session")) return "acceptForSession";
	if (
		normalized.includes("always") ||
		normalized.includes("permanent") ||
		normalized.includes("forever") ||
		normalized.includes("persistent")
	) {
		return "acceptAlways";
	}
	return undefined;
}

interface ElicitationFieldOption {
	value: string;
	label?: string;
}

function fieldOptions(field: Record<string, unknown>): ElicitationFieldOption[] {
	if (Array.isArray(field.oneOf)) {
		return field.oneOf
			.map((entry): ElicitationFieldOption | undefined => {
				const rec = asRecord(entry);
				if (!rec || typeof rec.const !== "string") return undefined;
				return {
					value: rec.const,
					...(typeof rec.title === "string" && rec.title.trim() ? { label: rec.title.trim() } : {}),
				};
			})
			.filter((opt): opt is ElicitationFieldOption => opt !== undefined);
	}
	if (Array.isArray(field.enum)) {
		const enumNames = Array.isArray(field.enumNames) ? field.enumNames : [];
		return field.enum
			.map((val, idx): ElicitationFieldOption | undefined => {
				if (typeof val !== "string") return undefined;
				const label =
					typeof enumNames[idx] === "string" && enumNames[idx].trim() ? enumNames[idx].trim() : undefined;
				return { value: val, ...(label ? { label } : {}) };
			})
			.filter((opt): opt is ElicitationFieldOption => opt !== undefined);
	}
	return [];
}

function isPersistenceField(key: string, field: Record<string, unknown>): boolean {
	if (persistenceDecisionForString(key) !== undefined) return true;
	const lowerKey = key.toLowerCase();
	if (lowerKey === "persist" || lowerKey === "remember" || lowerKey === "approval" || lowerKey === "decision") {
		return true;
	}
	if (typeof field.title === "string" && persistenceDecisionForString(field.title) !== undefined) return true;
	if (typeof field.description === "string" && persistenceDecisionForString(field.description) !== undefined) {
		return true;
	}
	const opts = fieldOptions(field);
	if (opts.length > 0 && opts.some((opt) => persistenceDecisionForString(opt.value) !== undefined)) {
		return true;
	}
	return false;
}

export interface CodexMcpElicitationDescription {
	appName: string;
	choices: ExternalApprovalChoice[];
	isPersistenceOnlyForm: boolean;
}

/**
 * Mirrors T3 Code's `describeMcpElicitation`:
 * - Extracts the real human-facing `appName` from `_meta` or `Allow ChatGPT to use X?`
 * - Surfaces `acceptForSession` and `acceptAlways` persistence choices when supported
 * - Identifies persistence-only forms so they render as clean permission cards instead of raw forms
 */
export function describeCodexMcpElicitation(
	params: Record<string, unknown> | undefined,
): CodexMcpElicitationDescription {
	const metadata = asRecord(params?._meta);
	const target = asRecord(metadata?.target);
	const toolParams = asRecord(metadata?.tool_params);
	const message = asNonEmptyString(params?.message) ?? "";
	const serverName = asNonEmptyString(params?.serverName) ?? "MCP Server";

	const appName =
		asNonEmptyString(metadata?.app_name) ??
		asNonEmptyString(metadata?.appName) ??
		asNonEmptyString(metadata?.app) ??
		asNonEmptyString(target?.app) ??
		asNonEmptyString(target?.name) ??
		asNonEmptyString(toolParams?.app_name) ??
		asNonEmptyString(toolParams?.app) ??
		message.match(/^Allow ChatGPT to use (.+?)\?$/i)?.[1]?.trim() ??
		asNonEmptyString(metadata?.connector_name) ??
		asNonEmptyString(metadata?.connectorName) ??
		serverName;

	const persistenceLabels = new Map<PersistenceDecision, string>();
	const persistMeta = metadata?.persist;
	const persistValues =
		typeof persistMeta === "string"
			? [persistMeta]
			: Array.isArray(persistMeta)
				? persistMeta.filter((v): v is string => typeof v === "string")
				: [];
	for (const val of persistValues) {
		const decision = persistenceDecisionForString(val);
		if (decision) persistenceLabels.set(decision, "");
	}
	if (metadata?.allowPersistentApproval === true) {
		persistenceLabels.set("acceptAlways", "");
	}

	const mode = typeof params?.mode === "string" ? params.mode : "";
	const schema = mode !== "url" ? asRecord(params?.requestedSchema) : undefined;
	const properties = asRecord(schema?.properties);
	const propEntries = properties ? Object.entries(properties) : [];

	let isPersistenceOnlyForm = propEntries.length > 0;
	for (const [key, rawField] of propEntries) {
		const field = asRecord(rawField);
		if (!field) continue;
		const opts = fieldOptions(field);
		for (const opt of opts) {
			const decision = persistenceDecisionForString(opt.value);
			if (decision) persistenceLabels.set(decision, opt.label ?? "");
		}
		if (field.type === "boolean" && isPersistenceField(key, field)) {
			persistenceLabels.set("acceptAlways", asNonEmptyString(field.title) ?? "");
		}
		if (!isPersistenceField(key, field)) {
			isPersistenceOnlyForm = false;
		}
	}

	const choices: ExternalApprovalChoice[] = [{ id: "accept", label: "承認", kind: "allow_once" }];
	if (
		persistenceLabels.has("acceptForSession") &&
		toCodexMcpElicitationResponse(params, "acceptForSession").action === "accept"
	) {
		choices.push({
			id: "acceptForSession",
			label: persistenceLabels.get("acceptForSession") || "このセッション中は常に許可",
			kind: "allow_always",
		});
	}
	if (
		persistenceLabels.has("acceptAlways") &&
		toCodexMcpElicitationResponse(params, "acceptAlways").action === "accept"
	) {
		choices.push({
			id: "acceptAlways",
			label: persistenceLabels.get("acceptAlways") || "常に許可",
			kind: "allow_always",
		});
	}
	choices.push(
		{ id: "decline", label: "拒否", kind: "reject_once" },
		{ id: "cancel", label: "中断", kind: "reject_always" },
	);

	return {
		appName,
		choices,
		isPersistenceOnlyForm,
	};
}

/**
 * Mirrors T3 Code's `toMcpElicitationResponse`:
 * - Maps `acceptForSession` / `acceptAlways` to `_meta.persist` and matching form fields
 * - Uses `cancel` (not `decline`) on unresolved `mode === "url"` requests so Codex's browser
 *   plugin does not save a thread-wide site denial
 */
export function toCodexMcpElicitationResponse(
	params: Record<string, unknown> | undefined,
	decision: CodexMcpElicitationDecision,
): {
	action: "accept" | "decline" | "cancel";
	content?: Record<string, unknown> | null;
	_meta?: Record<string, unknown> | null;
} {
	if (decision === "decline" || decision === "cancel") {
		return { action: decision, content: null, _meta: null };
	}

	const mode = typeof params?.mode === "string" ? params.mode : "";
	if (mode === "url") {
		return { action: "accept", content: null, _meta: null };
	}

	const persist = decision === "acceptForSession" ? "session" : decision === "acceptAlways" ? "always" : undefined;

	const schema = asRecord(params?.requestedSchema);
	const properties = asRecord(schema?.properties);
	const required = Array.isArray(schema?.required)
		? schema.required.filter((k): k is string => typeof k === "string")
		: [];

	if (!properties) {
		return {
			action: "accept",
			content: {},
			_meta: persist ? { persist } : null,
		};
	}

	const content: Record<string, unknown> = {};
	for (const [key, rawField] of Object.entries(properties)) {
		const field = asRecord(rawField);
		if (!field) continue;
		const opts = fieldOptions(field);
		const chosen = opts.find((opt) =>
			persist
				? persistenceDecisionForString(opt.value) === decision
				: /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(
						opt.value.trim(),
					) && persistenceDecisionForString(opt.value) === undefined,
		);
		if (chosen) {
			content[key] = chosen.value;
		} else if (field.type === "boolean" && isPersistenceField(key, field)) {
			content[key] = decision === "acceptAlways";
		} else if (field.default !== undefined && field.default !== null) {
			content[key] = field.default;
		}
	}

	if (required.some((key) => !Object.hasOwn(content, key))) {
		return { action: "cancel", content: null, _meta: null };
	}

	return {
		action: "accept",
		content,
		_meta: persist ? { persist } : null,
	};
}

/**
 * Extracts human-readable surface context from Codex `mcpToolCall` items
 * carrying `result._meta["codex/toolSurface"]` (e.g. `browserUse` / `computerUse`).
 */
export function extractCodexMcpToolSurfaceSummary(item: Record<string, unknown>): string | undefined {
	const result = asRecord(item.result);
	const meta = asRecord(result?._meta);
	const surface = asRecord(meta?.["codex/toolSurface"]);
	if (!surface) return undefined;

	if (surface.kind === "browserUse") {
		const screenshot = asRecord(surface.screenshot);
		const browserUse = asRecord(meta?.browser_use);
		const openTabs = Array.isArray(surface.openTabs) ? surface.openTabs : [];
		const latestTab = [...openTabs]
			.reverse()
			.map(asRecord)
			.find((tab) => asNonEmptyString(tab?.url));
		const url =
			asNonEmptyString(screenshot?.pageUrl) ?? asNonEmptyString(browserUse?.url) ?? asNonEmptyString(latestTab?.url);
		if (url) return `Browser: ${url}`;
	}

	if (surface.kind === "computerUse") {
		const app = asRecord(surface.app);
		const displayName = asNonEmptyString(app?.displayName) ?? asNonEmptyString(app?.appId);
		if (displayName) return `App: ${displayName}`;
	}

	return undefined;
}
