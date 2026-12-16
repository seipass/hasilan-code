import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openBrowser, parseCliArgs, resolveCliWorkspace, terminalSupportFailure } from "../src/server/cli.ts";

vi.mock("node:child_process", () => ({
	spawn: () => {
		throw new Error("Unexpected automatic browser launch");
	},
}));

const directories: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("CLI startup boundaries", () => {
	it("requires explicit development mode and rejects LAN sharing in that mode", () => {
		vi.stubEnv("NODE_ENV", "development");
		expect(parseCliArgs([]).development).toBe(false);
		expect(parseCliArgs(["--dev"]).development).toBe(true);
		for (const args of [
			["--dev", "--lan"],
			["--lan", "--dev"],
		])
			expect(() => parseCliArgs(args)).toThrow("cannot be combined");
		for (const environment of [undefined, "test", "production"]) {
			vi.stubEnv("NODE_ENV", environment);
			expect(() => parseCliArgs(["--dev"])).toThrow("requires NODE_ENV=development");
			expect(parseCliArgs([]).development).toBe(false);
		}
	});

	it("requires --lan when --allow-insecure-lan is passed", () => {
		expect(parseCliArgs([]).allowInsecureLan).toBe(false);
		expect(() => parseCliArgs(["--allow-insecure-lan"])).toThrow("--allow-insecure-lan requires --lan");
		const lanOnly = parseCliArgs(["--lan"]);
		expect(lanOnly.lan).toBe(true);
		expect(lanOnly.allowInsecureLan).toBe(false);
		const insecureLan = parseCliArgs(["--lan", "--allow-insecure-lan"]);
		expect(insecureLan.lan).toBe(true);
		expect(insecureLan.allowInsecureLan).toBe(true);
	});

	it("accepts explicit workspace and port options without exposing a bind option", () => {
		const options = parseCliArgs(["--port", "0", "--cwd", "C:/a folder", "--no-open"]);
		expect(options.port).toBe(0);
		expect(options.cwd).toBe("C:/a folder");
		const equalsOptions = parseCliArgs(["--port=65535", "--cwd=./workspace", "--help"]);
		expect(equalsOptions.port).toBe(65535);
		expect(equalsOptions.cwd).toBe("./workspace");
		expect(equalsOptions.help).toBe(true);
		for (const value of ["-1", "65536", "1.5", "NaN", "1e3", ""]) {
			expect(() => parseCliArgs([`--port=${value}`])).toThrow();
		}
		expect(() => parseCliArgs(["--port"])).toThrow("requires a value");
		expect(() => parseCliArgs(["--host", "0.0.0.0"])).toThrow("Unknown argument");
		expect(() => parseCliArgs(["--cwd", "--no-open"])).toThrow("requires a value");
	});

	it("uses the initiating directory rather than the npm workspace script directory", () => {
		vi.stubEnv("INIT_CWD", "C:/initiating directory");
		expect(parseCliArgs([]).cwd).toBe("C:/initiating directory");
		expect(parseCliArgs(["--cwd", "./explicit"]).cwd).toBe("./explicit");
		vi.stubEnv("INIT_CWD", undefined);
		expect(parseCliArgs([]).cwd).toBe(process.cwd());
	});

	it("canonicalizes real directories and does not substitute missing or file workspaces", async () => {
		const directory = await mkdtemp(join(tmpdir(), "pi-web-cli-"));
		directories.push(directory);
		await writeFile(join(directory, "file.txt"), "not a directory");
		expect(await resolveCliWorkspace({ cwd: directory })).toBe(await realpath(directory));
		await expect(resolveCliWorkspace({ cwd: join(directory, "missing") })).rejects.toThrow("does not exist");
		await expect(resolveCliWorkspace({ cwd: join(directory, "file.txt") })).rejects.toThrow("does not exist");
	});

	it("does not launch a browser when started without flags, and supports explicit --open", async () => {
		expect(parseCliArgs([]).noOpen).toBe(true);
		expect(parseCliArgs(["--open"]).noOpen).toBe(false);
		expect(parseCliArgs(["--open", "--no-open"]).noOpen).toBe(true);
		await expect(openBrowser("http://127.0.0.1:3080/", { ...parseCliArgs([]), env: {} })).resolves.toBe(false);
	});

	it("suppresses browser launch for no-open and SSH environments", async () => {
		expect(await openBrowser("http://127.0.0.1:3080/", { noOpen: true, env: {} })).toBe(false);
		for (const key of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) {
			expect(await openBrowser("http://127.0.0.1:3080/", { noOpen: false, env: { [key]: "present" } })).toBe(false);
		}
		await expect(openBrowser("https://evil.example/", { noOpen: false, env: {} })).rejects.toThrow(
			"loopback launch URL",
		);
	});

	it("turns a missing terminal addon into the platform remedy instead of a stack trace", () => {
		const missing = () => {
			throw new Error("Cannot find module './prebuilds/linux-x64/pty.node'");
		};
		expect(terminalSupportFailure(() => ({}), "linux")).toBeUndefined();
		const linux = terminalSupportFailure(missing, "linux");
		expect(linux?.message).toContain("setup --build-pty");
		expect(linux?.message).toContain("Cannot find module './prebuilds/linux-x64/pty.node'");
		// Windows and macOS ship prebuilds, so a failure there means a broken install, not a build step.
		for (const platform of ["win32", "darwin"] as const) {
			const broken = terminalSupportFailure(missing, platform);
			expect(broken?.message).toContain("Reinstall hCode");
			expect(broken?.message).not.toContain("--build-pty");
		}
	});
});
