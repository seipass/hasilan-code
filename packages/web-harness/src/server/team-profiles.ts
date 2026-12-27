import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

export interface AgentProfile {
	name: string;
	description: string;
	systemPrompt: string;
	model?: { provider: string; id: string };
	tools?: string[];
}

const MAX_PROFILE_BYTES = 64 * 1024;
const MAX_PROFILE_FILES = 128;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function invalid(path: string, reason: string): never {
	throw new Error(`Invalid agent profile ${path}: ${reason}`);
}

function object(value: unknown, path: string, label: string, fields: readonly string[]): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(path, `${label} must be an object`);
	const record = value as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!fields.includes(key)) invalid(path, `unknown ${label} field ${key}`);
	}
	return record;
}

function nonempty(value: unknown, path: string, label: string): string {
	if (typeof value !== "string" || !value.trim()) invalid(path, `${label} must be a nonempty string`);
	return value;
}

function parseJsonProfile(source: string, stem: string, path: string): AgentProfile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(source);
	} catch {
		invalid(path, "malformed JSON");
	}
	const value = object(parsed, path, "profile", ["name", "description", "systemPrompt", "model", "tools"]);
	const name = nonempty(value.name, path, "name");
	if (name !== stem) invalid(path, `name must match filename (${stem})`);
	const profile: AgentProfile = {
		name,
		description: nonempty(value.description, path, "description"),
		systemPrompt: nonempty(value.systemPrompt, path, "systemPrompt"),
	};
	if (value.model !== undefined) {
		const model = object(value.model, path, "model", ["provider", "id"]);
		profile.model = {
			provider: nonempty(model.provider, path, "model.provider"),
			id: nonempty(model.id, path, "model.id"),
		};
	}
	if (value.tools !== undefined) {
		if (!Array.isArray(value.tools)) invalid(path, "tools must be an array");
		profile.tools = [...new Set(value.tools.map((tool: unknown) => nonempty(tool, path, "tools entry")))];
	}
	return profile;
}

type FrontmatterValue = string | string[] | Record<string, string>;

function unquoteYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		return trimmed.slice(1, -1).replace(/\\(["\\])/g, "$1");
	}
	if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
		return trimmed.slice(1, -1).replace(/''/g, "'");
	}
	return trimmed;
}

function parseMarkdownFrontmatter(
	source: string,
	path: string,
): { fields: Record<string, FrontmatterValue>; body: string } {
	const withoutBom = source.startsWith("\uFEFF") ? source.slice(1) : source;
	const normalized = withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	if (!normalized.startsWith("---\n")) invalid(path, "missing YAML frontmatter");
	const endIndex = normalized.indexOf("\n---", 3);
	if (endIndex === -1) invalid(path, "unterminated YAML frontmatter");
	const afterClosing = endIndex + 4;
	if (afterClosing < normalized.length && normalized[afterClosing] !== "\n") {
		invalid(path, "malformed YAML frontmatter delimiter");
	}

	const header = normalized.slice(4, endIndex);
	const body = normalized.slice(afterClosing).trim();
	const fields: Record<string, FrontmatterValue> = {};
	let activeKey: string | undefined;

	for (const line of header.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		const isIndented = line.startsWith(" ") || line.startsWith("\t");
		if (activeKey !== undefined && trimmed.startsWith("- ")) {
			const item = unquoteYamlScalar(trimmed.slice(2));
			const existing = fields[activeKey];
			if (existing === undefined) {
				fields[activeKey] = [item];
			} else if (Array.isArray(existing)) {
				existing.push(item);
			} else {
				invalid(path, `invalid YAML list under ${activeKey}`);
			}
			continue;
		}

		if (activeKey !== undefined && isIndented) {
			const subColon = trimmed.indexOf(":");
			if (subColon <= 0) invalid(path, `invalid YAML entry under ${activeKey}`);
			const subKey = trimmed.slice(0, subColon).trim();
			const subVal = unquoteYamlScalar(trimmed.slice(subColon + 1));
			const existing = fields[activeKey];
			if (existing === undefined) {
				fields[activeKey] = { [subKey]: subVal };
			} else if (!Array.isArray(existing) && typeof existing === "object") {
				existing[subKey] = subVal;
			} else {
				invalid(path, `invalid YAML mapping under ${activeKey}`);
			}
			continue;
		}

		const colonIndex = line.indexOf(":");
		if (colonIndex <= 0) invalid(path, "malformed YAML frontmatter line");
		const key = line.slice(0, colonIndex).trim();
		const rawValue = line.slice(colonIndex + 1).trim();
		if (!key) invalid(path, "empty YAML frontmatter key");

		if (rawValue === "") {
			activeKey = key;
			continue;
		}

		activeKey = undefined;
		if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
			const inner = rawValue.slice(1, -1).trim();
			fields[key] = inner ? inner.split(",").map((part) => unquoteYamlScalar(part)) : [];
		} else {
			fields[key] = unquoteYamlScalar(rawValue);
		}
	}

	return { fields, body };
}

function parseMarkdownProfile(source: string, stem: string, path: string): AgentProfile {
	const { fields, body } = parseMarkdownFrontmatter(source, path);
	const rawName = fields.name;
	const name = rawName === undefined ? stem : nonempty(rawName, path, "name");
	const description = nonempty(fields.description, path, "description");
	const systemPrompt = nonempty(body, path, "systemPrompt");

	const profile: AgentProfile = { name, description, systemPrompt };

	const rawModel = fields.model;
	if (rawModel !== undefined) {
		if (typeof rawModel === "string") {
			const trimmed = rawModel.trim();
			const slashIndex = trimmed.indexOf("/");
			if (slashIndex !== -1) {
				const provider = trimmed.slice(0, slashIndex).trim();
				const id = trimmed.slice(slashIndex + 1).trim();
				if (!provider || !id) invalid(path, "model must be provider/id");
				profile.model = { provider, id };
			}
		} else if (!Array.isArray(rawModel) && typeof rawModel === "object") {
			const model = object(rawModel, path, "model", ["provider", "id"]);
			profile.model = {
				provider: nonempty(model.provider, path, "model.provider"),
				id: nonempty(model.id, path, "model.id"),
			};
		} else {
			invalid(path, "model must be a string or object");
		}
	}

	const rawTools = fields.tools;
	if (rawTools !== undefined) {
		if (typeof rawTools === "string") {
			const parsedTools = rawTools
				.split(",")
				.map((tool) => tool.trim())
				.filter((tool) => tool.length > 0);
			if (parsedTools.length > 0) {
				profile.tools = [...new Set(parsedTools)];
			}
		} else if (Array.isArray(rawTools)) {
			profile.tools = [...new Set(rawTools.map((tool) => nonempty(tool, path, "tools entry")))];
		} else {
			invalid(path, "tools must be a comma-separated string or array");
		}
	}

	return profile;
}

async function directoryExists(path: string): Promise<boolean> {
	try {
		const info = await lstat(path);
		if (info.isSymbolicLink()) throw new Error(`Agent profile directory must not be a symlink: ${path}`);
		if (!info.isDirectory()) throw new Error(`Agent profile directory is not a directory: ${path}`);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function readProfile(path: string): Promise<string> {
	// lstat rejects links even on platforms that do not support O_NOFOLLOW.
	const entry = await lstat(path);
	if (!entry.isFile() || entry.isSymbolicLink()) invalid(path, "must be a regular file, not a symlink");
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino)
			invalid(path, "file changed while loading");
		if (info.size > MAX_PROFILE_BYTES) invalid(path, `exceeds ${MAX_PROFILE_BYTES} bytes`);
		const bytes = Buffer.alloc(info.size + 1);
		let length = 0;
		while (length < bytes.length) {
			const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
			if (!bytesRead) break;
			length += bytesRead;
		}
		if (length > info.size) invalid(path, "file changed while loading");
		try {
			return utf8Decoder.decode(bytes.subarray(0, length));
		} catch {
			invalid(path, "must be UTF-8 text");
		}
	} finally {
		await handle.close();
	}
}

interface ProfileLocation {
	parts: string[];
	extension: ".json" | ".md";
}

/**
 * Load agent profiles with precedence:
 * 1. <cwd>/.hasilan-code/agents/*.json
 * 2. <cwd>/.claude/agents/*.md
 * 3. <cwd>/.omp/agents/*.md
 * 4. <agentDir>/agents/*.json
 * 5. <agentDir>/agents/*.md
 *
 * Every discovered definition is validated even when shadowed by a higher-precedence profile.
 */
export async function loadTeamProfiles(workspaceRoot: string, agentDir: string): Promise<AgentProfile[]> {
	const profiles = new Map<string, AgentProfile>();
	const project = resolve(workspaceRoot);
	const global = resolve(agentDir);
	const projectConfig = join(project, ".hasilan-code");
	const projectClaude = join(project, ".claude");
	const projectOmp = join(project, ".omp");
	const globalAgents = join(global, "agents");
	const locations: ProfileLocation[] = [
		{ parts: [project, projectConfig, join(projectConfig, "agents")], extension: ".json" },
		{ parts: [project, projectClaude, join(projectClaude, "agents")], extension: ".md" },
		{ parts: [project, projectOmp, join(projectOmp, "agents")], extension: ".md" },
		{ parts: [global, globalAgents], extension: ".json" },
		{ parts: [global, globalAgents], extension: ".md" },
	];
	let count = 0;
	for (const { parts, extension } of locations) {
		let present = true;
		for (const part of parts) {
			if (!(await directoryExists(part))) {
				present = false;
				break;
			}
		}
		if (!present) continue;
		const directory = parts[parts.length - 1];
		const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		);
		for (const entry of entries) {
			if (!entry.name.endsWith(extension)) continue;
			const path = join(directory, entry.name);
			if (++count > MAX_PROFILE_FILES) invalid(path, `more than ${MAX_PROFILE_FILES} profile files`);
			if (!entry.isFile() || entry.isSymbolicLink()) invalid(path, "must be a regular file, not a symlink");
			const source = await readProfile(path);
			const stem = entry.name.slice(0, -extension.length);
			const profile =
				extension === ".json" ? parseJsonProfile(source, stem, path) : parseMarkdownProfile(source, stem, path);
			if (!profiles.has(profile.name)) profiles.set(profile.name, profile);
		}
	}
	return [...profiles.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
