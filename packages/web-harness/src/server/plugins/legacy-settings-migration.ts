import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeMinimalTools } from "../../shared/harness-mode.ts";
import {
	JEV_COMPUTER_ID,
	NATIVE_PI_RUNTIME_ID,
	TEAM_TOOLS_ID,
	TEXT_TRANSFORM_ID,
	WEB_SEARCH_ID,
	WORKSPACE_ROUTER_ID,
} from "../../shared/plugin-profile.ts";

async function readLegacyJson(path: string): Promise<Record<string, unknown> | undefined> {
	try {
		const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		return parsed as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

async function writeIfMissing(dir: string, filename: string, value: Record<string, unknown>): Promise<boolean> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") await chmod(dir, 0o700).catch(() => undefined);
	const target = join(dir, filename);
	try {
		await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		if (process.platform !== "win32") await chmod(target, 0o600).catch(() => undefined);
		return true;
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") return false;
		throw error;
	}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

/**
 * Non-destructively copies legacy web-harness/settings.json and credentials.json
 * into per-plugin config and secret files when the target files do not yet exist.
 * The legacy files remain untouched as backups.
 */
export async function migrateLegacySettings(agentDir: string): Promise<{ configs: string[]; secrets: string[] }> {
	const legacyDir = join(agentDir, "web-harness");
	const configDir = join(agentDir, "plugin-configs");
	const secretDir = join(agentDir, "plugin-secrets");
	const [legacySettings, legacyCredentials] = await Promise.all([
		readLegacyJson(join(legacyDir, "settings.json")),
		readLegacyJson(join(legacyDir, "credentials.json")),
	]);

	const configs: string[] = [];
	const secrets: string[] = [];

	if (legacySettings) {
		const search = asRecord(legacySettings.search);
		if (search && typeof search.defaultProvider === "string") {
			const next: Record<string, unknown> = { defaultProvider: search.defaultProvider };
			if (typeof search.rustxngUrl === "string" && search.rustxngUrl.trim()) {
				next.rustxngUrl = search.rustxngUrl;
			}
			if (await writeIfMissing(configDir, `${WEB_SEARCH_ID}.json`, next)) configs.push(WEB_SEARCH_ID);
		}

		const translation = asRecord(legacySettings.translation);
		if (translation && typeof translation.language === "string" && translation.language.trim()) {
			const next: Record<string, unknown> = { language: translation.language.trim() };
			if (asRecord(translation.model)) next.model = translation.model;
			if (await writeIfMissing(configDir, `${TEXT_TRANSFORM_ID}.json`, next)) configs.push(TEXT_TRANSFORM_ID);
		}

		const jev = asRecord(legacySettings.jev);
		if (jev && asRecord(jev.model)) {
			if (await writeIfMissing(configDir, `${WORKSPACE_ROUTER_ID}.json`, { model: jev.model })) {
				configs.push(WORKSPACE_ROUTER_ID);
			}
		}

		const jevComputer = asRecord(legacySettings.jevComputer);
		if (jevComputer && asRecord(jevComputer.textModel)) {
			if (await writeIfMissing(configDir, `${JEV_COMPUTER_ID}.json`, { textModel: jevComputer.textModel })) {
				configs.push(JEV_COMPUTER_ID);
			}
		}

		const teams = asRecord(legacySettings.teams);
		const agentModels = asRecord(legacySettings.agentModels);
		if (teams || agentModels) {
			const next: Record<string, unknown> = {};
			if (typeof teams?.maxConcurrentAgents === "number") next.maxConcurrentAgents = teams.maxConcurrentAgents;
			if (typeof teams?.maxDepth === "number") next.maxDepth = teams.maxDepth;
			if (agentModels) next.agentModels = agentModels;
			if (Object.keys(next).length > 0 && (await writeIfMissing(configDir, `${TEAM_TOOLS_ID}.json`, next))) {
				configs.push(TEAM_TOOLS_ID);
			}
		}

		const minimalMode = asRecord(legacySettings.minimalMode);
		if (minimalMode && Array.isArray(minimalMode.tools)) {
			const tools = normalizeMinimalTools(
				minimalMode.tools.filter((item): item is string => typeof item === "string"),
			);
			if (await writeIfMissing(configDir, `${NATIVE_PI_RUNTIME_ID}.json`, { tools })) {
				configs.push(NATIVE_PI_RUNTIME_ID);
			}
		}
	}

	if (legacyCredentials) {
		const searchCreds = asRecord(legacyCredentials.search);
		if (searchCreds) {
			const next: Record<string, string> = {};
			for (const provider of ["brave", "tavily", "exa", "firecrawl"] as const) {
				const value = searchCreds[provider];
				if (typeof value === "string" && value.trim()) next[provider] = value;
			}
			if (Object.keys(next).length > 0 && (await writeIfMissing(secretDir, `${WEB_SEARCH_ID}.json`, next))) {
				secrets.push(WEB_SEARCH_ID);
			}
		}
	}

	return { configs, secrets };
}
