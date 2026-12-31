import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type {
	CodexAppServerConfig,
	CodexRemoteThreadSummary,
	ExternalModelConfig,
	ExternalSlashCommand,
} from "../../shared/external-agents.ts";
import { asRecord } from "../../shared/object-utils.ts";
import {
	type CodexRateLimitSnapshotInput,
	type NormalizedCodexUsageLimits,
	normalizeCodexUsageLimits,
} from "./codex-usage-limits.ts";
import { normalizeServiceTiers, VALID_THINKING_LEVELS } from "./config-normalizer.ts";
import type { JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";

export function buildCodexProcessEnv(
	config: Pick<CodexAppServerConfig, "codexHome" | "env">,
): Record<string, string> | undefined {
	const out: Record<string, string> = {};
	if (config.env) {
		for (const [k, v] of Object.entries(config.env)) {
			if (k.trim()) out[k.trim()] = v;
		}
	}
	if (config.codexHome?.trim()) {
		out.CODEX_HOME = config.codexHome.trim();
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function mapCodexEffortToThinkingLevel(effort: unknown): ThinkingLevel | undefined {
	if (typeof effort !== "string") return undefined;
	if (effort === "none") return "off";
	return VALID_THINKING_LEVELS.includes(effort as ThinkingLevel) ? (effort as ThinkingLevel) : undefined;
}

export function mapThinkingLevelToCodexEffort(level: ThinkingLevel | undefined): string | undefined {
	if (!level) return undefined;
	if (level === "off") return "none";
	return level;
}

export function resolveDefaultCodexHome(explicit?: string): string | undefined {
	if (explicit !== undefined) return explicit || undefined;
	if (process.env.VITEST) return undefined;
	return process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
}

export async function readCodexLocalModelsCache(codexHome?: string): Promise<{
	models: ExternalModelConfig[];
	contextWindowById: Map<string, number>;
}> {
	const contextWindowById = new Map<string, number>();
	if (!codexHome) return { models: [], contextWindowById };
	try {
		const raw = JSON.parse(await readFile(join(codexHome, "models_cache.json"), "utf8"));
		const rec = asRecord(raw);
		const rawModels = Array.isArray(rec?.models) ? rec.models : [];
		const ranked: Array<{ priority: number; model: ExternalModelConfig }> = [];
		const seen = new Set<string>();
		for (const item of rawModels) {
			const m = asRecord(item);
			const id =
				typeof m?.slug === "string" && m.slug.trim() ? m.slug.trim() : typeof m?.id === "string" ? m.id.trim() : "";
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const ctx =
				typeof m?.context_window === "number" && Number.isInteger(m.context_window) && m.context_window > 0
					? m.context_window
					: undefined;
			if (ctx) contextWindowById.set(id, ctx);
			if (m?.visibility === "hide" || m?.visibility === "hidden") continue;
			const rawLevels = Array.isArray(m?.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
			const efforts: ThinkingLevel[] = [];
			for (const entry of rawLevels) {
				const mapped = mapCodexEffortToThinkingLevel(asRecord(entry)?.effort);
				if (mapped && !efforts.includes(mapped)) efforts.push(mapped);
			}
			const defaultThinkingLevel = mapCodexEffortToThinkingLevel(m?.default_reasoning_level);
			if (defaultThinkingLevel && !efforts.includes(defaultThinkingLevel)) {
				efforts.unshift(defaultThinkingLevel);
			}
			const input = Array.isArray(m?.input_modalities)
				? m.input_modalities.filter((v): v is "text" | "image" => v === "text" || v === "image")
				: (["text", "image"] as const);
			ranked.push({
				priority:
					typeof m?.priority === "number" && Number.isFinite(m.priority) ? m.priority : Number.MAX_SAFE_INTEGER,
				model: {
					id,
					name: typeof m?.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : id,
					...(typeof m?.description === "string" && m.description.trim()
						? { description: m.description.trim() }
						: {}),
					...(efforts.length > 0 ? { thinkingLevels: efforts } : {}),
					...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
					contextWindow: ctx ?? 200_000,
					input: input.length > 0 ? [...input] : ["text"],
				},
			});
		}
		ranked.sort((a, b) => a.priority - b.priority);
		const models = ranked.map((entry, index) => (index === 0 ? { ...entry.model, isDefault: true } : entry.model));
		return { models, contextWindowById };
	} catch {
		return { models: [], contextWindowById };
	}
}

export function mapCodexServerModel(
	raw: unknown,
	contextWindowById?: ReadonlyMap<string, number>,
): ExternalModelConfig | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const id =
		typeof rec.model === "string" && rec.model.trim()
			? rec.model.trim()
			: typeof rec.id === "string" && rec.id.trim()
				? rec.id.trim()
				: "";
	if (!id) return undefined;
	const name = typeof rec.displayName === "string" && rec.displayName.trim() ? rec.displayName.trim() : id;
	const description =
		typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
	const rawEfforts = Array.isArray(rec.supportedReasoningEfforts) ? rec.supportedReasoningEfforts : [];
	const efforts: ThinkingLevel[] = [];
	for (const entry of rawEfforts) {
		const option = asRecord(entry);
		const mapped = mapCodexEffortToThinkingLevel(option?.reasoningEffort);
		if (mapped && !efforts.includes(mapped)) efforts.push(mapped);
	}
	const defaultThinkingLevel = mapCodexEffortToThinkingLevel(rec.defaultReasoningEffort);
	if (defaultThinkingLevel && !efforts.includes(defaultThinkingLevel)) {
		efforts.unshift(defaultThinkingLevel);
	}
	const input: ("text" | "image")[] = Array.isArray(rec.inputModalities)
		? rec.inputModalities.filter((item): item is "text" | "image" => item === "text" || item === "image")
		: ["text", "image"];
	const rawWindow =
		typeof rec.contextWindow === "number" && Number.isInteger(rec.contextWindow) && rec.contextWindow > 0
			? rec.contextWindow
			: (contextWindowById?.get(id) ?? 200_000);
	const serviceTiers = normalizeServiceTiers(rec.serviceTiers) ?? normalizeServiceTiers(rec.additionalSpeedTiers);
	const defaultServiceTier =
		typeof rec.defaultServiceTier === "string" && rec.defaultServiceTier.trim()
			? rec.defaultServiceTier.trim()
			: undefined;
	return {
		id,
		name,
		...(description ? { description } : {}),
		...(rec.isDefault === true ? { isDefault: true } : {}),
		...(efforts.length > 0 ? { thinkingLevels: efforts } : {}),
		...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
		...(serviceTiers && serviceTiers.length > 0 ? { serviceTiers } : {}),
		...(defaultServiceTier ? { defaultServiceTier } : {}),
		contextWindow: rawWindow,
		input: input.length > 0 ? input : ["text"],
	};
}

export async function listCodexSkillsFromTransport(
	transport: JsonRpcStdioTransport,
	cwd: string,
	timeoutMs = 6_000,
): Promise<ExternalSlashCommand[]> {
	try {
		const resp = asRecord(await transport.request("skills/list", { cwds: [cwd] }, { timeoutMs }));
		const entries = Array.isArray(resp?.data) ? resp.data : [];
		const out: ExternalSlashCommand[] = [];
		const seen = new Set<string>();
		for (const entry of entries) {
			const rec = asRecord(entry);
			const skills = Array.isArray(rec?.skills) ? rec.skills : [];
			for (const rawSkill of skills) {
				const skill = asRecord(rawSkill);
				if (!skill || skill.enabled === false) continue;
				const name = typeof skill.name === "string" ? skill.name.trim().replace(/^\/+/, "") : "";
				const path = typeof skill.path === "string" ? skill.path.trim() : "";
				if (!name || seen.has(name)) continue;
				seen.add(name);
				const iface = asRecord(skill.interface);
				const description =
					typeof iface?.shortDescription === "string" && iface.shortDescription.trim()
						? iface.shortDescription.trim()
						: typeof skill.shortDescription === "string" && skill.shortDescription.trim()
							? skill.shortDescription.trim()
							: typeof skill.description === "string"
								? skill.description.trim()
								: "";
				out.push({
					name,
					description,
					source: "codex-skill",
					...(path ? { path } : {}),
				});
			}
		}
		return out;
	} catch {
		return [];
	}
}

export async function readCodexAccountEmailFromTransport(
	transport: JsonRpcStdioTransport,
	timeoutMs = 4_000,
): Promise<string | undefined> {
	try {
		const resp = asRecord(await transport.request("account/read", {}, { timeoutMs }));
		const account = asRecord(resp?.account);
		if (typeof account?.email === "string" && account.email.trim()) return account.email.trim();
		if (typeof account?.type === "string" && account.type.trim()) return account.type.trim();
		return undefined;
	} catch {
		return undefined;
	}
}

export async function listCodexModelsFromTransport(
	transport: JsonRpcStdioTransport,
	contextWindowById?: ReadonlyMap<string, number>,
): Promise<ExternalModelConfig[]> {
	const discovered: ExternalModelConfig[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 5; page++) {
		const resp = asRecord(await transport.request("model/list", cursor ? { cursor } : {}));
		const items = Array.isArray(resp?.data) ? resp.data : [];
		for (const item of items) {
			const rec = asRecord(item);
			if (rec?.hidden === true) continue;
			const mapped = mapCodexServerModel(rec, contextWindowById);
			if (mapped && !discovered.some((existing) => existing.id === mapped.id)) {
				discovered.push(mapped);
			}
		}
		cursor = typeof resp?.nextCursor === "string" && resp.nextCursor ? resp.nextCursor : undefined;
		if (!cursor) break;
	}
	return discovered;
}

export async function readCodexRateLimitsFromTransport(
	transport: JsonRpcStdioTransport,
	timeoutMs = 4_000,
): Promise<NormalizedCodexUsageLimits | undefined> {
	try {
		const resp = asRecord(await transport.request("account/rateLimits/read", {}, { timeoutMs }));
		const payload = (asRecord(resp?.rateLimits) ?? resp) as CodexRateLimitSnapshotInput | undefined;
		return payload ? normalizeCodexUsageLimits(payload) : undefined;
	} catch {
		return undefined;
	}
}

export async function listCodexThreadsFromTransport(
	transport: JsonRpcStdioTransport,
	options?: { cwd?: string; limit?: number; timeoutMs?: number },
): Promise<{ supported: boolean; threads: CodexRemoteThreadSummary[] }> {
	const timeoutMs = options?.timeoutMs ?? 8_000;
	try {
		const params: Record<string, unknown> = { limit: options?.limit ?? 40 };
		if (options?.cwd) params.cwd = options.cwd;
		const resp = asRecord(await transport.request("thread/list", params, { timeoutMs }));
		const rawList = Array.isArray(resp?.data) ? resp.data : Array.isArray(resp?.threads) ? resp.threads : [];
		const threads: CodexRemoteThreadSummary[] = [];
		const seen = new Set<string>();
		for (const item of rawList) {
			const rec = asRecord(item);
			const threadId = typeof rec?.id === "string" && rec.id.trim() ? rec.id.trim() : "";
			if (!threadId || seen.has(threadId)) continue;
			seen.add(threadId);
			const title =
				(typeof rec?.title === "string" && rec.title.trim()) ||
				(typeof rec?.preview === "string" && rec.preview.trim()) ||
				(typeof rec?.name === "string" && rec.name.trim()) ||
				undefined;
			const updatedAtRaw = rec?.updatedAt ?? rec?.updated_at ?? rec?.createdAt ?? rec?.created_at;
			let updatedAt: string | undefined;
			if (typeof updatedAtRaw === "string" && updatedAtRaw.trim()) {
				updatedAt = updatedAtRaw.trim();
			} else if (typeof updatedAtRaw === "number" && Number.isFinite(updatedAtRaw) && updatedAtRaw > 0) {
				const ms = updatedAtRaw > 1e12 ? updatedAtRaw : updatedAtRaw * 1000;
				updatedAt = new Date(ms).toISOString();
			}
			threads.push({
				threadId,
				...(typeof rec?.cwd === "string" && rec.cwd.trim() ? { cwd: rec.cwd.trim() } : {}),
				...(title ? { title: title.slice(0, 200) } : {}),
				...(updatedAt ? { updatedAt } : {}),
				...(typeof rec?.model === "string" && rec.model.trim() ? { model: rec.model.trim() } : {}),
			});
		}
		return { supported: true, threads };
	} catch {
		return { supported: false, threads: [] };
	}
}
