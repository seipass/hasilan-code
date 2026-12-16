import { describe, expect, it } from "vitest";
import {
	formatServiceStatus,
	parseServiceArgs,
	renderLaunchdPlist,
	renderSystemdUnit,
	renderWindowsTaskScript,
	resolveServicePaths,
} from "../src/server/service-manager.ts";

describe("hsc service manager", () => {
	it("parses service subcommands and rejects --allow-insecure-lan for background daemons", () => {
		expect(parseServiceArgs([], "/work")).toMatchObject({ action: "help" });
		expect(parseServiceArgs(["status"], "/work")).toMatchObject({ action: "status", port: 3080, lan: false });
		expect(parseServiceArgs(["install", "--port", "4090", "--cwd", "/repo", "--lan"], "/work")).toEqual({
			action: "install",
			port: 4090,
			cwd: "/repo",
			lan: true,
		});
		expect(parseServiceArgs(["install", "--port=3099", "--cwd=/repo"], "/work")).toEqual({
			action: "install",
			port: 3099,
			cwd: "/repo",
			lan: false,
		});
		expect(() => parseServiceArgs(["install", "--lan", "--allow-insecure-lan"], "/work")).toThrow(
			"--allow-insecure-lan is not allowed for background services",
		);
		expect(() => parseServiceArgs(["install", "--port", "0"], "/work")).toThrow("1 to 65535");
		expect(() => parseServiceArgs(["restart"], "/work")).toThrow("Unknown service subcommand");
	});

	it("resolves user-level service paths for Linux, macOS, and Windows", () => {
		const linux = resolveServicePaths(
			"linux",
			{ XDG_CONFIG_HOME: "/xdg/cfg", XDG_STATE_HOME: "/xdg/state" },
			"/home/u",
		);
		expect(linux.filePath).toBe("/xdg/cfg/systemd/user/hasilan-code.service");
		expect(linux.unitName).toBe("hasilan-code.service");

		const mac = resolveServicePaths("darwin", {}, "/Users/u");
		expect(mac.filePath).toBe("/Users/u/Library/LaunchAgents/dev.hasilan.code.plist");
		expect(mac.unitName).toBe("dev.hasilan.code");

		const win = resolveServicePaths("win32", { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "C:\\Users\\u");
		expect(win.unitName).toBe("HasilanCode");
		expect(win.filePath).toContain("service-launch.cmd");
	});

	it("renders valid systemd unit, launchd plist, and Windows task scripts", () => {
		const spec = {
			nodePath: "/usr/bin/node",
			entryScript: "/opt/hcode/dist/server/main.js",
			cwd: "/home/u/my project",
			port: 3080,
			lan: true,
			logDir: "/home/u/logs",
		};

		const unit = renderSystemdUnit(spec);
		expect(unit).toContain("Description=hCode AI Coding Workbench");
		expect(unit).toContain('WorkingDirectory="/home/u/my project"');
		expect(unit).toContain("--no-open --port 3080");
		expect(unit).toContain("--lan");
		expect(unit).toContain("Restart=on-failure");

		const plist = renderLaunchdPlist(spec);
		expect(plist).toContain("<string>dev.hasilan.code</string>");
		expect(plist).toContain("<string>--lan</string>");
		expect(plist).toContain("<key>RunAtLoad</key>");

		const cmd = renderWindowsTaskScript(spec);
		expect(cmd).toContain("@echo off");
		expect(cmd).toContain('"/usr/bin/node"');
		expect(cmd).toContain('"--lan"');
	});

	it("formats service status with Tailscale detection", () => {
		const paths = resolveServicePaths("linux", {}, "/home/u");
		const withTs = formatServiceStatus({
			paths,
			installed: true,
			running: true,
			tailscaleAddresses: ["100.88.12.34"],
		});
		expect(withTs).toContain("Installed: yes");
		expect(withTs).toContain("Running:   yes");
		expect(withTs).toContain("100.88.12.34");
		expect(withTs).toContain("journalctl --user -u hasilan-code.service -f");

		const withoutTs = formatServiceStatus({
			paths,
			installed: false,
			running: false,
			tailscaleAddresses: [],
		});
		expect(withoutTs).toContain("Tailscale: not detected");
	});
});
