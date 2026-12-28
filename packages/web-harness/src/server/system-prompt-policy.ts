import type { BeforeAgentStartEvent, BeforeAgentStartEventResult } from "@hasilan-code/pi-coding-agent";
import { modelGuidance } from "./model-guidance.ts";
import type {
	HarnessModeRuntimeHooks,
	HarnessModeSetupContext,
	HarnessSystemPromptPolicy,
} from "./plugins/harness-mode.ts";
import type { SessionDescriptor } from "./session-registry.ts";

const STANDARD_PREAMBLE =
	"You are an expert coding assistant. You help users by reading files, executing commands, editing code, and writing new files.";

export const STANDARD_SYSTEM_PROMPT_POLICY: HarnessSystemPromptPolicy = {
	kind: "structured",
	preamble: STANDARD_PREAMBLE,
	includeDefaultGuidelines: true,
	includeProjectContext: true,
	includeSkills: true,
};

export const MINIMAL_SYSTEM_PROMPT_POLICY: HarnessSystemPromptPolicy = {
	kind: "structured",
	preamble:
		"You are a concise, capable coding assistant. Use the available tools directly to accomplish the user's task.",
	includeDefaultGuidelines: true,
	includeProjectContext: true,
	includeSkills: true,
};

export interface ResourceLoaderPromptFlags {
	readonly noContextFiles: boolean;
	readonly noSkills: boolean;
	readonly noPromptTemplates: boolean;
	readonly noThemes: boolean;
}

export function resolveSystemPromptPolicy(
	minimalMode: boolean,
	modeRuntime?: HarnessModeRuntimeHooks,
): HarnessSystemPromptPolicy {
	if (modeRuntime?.promptPolicy) return modeRuntime.promptPolicy;
	return minimalMode ? MINIMAL_SYSTEM_PROMPT_POLICY : STANDARD_SYSTEM_PROMPT_POLICY;
}

export function resolveResourceLoaderPromptFlags(policy: HarnessSystemPromptPolicy): ResourceLoaderPromptFlags {
	switch (policy.kind) {
		case "exact":
			return {
				noContextFiles: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			};
		case "structured":
			return {
				noContextFiles: policy.includeProjectContext === false,
				noSkills: policy.includeSkills === false,
				noPromptTemplates: false,
				noThemes: false,
			};
	}
}

function descriptorAddendumParts(descriptor: Pick<SessionDescriptor, "role" | "systemPrompt">): string[] {
	return [descriptor.role ? `Agent role: ${descriptor.role}` : "", descriptor.systemPrompt ?? ""].filter(
		(part) => part.trim().length > 0,
	);
}

export function resolveAppendSystemPrompt(
	descriptor: Pick<SessionDescriptor, "role" | "systemPrompt">,
	policy: HarnessSystemPromptPolicy,
	setupCtx: HarnessModeSetupContext,
): string[] {
	if (policy.kind === "exact") return [];
	const modeAddendum = typeof policy.addendum === "function" ? policy.addendum(setupCtx) : policy.addendum;
	return [...descriptorAddendumParts(descriptor), ...(modeAddendum?.trim() ? [modeAddendum] : [])];
}

export function applyBeforeAgentStartPromptPolicy(
	event: BeforeAgentStartEvent,
	modelId: string | undefined,
	policy: HarnessSystemPromptPolicy,
	setupCtx: HarnessModeSetupContext,
	options: {
		readonly bare: boolean;
		readonly collectPluginGuidelines: () => string[];
	},
): BeforeAgentStartEventResult | undefined {
	switch (policy.kind) {
		case "exact": {
			const base = policy.build(setupCtx).trim();
			const extras = descriptorAddendumParts(setupCtx.descriptor);
			const systemPrompt = extras.length > 0 ? [base, ...extras].join("\n\n") : base;
			return { systemPrompt };
		}
		case "structured": {
			const resolvedPreamble = typeof policy.preamble === "function" ? policy.preamble(setupCtx) : policy.preamble;
			event.systemPromptOptions.defaultPreamble = resolvedPreamble ?? STANDARD_PREAMBLE;
			event.systemPromptOptions.includeDocumentation = false;
			if (policy.includeProjectContext === false) {
				event.systemPromptOptions.contextFiles = [];
			}
			if (policy.includeSkills === false) {
				event.systemPromptOptions.skills = [];
			}
			if (policy.includeDefaultGuidelines !== false) {
				event.systemPromptOptions.promptGuidelines.push(
					...(options.bare ? [] : modelGuidance(modelId)),
					...options.collectPluginGuidelines(),
				);
			}
			event.systemPromptOptions.selectedTools.sort();
			return undefined;
		}
	}
}
