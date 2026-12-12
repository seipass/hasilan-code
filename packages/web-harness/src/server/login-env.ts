import { execFileSync } from "node:child_process";
import { delimiter } from "node:path";

const LOGIN_SHELL_ENV_NAMES = ["PATH", "__MISE_DIFF", "FNM_MULTISHELL_PATH", "JAVA_HOME"] as const;
type CapturedEnvName = (typeof LOGIN_SHELL_ENV_NAMES)[number];

const LOGIN_SHELL_TIMEOUT_MS = 4000;
const APPIMAGE_SCRUB_KEYS = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"] as const;

export function mergePathEntries(
	primary: string | undefined,
	secondary: string | undefined,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const sep = platform === "win32" ? ";" : ":";
	const seen = new Set<string>();
	const merged: string[] = [];
	const normalize = (entry: string) => (platform === "win32" ? entry.toLowerCase() : entry);
	for (const raw of [primary, secondary]) {
		if (!raw) continue;
		for (const part of raw.split(sep)) {
			const trimmed = part.trim();
			if (!trimmed) continue;
			const key = normalize(trimmed);
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push(trimmed);
		}
	}
	return merged.length > 0 ? merged.join(sep) : undefined;
}

export function applyLoginShellEnvironment(
	env: NodeJS.ProcessEnv,
	shellEnv: Partial<Record<CapturedEnvName, string>>,
	platform: NodeJS.Platform = process.platform,
): void {
	const shellPath = shellEnv.PATH;
	// Drop stale fnm multishell folders from previous probes when re-hydrating PATH.
	const multishell = shellPath ? shellEnv.FNM_MULTISHELL_PATH : undefined;
	const staleMultishell = multishell ? env.FNM_MULTISHELL_PATH : undefined;
	const stripStale = (pathValue: string | undefined): string | undefined => {
		if (!pathValue || !staleMultishell || staleMultishell === multishell) return pathValue;
		return pathValue
			.split(delimiter)
			.filter((entry) => entry !== staleMultishell && !entry.startsWith(`${staleMultishell}/`))
			.join(delimiter);
	};

	const mergedPath = mergePathEntries(stripStale(shellPath), stripStale(env.PATH), platform);
	if (mergedPath) env.PATH = mergedPath;

	// __MISE_DIFF must travel with the login shell's PATH to prevent `mise x` wrapper recursion.
	if (shellPath && shellEnv.__MISE_DIFF) {
		env.__MISE_DIFF = shellEnv.__MISE_DIFF;
	}
	if (multishell) {
		env.FNM_MULTISHELL_PATH = multishell;
	}
	if (!env.JAVA_HOME && shellEnv.JAVA_HOME) {
		env.JAVA_HOME = shellEnv.JAVA_HOME;
	}
}

export function parseCapturedEnvOutput(output: string): Partial<Record<CapturedEnvName, string>> {
	const result: Partial<Record<CapturedEnvName, string>> = {};
	const markerStart = "__HASILAN_ENV_START__";
	const markerEnd = "__HASILAN_ENV_END__";
	const startIdx = output.indexOf(markerStart);
	const endIdx = output.indexOf(markerEnd, startIdx === -1 ? 0 : startIdx + markerStart.length);
	if (startIdx === -1 || endIdx === -1) return result;
	const payload = output.slice(startIdx + markerStart.length, endIdx);
	for (const record of payload.split("\0")) {
		const eq = record.indexOf("=");
		if (eq <= 0) continue;
		const key = record.slice(0, eq) as CapturedEnvName;
		const value = record.slice(eq + 1);
		if ((LOGIN_SHELL_ENV_NAMES as readonly string[]).includes(key) && value.length > 0) {
			result[key] = value;
		}
	}
	return result;
}

let hydratedOnce = false;

/**
 * Hydrates PATH and toolchain env vars (`__MISE_DIFF`, `FNM_MULTISHELL_PATH`, `JAVA_HOME`)
 * from the user's POSIX login shell when launched from desktop/systemd/launchd contexts.
 */
export function hydrateProcessEnvironment(env: NodeJS.ProcessEnv = process.env): void {
	if (hydratedOnce || process.platform === "win32") return;
	hydratedOnce = true;
	const shell = env.SHELL?.trim() || "/bin/sh";
	if (!shell.startsWith("/")) return;
	const captureScript = [
		'printf "__HASILAN_ENV_START__"',
		"for k in PATH __MISE_DIFF FNM_MULTISHELL_PATH JAVA_HOME; do",
		'  v=$(printenv "$k" 2>/dev/null || true)',
		'  [ -n "$v" ] && printf "%s=%s\\0" "$k" "$v"',
		"done",
		'printf "__HASILAN_ENV_END__"',
	].join("; ");
	try {
		const output = execFileSync(shell, ["-lc", captureScript], {
			encoding: "utf8",
			timeout: LOGIN_SHELL_TIMEOUT_MS,
			stdio: ["ignore", "pipe", "ignore"],
			env,
		});
		const captured = parseCapturedEnvOutput(output);
		applyLoginShellEnvironment(env, captured);
	} catch {
		// Non-fatal: keep existing process environment if login shell is slow or restricted.
	}
}

/**
 * Scrubs AppImage mount-only variables (especially `LD_LIBRARY_PATH` pointing inside `APPDIR`)
 * before spawning external CLI agents so child binaries do not load mismatched shared libraries.
 */
export function scrubExternalAgentEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	overrides?: Record<string, string>,
): NodeJS.ProcessEnv {
	const next: NodeJS.ProcessEnv = { ...baseEnv };
	const appDir = next.APPDIR;
	if (appDir && next.LD_LIBRARY_PATH) {
		const filtered = next.LD_LIBRARY_PATH.split(":")
			.filter((entry) => entry && entry !== appDir && !entry.startsWith(`${appDir}/`))
			.join(":");
		if (filtered) next.LD_LIBRARY_PATH = filtered;
		else delete next.LD_LIBRARY_PATH;
	}
	for (const key of APPIMAGE_SCRUB_KEYS) {
		delete next[key];
	}
	if (overrides) {
		for (const [key, value] of Object.entries(overrides)) {
			next[key] = value;
		}
	}
	return next;
}
