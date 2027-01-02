export function shellSingleQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function renderSudoWrapperScript(nodePath: string, shimScriptPath: string): string {
	return `#!/bin/sh\nexec ${shellSingleQuote(nodePath)} ${shellSingleQuote(shimScriptPath)} "$@"\n`;
}

export function renderInvocationAskpassScript(
	nodePath: string,
	askpassScriptPath: string,
	bridgeUrl: string,
	invocationToken: string,
): string {
	return `#!/bin/sh\nexec ${shellSingleQuote(nodePath)} ${shellSingleQuote(askpassScriptPath)} ${shellSingleQuote(bridgeUrl)} ${shellSingleQuote(invocationToken)} "$@"\n`;
}

/**
 * Standalone Node ESM shim placed ahead of real sudo on PATH for eligible sessions.
 * Delegates to the local hCode sudo-askpass IPC bridge so sudo -A uses an ephemeral
 * per-invocation askpass script that survives sudo's env_reset.
 */
export const SUDO_SHIM_SCRIPT_SOURCE = `import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";

const OPTIONS_WITH_VALUE = new Set(["-C", "-D", "-g", "-p", "-r", "-R", "-t", "-T", "-u", "-U", "-h"]);
const BYPASS_LONG = new Set([
	"--help",
	"--version",
	"--non-interactive",
	"--stdin",
	"--reset-timestamp",
	"--remove-timestamp",
]);
const BYPASS_SHORT = new Set(["V", "n", "S", "k", "K"]);

function analyzeArgs(args) {
	if (args.length === 0) return { bypass: true, hasAskpass: false };
	if (args.length === 1 && args[0] === "-h") return { bypass: true, hasAskpass: false };
	let hasAskpass = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "-") break;
		if (arg === "--askpass") {
			hasAskpass = true;
			continue;
		}
		if (BYPASS_LONG.has(arg)) return { bypass: true, hasAskpass };
		if (arg.startsWith("--")) {
			if (arg.startsWith("--host=") || arg.startsWith("--user=") || arg.startsWith("--group=") || arg.startsWith("--prompt=")) {
				continue;
			}
			continue;
		}
		// Short option cluster (e.g. -E, -u, -nS, -A)
		const flags = arg.slice(1);
		if (OPTIONS_WITH_VALUE.has(arg)) {
			// -h without a following argument acts as --help
			if (arg === "-h" && i + 1 >= args.length) return { bypass: true, hasAskpass };
			i++;
			continue;
		}
		for (let j = 0; j < flags.length; j++) {
			const ch = flags[j];
			if (ch === "A") hasAskpass = true;
			if (BYPASS_SHORT.has(ch)) return { bypass: true, hasAskpass };
			if (OPTIONS_WITH_VALUE.has("-" + ch)) {
				if (j === flags.length - 1) i++;
				break;
			}
		}
	}
	return { bypass: false, hasAskpass };
}

function findRealSudo() {
	const explicit = process.env.HCODE_REAL_SUDO;
	if (explicit) return explicit;
	let selfReal = "";
	try {
		selfReal = realpathSync(process.argv[1] || "");
	} catch {}
	const selfBinDir = process.env.HCODE_SUDO_BIN_DIR || "";
	const entries = (process.env.PATH || "").split(delimiter).filter(Boolean);
	for (const dir of entries) {
		if (selfBinDir && dir === selfBinDir) continue;
		const candidate = join(dir, "sudo");
		try {
			accessSync(candidate, constants.X_OK);
			const real = realpathSync(candidate);
			if (selfReal && real === selfReal) continue;
			return candidate;
		} catch {}
	}
	return "";
}

function quoteForDisplay(args) {
	return ["sudo", ...args]
		.map((part) => (/^[\\w@%+=:,./-]+$/.test(part) ? part : JSON.stringify(part)))
		.join(" ");
}

function runChild(command, args, env) {
	return new Promise((resolveExit) => {
		const child = spawn(command, args, { stdio: "inherit", env });
		const forward = (sig) => {
			try {
				child.kill(sig);
			} catch {}
		};
		process.on("SIGINT", forward);
		process.on("SIGTERM", forward);
		child.once("error", (err) => {
			process.off("SIGINT", forward);
			process.off("SIGTERM", forward);
			process.stderr.write("sudo shim failed to execute " + command + ": " + err.message + "\\n");
			resolveExit(127);
		});
		child.once("exit", (code, signal) => {
			process.off("SIGINT", forward);
			process.off("SIGTERM", forward);
			if (typeof code === "number") resolveExit(code);
			else if (signal) resolveExit(128);
			else resolveExit(1);
		});
	});
}

async function main() {
	const args = process.argv.slice(2);
	const realSudo = findRealSudo();
	if (!realSudo) {
		process.stderr.write("sudo: command not found\\n");
		process.exit(127);
	}
	const { bypass, hasAskpass } = analyzeArgs(args);
	const bridgeUrl = process.env.HCODE_SUDO_URL;
	const sessionToken = process.env.HCODE_SUDO_TOKEN;
	if (bypass || !bridgeUrl || !sessionToken) {
		process.exit(await runChild(realSudo, args, process.env));
	}

	let prepared;
	try {
		const res = await fetch(bridgeUrl + "/prepare", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer " + sessionToken,
			},
			body: JSON.stringify({
				command: quoteForDisplay(args),
				args,
				cwd: process.cwd(),
			}),
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) {
			process.exit(await runChild(realSudo, args, process.env));
		}
		prepared = await res.json();
	} catch {
		process.exit(await runChild(realSudo, args, process.env));
	}

	if (prepared?.denied) {
		process.stderr.write((prepared.reason || "sudo command denied by project policy") + "\\n");
		process.exit(1);
	}
	if (!prepared || prepared.bypass || !prepared.askpassPath || !prepared.invocationToken) {
		process.exit(await runChild(realSudo, args, process.env));
	}

	const nextArgs = hasAskpass ? args : ["-A", ...args];
	const nextEnv = { ...process.env, SUDO_ASKPASS: prepared.askpassPath };
	let exitCode = 1;
	try {
		exitCode = await runChild(realSudo, nextArgs, nextEnv);
	} finally {
		await fetch(bridgeUrl + "/complete", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer " + sessionToken,
			},
			body: JSON.stringify({
				invocationToken: prepared.invocationToken,
				exitCode,
			}),
			signal: AbortSignal.timeout(2000),
		}).catch(() => undefined);
	}
	process.exit(exitCode);
}

main().catch((err) => {
	process.stderr.write("sudo shim error: " + (err instanceof Error ? err.message : String(err)) + "\\n");
	process.exit(1);
});
`;

/**
 * Standalone Node ESM askpass helper executed by sudo -A via an ephemeral invocation wrapper.
 * Outputs the user-supplied password to stdout without ever writing it to disk or logs.
 */
export const SUDO_ASKPASS_SCRIPT_SOURCE = `async function main() {
	const bridgeUrl = process.argv[2];
	const invocationToken = process.argv[3];
	const prompt = process.argv.slice(4).join(" ");
	if (!bridgeUrl || !invocationToken) {
		process.stderr.write("hCode sudo askpass: missing invocation context\\n");
		process.exit(1);
	}
	try {
		const res = await fetch(bridgeUrl + "/askpass", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer " + invocationToken,
			},
			body: JSON.stringify({ prompt }),
		});
		if (!res.ok) {
			const detail = await res.text().catch(() => "");
			if (detail.trim()) process.stderr.write(detail.trim() + "\\n");
			process.exit(1);
		}
		const password = await res.text();
		if (!password) {
			process.exit(1);
		}
		process.stdout.write(password + "\\n");
		process.exit(0);
	} catch (err) {
		process.stderr.write("hCode sudo askpass failed: " + (err instanceof Error ? err.message : String(err)) + "\\n");
		process.exit(1);
	}
}

main();
`;
