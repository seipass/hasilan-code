import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { localOrigin } from "./protocol.ts";

export interface AttachedDaemon {
	pid: number;
	url: string;
	origin: string;
	launchUrl: string;
	activePluginIds?: readonly string[];
}

export function resolveDesktopAgentDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const configured = env.HASILAN_CODE_AGENT_DIR;
	if (!configured) return join(home, ".hasilan-code", "agent");
	const expanded =
		configured === "~"
			? home
			: configured.startsWith("~/") || configured.startsWith("~\\")
				? join(home, configured.slice(2))
				: configured;
	if (!isAbsolute(expanded)) throw new Error("HASILAN_CODE_AGENT_DIR must be an absolute path");
	return resolve(expanded);
}

function parseEndpoint(raw: unknown): { pid: number; url: string; origin: string; launchUrl: string } | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const rec = raw as Record<string, unknown>;
	if (
		rec.version !== 1 ||
		typeof rec.pid !== "number" ||
		!Number.isSafeInteger(rec.pid) ||
		rec.pid <= 0 ||
		typeof rec.url !== "string" ||
		typeof rec.launchUrl !== "string"
	) {
		return undefined;
	}
	try {
		const origin = localOrigin(rec.url);
		if (localOrigin(rec.launchUrl) !== origin) return undefined;
		return { pid: rec.pid, url: rec.url, origin, launchUrl: rec.launchUrl };
	} catch {
		return undefined;
	}
}

export async function discoverRunningDaemon(options?: {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
}): Promise<AttachedDaemon | undefined> {
	const env = options?.env ?? process.env;
	if (env.HASILAN_CODE_DESKTOP_NO_ATTACH === "1") return undefined;
	const agentDir = options?.agentDir ?? resolveDesktopAgentDir(env);
	const endpointPath = join(agentDir, "web-harness", "daemon-endpoint.json");
	let parsed: { pid: number; url: string; origin: string; launchUrl: string } | undefined;
	try {
		parsed = parseEndpoint(JSON.parse(await readFile(endpointPath, "utf8")) as unknown);
	} catch {
		return undefined;
	}
	if (!parsed) return undefined;

	const timeoutMs = options?.timeoutMs ?? 1500;
	try {
		const probe = await fetch(parsed.launchUrl, {
			method: "GET",
			redirect: "manual",
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (probe.status !== 303 && probe.status !== 200) return undefined;

		let activePluginIds: readonly string[] | undefined;
		try {
			const setCookie = probe.headers.get("set-cookie");
			const cookiePair = setCookie?.split(";")[0]?.trim();
			const profileRes = await fetch(`${parsed.origin}/api/plugin-profile`, {
				headers: cookiePair ? { Cookie: cookiePair } : undefined,
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (profileRes.ok) {
				const body = (await profileRes.json()) as { activeIds?: unknown };
				if (Array.isArray(body.activeIds) && body.activeIds.every((item) => typeof item === "string")) {
					activePluginIds = body.activeIds as string[];
				}
			}
		} catch {
			/* Keep default capabilities if profile fetch fails. */
		}
		return {
			pid: parsed.pid,
			url: parsed.url,
			origin: parsed.origin,
			launchUrl: parsed.launchUrl,
			activePluginIds,
		};
	} catch {
		return undefined;
	}
}
