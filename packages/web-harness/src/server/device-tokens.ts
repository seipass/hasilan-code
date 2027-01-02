import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";

export type DeviceTokenScope = "read-only" | "approve-only" | "full";

export const deviceTokenScopeSchema = Type.Union([
	Type.Literal("read-only"),
	Type.Literal("approve-only"),
	Type.Literal("full"),
]);

export const deviceTokenCreateSchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 120 }),
		scope: deviceTokenScopeSchema,
	},
	{ additionalProperties: false },
);

export interface DeviceTokenRecord {
	id: string;
	name: string;
	scope: DeviceTokenScope;
	createdAt: string;
	lastUsedAt?: string;
	expiresAt?: string;
	source?: "manual" | "oauth";
}

export interface IssueDeviceTokenOptions {
	readonly expiresAt?: string;
	readonly source?: "manual" | "oauth";
}

interface StoredDeviceToken extends DeviceTokenRecord {
	tokenHash: string;
}

interface StoredDeviceTokensFile {
	version: 1;
	tokens: StoredDeviceToken[];
}

function hashToken(rawToken: string): string {
	return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function equalHex(a: string, b: string): boolean {
	const aBuf = Buffer.from(a, "utf8");
	const bBuf = Buffer.from(b, "utf8");
	return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

function isValidScope(value: unknown): value is DeviceTokenScope {
	return value === "read-only" || value === "approve-only" || value === "full";
}

function parseStoredTokens(raw: unknown): StoredDeviceToken[] {
	if (!raw || typeof raw !== "object") return [];
	const rec = raw as Record<string, unknown>;
	if (rec.version !== 1 || !Array.isArray(rec.tokens)) return [];
	const valid: StoredDeviceToken[] = [];
	for (const entry of rec.tokens) {
		if (!entry || typeof entry !== "object") continue;
		const item = entry as Record<string, unknown>;
		if (
			typeof item.id === "string" &&
			typeof item.name === "string" &&
			isValidScope(item.scope) &&
			typeof item.tokenHash === "string" &&
			item.tokenHash.length === 64 &&
			typeof item.createdAt === "string"
		) {
			valid.push({
				id: item.id,
				name: item.name,
				scope: item.scope,
				tokenHash: item.tokenHash,
				createdAt: item.createdAt,
				...(typeof item.lastUsedAt === "string" ? { lastUsedAt: item.lastUsedAt } : {}),
				...(typeof item.expiresAt === "string" ? { expiresAt: item.expiresAt } : {}),
				...(item.source === "manual" || item.source === "oauth" ? { source: item.source } : {}),
			});
		}
	}
	return valid;
}

/**
 * Checks whether an authenticated device token with `scope` is allowed to invoke `method` on `pathname`.
 */
export function isRequestAllowedForScope(
	scope: DeviceTokenScope,
	method: string | undefined,
	pathname: string,
): boolean {
	if (scope === "full") return true;
	const normalizedMethod = (method ?? "GET").toUpperCase();
	if (normalizedMethod === "GET" || normalizedMethod === "HEAD" || normalizedMethod === "OPTIONS") {
		return true;
	}
	// Streamable HTTP MCP transport carries read-only and approve-only JSON-RPC calls over POST/DELETE;
	// the MCP server enforces the authenticated DeviceTokenScope on every tool/resource invocation.
	if (pathname === "/api/mcp" && (normalizedMethod === "POST" || normalizedMethod === "DELETE")) {
		return true;
	}
	if (scope === "read-only") return false;
	// approve-only: allow responding to approval surfaces and emergency-stopping a running session.
	if (normalizedMethod === "POST") {
		if (/^\/api\/sessions\/[^/]+\/surfaces\/[^/]+\/action$/.test(pathname)) return true;
		if (/^\/api\/sessions\/[^/]+\/abort$/.test(pathname)) return true;
	}
	return false;
}

export class DeviceTokenStore {
	private readonly filePath: string;
	private tokens: StoredDeviceToken[] = [];
	private persistChain: Promise<void> = Promise.resolve();

	constructor(agentDir: string) {
		this.filePath = join(agentDir, "web-harness", "device-tokens.json");
		this.loadSync();
	}

	private loadSync(): void {
		if (!existsSync(this.filePath)) {
			this.tokens = [];
			return;
		}
		try {
			const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
			this.tokens = parseStoredTokens(raw);
		} catch {
			this.tokens = [];
		}
	}

	private persist(): Promise<void> {
		const snapshot: StoredDeviceTokensFile = {
			version: 1,
			tokens: this.tokens.map((t) => ({ ...t })),
		};
		this.persistChain = this.persistChain.then(async () => {
			await mkdir(join(this.filePath, ".."), { recursive: true, mode: 0o700 });
			const temp = `${this.filePath}.${randomUUID()}.tmp`;
			try {
				await writeFile(temp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
				await rename(temp, this.filePath);
			} finally {
				await rm(temp, { force: true }).catch(() => {});
			}
		});
		return this.persistChain;
	}

	list(): DeviceTokenRecord[] {
		return this.tokens.map(({ tokenHash: _hash, ...meta }) => ({ ...meta }));
	}

	has(id: string): boolean {
		return this.tokens.some((entry) => entry.id === id);
	}

	async issue(
		name: string,
		scope: DeviceTokenScope,
		options?: IssueDeviceTokenOptions,
	): Promise<{ token: string; record: DeviceTokenRecord }> {
		const trimmed = name.trim();
		if (!trimmed) throw new Error("デバイス名を入力してください。");
		const token = `hct_${randomBytes(32).toString("base64url")}`;
		const stored: StoredDeviceToken = {
			id: randomUUID(),
			name: trimmed,
			scope,
			tokenHash: hashToken(token),
			createdAt: new Date().toISOString(),
			...(options?.expiresAt ? { expiresAt: options.expiresAt } : {}),
			...(options?.source ? { source: options.source } : {}),
		};
		this.tokens.push(stored);
		await this.persist();
		const { tokenHash: _hash, ...record } = stored;
		return { token, record };
	}

	verify(rawToken: string): DeviceTokenRecord | undefined {
		if (!rawToken.startsWith("hct_") || rawToken.length < 20) return undefined;
		const digest = hashToken(rawToken);
		let matched: StoredDeviceToken | undefined;
		for (const entry of this.tokens) {
			if (equalHex(entry.tokenHash, digest)) {
				matched = entry;
			}
		}
		if (!matched) return undefined;
		if (matched.expiresAt) {
			const expiryMs = Date.parse(matched.expiresAt);
			if (Number.isFinite(expiryMs) && expiryMs <= Date.now()) {
				return undefined;
			}
		}
		matched.lastUsedAt = new Date().toISOString();
		void this.persist().catch(() => {});
		const { tokenHash: _hash, ...record } = matched;
		return record;
	}

	async revokeByRawToken(rawToken: string): Promise<string | undefined> {
		if (!rawToken.startsWith("hct_") || rawToken.length < 20) return undefined;
		const digest = hashToken(rawToken);
		let matchedIndex = -1;
		for (let i = 0; i < this.tokens.length; i++) {
			if (equalHex(this.tokens[i].tokenHash, digest)) {
				matchedIndex = i;
			}
		}
		if (matchedIndex === -1) return undefined;
		const [removed] = this.tokens.splice(matchedIndex, 1);
		await this.persist();
		return removed.id;
	}

	async revoke(id: string): Promise<boolean> {
		const index = this.tokens.findIndex((entry) => entry.id === id);
		if (index === -1) return false;
		this.tokens.splice(index, 1);
		await this.persist();
		return true;
	}
}
