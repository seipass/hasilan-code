import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@hasilan-code/pi-coding-agent";
import { createHarnessSettings } from "./config.ts";

const HEAD_LIMIT = 4_096;
const TAIL_LIMIT = 12_288;
const OUTPUT_LIMIT = HEAD_LIMIT + TAIL_LIMIT;
const TRUNCATION_MARKER = "\n...[output truncated]...\n";
const FORCE_KILL_DELAY_MS = 5_000;

export interface VerificationRunResult {
	exitCode: number;
	output: string;
	truncated: boolean;
	timedOut: boolean;
}

function terminateChild(pid: number | undefined, kill: (signal: NodeJS.Signals) => void, signal: NodeJS.Signals): void {
	if (pid && process.platform !== "win32") {
		try {
			process.kill(-pid, signal);
			return;
		} catch {
			// Fall back to direct child kill if the process group already exited.
		}
	}
	try {
		kill(signal);
	} catch {
		// Process already exited.
	}
}

export async function runSwarmVerification(
	command: string,
	cwd: string,
	options: { agentDir?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<VerificationRunResult> {
	options.signal?.throwIfAborted();
	const settings = options.agentDir ? createHarnessSettings(cwd, options.agentDir) : undefined;
	const config = getShellConfig(settings?.getShellPath());
	const commandPrefix = settings?.getShellCommandPrefix();
	const fullCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
	const transport = config.commandTransport ?? "argv";
	const stdinTransport = transport === "stdin";
	const args = transport === "argv" ? [...config.args, fullCommand] : [...config.args];
	const env: NodeJS.ProcessEnv =
		transport === "env" ? { ...process.env, [SHELL_COMMAND_ENV_VAR]: fullCommand } : { ...process.env };
	const child = spawn(config.shell, args, {
		cwd,
		env,
		detached: process.platform !== "win32",
		windowsHide: true,
		stdio: [stdinTransport ? "pipe" : "ignore", "pipe", "pipe"],
	});
	if (stdinTransport && child.stdin) {
		child.stdin.end(`${fullCommand}\n`);
	}
	return new Promise<VerificationRunResult>((resolve, reject) => {
		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
		let head = "";
		let tail = "";
		let truncated = false;
		let timedOut = false;
		let settled = false;
		let forceKillTimer: NodeJS.Timeout | undefined;
		const append = (chunk: string) => {
			if (!chunk) return;
			if (!truncated) {
				const combined = head + chunk;
				if (combined.length <= OUTPUT_LIMIT) {
					head = combined;
					return;
				}
				truncated = true;
				tail = combined.slice(-TAIL_LIMIT);
				head = combined.slice(0, HEAD_LIMIT);
				return;
			}
			tail += chunk;
			if (tail.length > TAIL_LIMIT) {
				tail = tail.slice(-TAIL_LIMIT);
			}
		};
		const formatOutput = () => (truncated ? `${head}${TRUNCATION_MARKER}${tail}` : head).trim();
		const scheduleForceKill = () => {
			if (forceKillTimer) return;
			forceKillTimer = setTimeout(() => {
				if (!settled) terminateChild(child.pid, (sig) => child.kill(sig), "SIGKILL");
			}, FORCE_KILL_DELAY_MS);
			forceKillTimer.unref();
		};
		const cleanup = () => {
			clearTimeout(timer);
			if (forceKillTimer) clearTimeout(forceKillTimer);
			options.signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			terminateChild(child.pid, (sig) => child.kill(sig), "SIGTERM");
			scheduleForceKill();
			if (!settled) {
				settled = true;
				cleanup();
				reject(new Error("Verification cancelled"));
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			terminateChild(child.pid, (sig) => child.kill(sig), "SIGTERM");
			scheduleForceKill();
		}, options.timeoutMs);
		options.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.on("data", (chunk: Buffer) => append(stdoutDecoder.write(chunk)));
		child.stderr?.on("data", (chunk: Buffer) => append(stderrDecoder.write(chunk)));
		child.once("error", (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		});
		child.once("close", (code, signal) => {
			if (settled) return;
			settled = true;
			cleanup();
			append(stdoutDecoder.end());
			append(stderrDecoder.end());
			const exitCode = timedOut ? 124 : (code ?? (signal ? 1 : 0));
			resolve({ exitCode, output: formatOutput(), truncated, timedOut });
		});
	});
}
