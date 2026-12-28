import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { getTailscaleAddresses } from "./network.ts";

export type ServiceAction = "install" | "uninstall" | "status" | "help";

export interface ServiceCommandOptions {
	action: ServiceAction;
	port: number;
	cwd: string;
	lan: boolean;
}

export interface ServiceSpec {
	nodePath: string;
	entryScript: string;
	cwd: string;
	port: number;
	lan: boolean;
	logDir: string;
}

export interface ServicePaths {
	platform: NodeJS.Platform;
	unitName: string;
	filePath: string;
	logDir: string;
}

export const SERVICE_HELP = `hCode background service management

Usage:
  hsc service install [--port <1..65535>] [--cwd <directory>] [--lan]
  hsc service uninstall
  hsc service status

Options:
  --port   Loopback HTTP port (default 3080)
  --cwd    Initial workspace directory (default current working directory)
  --lan    Bind on Tailscale IPv4 (100.64.0.0/10) for safe remote access (never plaintext LAN)
  --help   Show this help

Installs a user-level background daemon (no root required):
  Linux:   systemd --user (~/.config/systemd/user/hasilan-code.service)
  macOS:   launchd LaunchAgent (~/Library/LaunchAgents/dev.hasilan.code.plist)
  Windows: Scheduled Task (HasilanCode, runs at logon)
`;

export function parseServiceArgs(
	argv: string[],
	defaultCwd = process.env.INIT_CWD ?? process.cwd(),
): ServiceCommandOptions {
	const first = argv[0];
	if (!first || first === "--help" || first === "-h" || first === "help") {
		return { action: "help", port: 3080, cwd: defaultCwd, lan: false };
	}
	if (first !== "install" && first !== "uninstall" && first !== "status") {
		throw new Error(`Unknown service subcommand: ${first}. Use install, uninstall, or status.`);
	}
	const options: ServiceCommandOptions = {
		action: first,
		port: 3080,
		cwd: defaultCwd,
		lan: false,
	};
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			options.action = "help";
			return options;
		}
		if (arg === "--lan") {
			options.lan = true;
			continue;
		}
		if (arg === "--allow-insecure-lan") {
			throw new Error(
				"--allow-insecure-lan is not allowed for background services. Use Tailscale (--lan) for safe remote access.",
			);
		}
		const eq = arg.indexOf("=");
		const name = eq === -1 ? arg : arg.slice(0, eq);
		if (name !== "--port" && name !== "--cwd") {
			throw new Error(`Unknown service option: ${name}`);
		}
		const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
		if (!value || value.startsWith("--")) {
			throw new Error(`${name} requires a value`);
		}
		if (name === "--port") {
			if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
				throw new Error("--port must be an integer from 1 to 65535");
			}
			options.port = Number(value);
		} else {
			options.cwd = value;
		}
	}
	return options;
}

export function resolveServicePaths(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): ServicePaths {
	if (platform === "linux") {
		const configHome = env.XDG_CONFIG_HOME || posix.join(home, ".config");
		const stateHome = env.XDG_STATE_HOME || posix.join(home, ".local", "state");
		return {
			platform,
			unitName: "hasilan-code.service",
			filePath: posix.join(configHome, "systemd", "user", "hasilan-code.service"),
			logDir: posix.join(stateHome, "hasilan-code"),
		};
	}
	if (platform === "darwin") {
		return {
			platform,
			unitName: "dev.hasilan.code",
			filePath: posix.join(home, "Library", "LaunchAgents", "dev.hasilan.code.plist"),
			logDir: posix.join(home, "Library", "Logs", "hasilan-code"),
		};
	}
	if (platform === "win32") {
		const localAppData = env.LOCALAPPDATA || win32.join(home, "AppData", "Local");
		const baseDir = win32.join(localAppData, "hasilan-code");
		return {
			platform,
			unitName: "HasilanCode",
			filePath: win32.join(baseDir, "service-launch.cmd"),
			logDir: win32.join(baseDir, "logs"),
		};
	}
	throw new Error(`Unsupported platform for background service: ${platform}`);
}

function serverArgsForSpec(spec: ServiceSpec): string[] {
	const args = ["--no-open", "--port", String(spec.port), "--cwd", spec.cwd];
	if (spec.lan) args.push("--lan");
	return args;
}

function quoteSystemdArg(arg: string): string {
	const escaped = arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
	return /[\s"\\]/.test(arg) ? `"${escaped}"` : escaped;
}

export function renderSystemdUnit(spec: ServiceSpec): string {
	const execStart = [spec.nodePath, spec.entryScript, ...serverArgsForSpec(spec)].map(quoteSystemdArg).join(" ");
	return [
		"[Unit]",
		"Description=hCode AI Coding Workbench",
		"After=network-online.target",
		"",
		"[Service]",
		"Type=simple",
		`WorkingDirectory=${quoteSystemdArg(spec.cwd)}`,
		`ExecStart=${execStart}`,
		"Restart=on-failure",
		"RestartSec=3",
		"Environment=NODE_ENV=production",
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	].join("\n");
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

export function renderLaunchdPlist(spec: ServiceSpec): string {
	const programArgs = [spec.nodePath, spec.entryScript, ...serverArgsForSpec(spec)]
		.map((arg) => `\t\t<string>${escapeXml(arg)}</string>`)
		.join("\n");
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"\t<key>Label</key>",
		"\t<string>dev.hasilan.code</string>",
		"\t<key>ProgramArguments</key>",
		"\t<array>",
		programArgs,
		"\t</array>",
		"\t<key>WorkingDirectory</key>",
		`\t<string>${escapeXml(spec.cwd)}</string>`,
		"\t<key>RunAtLoad</key>",
		"\t<true/>",
		"\t<key>KeepAlive</key>",
		"\t<dict>",
		"\t\t<key>SuccessfulExit</key>",
		"\t\t<false/>",
		"\t</dict>",
		"\t<key>StandardOutPath</key>",
		`\t<string>${escapeXml(join(spec.logDir, "service.out.log"))}</string>`,
		"\t<key>StandardErrorPath</key>",
		`\t<string>${escapeXml(join(spec.logDir, "service.err.log"))}</string>`,
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

function quoteCmdArg(arg: string): string {
	return `"${arg.replace(/"/g, '""')}"`;
}

export function renderWindowsTaskScript(spec: ServiceSpec): string {
	const cmd = [spec.nodePath, spec.entryScript, ...serverArgsForSpec(spec)].map(quoteCmdArg).join(" ");
	return ["@echo off", "setlocal", `cd /d ${quoteCmdArg(spec.cwd)}`, cmd, ""].join("\r\n");
}

export function formatServiceStatus(info: {
	paths: ServicePaths;
	installed: boolean;
	running: boolean;
	tailscaleAddresses: readonly string[];
}): string {
	const lines = [
		`hCode service (${info.paths.platform})`,
		`  Unit:      ${info.paths.unitName}`,
		`  File:      ${info.paths.filePath}`,
		`  Installed: ${info.installed ? "yes" : "no"}`,
		`  Running:   ${info.running ? "yes" : "no"}`,
	];
	if (info.tailscaleAddresses.length > 0) {
		lines.push(`  Tailscale: ${info.tailscaleAddresses.join(", ")} (ready for safe remote access with --lan)`);
	} else {
		lines.push("  Tailscale: not detected (install/connect Tailscale for encrypted remote access)");
	}
	if (info.installed && info.paths.platform === "linux") {
		lines.push("  Logs:      journalctl --user -u hasilan-code.service -f");
	} else if (info.installed) {
		lines.push(`  Logs:      ${info.paths.logDir}`);
	}
	return lines.join("\n");
}

function checkRunning(paths: ServicePaths): boolean {
	if (paths.platform === "linux") {
		const res = spawnSync("systemctl", ["--user", "is-active", "--quiet", paths.unitName], { stdio: "ignore" });
		return res.status === 0;
	}
	if (paths.platform === "darwin") {
		const res = spawnSync("launchctl", ["list", paths.unitName], { stdio: "ignore" });
		return res.status === 0;
	}
	if (paths.platform === "win32") {
		const res = spawnSync("schtasks", ["/Query", "/TN", paths.unitName, "/FO", "LIST"], {
			encoding: "utf8",
			windowsHide: true,
		});
		return res.status === 0 && /Running/i.test(res.stdout ?? "");
	}
	return false;
}

export async function runServiceCommand(options: {
	packageRoot: string;
	args: string[];
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
}): Promise<void> {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const home = options.homeDir ?? homedir();
	const parsed = parseServiceArgs(options.args);

	if (parsed.action === "help") {
		console.log(SERVICE_HELP);
		return;
	}

	const paths = resolveServicePaths(platform, env, home);
	const tailscaleAddresses = getTailscaleAddresses();

	if (parsed.action === "status") {
		const installed = existsSync(paths.filePath);
		const running = installed ? checkRunning(paths) : false;
		console.log(formatServiceStatus({ paths, installed, running, tailscaleAddresses }));
		return;
	}

	if (parsed.action === "uninstall") {
		if (platform === "linux") {
			spawnSync("systemctl", ["--user", "disable", "--now", paths.unitName], { stdio: "inherit" });
			await rm(paths.filePath, { force: true });
			spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
		} else if (platform === "darwin") {
			spawnSync("launchctl", ["unload", "-w", paths.filePath], { stdio: "inherit" });
			await rm(paths.filePath, { force: true });
		} else if (platform === "win32") {
			spawnSync("schtasks", ["/End", "/TN", paths.unitName], { stdio: "ignore", windowsHide: true });
			spawnSync("schtasks", ["/Delete", "/TN", paths.unitName, "/F"], { stdio: "inherit", windowsHide: true });
			await rm(paths.filePath, { force: true });
		}
		console.log(`Uninstalled hCode service (${paths.unitName}).`);
		return;
	}

	// install
	if (parsed.lan && tailscaleAddresses.length === 0) {
		throw new Error(
			"Cannot install background service with --lan: no Tailscale IPv4 address (100.64.0.0/10) detected. Connect to Tailscale first.",
		);
	}
	const spec: ServiceSpec = {
		nodePath: process.execPath,
		entryScript: join(options.packageRoot, "dist", "server", "main.js"),
		cwd: resolve(parsed.cwd),
		port: parsed.port,
		lan: parsed.lan,
		logDir: paths.logDir,
	};
	await mkdir(dirname(paths.filePath), { recursive: true });
	await mkdir(paths.logDir, { recursive: true });

	if (platform === "linux") {
		await writeFile(paths.filePath, renderSystemdUnit(spec), "utf8");
		const reload = spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
		if (reload.status !== 0) {
			throw new Error("systemctl --user daemon-reload failed. Ensure a systemd user session is active.");
		}
		const enable = spawnSync("systemctl", ["--user", "enable", "--now", paths.unitName], { stdio: "inherit" });
		if (enable.status !== 0) {
			throw new Error(`systemctl --user enable --now ${paths.unitName} failed.`);
		}
	} else if (platform === "darwin") {
		await writeFile(paths.filePath, renderLaunchdPlist(spec), "utf8");
		spawnSync("launchctl", ["unload", paths.filePath], { stdio: "ignore" });
		const load = spawnSync("launchctl", ["load", "-w", paths.filePath], { stdio: "inherit" });
		if (load.status !== 0) {
			throw new Error(`launchctl load -w ${paths.filePath} failed.`);
		}
	} else if (platform === "win32") {
		await writeFile(paths.filePath, renderWindowsTaskScript(spec), "utf8");
		const create = spawnSync(
			"schtasks",
			["/Create", "/F", "/TN", paths.unitName, "/SC", "ONLOGON", "/TR", `"${paths.filePath}"`],
			{ stdio: "inherit", windowsHide: true },
		);
		if (create.status !== 0) {
			throw new Error(`schtasks /Create for ${paths.unitName} failed.`);
		}
		spawnSync("schtasks", ["/Run", "/TN", paths.unitName], { stdio: "inherit", windowsHide: true });
	}

	console.log(`Installed and started hCode service: ${paths.filePath}`);
	if (parsed.lan && tailscaleAddresses.length > 0) {
		console.log(`Tailscale remote access enabled on: ${tailscaleAddresses.join(", ")} (port ${parsed.port})`);
		console.log("Check service logs for the one-time launch URL / QR pairing link.");
	} else {
		console.log(`Loopback port: ${parsed.port}. Check service logs for the launch URL.`);
	}
}
