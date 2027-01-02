import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";

/** Actionable remedy shown when the terminal native module is missing. */
function terminalSupportRemedy(platform: NodeJS.Platform): string {
	return platform === "linux"
		? "No prebuilt binary is bundled for Linux. Install a C++ compiler, make and Python, then run: hsc setup --build-pty"
		: "Reinstall hCode with the command you used before, then run: hsc setup";
}

/**
 * Reports a terminal addon that cannot load, so the user reads the remedy
 * instead of a node-pty stack trace. `load` performs the real native import.
 */
export function terminalSupportFailure(load: () => unknown, platform: NodeJS.Platform): Error | undefined {
	try {
		load();
		return undefined;
	} catch (error) {
		return new Error(
			`The terminal native module (node-pty) cannot be loaded.\n${terminalSupportRemedy(platform)}\nDetails: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export interface CliOptions {
	port: number;
	cwd: string;
	noOpen: boolean;
	help: boolean;
	lan: boolean;
	allowInsecureLan?: boolean;
	development: boolean;
	recovery?: boolean;
}

export const CLI_HELP = `hCode

Usage: hsc [--open | --no-open] [--lan [--allow-insecure-lan]] [--dev] [--recovery] [--port <0..65535>] [--cwd <directory>]

  --port                Loopback HTTP port (default 3080; 0 chooses an OS-assigned port)
  --cwd                 Initial workspace directory (default current working directory)
  --open                Open the loopback launch URL in the default browser automatically
  --no-open             Show launch instructions only (default; never opens a browser automatically)
  --lan                 Share on Tailscale IPv4 addresses (100.64.0.0/10); print authenticated links and QR codes
  --allow-insecure-lan  With --lan, also allow unencrypted HTTP on private LAN IPv4 addresses (trusted networks only)
  --dev                 Skip local launch authentication; requires NODE_ENV=development and cannot use --lan
  --recovery            Start in Recovery Mode (skips external and optional plugins to repair plugins.json)
  --help                Show this help
  --version             Show the hCode and bundled Pi versions
  setup                 Install Chromium; --build-pty explicitly builds the terminal addon
  service               Manage background daemon (install | uninstall | status; supports --lan via Tailscale)
  mcp                   Run MCP stdio bridge or set up AI clients (install | uninstall | status | doctor)
  update                Check for or install the latest hCode release (--check, --version, --setup)

Source checkout: npm run web -- [options]
Local development without launch authentication: npm run web:dev -- [options]

The server binds to 127.0.0.1 by default; --lan binds to 0.0.0.0 and restricts remote
access to Tailscale IPv4 unless --allow-insecure-lan is explicitly passed. Shell and
browser tools run with your user permissions; workspace path checks are not a sandbox.
`;

export function parseCliArgs(argv: string[]): CliOptions {
	const options: CliOptions = {
		port: 3080,
		cwd: process.env.INIT_CWD ?? process.cwd(),
		noOpen: true,
		help: false,
		lan: false,
		allowInsecureLan: false,
		development: false,
		recovery: false,
	};
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		if (argument === "--dev") {
			options.development = true;
			continue;
		}
		if (argument === "--recovery") {
			options.recovery = true;
			continue;
		}
		if (argument === "--lan") {
			options.lan = true;
			continue;
		}
		if (argument === "--allow-insecure-lan") {
			options.allowInsecureLan = true;
			continue;
		}
		if (argument === "--open") {
			options.noOpen = false;
			continue;
		}
		if (argument === "--no-open") {
			options.noOpen = true;
			continue;
		}
		if (argument === "--help" || argument === "-h") {
			options.help = true;
			continue;
		}
		const equals = argument.indexOf("=");
		const name = equals === -1 ? argument : argument.slice(0, equals);
		if (name !== "--port" && name !== "--cwd") throw new Error(`Unknown argument: ${name}`);
		const value = equals === -1 ? argv[++index] : argument.slice(equals + 1);
		if (value === undefined || value.length === 0 || value.startsWith("--"))
			throw new Error(`${name} requires a value`);
		if (name === "--port") {
			if (!/^\d+$/.test(value) || Number(value) > 65535)
				throw new Error("--port must be an integer from 0 to 65535");
			options.port = Number(value);
		} else {
			options.cwd = value;
		}
	}
	if (options.allowInsecureLan && !options.lan) throw new Error("--allow-insecure-lan requires --lan");
	if (options.development && options.lan) throw new Error("--dev cannot be combined with --lan");
	if (options.development && process.env.NODE_ENV !== "development")
		throw new Error("--dev requires NODE_ENV=development; use npm run web:dev from the source checkout");
	return options;
}

/** An invalid workspace is a startup error; never substitute another directory. */
export async function resolveCliWorkspace(options: Pick<CliOptions, "cwd">): Promise<string> {
	let canonical: string;
	try {
		canonical = await realpath(resolve(options.cwd));
		if (!(await stat(canonical)).isDirectory()) throw new Error("Not a directory");
	} catch {
		throw new Error(`Workspace directory does not exist or is not accessible: ${options.cwd}`);
	}
	return canonical;
}

export interface OpenBrowserOptions {
	noOpen: boolean;
	env?: NodeJS.ProcessEnv;
}

/** Returns false for explicit no-open or SSH; opening failure remains an explicit error. */
export async function openBrowser(url: string, options: OpenBrowserOptions): Promise<boolean> {
	const env = options.env ?? process.env;
	if (options.noOpen || env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
	const parsed = new URL(url);
	if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username || parsed.password) {
		throw new Error("Only the loopback launch URL can be opened");
	}
	const command = process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
	const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
	const opened = Promise.withResolvers<void>();
	const child = spawn(command, args, { env, stdio: "ignore", shell: false, windowsHide: true });
	child.once("error", () => opened.reject(new Error("Could not open the browser; use the launch URL manually")));
	child.once("exit", (code) => {
		if (code === 0) opened.resolve();
		else opened.reject(new Error("Could not open the browser; use the launch URL manually"));
	});
	await opened.promise;
	return true;
}
