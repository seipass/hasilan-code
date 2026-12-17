import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface DaemonEndpointRecord {
	version: 1;
	pid: number;
	url: string;
	launchUrl: string;
	startedAt: string;
}

export function daemonEndpointPath(agentDir: string): string {
	return join(agentDir, "web-harness", "daemon-endpoint.json");
}

function isLoopbackHttpUrl(value: string): boolean {
	try {
		const parsed = new URL(value);
		return parsed.protocol === "http:" && parsed.hostname === "127.0.0.1" && Boolean(parsed.port);
	} catch {
		return false;
	}
}

function parseEndpointRecord(raw: unknown): DaemonEndpointRecord | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const rec = raw as Record<string, unknown>;
	if (
		rec.version !== 1 ||
		typeof rec.pid !== "number" ||
		!Number.isSafeInteger(rec.pid) ||
		rec.pid <= 0 ||
		typeof rec.url !== "string" ||
		typeof rec.launchUrl !== "string" ||
		typeof rec.startedAt !== "string"
	) {
		return undefined;
	}
	if (!isLoopbackHttpUrl(rec.url) || !isLoopbackHttpUrl(rec.launchUrl)) return undefined;
	if (new URL(rec.url).origin !== new URL(rec.launchUrl).origin) return undefined;
	return {
		version: 1,
		pid: rec.pid,
		url: rec.url,
		launchUrl: rec.launchUrl,
		startedAt: rec.startedAt,
	};
}

export async function writeDaemonEndpoint(
	agentDir: string,
	endpoint: Pick<DaemonEndpointRecord, "url" | "launchUrl"> & { pid?: number },
): Promise<void> {
	const record: DaemonEndpointRecord = {
		version: 1,
		pid: endpoint.pid ?? process.pid,
		url: endpoint.url,
		launchUrl: endpoint.launchUrl,
		startedAt: new Date().toISOString(),
	};
	if (!parseEndpointRecord(record)) {
		throw new Error("Refusing to write non-loopback daemon endpoint");
	}
	const target = daemonEndpointPath(agentDir);
	await mkdir(join(agentDir, "web-harness"), { recursive: true, mode: 0o700 });
	const temp = `${target}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, JSON.stringify(record, null, 2), { mode: 0o600 });
		await rename(temp, target);
	} finally {
		await rm(temp, { force: true }).catch(() => {});
	}
}

export async function readDaemonEndpoint(agentDir: string): Promise<DaemonEndpointRecord | undefined> {
	try {
		const raw = JSON.parse(await readFile(daemonEndpointPath(agentDir), "utf8")) as unknown;
		return parseEndpointRecord(raw);
	} catch {
		return undefined;
	}
}

export async function removeDaemonEndpoint(agentDir: string, pid: number = process.pid): Promise<void> {
	const existing = await readDaemonEndpoint(agentDir);
	if (existing && existing.pid !== pid) return;
	await rm(daemonEndpointPath(agentDir), { force: true }).catch(() => {});
}
