import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	MCP_CLIENT_IDS,
	MCP_SERVER_NAME,
	type McpClientId,
	type McpClientStatus,
	type McpRemoteHttpSnippet,
	type McpStdioLaunchCommand,
} from "../../shared/mcp-server.ts";

export interface ClientInstallerEnv {
	readonly platform?: NodeJS.Platform;
	readonly homeDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly packageRoot?: string;
	readonly stdioOverride?: McpStdioLaunchCommand;
	readonly hasBinary?: (name: string) => boolean;
}

interface ClientSpec {
	readonly id: McpClientId;
	readonly label: string;
	readonly description: string;
	readonly format: "json" | "toml";
	readonly rootKey: "mcpServers" | "servers";
	readonly includeStdioType?: boolean;
	readonly binaryName?: string;
	readonly resolveConfigPath: (platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv) => string;
	readonly resolveDetectPaths: (platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv) => string[];
}

function defaultHasBinary(name: string, platform: NodeJS.Platform): boolean {
	try {
		const cmd = platform === "win32" ? "where" : "which";
		const res = spawnSync(cmd, [name], { stdio: "ignore", timeout: 1000, windowsHide: true });
		return res.status === 0;
	} catch {
		return false;
	}
}

function findBinaryPath(name: string, platform: NodeJS.Platform): string | undefined {
	try {
		const cmd = platform === "win32" ? "where" : "which";
		const res = spawnSync(cmd, [name], { encoding: "utf8", timeout: 1000, windowsHide: true });
		if (res.status !== 0) return undefined;
		const first = res.stdout.trim().split(/\r?\n/, 1)[0]?.trim();
		if (!first) return undefined;
		accessSync(first, constants.X_OK);
		return first;
	} catch {
		return undefined;
	}
}

function quoteDisplayArg(arg: string): string {
	return /^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg);
}

export function resolvePackageRoot(): string {
	return resolve(fileURLToPath(new URL("../../../", import.meta.url)));
}

export function resolveHcodeMcpLaunchCommand(options?: ClientInstallerEnv): McpStdioLaunchCommand {
	if (options?.stdioOverride) return options.stdioOverride;
	const platform = options?.platform ?? process.platform;
	const hasBinary = options?.hasBinary ?? ((name: string) => defaultHasBinary(name, platform));
	if (hasBinary("hsc")) {
		return {
			command: "hsc",
			args: ["mcp"],
			displayCommand: "hsc mcp",
			usesPathBinary: true,
		};
	}
	const packageRoot = options?.packageRoot ?? resolvePackageRoot();
	const binScript = join(packageRoot, "bin", "hasilan-code.mjs");
	const isElectron = Boolean((process.versions as Record<string, string | undefined>).electron);
	const nodeExecutable = isElectron ? (findBinaryPath("node", platform) ?? process.execPath) : process.execPath;
	const args = [binScript, "mcp"];
	return {
		command: nodeExecutable,
		args,
		displayCommand: [nodeExecutable, ...args].map(quoteDisplayArg).join(" "),
		usesPathBinary: false,
	};
}

const CLIENT_SPECS: readonly ClientSpec[] = [
	{
		id: "claude-code",
		label: "Claude Code",
		description: "Anthropic CLI (~/.claude.json)",
		format: "json",
		rootKey: "mcpServers",
		includeStdioType: true,
		binaryName: "claude",
		resolveConfigPath: (_platform, home) => join(home, ".claude.json"),
		resolveDetectPaths: (_platform, home) => [join(home, ".claude.json"), join(home, ".claude")],
	},
	{
		id: "codex",
		label: "Codex",
		description: "OpenAI Codex CLI (~/.codex/config.toml)",
		format: "toml",
		rootKey: "mcpServers",
		binaryName: "codex",
		resolveConfigPath: (_platform, home, env) => join(env.CODEX_HOME?.trim() || join(home, ".codex"), "config.toml"),
		resolveDetectPaths: (_platform, home, env) => [env.CODEX_HOME?.trim() || join(home, ".codex")],
	},
	{
		id: "antigravity",
		label: "Antigravity",
		description: "Google Antigravity (~/.gemini/antigravity/mcp_config.json)",
		format: "json",
		rootKey: "mcpServers",
		resolveConfigPath: (_platform, home) => join(home, ".gemini", "antigravity", "mcp_config.json"),
		resolveDetectPaths: (_platform, home) => [join(home, ".gemini", "antigravity")],
	},
	{
		id: "cursor",
		label: "Cursor",
		description: "Cursor IDE (~/.cursor/mcp.json)",
		format: "json",
		rootKey: "mcpServers",
		binaryName: "cursor",
		resolveConfigPath: (_platform, home) => join(home, ".cursor", "mcp.json"),
		resolveDetectPaths: (_platform, home) => [join(home, ".cursor")],
	},
	{
		id: "gemini-cli",
		label: "Gemini CLI",
		description: "Google Gemini CLI (~/.gemini/settings.json)",
		format: "json",
		rootKey: "mcpServers",
		binaryName: "gemini",
		resolveConfigPath: (_platform, home) => join(home, ".gemini", "settings.json"),
		resolveDetectPaths: (_platform, home) => [join(home, ".gemini", "settings.json")],
	},
	{
		id: "claude-desktop",
		label: "Claude Desktop",
		description: "Anthropic デスクトップアプリ",
		format: "json",
		rootKey: "mcpServers",
		resolveConfigPath: (platform, home, env) => {
			if (platform === "darwin") {
				return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
			}
			if (platform === "win32") {
				const appData = env.APPDATA || join(home, "AppData", "Roaming");
				return join(appData, "Claude", "claude_desktop_config.json");
			}
			const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
			return join(configHome, "Claude", "claude_desktop_config.json");
		},
		resolveDetectPaths: (platform, home, env) => {
			if (platform === "darwin") return [join(home, "Library", "Application Support", "Claude")];
			if (platform === "win32") return [join(env.APPDATA || join(home, "AppData", "Roaming"), "Claude")];
			return [join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude")];
		},
	},
	{
		id: "windsurf",
		label: "Windsurf",
		description: "Windsurf IDE (~/.codeium/windsurf/mcp_config.json)",
		format: "json",
		rootKey: "mcpServers",
		resolveConfigPath: (_platform, home) => join(home, ".codeium", "windsurf", "mcp_config.json"),
		resolveDetectPaths: (_platform, home) => [join(home, ".codeium", "windsurf")],
	},
	{
		id: "vscode",
		label: "VS Code",
		description: "Visual Studio Code ユーザー MCP 設定",
		format: "json",
		rootKey: "servers",
		includeStdioType: true,
		binaryName: "code",
		resolveConfigPath: (platform, home, env) => {
			if (platform === "darwin") return join(home, "Library", "Application Support", "Code", "User", "mcp.json");
			if (platform === "win32") {
				return join(env.APPDATA || join(home, "AppData", "Roaming"), "Code", "User", "mcp.json");
			}
			return join(env.XDG_CONFIG_HOME || join(home, ".config"), "Code", "User", "mcp.json");
		},
		resolveDetectPaths: (platform, home, env) => {
			if (platform === "darwin") return [join(home, "Library", "Application Support", "Code", "User")];
			if (platform === "win32") return [join(env.APPDATA || join(home, "AppData", "Roaming"), "Code", "User")];
			return [join(env.XDG_CONFIG_HOME || join(home, ".config"), "Code", "User")];
		},
	},
];

function getClientSpec(id: McpClientId): ClientSpec {
	const spec = CLIENT_SPECS.find((entry) => entry.id === id);
	if (!spec) throw new Error(`Unknown MCP client: ${id}`);
	return spec;
}

const TOML_SECTION_HEADER_RE = /^\s*\[mcp_servers\.(?:"hasilan-code"|'hasilan-code'|hasilan-code)\]\s*(?:#.*)?$/;
const TOML_SUBSECTION_HEADER_RE = /^\s*\[mcp_servers\.(?:"hasilan-code"|'hasilan-code'|hasilan-code)\./;
const TOML_ANY_HEADER_RE = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;

function escapeTomlString(value: string): string {
	return JSON.stringify(value);
}

function renderCodexTomlSection(stdio: McpStdioLaunchCommand): string {
	const argsToml = `[${stdio.args.map(escapeTomlString).join(", ")}]`;
	return `[mcp_servers.${MCP_SERVER_NAME}]\ncommand = ${escapeTomlString(stdio.command)}\nargs = ${argsToml}\n`;
}

export function hasCodexMcpSection(tomlText: string): boolean {
	return tomlText.split(/\r?\n/).some((line) => TOML_SECTION_HEADER_RE.test(line));
}

export function removeCodexMcpSection(tomlText: string): { content: string; removed: boolean } {
	const lines = tomlText.split(/\r?\n/);
	const out: string[] = [];
	let skipping = false;
	let removed = false;
	for (const line of lines) {
		if (TOML_SECTION_HEADER_RE.test(line) || TOML_SUBSECTION_HEADER_RE.test(line)) {
			skipping = true;
			removed = true;
			continue;
		}
		if (skipping && TOML_ANY_HEADER_RE.test(line)) {
			skipping = false;
		}
		if (!skipping) out.push(line);
	}
	const trimmed = out
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trimEnd();
	return { content: trimmed ? `${trimmed}\n` : "", removed };
}

export function upsertCodexMcpSection(tomlText: string, stdio: McpStdioLaunchCommand): string {
	const cleaned = removeCodexMcpSection(tomlText).content.trimEnd();
	const section = renderCodexTomlSection(stdio);
	return cleaned ? `${cleaned}\n\n${section}` : section;
}

async function writeAtomicText(filePath: string, content: string): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const temp = `${filePath}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, content, { encoding: "utf8", mode: 0o600 });
		await rename(temp, filePath);
	} finally {
		await rm(temp, { force: true }).catch(() => undefined);
	}
}

async function inspectClient(spec: ClientSpec, options?: ClientInstallerEnv): Promise<McpClientStatus> {
	const platform = options?.platform ?? process.platform;
	const home = options?.homeDir ?? homedir();
	const env = options?.env ?? process.env;
	const hasBinary = options?.hasBinary ?? ((name: string) => defaultHasBinary(name, platform));
	const configPath = spec.resolveConfigPath(platform, home, env);
	const detectPaths = spec.resolveDetectPaths(platform, home, env);
	const detected =
		existsSync(configPath) ||
		detectPaths.some((p) => existsSync(p)) ||
		Boolean(spec.binaryName && hasBinary(spec.binaryName));

	let installed = false;
	let error: string | undefined;
	if (existsSync(configPath)) {
		try {
			const raw = await readFile(configPath, "utf8");
			if (spec.format === "toml") {
				installed = hasCodexMcpSection(raw);
			} else if (raw.trim()) {
				const parsed: unknown = JSON.parse(raw);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					const container = (parsed as Record<string, unknown>)[spec.rootKey];
					if (container && typeof container === "object" && !Array.isArray(container)) {
						installed = Object.hasOwn(container, MCP_SERVER_NAME);
					}
				}
			}
		} catch (reason) {
			error = reason instanceof Error ? reason.message : String(reason);
		}
	}

	return {
		id: spec.id,
		label: spec.label,
		description: spec.description,
		configPath,
		format: spec.format,
		detected,
		installed,
		...(error ? { error } : {}),
	};
}

export async function listMcpClientStatuses(options?: ClientInstallerEnv): Promise<McpClientStatus[]> {
	return Promise.all(CLIENT_SPECS.map((spec) => inspectClient(spec, options)));
}

export async function installMcpClient(clientId: McpClientId, options?: ClientInstallerEnv): Promise<McpClientStatus> {
	const spec = getClientSpec(clientId);
	const platform = options?.platform ?? process.platform;
	const home = options?.homeDir ?? homedir();
	const env = options?.env ?? process.env;
	const configPath = spec.resolveConfigPath(platform, home, env);
	const stdio = resolveHcodeMcpLaunchCommand(options);

	if (spec.format === "toml") {
		const existing = existsSync(configPath) ? await readFile(configPath, "utf8") : "";
		const next = upsertCodexMcpSection(existing, stdio);
		await writeAtomicText(configPath, next);
		return inspectClient(spec, options);
	}

	let doc: Record<string, unknown> = {};
	if (existsSync(configPath)) {
		const raw = await readFile(configPath, "utf8");
		if (raw.trim()) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw);
			} catch {
				throw new Error(
					`${spec.label} の設定ファイル (${configPath}) が有効な JSON ではないため自動更新を中止しました。`,
				);
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error(`${spec.label} の設定ファイル (${configPath}) は JSON オブジェクトである必要があります。`);
			}
			doc = { ...(parsed as Record<string, unknown>) };
		}
	}

	const existingContainer = doc[spec.rootKey];
	if (
		existingContainer !== undefined &&
		(typeof existingContainer !== "object" || existingContainer === null || Array.isArray(existingContainer))
	) {
		throw new Error(`${spec.label} の設定ファイル内の "${spec.rootKey}" がオブジェクトではありません。`);
	}
	const servers: Record<string, unknown> = existingContainer
		? { ...(existingContainer as Record<string, unknown>) }
		: {};
	const entry: Record<string, unknown> = {
		...(spec.includeStdioType ? { type: "stdio" } : {}),
		command: stdio.command,
		args: [...stdio.args],
	};
	servers[MCP_SERVER_NAME] = entry;
	doc[spec.rootKey] = servers;
	await writeAtomicText(configPath, `${JSON.stringify(doc, null, 2)}\n`);
	return inspectClient(spec, options);
}

export async function uninstallMcpClient(
	clientId: McpClientId,
	options?: ClientInstallerEnv,
): Promise<McpClientStatus> {
	const spec = getClientSpec(clientId);
	const platform = options?.platform ?? process.platform;
	const home = options?.homeDir ?? homedir();
	const env = options?.env ?? process.env;
	const configPath = spec.resolveConfigPath(platform, home, env);

	if (!existsSync(configPath)) {
		return inspectClient(spec, options);
	}

	if (spec.format === "toml") {
		const existing = await readFile(configPath, "utf8");
		const { content, removed } = removeCodexMcpSection(existing);
		if (removed) {
			await writeAtomicText(configPath, content);
		}
		return inspectClient(spec, options);
	}

	const raw = await readFile(configPath, "utf8");
	if (!raw.trim()) return inspectClient(spec, options);
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`${spec.label} の設定ファイル (${configPath}) の JSON 解析に失敗しました。`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return inspectClient(spec, options);
	}
	const doc = { ...(parsed as Record<string, unknown>) };
	const container = doc[spec.rootKey];
	if (
		container &&
		typeof container === "object" &&
		!Array.isArray(container) &&
		Object.hasOwn(container, MCP_SERVER_NAME)
	) {
		const nextServers = { ...(container as Record<string, unknown>) };
		delete nextServers[MCP_SERVER_NAME];
		doc[spec.rootKey] = nextServers;
		await writeAtomicText(configPath, `${JSON.stringify(doc, null, 2)}\n`);
	}
	return inspectClient(spec, options);
}

export function buildGenericStdioJson(stdio: McpStdioLaunchCommand): string {
	return JSON.stringify(
		{
			mcpServers: {
				[MCP_SERVER_NAME]: {
					command: stdio.command,
					args: [...stdio.args],
				},
			},
		},
		null,
		2,
	);
}

export function buildRemoteHttpSnippets(
	endpoints: readonly { label: string; url: string }[],
	token: string,
): McpRemoteHttpSnippet[] {
	return endpoints.map(({ label, url }) => ({
		label,
		url,
		genericHttpJson: JSON.stringify(
			{
				mcpServers: {
					[MCP_SERVER_NAME]: {
						url,
						headers: {
							Authorization: `Bearer ${token}`,
						},
					},
				},
			},
			null,
			2,
		),
		claudeCodeCommand: `claude mcp add --transport http ${MCP_SERVER_NAME} ${quoteDisplayArg(url)} --header ${quoteDisplayArg(`Authorization: Bearer ${token}`)}`,
		codexToml: `[mcp_servers.${MCP_SERVER_NAME}]\nurl = ${escapeTomlString(url)}\nhttp_headers = { Authorization = ${escapeTomlString(`Bearer ${token}`)} }\n`,
		stdioBridgeCommand: `hsc mcp --url ${quoteDisplayArg(url)} --token ${quoteDisplayArg(token)}`,
	}));
}

export function allMcpClientIds(): readonly McpClientId[] {
	return MCP_CLIENT_IDS;
}
