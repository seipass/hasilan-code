import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export interface LspServerConfig {
	id: string;
	label: string;
	command: string;
	args: string[];
	extensions: string[];
	rootMarkers: string[];
	env?: Record<string, string>;
	initializationOptions?: Record<string, unknown>;
	enabled?: boolean;
	source: "project" | "global" | "builtin";
}

interface RawLspServerOverride {
	label?: unknown;
	command?: unknown;
	args?: unknown;
	extensions?: unknown;
	rootMarkers?: unknown;
	env?: unknown;
	initializationOptions?: unknown;
	enabled?: unknown;
}

interface BuiltinCandidate {
	command: string;
	args: string[];
	label?: string;
}

interface BuiltinServerDefinition {
	id: string;
	label: string;
	extensions: string[];
	rootMarkers: string[];
	candidates: BuiltinCandidate[];
}

const BUILTIN_SERVERS: readonly BuiltinServerDefinition[] = [
	{
		id: "typescript",
		label: "TypeScript / JavaScript",
		extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
		rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
		candidates: [
			{ command: "tsgo", args: ["--lsp", "--stdio"], label: "TypeScript (tsgo)" },
			{ command: "typescript-language-server", args: ["--stdio"], label: "TypeScript Language Server" },
		],
	},
	{
		id: "python",
		label: "Python",
		extensions: [".py", ".pyi"],
		rootMarkers: ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"],
		candidates: [
			{ command: "basedpyright-langserver", args: ["--stdio"], label: "BasedPyright" },
			{ command: "pyright-langserver", args: ["--stdio"], label: "Pyright" },
			{ command: "ruff", args: ["server"], label: "Ruff" },
		],
	},
	{
		id: "rust",
		label: "Rust",
		extensions: [".rs"],
		rootMarkers: ["Cargo.toml"],
		candidates: [{ command: "rust-analyzer", args: [], label: "rust-analyzer" }],
	},
	{
		id: "go",
		label: "Go",
		extensions: [".go"],
		rootMarkers: ["go.mod"],
		candidates: [{ command: "gopls", args: [], label: "gopls" }],
	},
	{
		id: "clangd",
		label: "C / C++",
		extensions: [".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx"],
		rootMarkers: ["compile_commands.json", "CMakeLists.txt"],
		candidates: [{ command: "clangd", args: [], label: "clangd" }],
	},
];

function isExecutableFile(candidate: string): boolean {
	try {
		if (!statSync(candidate).isFile()) return false;
		if (process.platform === "win32") return true;
		accessSync(candidate, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function candidateNames(command: string): string[] {
	if (process.platform !== "win32") return [command];
	if (path.extname(command)) return [command];
	return [`${command}.cmd`, `${command}.exe`, `${command}.bat`, command];
}

export function resolveExecutable(command: string, rootDir: string): string | undefined {
	const trimmed = command.trim();
	if (!trimmed) return undefined;

	if (path.isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
		const absolute = path.isAbsolute(trimmed) ? trimmed : path.resolve(rootDir, trimmed);
		return isExecutableFile(absolute) ? absolute : undefined;
	}

	const names = candidateNames(trimmed);
	const localBinDir = path.join(rootDir, "node_modules", ".bin");
	for (const name of names) {
		const localPath = path.join(localBinDir, name);
		if (isExecutableFile(localPath)) return localPath;
	}

	const envPath = process.env.PATH ?? "";
	for (const dir of envPath.split(path.delimiter)) {
		if (!dir) continue;
		for (const name of names) {
			const full = path.join(dir, name);
			if (isExecutableFile(full)) return full;
		}
	}
	return undefined;
}

function normalizeExtensionList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim().toLowerCase();
		if (!trimmed) continue;
		out.push(trimmed.startsWith(".") ? trimmed : `.${trimmed}`);
	}
	return [...new Set(out)];
}

function normalizeStringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((s) => s.trim());
}

function normalizeStringRecord(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(value)) {
		if (typeof v === "string") out[k] = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function loadOverrideFile(
	filePath: string,
	source: "project" | "global",
): Map<string, Partial<LspServerConfig> & { id: string }> {
	const result = new Map<string, Partial<LspServerConfig> & { id: string }>();
	if (!existsSync(filePath)) return result;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
	} catch {
		return result;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
	const root = parsed as Record<string, unknown>;
	const rawServers =
		root.servers && typeof root.servers === "object" && !Array.isArray(root.servers)
			? (root.servers as Record<string, unknown>)
			: root;

	for (const [id, rawEntry] of Object.entries(rawServers)) {
		if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
		const entry = rawEntry as RawLspServerOverride;
		const config: Partial<LspServerConfig> & { id: string; source: "project" | "global" } = { id, source };
		if (typeof entry.label === "string" && entry.label.trim()) config.label = entry.label.trim();
		if (typeof entry.command === "string" && entry.command.trim()) config.command = entry.command.trim();
		if (Array.isArray(entry.args)) {
			config.args = entry.args.filter((item): item is string => typeof item === "string");
		}
		if (entry.extensions !== undefined) config.extensions = normalizeExtensionList(entry.extensions);
		if (entry.rootMarkers !== undefined) config.rootMarkers = normalizeStringList(entry.rootMarkers);
		const env = normalizeStringRecord(entry.env);
		if (env) config.env = env;
		if (
			entry.initializationOptions &&
			typeof entry.initializationOptions === "object" &&
			!Array.isArray(entry.initializationOptions)
		) {
			config.initializationOptions = entry.initializationOptions as Record<string, unknown>;
		}
		if (typeof entry.enabled === "boolean") config.enabled = entry.enabled;
		result.set(id, config);
	}
	return result;
}

function hasRootMarker(rootDir: string, markers: readonly string[]): boolean {
	if (markers.length === 0) return true;
	return markers.some((marker) => existsSync(path.join(rootDir, marker)));
}

/**
 * Resolves available LSP servers for a workspace root by layering:
 * 1. `<cwd>/.hasilan-code/lsp.json` (highest priority)
 * 2. `<agentDir>/lsp.json`
 * 3. Built-in auto-detection based on root markers and PATH / node_modules/.bin
 */
export function detectLspServers(rootDir: string, agentDir?: string): LspServerConfig[] {
	const globalOverrides = agentDir ? loadOverrideFile(path.join(agentDir, "lsp.json"), "global") : new Map();
	const projectOverrides = loadOverrideFile(path.join(rootDir, ".hasilan-code", "lsp.json"), "project");

	const ids = new Set<string>([
		...BUILTIN_SERVERS.map((s) => s.id),
		...globalOverrides.keys(),
		...projectOverrides.keys(),
	]);

	const configs: LspServerConfig[] = [];
	for (const id of ids) {
		const builtin = BUILTIN_SERVERS.find((s) => s.id === id);
		const globalOverride = globalOverrides.get(id);
		const projectOverride = projectOverrides.get(id);
		const enabled = projectOverride?.enabled ?? globalOverride?.enabled ?? true;
		if (!enabled) continue;

		const source: LspServerConfig["source"] = projectOverride ? "project" : globalOverride ? "global" : "builtin";
		const overrideCommand = projectOverride?.command ?? globalOverride?.command;
		const overrideArgs = projectOverride?.args ?? globalOverride?.args;
		const extensions =
			projectOverride?.extensions ?? globalOverride?.extensions ?? (builtin ? [...builtin.extensions] : []);
		const rootMarkers =
			projectOverride?.rootMarkers ?? globalOverride?.rootMarkers ?? (builtin ? [...builtin.rootMarkers] : []);
		const env =
			globalOverride?.env || projectOverride?.env ? { ...globalOverride?.env, ...projectOverride?.env } : undefined;
		const initializationOptions = projectOverride?.initializationOptions ?? globalOverride?.initializationOptions;

		if (extensions.length === 0) continue;

		if (overrideCommand) {
			const resolved = resolveExecutable(overrideCommand, rootDir);
			if (!resolved) continue;
			configs.push({
				id,
				label: projectOverride?.label ?? globalOverride?.label ?? builtin?.label ?? id,
				command: resolved,
				args: overrideArgs ?? [],
				extensions,
				rootMarkers,
				...(env ? { env } : {}),
				...(initializationOptions ? { initializationOptions } : {}),
				enabled: true,
				source,
			});
			continue;
		}

		if (!builtin) continue;
		if (!hasRootMarker(rootDir, rootMarkers)) continue;

		for (const candidate of builtin.candidates) {
			const resolved = resolveExecutable(candidate.command, rootDir);
			if (!resolved) continue;
			configs.push({
				id,
				label: projectOverride?.label ?? globalOverride?.label ?? candidate.label ?? builtin.label,
				command: resolved,
				args: overrideArgs ?? [...candidate.args],
				extensions,
				rootMarkers,
				...(env ? { env } : {}),
				...(initializationOptions ? { initializationOptions } : {}),
				enabled: true,
				source,
			});
			break;
		}
	}

	return configs;
}

export function findServerForPath(rootDir: string, filePath: string, agentDir?: string): LspServerConfig | undefined {
	const ext = path.extname(filePath).toLowerCase();
	if (!ext) return undefined;
	const servers = detectLspServers(rootDir, agentDir);
	// Prefer project overrides over global over builtin when extensions overlap.
	const priority = (source: LspServerConfig["source"]) => (source === "project" ? 0 : source === "global" ? 1 : 2);
	return servers
		.filter((server) => server.extensions.includes(ext))
		.sort((a, b) => priority(a.source) - priority(b.source))[0];
}
