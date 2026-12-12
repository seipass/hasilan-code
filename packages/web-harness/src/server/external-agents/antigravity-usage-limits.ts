import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

export interface AntigravityUsageWindow {
	id: string;
	kind: "session" | "weekly" | "other";
	label: string;
	usedPercent: number;
	resetsAt?: string;
	windowDurationMins?: number;
}

export type AntigravityUsageLimitsResult =
	| {
			available: true;
			checkedAt: string;
			windows: AntigravityUsageWindow[];
			accountEmail?: string;
	  }
	| {
			available: false;
			checkedAt: string;
			reason: "auth_required" | "update_required" | "probe_failed" | "unsupported";
			message: string;
			accountEmail?: string;
	  };

const WINDOWS: Record<string, { kind: "session" | "weekly"; label: string; mins: number }> = {
	"5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
	weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function clampPercent(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(100, Math.round(value)));
}

function parseSemver(version: string): [number, number, number] | undefined {
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (!match) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isAntigravityUsageSupportedVersion(version: string | null | undefined): boolean {
	if (!version) return true;
	const parsed = parseSemver(version);
	const min = parseSemver(ANTIGRAVITY_USAGE_MIN_VERSION)!;
	if (!parsed) return true;
	for (let i = 0; i < 3; i++) {
		if (parsed[i]! > min[i]!) return true;
		if (parsed[i]! < min[i]!) return false;
	}
	return true;
}

/**
 * Maps `agy usage --json` stdout into normalized quota windows.
 * Groups (e.g. Gemini vs Claude/GPT) are metered separately and preserved in labels.
 */
export function parseAntigravityUsageOutput(
	stdout: string,
	checkedAt = new Date().toISOString(),
	accountEmail?: string,
): AntigravityUsageLimitsResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		return {
			available: false,
			checkedAt,
			reason: "probe_failed",
			message: "Antigravity の利用上限を取得できませんでした。再試行してください。",
			...(accountEmail ? { accountEmail } : {}),
		};
	}

	const root = asRecord(parsed);
	const command = asRecord(root?.command);
	const data = asRecord(command?.data);
	const groups = Array.isArray(data?.groups) ? data.groups : undefined;

	if (root?.status !== "SUCCESS" || command?.name !== "usage" || !groups) {
		return {
			available: false,
			checkedAt,
			reason: "probe_failed",
			message: "Antigravity の利用上限を取得できませんでした。再試行してください。",
			...(accountEmail ? { accountEmail } : {}),
		};
	}

	const windows: AntigravityUsageWindow[] = [];
	for (const rawGroup of groups) {
		const group = asRecord(rawGroup);
		if (!group) continue;
		const groupName = typeof group.name === "string" && group.name.trim() ? group.name.trim() : "Antigravity";
		const buckets = Array.isArray(group.buckets) ? group.buckets : [];
		for (const rawBucket of buckets) {
			const bucket = asRecord(rawBucket);
			if (!bucket || typeof bucket.id !== "string") continue;
			const fraction = bucket.remaining_fraction;
			if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
			const winKey = typeof bucket.window === "string" ? bucket.window : "";
			const winSpec = WINDOWS[winKey];
			let resetsAt: string | undefined;
			if (typeof bucket.reset_time === "string" && bucket.reset_time.trim()) {
				const ts = Date.parse(bucket.reset_time);
				if (Number.isFinite(ts) && ts > 0) {
					resetsAt = new Date(ts).toISOString();
				}
			}
			const bucketLabel =
				winSpec?.label ?? (typeof bucket.name === "string" && bucket.name.trim() ? bucket.name.trim() : "Quota");
			windows.push({
				id: bucket.id,
				kind: winSpec?.kind ?? "other",
				label: `${groupName} · ${bucketLabel}`,
				usedPercent: clampPercent((1 - fraction) * 100),
				...(resetsAt ? { resetsAt } : {}),
				...(winSpec ? { windowDurationMins: winSpec.mins } : {}),
			});
		}
	}

	if (windows.length === 0) {
		return {
			available: false,
			checkedAt,
			reason: "probe_failed",
			message: "Antigravity から有効なクォータ情報が返されませんでした。",
			...(accountEmail ? { accountEmail } : {}),
		};
	}

	const order: Record<AntigravityUsageWindow["kind"], number> = { session: 0, weekly: 1, other: 2 };
	windows.sort((a, b) => order[a.kind] - order[b.kind] || a.label.localeCompare(b.label));

	return {
		available: true,
		checkedAt,
		windows,
		...(accountEmail ? { accountEmail } : {}),
	};
}

export async function readAntigravityAccountEmail(homeDir = homedir()): Promise<string | undefined> {
	const candidates = [
		join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
		join(homeDir, ".config", "antigravity", "antigravity-oauth-token"),
	];
	for (const tokenPath of candidates) {
		try {
			const raw = await readFile(tokenPath, "utf8");
			const parsed = asRecord(JSON.parse(raw));
			if (typeof parsed?.id_token_email === "string" && parsed.id_token_email.trim()) {
				return parsed.id_token_email.trim();
			}
		} catch {
			// Try next candidate.
		}
	}
	return undefined;
}

export async function probeAntigravityUsageLimits(options: {
	command: string;
	cwd?: string;
	env?: Record<string, string>;
	version?: string | null;
	timeoutMs?: number;
}): Promise<AntigravityUsageLimitsResult> {
	const checkedAt = new Date().toISOString();
	const accountEmail = await readAntigravityAccountEmail();

	if (!isAntigravityUsageSupportedVersion(options.version)) {
		return {
			available: false,
			checkedAt,
			reason: "update_required",
			message: `利用上限を確認するには Antigravity を ${ANTIGRAVITY_USAGE_MIN_VERSION} 以上に更新してください。`,
			...(accountEmail ? { accountEmail } : {}),
		};
	}

	const timeoutMs = options.timeoutMs ?? 20_000;
	return await new Promise<AntigravityUsageLimitsResult>((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;

		const child = spawn(options.command, ["usage", "--json"], {
			cwd: options.cwd ?? process.cwd(),
			env: { ...process.env, ...(options.env ?? {}) },
			stdio: ["ignore", "pipe", "pipe"],
		});

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill("SIGTERM");
			resolve({
				available: false,
				checkedAt,
				reason: "probe_failed",
				message: "Antigravity の利用上限取得がタイムアウトしました。",
				...(accountEmail ? { accountEmail } : {}),
			});
		}, timeoutMs);
		timer.unref();

		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < 256 * 1024) stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < 16 * 1024) stderr += chunk.toString("utf8");
		});
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({
				available: false,
				checkedAt,
				reason: "probe_failed",
				message: `Antigravity の実行に失敗しました: ${err.message}`,
				...(accountEmail ? { accountEmail } : {}),
			});
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) {
				resolve(parseAntigravityUsageOutput(stdout, checkedAt, accountEmail));
				return;
			}
			if (/please sign in/i.test(stderr)) {
				resolve({
					available: false,
					checkedAt,
					reason: "auth_required",
					message: "Google アカウントでサインインすると Antigravity の利用上限を確認できます。",
					...(accountEmail ? { accountEmail } : {}),
				});
				return;
			}
			if (/unexpected argument "usage"/i.test(stderr)) {
				resolve({
					available: false,
					checkedAt,
					reason: "update_required",
					message: `利用上限を確認するには Antigravity を ${ANTIGRAVITY_USAGE_MIN_VERSION} 以上に更新してください。`,
					...(accountEmail ? { accountEmail } : {}),
				});
				return;
			}
			resolve({
				available: false,
				checkedAt,
				reason: "probe_failed",
				message: "Antigravity の利用上限を取得できませんでした。再試行してください。",
				...(accountEmail ? { accountEmail } : {}),
			});
		});
	});
}
