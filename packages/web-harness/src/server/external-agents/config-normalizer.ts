import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import {
	ACP_AGENT_ID_PATTERN,
	type AcpAgentConfig,
	type AcpAuthMethod,
	type AcpConfigOption,
	type AcpModeOption,
	type CodexAppServerConfig,
	defaultExternalAgentsConfig,
	EXTERNAL_DEFAULT_MODEL_ID,
	type ExternalAgentsConfig,
	type ExternalApprovalMode,
	type ExternalCompatibilityInfo,
	type ExternalModelConfig,
	type ExternalServiceTier,
	type ExternalSlashCommand,
	isPlaceholderExternalModelId,
} from "../../shared/external-agents.ts";
import { asRecord } from "../../shared/object-utils.ts";
import { parseAcpAuthMethods } from "./message-builder.ts";

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export function normalizeServiceTiers(raw: unknown): ExternalServiceTier[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const tiers: ExternalServiceTier[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry === "string" && entry.trim()) {
			const id = entry.trim();
			if (seen.has(id)) continue;
			seen.add(id);
			tiers.push({ id, name: id });
			continue;
		}
		const rec = asRecord(entry);
		const id = typeof rec?.id === "string" ? rec.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		tiers.push({
			id,
			name: typeof rec?.name === "string" && rec.name.trim() ? rec.name.trim() : id,
			...(typeof rec?.description === "string" && rec.description.trim()
				? { description: rec.description.trim() }
				: {}),
		});
	}
	return tiers.length > 0 ? tiers : undefined;
}

export function normalizeModelList(raw: unknown, fallback: readonly ExternalModelConfig[]): ExternalModelConfig[] {
	if (!Array.isArray(raw)) {
		return fallback.map((entry) => structuredClone(entry));
	}
	const models: ExternalModelConfig[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const rec = asRecord(entry);
		const id = typeof rec?.id === "string" ? rec.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const thinkingLevels = Array.isArray(rec?.thinkingLevels)
			? rec.thinkingLevels.filter(
					(item): item is ThinkingLevel =>
						typeof item === "string" && VALID_THINKING_LEVELS.includes(item as ThinkingLevel),
				)
			: undefined;
		const defaultThinking =
			typeof rec?.defaultThinkingLevel === "string" &&
			VALID_THINKING_LEVELS.includes(rec.defaultThinkingLevel as ThinkingLevel)
				? (rec.defaultThinkingLevel as ThinkingLevel)
				: undefined;
		const input = Array.isArray(rec?.input)
			? rec.input.filter((item): item is "text" | "image" => item === "text" || item === "image")
			: undefined;
		const serviceTiers = normalizeServiceTiers(rec?.serviceTiers);
		const defaultServiceTier =
			typeof rec?.defaultServiceTier === "string" && rec.defaultServiceTier.trim()
				? rec.defaultServiceTier.trim()
				: undefined;
		models.push({
			id,
			...(typeof rec?.name === "string" && rec.name.trim() ? { name: rec.name.trim() } : { name: id }),
			...(typeof rec?.description === "string" && rec.description.trim()
				? { description: rec.description.trim() }
				: {}),
			...(rec?.isDefault === true ? { isDefault: true } : {}),
			...(thinkingLevels && thinkingLevels.length > 0 ? { thinkingLevels } : {}),
			...(defaultThinking ? { defaultThinkingLevel: defaultThinking } : {}),
			...(serviceTiers && serviceTiers.length > 0 ? { serviceTiers } : {}),
			...(defaultServiceTier ? { defaultServiceTier } : {}),
			...(typeof rec?.contextWindow === "number" && Number.isInteger(rec.contextWindow) && rec.contextWindow > 0
				? { contextWindow: rec.contextWindow }
				: {}),
			...(input && input.length > 0 ? { input } : {}),
		});
	}
	return models.length > 0 ? models : fallback.map((entry) => structuredClone(entry));
}

export function normalizeModeList(raw: unknown): AcpModeOption[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const modes: AcpModeOption[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const rec = asRecord(entry);
		const id = typeof rec?.id === "string" ? rec.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		modes.push({
			id,
			name: typeof rec?.name === "string" && rec.name.trim() ? rec.name.trim() : id,
			...(typeof rec?.description === "string" && rec.description.trim()
				? { description: rec.description.trim() }
				: {}),
		});
	}
	return modes.length > 0 ? modes : undefined;
}

export function normalizeConfigOptions(raw: unknown): AcpConfigOption[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: AcpConfigOption[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const rec = asRecord(entry);
		const id = typeof rec?.id === "string" ? rec.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const name = typeof rec?.name === "string" && rec.name.trim() ? rec.name.trim() : id;
		const description =
			typeof rec?.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
		const category = typeof rec?.category === "string" && rec.category.trim() ? rec.category.trim() : undefined;
		if (rec?.type === "boolean" || typeof rec?.currentValue === "boolean") {
			out.push({
				id,
				name,
				...(description ? { description } : {}),
				...(category ? { category } : {}),
				type: "boolean",
				currentValue: Boolean(rec?.currentValue),
			});
		} else if (Array.isArray(rec?.options)) {
			const choices: { value: string; name: string; description?: string }[] = [];
			for (const opt of rec.options) {
				const o = asRecord(opt);
				const value = typeof o?.value === "string" ? o.value.trim() : "";
				if (!value) continue;
				choices.push({
					value,
					name: typeof o?.name === "string" && o.name.trim() ? o.name.trim() : value,
					...(typeof o?.description === "string" && o.description.trim()
						? { description: o.description.trim() }
						: {}),
				});
			}
			if (choices.length > 0) {
				out.push({
					id,
					name,
					...(description ? { description } : {}),
					...(category ? { category } : {}),
					type: "select",
					currentValue:
						typeof rec.currentValue === "string" && rec.currentValue.trim()
							? rec.currentValue.trim()
							: choices[0].value,
					options: choices,
				});
			}
		}
	}
	return out.length > 0 ? out : undefined;
}

export function normalizeAuthMethods(raw: unknown): AcpAuthMethod[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out = parseAcpAuthMethods({ authMethods: raw });
	return out.length > 0 ? out : undefined;
}

export function normalizeCommandList(raw: unknown): ExternalSlashCommand[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const commands: ExternalSlashCommand[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const rec = asRecord(entry);
		const name = typeof rec?.name === "string" ? rec.name.trim().replace(/^\/+/, "") : "";
		if (!name || seen.has(name)) continue;
		seen.add(name);
		const source =
			rec?.source === "acp" || rec?.source === "codex-builtin" || rec?.source === "codex-skill"
				? rec.source
				: undefined;
		commands.push({
			name,
			description: typeof rec?.description === "string" ? rec.description.trim() : "",
			...(typeof rec?.inputHint === "string" && rec.inputHint.trim() ? { inputHint: rec.inputHint.trim() } : {}),
			...(source ? { source } : {}),
			...(typeof rec?.path === "string" && rec.path.trim() ? { path: rec.path.trim() } : {}),
		});
	}
	return commands;
}

export function stripLegacyCodexPlaceholder(models: readonly ExternalModelConfig[]): ExternalModelConfig[] {
	return models.filter((entry) => !isPlaceholderExternalModelId(entry.id));
}

export function normalizeApprovalMode(value: unknown, fallback: ExternalApprovalMode): ExternalApprovalMode {
	return value === "read-only" || value === "auto" || value === "auto-edits" || value === "ask" ? value : fallback;
}

export function normalizeSandbox(value: unknown): CodexAppServerConfig["sandbox"] {
	return value === "read-only" || value === "workspace-write" || value === "danger-full-access"
		? value
		: "workspace-write";
}

export function normalizeStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function normalizeEnv(value: unknown): Record<string, string> | undefined {
	const rec = asRecord(value);
	if (!rec) return undefined;
	const out: Record<string, string> = {};
	for (const [key, val] of Object.entries(rec)) {
		if (key.trim() && typeof val === "string") out[key.trim()] = val;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeCompatibility(value: unknown): ExternalCompatibilityInfo | undefined {
	const rec = asRecord(value);
	if (!rec) return undefined;
	const status = rec.status;
	if (status !== "supported" && status !== "graceful" && status !== "unsupported" && status !== "broken") {
		return undefined;
	}
	return {
		status,
		...(typeof rec.parsedVersion === "string" && rec.parsedVersion.trim()
			? { parsedVersion: rec.parsedVersion.trim() }
			: {}),
		...(typeof rec.recommendedVersion === "string" && rec.recommendedVersion.trim()
			? { recommendedVersion: rec.recommendedVersion.trim() }
			: {}),
		...(typeof rec.advisory === "string" && rec.advisory.trim() ? { advisory: rec.advisory.trim() } : {}),
	};
}

export function normalizeStoredConfig(raw: unknown): ExternalAgentsConfig {
	const defaults = defaultExternalAgentsConfig();
	const rec = asRecord(raw);
	if (!rec) return defaults;
	const rawCodex = asRecord(rec.codex);
	const codexSkills = normalizeCommandList(rawCodex?.skills);
	const codexEnv = normalizeEnv(rawCodex?.env);
	const codexCompatibility = normalizeCompatibility(rawCodex?.compatibility);
	const codex: CodexAppServerConfig = {
		enabled: Boolean(rawCodex?.enabled),
		command: typeof rawCodex?.command === "string" && rawCodex.command.trim() ? rawCodex.command.trim() : "codex",
		args: normalizeStringArray(rawCodex?.args),
		...(typeof rawCodex?.codexHome === "string" && rawCodex.codexHome.trim()
			? { codexHome: rawCodex.codexHome.trim() }
			: {}),
		...(codexEnv ? { env: codexEnv } : {}),
		sandbox: normalizeSandbox(rawCodex?.sandbox),
		defaultApprovalMode: normalizeApprovalMode(rawCodex?.defaultApprovalMode, "ask"),
		models: stripLegacyCodexPlaceholder(normalizeModelList(rawCodex?.models, [])),
		...(codexSkills ? { skills: codexSkills } : {}),
		...(typeof rawCodex?.accountEmail === "string" && rawCodex.accountEmail.trim()
			? { accountEmail: rawCodex.accountEmail.trim() }
			: {}),
		...(typeof rawCodex?.version === "string" && rawCodex.version.trim() ? { version: rawCodex.version.trim() } : {}),
		...(codexCompatibility ? { compatibility: codexCompatibility } : {}),
		...(typeof rawCodex?.lastProbedAt === "string" ? { lastProbedAt: rawCodex.lastProbedAt } : {}),
	};

	const acp: AcpAgentConfig[] = [];
	const seenIds = new Set<string>();
	if (Array.isArray(rec.acp)) {
		for (const item of rec.acp) {
			const agent = asRecord(item);
			const id = typeof agent?.id === "string" ? agent.id.trim() : "";
			const name = typeof agent?.name === "string" ? agent.name.trim() : "";
			const command = typeof agent?.command === "string" ? agent.command.trim() : "";
			if (!id || !ACP_AGENT_ID_PATTERN.test(id) || seenIds.has(id) || !name || !command) continue;
			seenIds.add(id);
			const defaultModels: ExternalModelConfig[] = [
				{ id: EXTERNAL_DEFAULT_MODEL_ID, name, contextWindow: 200_000, thinkingLevels: ["off"] },
			];
			const modes = normalizeModeList(agent?.modes);
			const configOptions = normalizeConfigOptions(agent?.configOptions);
			const commands = normalizeCommandList(agent?.commands);
			const authMethods = normalizeAuthMethods(agent?.authMethods);
			const compatibility = normalizeCompatibility(agent?.compatibility);
			acp.push({
				id,
				name,
				enabled: agent?.enabled !== false,
				command,
				args: normalizeStringArray(agent?.args),
				env: normalizeEnv(agent?.env),
				defaultApprovalMode: normalizeApprovalMode(agent?.defaultApprovalMode, "ask"),
				models: normalizeModelList(agent?.models, defaultModels),
				...(typeof agent?.modelConfigId === "string" ? { modelConfigId: agent.modelConfigId } : {}),
				...(typeof agent?.thoughtConfigId === "string" ? { thoughtConfigId: agent.thoughtConfigId } : {}),
				...(typeof agent?.modeConfigId === "string" ? { modeConfigId: agent.modeConfigId } : {}),
				...(modes ? { modes } : {}),
				...(typeof agent?.defaultModeId === "string" && agent.defaultModeId.trim()
					? { defaultModeId: agent.defaultModeId.trim() }
					: {}),
				...(configOptions ? { configOptions } : {}),
				...(commands ? { commands } : {}),
				...(authMethods ? { authMethods } : {}),
				...(agent?.authRequired === true ? { authRequired: true } : {}),
				...(compatibility ? { compatibility } : {}),
				...(typeof agent?.lastProbedAt === "string" ? { lastProbedAt: agent.lastProbedAt } : {}),
				...(typeof agent?.version === "string" ? { version: agent.version } : {}),
				...(typeof agent?.description === "string" ? { description: agent.description } : {}),
				...(typeof agent?.icon === "string" ? { icon: agent.icon } : {}),
				...(typeof agent?.website === "string" ? { website: agent.website } : {}),
				...(typeof agent?.repository === "string" ? { repository: agent.repository } : {}),
				...(Array.isArray(agent?.authors)
					? { authors: agent.authors.filter((item): item is string => typeof item === "string") }
					: {}),
				...(typeof agent?.license === "string" ? { license: agent.license } : {}),
				...(agent?.installSource === "registry" || agent?.installSource === "custom"
					? { installSource: agent.installSource }
					: {}),
				...(agent?.installMethod === "binary" ||
				agent?.installMethod === "npx" ||
				agent?.installMethod === "uvx" ||
				agent?.installMethod === "custom"
					? { installMethod: agent.installMethod }
					: {}),
				...(typeof agent?.installDir === "string" ? { installDir: agent.installDir } : {}),
			});
		}
	}
	return { version: 1, codex, acp };
}

export async function writeAtomicJson(path: string, data: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		await chmod(temporary, 0o600);
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}
