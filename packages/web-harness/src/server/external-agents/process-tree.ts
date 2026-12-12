import { type ChildProcess, execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface PosixProcessIdentity {
	readonly pid: number;
	readonly ppid: number;
	readonly startTime: string;
	readonly state?: string;
}

export interface LinuxCgroupLease {
	readonly cgroupPath: string;
	readonly procsPath: string;
	readonly kill: () => void;
	readonly cleanup: () => void;
}

const CGROUP_LEAF_PREFIX = "hasilan-agent-";

export function parseUnifiedCgroupPath(contents: string): string | undefined {
	for (const line of contents.split(/\r?\n/)) {
		if (!line.startsWith("0::")) continue;
		const rel = line.slice(3).trim();
		if (rel.startsWith("/")) return rel;
	}
	return undefined;
}

function isSafeCgroupPath(rel: string): boolean {
	if (!rel.startsWith("/")) return false;
	const parts = rel.split("/").filter(Boolean);
	return parts.every((part) => part !== "." && part !== "..");
}

function findCgroup2MountPoint(): string | undefined {
	try {
		const mountInfo = readFileSync("/proc/self/mountinfo", "utf8");
		for (const line of mountInfo.split(/\r?\n/)) {
			const sep = line.indexOf(" - ");
			if (sep === -1) continue;
			const left = line.slice(0, sep).split(" ");
			const right = line.slice(sep + 3).split(" ");
			if (right[0] === "cgroup2" && left[4]) {
				return left[4].replace(/\\040/g, " ");
			}
		}
	} catch {
		// Non-Linux or /proc unavailable.
	}
	return undefined;
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

export function sweepStaleLinuxCgroupSiblings(parentDir: string): void {
	try {
		for (const entry of readdirSync(parentDir)) {
			if (!entry.startsWith(CGROUP_LEAF_PREFIX)) continue;
			const match = /^hasilan-agent-(\d+)-/.exec(entry);
			const ownerPid = match ? Number(match[1]) : undefined;
			if (ownerPid && ownerPid !== process.pid && isProcessAlive(ownerPid)) continue;
			const siblingPath = join(parentDir, entry);
			try {
				const events = readFileSync(join(siblingPath, "cgroup.events"), "utf8");
				if (/^populated 0$/m.test(events)) {
					rmdirSync(siblingPath);
				}
			} catch {
				// Best-effort cleanup.
			}
		}
	} catch {
		// Ignore sweep failures.
	}
}

/**
 * Attempts to allocate a dedicated Linux cgroup v2 leaf for a spawned child process.
 * When writable, `cgroup.kill` atomically terminates the entire descendant tree.
 */
export function tryCreateLinuxCgroupLease(): LinuxCgroupLease | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		const mount = findCgroup2MountPoint();
		if (!mount) return undefined;
		const rel = parseUnifiedCgroupPath(readFileSync("/proc/self/cgroup", "utf8"));
		if (!rel || !isSafeCgroupPath(rel)) return undefined;
		const parentDir = join(mount, rel);
		sweepStaleLinuxCgroupSiblings(parentDir);
		const cgroupPath = join(parentDir, `${CGROUP_LEAF_PREFIX}${process.pid}-${randomUUID().slice(0, 8)}`);
		mkdirSync(cgroupPath);
		const procsPath = join(cgroupPath, "cgroup.procs");
		const killPath = join(cgroupPath, "cgroup.kill");
		try {
			accessSync(procsPath, constants.W_OK);
			accessSync(killPath, constants.W_OK);
		} catch {
			try {
				rmdirSync(cgroupPath);
			} catch {
				// Ignore cleanup error.
			}
			return undefined;
		}
		return {
			cgroupPath,
			procsPath,
			kill: () => {
				try {
					writeFileSync(killPath, "1\n");
				} catch (error) {
					if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
						throw error;
					}
				}
			},
			cleanup: () => {
				try {
					rmdirSync(cgroupPath);
				} catch {
					// Directory may still be populated briefly; future sweeps remove it.
				}
			},
		};
	} catch {
		return undefined;
	}
}

export function attachPidToLinuxCgroup(lease: LinuxCgroupLease | undefined, pid: number | undefined): boolean {
	if (!lease || !pid || pid <= 0) return false;
	try {
		writeFileSync(lease.procsPath, `${pid}\n`);
		return true;
	} catch {
		return false;
	}
}

function readLinuxProcessIdentity(pid: number): PosixProcessIdentity | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const closeParen = stat.lastIndexOf(")");
		if (closeParen === -1) return undefined;
		const rest = stat
			.slice(closeParen + 2)
			.trim()
			.split(/\s+/);
		const state = rest[0];
		const ppid = Number(rest[1]);
		const startTime = rest[19];
		if (!Number.isFinite(ppid) || !startTime) return undefined;
		return { pid, ppid, startTime, state };
	} catch {
		return undefined;
	}
}

function readLinuxChildPids(pid: number): number[] {
	const children = new Set<number>();
	try {
		const taskDir = `/proc/${pid}/task`;
		for (const tid of readdirSync(taskDir)) {
			try {
				const raw = readFileSync(join(taskDir, tid, "children"), "utf8").trim();
				if (!raw) continue;
				for (const token of raw.split(/\s+/)) {
					const childPid = Number(token);
					if (Number.isInteger(childPid) && childPid > 0) children.add(childPid);
				}
			} catch {
				// Thread may have exited.
			}
		}
	} catch {
		// Process may have exited.
	}
	return [...children];
}

function readPosixChildPids(pid: number): number[] {
	if (process.platform === "linux") return readLinuxChildPids(pid);
	try {
		const out = execFileSync("pgrep", ["-P", String(pid)], {
			encoding: "utf8",
			timeout: 1500,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return out
			.split(/\s+/)
			.map((token) => Number(token.trim()))
			.filter((n) => Number.isInteger(n) && n > 0);
	} catch {
		return [];
	}
}

export function capturePosixProcessTree(rootPid: number): PosixProcessIdentity[] {
	const visited = new Set<number>();
	const ledger: PosixProcessIdentity[] = [];
	const queue: number[] = [rootPid];
	while (queue.length > 0) {
		const pid = queue.shift()!;
		if (visited.has(pid)) continue;
		visited.add(pid);
		const identity =
			process.platform === "linux" ? readLinuxProcessIdentity(pid) : { pid, ppid: 0, startTime: "posix" };
		if (!identity) continue;
		if (identity.state === "Z") continue;
		ledger.push(identity);
		for (const childPid of readPosixChildPids(pid)) {
			if (!visited.has(childPid)) queue.push(childPid);
		}
	}
	return ledger;
}

function sameProcessIdentity(expected: PosixProcessIdentity): boolean {
	if (process.platform !== "linux") return true;
	const current = readLinuxProcessIdentity(expected.pid);
	return current !== undefined && current.startTime === expected.startTime && current.state !== "Z";
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			// Already exited.
		}
	}
}

function runWindowsTaskkill(pid: number): Promise<void> {
	return new Promise((resolve) => {
		const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
		const taskkill = join(systemRoot, "System32", "taskkill.exe");
		execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () => {
			resolve();
		});
	});
}

export interface TerminateProcessTreeOptions {
	readonly graceMs?: number;
	readonly detached?: boolean;
	readonly cgroupLease?: LinuxCgroupLease;
}

/**
 * Terminates a child process and its entire descendant tree across Linux, macOS, and Windows.
 */
export function terminateProcessTree(
	child: Pick<ChildProcess, "pid" | "kill">,
	options?: TerminateProcessTreeOptions,
): ReturnType<typeof setTimeout> | undefined {
	const pid = child.pid;
	const graceMs = options?.graceMs ?? 1500;
	if (!pid || pid <= 0) {
		try {
			child.kill("SIGTERM");
		} catch {
			// Ignore.
		}
		return undefined;
	}

	if (process.platform === "win32") {
		try {
			child.kill("SIGTERM");
		} catch {
			// Ignore.
		}
		void runWindowsTaskkill(pid);
		return undefined;
	}

	// Capture descendant ledger before signaling so forked children are tracked.
	const initialLedger = capturePosixProcessTree(pid);
	if (options?.detached) {
		signalProcessGroup(pid, "SIGTERM");
	} else {
		// Signal children bottom-up so parents don't respawn before children exit.
		for (let i = initialLedger.length - 1; i >= 0; i--) {
			const proc = initialLedger[i]!;
			if (!sameProcessIdentity(proc)) continue;
			try {
				process.kill(proc.pid, "SIGTERM");
			} catch {
				// Ignore.
			}
		}
	}

	const timer = setTimeout(() => {
		if (options?.cgroupLease) {
			try {
				options.cgroupLease.kill();
				options.cgroupLease.cleanup();
				return;
			} catch {
				// Fall through to POSIX tree SIGKILL.
			}
		}
		// Re-scan to catch fork-during-kill descendants.
		const latestLedger = capturePosixProcessTree(pid);
		const combined = new Map<number, PosixProcessIdentity>();
		for (const item of [...initialLedger, ...latestLedger]) {
			combined.set(item.pid, item);
		}
		if (options?.detached) {
			signalProcessGroup(pid, "SIGKILL");
		}
		const ordered = [...combined.values()].reverse();
		for (const proc of ordered) {
			if (!sameProcessIdentity(proc)) continue;
			try {
				process.kill(proc.pid, "SIGKILL");
			} catch {
				// Ignore.
			}
		}
	}, graceMs);
	timer.unref();
	return timer;
}
