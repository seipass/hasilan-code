import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { McpOAuthClientSummary, McpOAuthPendingSummary, McpOAuthStatus } from "../../shared/mcp-server.ts";
import type { DeviceTokenScope, DeviceTokenStore } from "../device-tokens.ts";
import { HttpError, sendJson } from "../http-host.ts";
import { isTailscaleAddress } from "../network.ts";

const OAUTH_ACCESS_TOKEN_TTL_SEC = 24 * 60 * 60;
const OAUTH_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;
const OAUTH_AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const MAX_REGISTERED_CLIENTS = 200;
const MAX_REFRESH_GRANTS = 500;
const MAX_PENDING_AUTHORIZATIONS = 20;
const MAX_OAUTH_BODY_BYTES = 64 * 1024;
const PENDING_COOKIE_NAME = "hcode_oauth_pending";

const SUPPORTED_SCOPES = ["mcp:full", "mcp:read-only", "mcp:approve-only"] as const;
const FORBIDDEN_REDIRECT_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);
const TRUSTED_WEB_AI_HOSTS = new Set([
	"chatgpt.com",
	"chat.openai.com",
	"gemini.google.com",
	"vertexaisearch.cloud.google.com",
	"claude.ai",
]);
const TRUSTED_NATIVE_SCHEMES = new Set(["cursor:", "vscode:", "claude:", "antigravity:", "windsurf:"]);
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;

export const OAUTH_CLIENT_PRESETS = {
	chatgpt: [
		"https://chatgpt.com/connector_platform_oauth_redirect",
		"https://chat.openai.com/connector_platform_oauth_redirect",
	],
	gemini: ["https://vertexaisearch.cloud.google.com/oauth-redirect", "https://gemini.google.com/oauth-redirect"],
} as const;

/** Bounded in-memory sliding-window rate limiter to protect public Funnel endpoints from abuse. */
export class SlidingWindowLimiter {
	private readonly windowMs: number;
	private readonly maxHits: number;
	private readonly maxKeys: number;
	private readonly buckets = new Map<string, number[]>();

	constructor(windowMs: number, maxHits: number, maxKeys = 1024) {
		this.windowMs = windowMs;
		this.maxHits = maxHits;
		this.maxKeys = maxKeys;
	}

	check(key: string, now = Date.now()): { readonly allowed: boolean; readonly retryAfterSec: number } {
		const cutoff = now - this.windowMs;
		const existing = this.buckets.get(key);
		const recent = existing ? existing.filter((ts) => ts > cutoff) : [];
		if (recent.length >= this.maxHits) {
			const retryAfterMs = Math.max(1_000, recent[0]! + this.windowMs - now);
			this.buckets.set(key, recent);
			return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
		}
		recent.push(now);
		if (!this.buckets.has(key) && this.buckets.size >= this.maxKeys) {
			const oldestKey = this.buckets.keys().next().value;
			if (oldestKey !== undefined) this.buckets.delete(oldestKey);
		}
		this.buckets.set(key, recent);
		return { allowed: true, retryAfterSec: 0 };
	}

	prune(now = Date.now()): void {
		const cutoff = now - this.windowMs;
		for (const [key, list] of this.buckets) {
			const recent = list.filter((ts) => ts > cutoff);
			if (recent.length === 0) this.buckets.delete(key);
			else this.buckets.set(key, recent);
		}
	}

	clear(): void {
		this.buckets.clear();
	}
}

export function extractClientRateKey(request: IncomingMessage): string {
	const xff = request.headers["x-forwarded-for"];
	const raw = Array.isArray(xff) ? xff[0] : xff;
	if (raw) {
		const parts = raw
			.split(",")
			.map((p) => p.trim())
			.filter(Boolean);
		const hop = parts[0];
		if (hop) return hop;
	}
	return request.socket.remoteAddress ?? "unknown";
}

type TokenEndpointAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

interface StoredOAuthClient {
	readonly clientId: string;
	readonly clientSecretHash?: string;
	readonly clientName: string;
	readonly redirectUris: readonly string[];
	readonly tokenEndpointAuthMethod: TokenEndpointAuthMethod;
	readonly createdAt: string;
}

interface StoredOAuthRefreshGrant {
	readonly id: string;
	readonly refreshTokenHash: string;
	readonly clientId: string;
	readonly clientName: string;
	readonly deviceTokenId: string;
	readonly scope: DeviceTokenScope;
	readonly resource?: string;
	readonly createdAt: string;
	readonly expiresAt: string;
}

interface StoredOAuthFile {
	readonly version: 1;
	readonly clients: readonly StoredOAuthClient[];
	readonly grants: readonly StoredOAuthRefreshGrant[];
}

interface PendingOAuthAuthorization {
	readonly id: string;
	readonly csrfNonce: string;
	readonly userCode: string;
	readonly clientId: string;
	readonly clientName: string;
	readonly redirectUri: string;
	readonly requestedScope: DeviceTokenScope;
	readonly state?: string;
	readonly codeChallenge?: string;
	readonly resource?: string;
	readonly origin: string;
	readonly createdAt: number;
	readonly expiresAt: number;
	status: "pending" | "approved" | "denied";
	redirectTarget?: string;
}

interface IssuedAuthCode {
	readonly codeHash: string;
	readonly clientId: string;
	readonly clientName: string;
	readonly redirectUri: string;
	readonly scope: DeviceTokenScope;
	readonly codeChallenge?: string;
	readonly resource?: string;
	readonly expiresAt: number;
	consumed: boolean;
	issuedDeviceTokenId?: string;
	issuedGrantId?: string;
}

export interface OAuthRequestContext {
	readonly publicOrigin: string;
	readonly getAuthenticatedScope: () => DeviceTokenScope | undefined;
	readonly isHttps: boolean;
}

export interface McpOAuthServerOptions {
	readonly agentDir: string;
	readonly getDeviceTokens: () => DeviceTokenStore | undefined;
	readonly isEnabled: () => boolean;
	readonly isDynamicRegistrationAllowed?: () => boolean;
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Base64Url(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("base64url");
}

function safeEqualString(a: string, b: string): boolean {
	const aBuf = Buffer.from(a, "utf8");
	const bBuf = Buffer.from(b, "utf8");
	return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidDeviceScope(value: unknown): value is DeviceTokenScope {
	return value === "read-only" || value === "approve-only" || value === "full";
}

function parseOAuthScopeToDeviceScope(rawScope: string | undefined): DeviceTokenScope {
	if (!rawScope) return "full";
	const parts = rawScope.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return "full";
	if (parts.includes("mcp:full") || parts.includes("full")) return "full";
	if (parts.includes("mcp:approve-only") || parts.includes("approve-only")) return "approve-only";
	if (parts.includes("mcp:read-only") || parts.includes("read-only")) return "read-only";
	return "full";
}

function formatOAuthScope(scope: DeviceTokenScope): string {
	return `mcp:${scope}`;
}

function escapeHtml(raw: string): string {
	return raw
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function generateUserCode(): string {
	const num = randomInt(0, 1_000_000);
	const padded = String(num).padStart(6, "0");
	return `${padded.slice(0, 3)}-${padded.slice(3)}`;
}

function normalizeUserCode(input: string): string {
	return input.replace(/[\s-]+/g, "").trim();
}

function getCookieValue(request: IncomingMessage, name: string): string | undefined {
	const raw = request.headers.cookie;
	if (!raw) return undefined;
	for (const part of raw.split(";")) {
		const idx = part.indexOf("=");
		if (idx === -1) continue;
		if (part.slice(0, idx).trim() === name) {
			return part.slice(idx + 1).trim();
		}
	}
	return undefined;
}

export function isAllowedOAuthRedirectUri(rawUri: string): boolean {
	if (!rawUri || rawUri.length > 2048 || /[\r\n\0]/.test(rawUri)) return false;
	let parsed: URL;
	try {
		parsed = new URL(rawUri);
	} catch {
		return false;
	}
	if (parsed.hash) return false;
	const proto = parsed.protocol.toLowerCase();
	if (FORBIDDEN_REDIRECT_SCHEMES.has(proto)) return false;
	if (proto === "https:") return Boolean(parsed.hostname);
	if (proto === "http:") {
		const host = parsed.hostname.toLowerCase();
		return (
			host === "127.0.0.1" ||
			host === "localhost" ||
			host === "[::1]" ||
			host === "::1" ||
			isTailscaleAddress(host) ||
			host.endsWith(".ts.net")
		);
	}
	// Allow custom native application schemes (e.g. cursor://, vscode://, claude://, myapp://).
	return /^[a-z][a-z0-9+.-]*:$/.test(proto);
}

export function isTrustedOAuthRedirectUri(rawUri: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(rawUri);
	} catch {
		return false;
	}
	const proto = parsed.protocol.toLowerCase();
	if (TRUSTED_NATIVE_SCHEMES.has(proto)) return true;
	const host = parsed.hostname.toLowerCase();
	if (proto === "https:" && TRUSTED_WEB_AI_HOSTS.has(host)) return true;
	if (
		(proto === "http:" || proto === "https:") &&
		(host === "127.0.0.1" ||
			host === "localhost" ||
			host === "[::1]" ||
			host === "::1" ||
			isTailscaleAddress(host) ||
			host.endsWith(".ts.net"))
	) {
		return true;
	}
	return false;
}

export function isAllowedCorsOrigin(originHeader: string | undefined, publicOrigin: string): string | undefined {
	if (!originHeader) return undefined;
	const trimmed = originHeader.trim();
	if (trimmed === publicOrigin) return trimmed;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return undefined;
	}
	if (parsed.origin !== trimmed) return undefined;
	const host = parsed.hostname.toLowerCase();
	if (parsed.protocol === "https:" && TRUSTED_WEB_AI_HOSTS.has(host)) {
		return trimmed;
	}
	if (
		(parsed.protocol === "http:" || parsed.protocol === "https:") &&
		(host === "127.0.0.1" ||
			host === "localhost" ||
			host === "[::1]" ||
			host === "::1" ||
			isTailscaleAddress(host) ||
			host.endsWith(".ts.net"))
	) {
		return trimmed;
	}
	return undefined;
}

export function buildMcpCorsHeaders(request: IncomingMessage, publicOrigin: string): Record<string, string> {
	const allowed = isAllowedCorsOrigin(request.headers.origin, publicOrigin);
	if (!allowed) return {};
	return {
		"Access-Control-Allow-Origin": allowed,
		Vary: "Origin",
		"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
		"Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, MCP-Protocol-Version, MCP-Session-Id",
		"Access-Control-Expose-Headers": "MCP-Session-Id, WWW-Authenticate",
	};
}

function isMatchingResourceIndicator(resource: string | undefined, publicOrigin: string): boolean {
	if (!resource) return true;
	let parsed: URL;
	try {
		parsed = new URL(resource);
	} catch {
		return false;
	}
	const cleanPath = parsed.pathname.replace(/\/+$/, "");
	const expected = new URL(publicOrigin);
	return parsed.origin === expected.origin && (cleanPath === "" || cleanPath === "/api/mcp");
}

function buildRedirectUrl(baseUri: string, params: Record<string, string | undefined>): string {
	const url = new URL(baseUri);
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined) url.searchParams.set(key, value);
	}
	return url.toString();
}

async function readBoundedBody(request: IncomingMessage, maxBytes = MAX_OAUTH_BODY_BYTES): Promise<string> {
	const declared = request.headers["content-length"];
	if (declared !== undefined && Number(declared) > maxBytes) {
		request.resume();
		throw new HttpError(413, "OAuth request payload is too large");
	}
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of request) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > maxBytes) {
			throw new HttpError(413, "OAuth request payload is too large");
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

async function readFormOrJsonParams(request: IncomingMessage): Promise<Record<string, string>> {
	const contentType = (request.headers["content-type"] ?? "").toLowerCase();
	const raw = await readBoundedBody(request);
	if (contentType.includes("application/json")) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw) as unknown;
		} catch {
			throw new HttpError(400, "Invalid JSON payload");
		}
		if (!isObjectRecord(parsed)) throw new HttpError(400, "Invalid JSON object");
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (typeof v === "string") out[k] = v;
		}
		return out;
	}
	const params = new URLSearchParams(raw);
	const out: Record<string, string> = {};
	for (const [k, v] of params.entries()) {
		out[k] = v;
	}
	return out;
}

function sendOAuthError(
	response: ServerResponse,
	status: number,
	error: string,
	description: string,
	extraHeaders?: Record<string, string>,
): void {
	const bytes = Buffer.from(JSON.stringify({ error, error_description: description }), "utf8");
	response.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": bytes.length,
		"Cache-Control": "no-store",
		Pragma: "no-cache",
		"X-Content-Type-Options": "nosniff",
		...extraHeaders,
	});
	response.end(bytes);
}

function sendOAuthJson(
	response: ServerResponse,
	status: number,
	data: unknown,
	extraHeaders?: Record<string, string>,
): void {
	const bytes = Buffer.from(JSON.stringify(data), "utf8");
	response.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": bytes.length,
		"Cache-Control": "no-store",
		Pragma: "no-cache",
		"X-Content-Type-Options": "nosniff",
		...extraHeaders,
	});
	response.end(bytes);
}

function sendOAuthHtml(
	response: ServerResponse,
	status: number,
	html: string,
	extraHeaders?: Record<string, string>,
): void {
	const bytes = Buffer.from(html, "utf8");
	// Omit `form-action` so Chromium/Firefox allow the post-approval 303 redirect to the client's redirect_uri.
	response.writeHead(status, {
		"Content-Type": "text/html; charset=utf-8",
		"Content-Length": bytes.length,
		"Cache-Control": "no-store",
		Pragma: "no-cache",
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
		"X-Frame-Options": "DENY",
		"Content-Security-Policy":
			"default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
		...extraHeaders,
	});
	response.end(bytes);
}

const CONSENT_POLL_SCRIPT = `(function () {
	var root = document.getElementById("hcode-oauth-root");
	if (!root) return;
	var pendingId = root.getAttribute("data-pending-id");
	var statusEl = document.getElementById("hcode-oauth-poll-status");
	if (!pendingId) return;
	var timer = window.setInterval(function () {
		fetch("/oauth/authorize/status?id=" + encodeURIComponent(pendingId), { credentials: "same-origin" })
			.then(function (res) {
				if (!res.ok) return null;
				return res.json();
			})
			.then(function (data) {
				if (!data) return;
				if (data.redirectTarget) {
					window.clearInterval(timer);
					if (statusEl) statusEl.textContent = "承認を検出しました。クライアントへ戻っています…";
					window.location.href = data.redirectTarget;
				}
			})
			.catch(function () {});
	}, 1500);
})();
`;

function renderConsentPage(options: {
	readonly pending: PendingOAuthAuthorization;
	readonly ownerAuthenticated: boolean;
	readonly errorMessage?: string;
}): string {
	const { pending, ownerAuthenticated, errorMessage } = options;
	const scopeLabel = (scope: DeviceTokenScope) => {
		if (scope === "read-only") return "読み取り専用（read-only）";
		if (scope === "approve-only") return "承認のみ（approve-only）";
		return "フルアクセス（full）";
	};
	const checked = (scope: DeviceTokenScope) => (pending.requestedScope === scope ? " checked" : "");
	return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>hCode MCP 接続の承認</title>
<style>
  :root { color-scheme: dark light; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #111318; color: #e8ecf1; display: grid; place-items: center; min-height: 100vh; padding: 20px; box-sizing: border-box; }
  .card { width: min(500px, 100%); background: #1a1e26; border: 1px solid #2d3545; border-radius: 14px; padding: 22px; box-shadow: 0 18px 48px rgba(0,0,0,0.45); display: grid; gap: 14px; }
  h1 { margin: 0; font-size: 18px; }
  p { margin: 0; font-size: 13px; color: #a8b3c7; line-height: 1.55; }
  .meta { background: #12161d; border: 1px solid #2a3242; border-radius: 10px; padding: 12px; display: grid; gap: 6px; font-size: 12px; }
  .meta code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #e8ecf1; word-break: break-all; }
  .code-box { background: #121d2b; border: 1px solid #2d5580; border-radius: 10px; padding: 12px 14px; display: grid; gap: 6px; }
  .user-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 24px; font-weight: 700; letter-spacing: 0.14em; color: #7cc4ff; }
  .scopes { display: grid; gap: 6px; }
  .scope-opt { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border: 1px solid #2a3242; border-radius: 8px; font-size: 13px; cursor: pointer; background: #141820; }
  .field { display: grid; gap: 6px; font-size: 12px; color: #c7d0e0; }
  input[type="password"] { padding: 9px 10px; border-radius: 8px; border: 1px solid #344055; background: #0f1319; color: #e8ecf1; font-family: ui-monospace, monospace; font-size: 13px; }
  .actions { display: flex; gap: 10px; flex-wrap: wrap; }
  button { padding: 9px 14px; border-radius: 8px; border: 1px solid #3a465c; background: #232a37; color: #e8ecf1; font-size: 13px; font-weight: 600; cursor: pointer; }
  button.primary { background: #2f7ae5; border-color: #3f88ee; color: #fff; }
  .error { background: #33191e; border: 1px solid #7d2e3c; color: #ffb4c0; border-radius: 8px; padding: 10px 12px; font-size: 12px; }
  .hint { font-size: 12px; color: #8c99b0; }
</style>
</head>
<body>
<main class="card" id="hcode-oauth-root" data-pending-id="${escapeHtml(pending.id)}">
  <h1>hCode MCP サーバーへの接続を承認</h1>
  <p>外部の AI クライアントが Hasilan Code (hCode) の MCP サーバーへ OAuth 2.1 接続を要求しています。</p>
  <div class="meta">
    <div>クライアント: <strong>${escapeHtml(pending.clientName)}</strong></div>
    <div>リダイレクト先: <code>${escapeHtml(pending.redirectUri)}</code></div>
    <div>要求権限: <strong>${escapeHtml(scopeLabel(pending.requestedScope))}</strong></div>
  </div>
  ${
		!isTrustedOAuthRedirectUri(pending.redirectUri)
			? `<div class="error" role="alert">警告: リダイレクト先ドメインは既知の AI クライアント（ChatGPT / Gemini / Claude / ローカル）に一致しません。心当たりのない接続要求は「拒否」してください。</div>`
			: ""
  }
  ${errorMessage ? `<div class="error" role="alert">${escapeHtml(errorMessage)}</div>` : ""}
  ${
		!ownerAuthenticated
			? `<div class="code-box">
    <div style="font-size:12px;color:#b8d7f5;">方法 1: hCode 本体から 1 クリック承認（おすすめ）</div>
    <div class="user-code">${escapeHtml(pending.userCode)}</div>
    <p id="hcode-oauth-poll-status" style="color:#b8d7f5;">hCode の「設定 &gt; MCP」または <code>hsc mcp oauth approve ${escapeHtml(pending.userCode)}</code> で承認すると自動で接続が完了します。</p>
  </div>`
			: ""
  }
  <form method="POST" action="/oauth/authorize" style="display:grid;gap:12px;">
    <input type="hidden" name="pending_id" value="${escapeHtml(pending.id)}" />
    <input type="hidden" name="csrf_nonce" value="${escapeHtml(pending.csrfNonce)}" />
    <div class="scopes">
      <label class="scope-opt"><input type="radio" name="scope" value="full"${checked("full")} /> フルアクセス（full）— すべての MCP 操作を許可</label>
      <label class="scope-opt"><input type="radio" name="scope" value="approve-only"${checked("approve-only")} /> 承認のみ（approve-only）— 閲覧・承認応答・停止のみ</label>
      <label class="scope-opt"><input type="radio" name="scope" value="read-only"${checked("read-only")} /> 読み取り専用（read-only）— 閲覧のみ</label>
    </div>
    ${
			!ownerAuthenticated
				? `<label class="field">
      <span>方法 2: フル権限のデバイストークン（<code>hct_...</code>）で直接承認</span>
      <input type="password" name="owner_token" autocomplete="off" placeholder="hct_..." />
    </label>`
				: ""
		}
    <div class="actions">
      <button type="submit" name="decision" value="approve" class="primary">承認して接続</button>
      <button type="submit" name="decision" value="deny">拒否</button>
    </div>
  </form>
  ${!ownerAuthenticated ? `<p class="hint">セキュリティ保護のため、Tailnet 上の未承認ブラウザだけではトークンを発行できません。</p>` : ""}
</main>
${!ownerAuthenticated ? `<script src="/oauth/consent.js"></script>` : ""}
</body>
</html>`;
}

function renderSimpleErrorPage(title: string, message: string): string {
	return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #111318; color: #e8ecf1; display: grid; place-items: center; min-height: 100vh; padding: 20px; }
  .card { width: min(460px, 100%); background: #1a1e26; border: 1px solid #3a262c; border-radius: 12px; padding: 20px; display: grid; gap: 10px; }
  h1 { margin: 0; font-size: 17px; color: #ffb4c0; }
  p { margin: 0; font-size: 13px; color: #c7d0e0; line-height: 1.5; }
</style>
</head>
<body>
<main class="card">
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
</main>
</body>
</html>`;
}

function parseStoredFile(raw: unknown): { clients: StoredOAuthClient[]; grants: StoredOAuthRefreshGrant[] } {
	if (!isObjectRecord(raw) || raw.version !== 1) return { clients: [], grants: [] };
	const clients: StoredOAuthClient[] = [];
	if (Array.isArray(raw.clients)) {
		for (const item of raw.clients) {
			if (!isObjectRecord(item)) continue;
			if (
				typeof item.clientId === "string" &&
				typeof item.clientName === "string" &&
				Array.isArray(item.redirectUris) &&
				item.redirectUris.every((u) => typeof u === "string") &&
				(item.tokenEndpointAuthMethod === "none" ||
					item.tokenEndpointAuthMethod === "client_secret_post" ||
					item.tokenEndpointAuthMethod === "client_secret_basic") &&
				typeof item.createdAt === "string"
			) {
				clients.push({
					clientId: item.clientId,
					...(typeof item.clientSecretHash === "string" ? { clientSecretHash: item.clientSecretHash } : {}),
					clientName: item.clientName,
					redirectUris: item.redirectUris,
					tokenEndpointAuthMethod: item.tokenEndpointAuthMethod,
					createdAt: item.createdAt,
				});
			}
		}
	}
	const grants: StoredOAuthRefreshGrant[] = [];
	const now = Date.now();
	if (Array.isArray(raw.grants)) {
		for (const item of raw.grants) {
			if (!isObjectRecord(item)) continue;
			if (
				typeof item.id === "string" &&
				typeof item.refreshTokenHash === "string" &&
				typeof item.clientId === "string" &&
				typeof item.clientName === "string" &&
				typeof item.deviceTokenId === "string" &&
				isValidDeviceScope(item.scope) &&
				typeof item.createdAt === "string" &&
				typeof item.expiresAt === "string" &&
				Date.parse(item.expiresAt) > now
			) {
				grants.push({
					id: item.id,
					refreshTokenHash: item.refreshTokenHash,
					clientId: item.clientId,
					clientName: item.clientName,
					deviceTokenId: item.deviceTokenId,
					scope: item.scope,
					...(typeof item.resource === "string" ? { resource: item.resource } : {}),
					createdAt: item.createdAt,
					expiresAt: item.expiresAt,
				});
			}
		}
	}
	return { clients, grants };
}

function normalizeOAuthPath(pathname: string): string {
	return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

export function isMcpOAuthPath(rawPathname: string): boolean {
	const pathname = normalizeOAuthPath(rawPathname);
	return (
		pathname === "/.well-known/oauth-protected-resource" ||
		pathname === "/.well-known/oauth-protected-resource/api/mcp" ||
		pathname === "/.well-known/oauth-authorization-server" ||
		pathname === "/.well-known/oauth-authorization-server/api/mcp" ||
		pathname === "/.well-known/openid-configuration" ||
		pathname === "/oauth/register" ||
		pathname === "/oauth/authorize" ||
		pathname === "/oauth/authorize/pending" ||
		pathname === "/oauth/authorize/status" ||
		pathname === "/oauth/consent.js" ||
		pathname === "/oauth/token" ||
		pathname === "/oauth/revoke"
	);
}

export class McpOAuthServer {
	private readonly filePath: string;
	private readonly getDeviceTokens: () => DeviceTokenStore | undefined;
	private readonly isEnabled: () => boolean;
	private readonly isDynamicRegistrationAllowed: () => boolean;
	private clients = new Map<string, StoredOAuthClient>();
	private grants = new Map<string, StoredOAuthRefreshGrant>();
	private readonly pending = new Map<string, PendingOAuthAuthorization>();
	private readonly authCodes = new Map<string, IssuedAuthCode>();
	private readonly registerLimiter = new SlidingWindowLimiter(10 * 60_000, 10);
	private readonly registerGlobalLimiter = new SlidingWindowLimiter(10 * 60_000, 30, 4);
	private readonly authorizeLimiter = new SlidingWindowLimiter(5 * 60_000, 20);
	private readonly tokenLimiter = new SlidingWindowLimiter(5 * 60_000, 40);
	private readonly ownerTokenFailLimiter = new SlidingWindowLimiter(15 * 60_000, 5);
	private persistChain: Promise<void> = Promise.resolve();
	private readonly pruneTimer: ReturnType<typeof setInterval>;

	constructor(options: McpOAuthServerOptions) {
		this.filePath = join(options.agentDir, "web-harness", "mcp-oauth.json");
		this.getDeviceTokens = options.getDeviceTokens;
		this.isEnabled = options.isEnabled;
		this.isDynamicRegistrationAllowed = options.isDynamicRegistrationAllowed ?? (() => true);
		this.loadSync();
		this.pruneTimer = setInterval(() => this.pruneExpired(), 60_000);
		this.pruneTimer.unref();
	}

	private loadSync(): void {
		if (!existsSync(this.filePath)) return;
		try {
			const parsed = parseStoredFile(JSON.parse(readFileSync(this.filePath, "utf8")) as unknown);
			this.clients = new Map(parsed.clients.map((c) => [c.clientId, c]));
			this.grants = new Map(parsed.grants.map((g) => [g.id, g]));
		} catch {
			this.clients.clear();
			this.grants.clear();
		}
	}

	private persist(): Promise<void> {
		const snapshot: StoredOAuthFile = {
			version: 1,
			clients: [...this.clients.values()],
			grants: [...this.grants.values()],
		};
		this.persistChain = this.persistChain.then(async () => {
			await mkdir(join(this.filePath, ".."), { recursive: true, mode: 0o700 });
			const temp = `${this.filePath}.${randomUUID()}.tmp`;
			try {
				await writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
				await rename(temp, this.filePath);
			} finally {
				await rm(temp, { force: true }).catch(() => undefined);
			}
		});
		return this.persistChain;
	}

	private pruneExpired(): void {
		const now = Date.now();
		for (const [id, entry] of this.pending) {
			if (entry.expiresAt <= now) this.pending.delete(id);
		}
		for (const [hash, code] of this.authCodes) {
			if (code.expiresAt <= now) this.authCodes.delete(hash);
		}
		let removedGrant = false;
		const store = this.getDeviceTokens();
		for (const [id, grant] of this.grants) {
			if (Date.parse(grant.expiresAt) <= now || (store && !store.has(grant.deviceTokenId))) {
				this.grants.delete(id);
				removedGrant = true;
			}
		}
		this.registerLimiter.prune(now);
		this.registerGlobalLimiter.prune(now);
		this.authorizeLimiter.prune(now);
		this.tokenLimiter.prune(now);
		this.ownerTokenFailLimiter.prune(now);
		if (removedGrant) void this.persist().catch(() => undefined);
	}

	getWwwAuthenticateHeader(publicOrigin: string): string {
		if (!this.isEnabled()) {
			return 'Bearer realm="hCode MCP"';
		}
		return `Bearer realm="hCode MCP", resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource/api/mcp"`;
	}

	getStatus(): McpOAuthStatus {
		this.pruneExpired();
		const pendingRequests: McpOAuthPendingSummary[] = [];
		for (const entry of this.pending.values()) {
			if (entry.status !== "pending") continue;
			pendingRequests.push({
				id: entry.id,
				userCode: entry.userCode,
				clientId: entry.clientId,
				clientName: entry.clientName,
				redirectUri: entry.redirectUri,
				trustedRedirect: isTrustedOAuthRedirectUri(entry.redirectUri),
				requestedScope: entry.requestedScope,
				createdAt: new Date(entry.createdAt).toISOString(),
				expiresAt: new Date(entry.expiresAt).toISOString(),
			});
		}
		const clients: McpOAuthClientSummary[] = [...this.clients.values()].map((client) => ({
			clientId: client.clientId,
			clientName: client.clientName,
			redirectUris: [...client.redirectUris],
			tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
			createdAt: client.createdAt,
		}));
		return {
			enabled: this.isEnabled(),
			allowDynamicRegistration: this.isDynamicRegistrationAllowed(),
			clientCount: this.clients.size,
			activeGrantCount: this.grants.size,
			clients,
			pendingRequests,
		};
	}

	async createStaticClient(options: { readonly name: string; readonly redirectUris: readonly string[] }): Promise<{
		readonly clientId: string;
		readonly clientSecret: string;
		readonly clientName: string;
		readonly redirectUris: readonly string[];
	}> {
		const trimmedName = options.name.trim().slice(0, 80);
		if (!trimmedName) {
			throw new HttpError(400, "クライアント名を入力してください。");
		}
		const normalizedUris = [...new Set(options.redirectUris.map((u) => u.trim()).filter(Boolean))];
		if (normalizedUris.length === 0 || normalizedUris.length > 10) {
			throw new HttpError(400, "有効なリダイレクト URI を 1〜10 件指定してください。");
		}
		for (const uri of normalizedUris) {
			if (!isAllowedOAuthRedirectUri(uri)) {
				throw new HttpError(400, `許可されていないリダイレクト URI です: ${uri}`);
			}
		}
		if (this.clients.size >= MAX_REGISTERED_CLIENTS) {
			const oldestKey = this.clients.keys().next().value;
			if (oldestKey) this.clients.delete(oldestKey);
		}
		const clientId = `hcc_${randomBytes(16).toString("base64url")}`;
		const clientSecret = `hcs_${randomBytes(24).toString("base64url")}`;
		const record: StoredOAuthClient = {
			clientId,
			clientSecretHash: sha256Hex(clientSecret),
			clientName: trimmedName,
			redirectUris: normalizedUris,
			tokenEndpointAuthMethod: "client_secret_post",
			createdAt: new Date().toISOString(),
		};
		this.clients.set(clientId, record);
		await this.persist();
		return {
			clientId,
			clientSecret,
			clientName: trimmedName,
			redirectUris: normalizedUris,
		};
	}

	async deleteClient(clientId: string): Promise<boolean> {
		if (!this.clients.delete(clientId)) return false;
		const store = this.getDeviceTokens();
		for (const [id, grant] of this.grants) {
			if (grant.clientId === clientId) {
				this.grants.delete(id);
				await store?.revoke(grant.deviceTokenId).catch(() => undefined);
			}
		}
		for (const [id, entry] of this.pending) {
			if (entry.clientId === clientId) this.pending.delete(id);
		}
		await this.persist();
		return true;
	}

	private mintAuthCode(pending: PendingOAuthAuthorization, scope: DeviceTokenScope): string {
		const rawCode = `hca_${randomBytes(32).toString("base64url")}`;
		const codeHash = sha256Hex(rawCode);
		this.authCodes.set(codeHash, {
			codeHash,
			clientId: pending.clientId,
			clientName: pending.clientName,
			redirectUri: pending.redirectUri,
			scope,
			...(pending.codeChallenge ? { codeChallenge: pending.codeChallenge } : {}),
			...(pending.resource ? { resource: pending.resource } : {}),
			expiresAt: Date.now() + OAUTH_AUTH_CODE_TTL_MS,
			consumed: false,
		});
		return rawCode;
	}

	decidePending(
		idOrUserCode: string,
		decision: "approve" | "deny",
		scopeOverride?: DeviceTokenScope,
	): McpOAuthPendingSummary | undefined {
		this.pruneExpired();
		const normalized = normalizeUserCode(idOrUserCode);
		let target = this.pending.get(idOrUserCode);
		if (!target) {
			for (const entry of this.pending.values()) {
				if (entry.status === "pending" && normalizeUserCode(entry.userCode) === normalized) {
					target = entry;
					break;
				}
			}
		}
		if (!target || target.status !== "pending") return undefined;

		if (decision === "deny") {
			target.status = "denied";
			target.redirectTarget = buildRedirectUrl(target.redirectUri, {
				error: "access_denied",
				error_description: "User denied the authorization request",
				state: target.state,
			});
		} else {
			const approvedScope = scopeOverride ?? target.requestedScope;
			const code = this.mintAuthCode(target, approvedScope);
			target.status = "approved";
			target.redirectTarget = buildRedirectUrl(target.redirectUri, {
				code,
				state: target.state,
			});
		}

		return {
			id: target.id,
			userCode: target.userCode,
			clientId: target.clientId,
			clientName: target.clientName,
			redirectUri: target.redirectUri,
			trustedRedirect: isTrustedOAuthRedirectUri(target.redirectUri),
			requestedScope: scopeOverride ?? target.requestedScope,
			createdAt: new Date(target.createdAt).toISOString(),
			expiresAt: new Date(target.expiresAt).toISOString(),
		};
	}

	private buildCorsHeaders(request: IncomingMessage, publicOrigin: string): Record<string, string> {
		const allowed = isAllowedCorsOrigin(request.headers.origin, publicOrigin);
		if (!allowed) return {};
		return {
			"Access-Control-Allow-Origin": allowed,
			Vary: "Origin",
			"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
			"Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version, MCP-Session-Id",
		};
	}

	private authenticateClient(
		request: IncomingMessage,
		params: Record<string, string>,
	):
		| { readonly kind: "ok"; readonly client: StoredOAuthClient }
		| { readonly kind: "error"; readonly error: string; readonly description: string; readonly status: number } {
		let clientId = params.client_id?.trim();
		let clientSecret = params.client_secret;

		const authHeader = request.headers.authorization;
		if (authHeader?.toLowerCase().startsWith("basic ")) {
			const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
			const sep = decoded.indexOf(":");
			if (sep !== -1) {
				clientId = decodeURIComponent(decoded.slice(0, sep));
				clientSecret = decodeURIComponent(decoded.slice(sep + 1));
			}
		}

		if (!clientId) {
			return { kind: "error", status: 400, error: "invalid_request", description: "client_id is required" };
		}
		const client = this.clients.get(clientId);
		if (!client) {
			return { kind: "error", status: 401, error: "invalid_client", description: "Unknown client_id" };
		}
		if (client.tokenEndpointAuthMethod !== "none") {
			if (!clientSecret || !client.clientSecretHash) {
				return {
					kind: "error",
					status: 401,
					error: "invalid_client",
					description: "Client authentication required",
				};
			}
			if (!safeEqualString(sha256Hex(clientSecret), client.clientSecretHash)) {
				return { kind: "error", status: 401, error: "invalid_client", description: "Invalid client_secret" };
			}
		}
		return { kind: "ok", client };
	}

	async handleRequest(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		context: OAuthRequestContext,
	): Promise<boolean> {
		const pathname = normalizeOAuthPath(url.pathname);
		if (!isMcpOAuthPath(pathname)) return false;
		if (!this.isEnabled()) return false;

		this.pruneExpired();
		const method = (request.method ?? "GET").toUpperCase();

		// 1. RFC 9728 Protected Resource Metadata
		if (
			pathname === "/.well-known/oauth-protected-resource" ||
			pathname === "/.well-known/oauth-protected-resource/api/mcp"
		) {
			const cors = this.buildCorsHeaders(request, context.publicOrigin);
			if (method === "OPTIONS") {
				response.writeHead(204, cors);
				response.end();
				return true;
			}
			if (method !== "GET" && method !== "HEAD") {
				throw new HttpError(405, "Method is not allowed");
			}
			sendOAuthJson(
				response,
				200,
				{
					resource: `${context.publicOrigin}/api/mcp`,
					authorization_servers: [context.publicOrigin],
					bearer_methods_supported: ["header"],
					scopes_supported: [...SUPPORTED_SCOPES],
					resource_name: "Hasilan Code (hCode) MCP Server",
				},
				cors,
			);
			return true;
		}

		// 2. RFC 8414 Authorization Server Metadata (+ OIDC discovery alias for web connectors)
		if (
			pathname === "/.well-known/oauth-authorization-server" ||
			pathname === "/.well-known/oauth-authorization-server/api/mcp" ||
			pathname === "/.well-known/openid-configuration"
		) {
			const cors = this.buildCorsHeaders(request, context.publicOrigin);
			if (method === "OPTIONS") {
				response.writeHead(204, cors);
				response.end();
				return true;
			}
			if (method !== "GET" && method !== "HEAD") {
				throw new HttpError(405, "Method is not allowed");
			}
			sendOAuthJson(
				response,
				200,
				{
					issuer: context.publicOrigin,
					authorization_endpoint: `${context.publicOrigin}/oauth/authorize`,
					token_endpoint: `${context.publicOrigin}/oauth/token`,
					...(this.isDynamicRegistrationAllowed()
						? { registration_endpoint: `${context.publicOrigin}/oauth/register` }
						: {}),
					revocation_endpoint: `${context.publicOrigin}/oauth/revoke`,
					response_types_supported: ["code"],
					response_modes_supported: ["query"],
					grant_types_supported: ["authorization_code", "refresh_token"],
					token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
					code_challenge_methods_supported: ["S256"],
					scopes_supported: [...SUPPORTED_SCOPES],
					client_id_metadata_document_supported: false,
				},
				cors,
			);
			return true;
		}

		// 3. RFC 7591 Dynamic Client Registration
		if (pathname === "/oauth/register") {
			const cors = this.buildCorsHeaders(request, context.publicOrigin);
			if (method === "OPTIONS") {
				response.writeHead(204, cors);
				response.end();
				return true;
			}
			if (method !== "POST") {
				throw new HttpError(405, "Method is not allowed");
			}
			await this.handleRegister(request, response, cors);
			return true;
		}

		// 4. Consent polling script (static same-origin JS)
		if (pathname === "/oauth/consent.js") {
			if (method !== "GET") throw new HttpError(405, "Method is not allowed");
			const bytes = Buffer.from(CONSENT_POLL_SCRIPT, "utf8");
			response.writeHead(200, {
				"Content-Type": "application/javascript; charset=utf-8",
				"Content-Length": bytes.length,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			});
			response.end(bytes);
			return true;
		}

		// 5. Authorization Endpoint (GET initiates, POST submits consent form)
		if (pathname === "/oauth/authorize") {
			if (method === "GET") {
				this.handleAuthorizeGet(request, response, url, context);
				return true;
			}
			if (method === "POST") {
				await this.handleAuthorizePost(request, response, context);
				return true;
			}
			throw new HttpError(405, "Method is not allowed");
		}

		if (pathname === "/oauth/authorize/pending") {
			if (method !== "GET") throw new HttpError(405, "Method is not allowed");
			this.handleAuthorizePending(request, response, url, context);
			return true;
		}

		if (pathname === "/oauth/authorize/status") {
			if (method !== "GET") throw new HttpError(405, "Method is not allowed");
			this.handleAuthorizeStatus(request, response, url);
			return true;
		}

		// 6. OAuth 2.1 Token Endpoint
		if (pathname === "/oauth/token") {
			const cors = this.buildCorsHeaders(request, context.publicOrigin);
			if (method === "OPTIONS") {
				response.writeHead(204, cors);
				response.end();
				return true;
			}
			if (method !== "POST") {
				throw new HttpError(405, "Method is not allowed");
			}
			await this.handleToken(request, response, cors);
			return true;
		}

		// 7. RFC 7009 Token Revocation Endpoint
		if (pathname === "/oauth/revoke") {
			const cors = this.buildCorsHeaders(request, context.publicOrigin);
			if (method === "OPTIONS") {
				response.writeHead(204, cors);
				response.end();
				return true;
			}
			if (method !== "POST") {
				throw new HttpError(405, "Method is not allowed");
			}
			await this.handleRevoke(request, response, cors);
			return true;
		}

		return false;
	}

	private async handleRegister(
		request: IncomingMessage,
		response: ServerResponse,
		cors: Record<string, string>,
	): Promise<void> {
		if (!this.isDynamicRegistrationAllowed()) {
			sendOAuthError(response, 403, "access_denied", "Dynamic client registration is disabled", cors);
			return;
		}
		const rateKey = extractClientRateKey(request);
		const ipLimit = this.registerLimiter.check(rateKey);
		const globalLimit = this.registerGlobalLimiter.check("global");
		if (!ipLimit.allowed || !globalLimit.allowed) {
			const retry = Math.max(ipLimit.retryAfterSec, globalLimit.retryAfterSec);
			sendOAuthError(response, 429, "temporarily_unavailable", "Too many registration requests", {
				...cors,
				"Retry-After": String(retry),
			});
			return;
		}
		const raw = await readBoundedBody(request);
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw) as unknown;
		} catch {
			sendOAuthError(response, 400, "invalid_client_metadata", "Request body must be valid JSON", cors);
			return;
		}
		if (!isObjectRecord(parsed)) {
			sendOAuthError(response, 400, "invalid_client_metadata", "Request body must be a JSON object", cors);
			return;
		}
		if (
			!Array.isArray(parsed.redirect_uris) ||
			parsed.redirect_uris.length === 0 ||
			parsed.redirect_uris.length > 10
		) {
			sendOAuthError(
				response,
				400,
				"invalid_redirect_uri",
				"redirect_uris must be a non-empty array (max 10)",
				cors,
			);
			return;
		}
		const redirectUris: string[] = [];
		for (const item of parsed.redirect_uris) {
			if (typeof item !== "string" || !isAllowedOAuthRedirectUri(item)) {
				sendOAuthError(response, 400, "invalid_redirect_uri", `Redirect URI is not allowed: ${String(item)}`, cors);
				return;
			}
			redirectUris.push(item);
		}

		const rawAuthMethod = parsed.token_endpoint_auth_method;
		let tokenEndpointAuthMethod: TokenEndpointAuthMethod = "none";
		if (rawAuthMethod !== undefined) {
			if (
				rawAuthMethod !== "none" &&
				rawAuthMethod !== "client_secret_post" &&
				rawAuthMethod !== "client_secret_basic"
			) {
				sendOAuthError(
					response,
					400,
					"invalid_client_metadata",
					"token_endpoint_auth_method must be none, client_secret_post, or client_secret_basic",
					cors,
				);
				return;
			}
			tokenEndpointAuthMethod = rawAuthMethod;
		}

		const rawName = typeof parsed.client_name === "string" ? parsed.client_name.trim() : "";
		const clientName = (rawName || "MCP Client").slice(0, 80);
		const clientId = `hcc_${randomBytes(16).toString("base64url")}`;
		const clientSecret =
			tokenEndpointAuthMethod !== "none" ? `hcs_${randomBytes(24).toString("base64url")}` : undefined;
		const createdAt = new Date().toISOString();

		// Evict oldest client if over cap
		if (this.clients.size >= MAX_REGISTERED_CLIENTS) {
			const oldestKey = this.clients.keys().next().value;
			if (oldestKey) this.clients.delete(oldestKey);
		}

		const record: StoredOAuthClient = {
			clientId,
			...(clientSecret ? { clientSecretHash: sha256Hex(clientSecret) } : {}),
			clientName,
			redirectUris,
			tokenEndpointAuthMethod,
			createdAt,
		};
		this.clients.set(clientId, record);
		await this.persist();

		sendOAuthJson(
			response,
			201,
			{
				client_id: clientId,
				...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
				client_id_issued_at: Math.floor(Date.now() / 1000),
				client_name: clientName,
				redirect_uris: redirectUris,
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: tokenEndpointAuthMethod,
			},
			cors,
		);
	}

	private handleAuthorizeGet(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		context: OAuthRequestContext,
	): void {
		const rateKey = extractClientRateKey(request);
		const authLimit = this.authorizeLimiter.check(rateKey);
		if (!authLimit.allowed) {
			sendOAuthHtml(
				response,
				429,
				renderSimpleErrorPage(
					"リクエストが多すぎます",
					"短時間に多数の認可リクエストが行われました。しばらく待ってから再度お試しください。",
				),
				{ "Retry-After": String(authLimit.retryAfterSec) },
			);
			return;
		}
		if (this.pending.size >= MAX_PENDING_AUTHORIZATIONS) {
			sendOAuthHtml(
				response,
				429,
				renderSimpleErrorPage(
					"承認待ちリクエストの上限に達しました",
					"hCode の「設定 > MCP」で既存の承認待ちリクエストを処理してから再度お試しください。",
				),
				{ "Retry-After": "30" },
			);
			return;
		}

		const clientId = url.searchParams.get("client_id")?.trim() ?? "";
		const redirectUri = url.searchParams.get("redirect_uri")?.trim() ?? "";
		const client = this.clients.get(clientId);

		// Per OAuth 2.1 Section 4.1.2.1: NEVER redirect when client_id or redirect_uri is invalid.
		if (!client || !client.redirectUris.includes(redirectUri)) {
			sendOAuthHtml(
				response,
				400,
				renderSimpleErrorPage(
					"OAuth リクエストが無効です",
					"未登録の client_id または許可されていない redirect_uri が指定されました。",
				),
			);
			return;
		}

		const state = url.searchParams.get("state") ?? undefined;
		const responseType = url.searchParams.get("response_type");
		const codeChallenge = url.searchParams.get("code_challenge")?.trim() ?? "";
		const codeChallengeMethod = url.searchParams.get("code_challenge_method")?.trim() ?? "";
		const resource = url.searchParams.get("resource")?.trim() || undefined;
		const requestedScope = parseOAuthScopeToDeviceScope(url.searchParams.get("scope") ?? undefined);

		const redirectError = (error: string, description: string) => {
			response.writeHead(303, {
				Location: buildRedirectUrl(redirectUri, { error, error_description: description, state }),
				"Cache-Control": "no-store",
			});
			response.end();
		};

		if (responseType !== "code") {
			redirectError("unsupported_response_type", "Only response_type=code is supported");
			return;
		}
		const isPublicClient = client.tokenEndpointAuthMethod === "none";
		if (isPublicClient || codeChallenge || codeChallengeMethod) {
			if (codeChallengeMethod !== "S256" || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
				redirectError("invalid_request", "PKCE with code_challenge_method=S256 is required");
				return;
			}
		}
		if (!isMatchingResourceIndicator(resource, context.publicOrigin)) {
			redirectError("invalid_target", "Requested resource does not match this MCP server");
			return;
		}

		const now = Date.now();
		const id = randomUUID();
		const csrfNonce = randomBytes(24).toString("base64url");
		const entry: PendingOAuthAuthorization = {
			id,
			csrfNonce,
			userCode: generateUserCode(),
			clientId: client.clientId,
			clientName: client.clientName,
			redirectUri,
			requestedScope,
			...(state !== undefined ? { state } : {}),
			...(codeChallenge ? { codeChallenge } : {}),
			...(resource ? { resource } : {}),
			origin: context.publicOrigin,
			createdAt: now,
			expiresAt: now + OAUTH_PENDING_TTL_MS,
			status: "pending",
		};
		this.pending.set(id, entry);

		const secureAttr = context.isHttps ? "; Secure" : "";
		response.writeHead(303, {
			Location: `/oauth/authorize/pending?id=${encodeURIComponent(id)}`,
			"Set-Cookie": `${PENDING_COOKIE_NAME}=${csrfNonce}; HttpOnly; SameSite=Lax; Path=/oauth; Max-Age=600${secureAttr}`,
			"Cache-Control": "no-store",
		});
		response.end();
	}

	private handleAuthorizePending(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		context: OAuthRequestContext,
	): void {
		const id = url.searchParams.get("id")?.trim() ?? "";
		const pending = this.pending.get(id);
		const cookieNonce = getCookieValue(request, PENDING_COOKIE_NAME);
		if (!pending || !cookieNonce || !safeEqualString(cookieNonce, pending.csrfNonce)) {
			sendOAuthHtml(
				response,
				400,
				renderSimpleErrorPage(
					"認可セッションが見つかりません",
					"この認証リクエストは期限切れか、すでに完了しています。AI クライアントから再度接続を開始してください。",
				),
			);
			return;
		}

		if (pending.status !== "pending" && pending.redirectTarget) {
			const target = pending.redirectTarget;
			this.pending.delete(pending.id);
			response.writeHead(303, { Location: target, "Cache-Control": "no-store" });
			response.end();
			return;
		}

		const ownerAuthenticated = context.getAuthenticatedScope() === "full";
		sendOAuthHtml(response, 200, renderConsentPage({ pending, ownerAuthenticated }));
	}

	private handleAuthorizeStatus(request: IncomingMessage, response: ServerResponse, url: URL): void {
		const id = url.searchParams.get("id")?.trim() ?? "";
		const pending = this.pending.get(id);
		const cookieNonce = getCookieValue(request, PENDING_COOKIE_NAME);
		if (!pending || !cookieNonce || !safeEqualString(cookieNonce, pending.csrfNonce)) {
			sendJson(response, 404, { error: "Pending authorization not found" });
			return;
		}
		if (pending.status !== "pending" && pending.redirectTarget) {
			const payload = { status: pending.status, redirectTarget: pending.redirectTarget };
			this.pending.delete(pending.id);
			sendJson(response, 200, payload);
			return;
		}
		sendJson(response, 200, { status: "pending" });
	}

	private async handleAuthorizePost(
		request: IncomingMessage,
		response: ServerResponse,
		context: OAuthRequestContext,
	): Promise<void> {
		const originHeader = request.headers.origin?.trim();
		if (originHeader && originHeader !== context.publicOrigin) {
			throw new HttpError(403, "Invalid Origin header for OAuth consent submission");
		}
		const params = await readFormOrJsonParams(request);
		const pendingId = params.pending_id?.trim() ?? "";
		const formNonce = params.csrf_nonce?.trim() ?? "";
		const cookieNonce = getCookieValue(request, PENDING_COOKIE_NAME);
		const pending = this.pending.get(pendingId);

		if (
			!pending ||
			pending.status !== "pending" ||
			!cookieNonce ||
			!safeEqualString(cookieNonce, pending.csrfNonce) ||
			!safeEqualString(formNonce, pending.csrfNonce)
		) {
			sendOAuthHtml(
				response,
				400,
				renderSimpleErrorPage(
					"認可セッションが無効です",
					"CSRF 検証または有効期限の確認に失敗しました。AI クライアントから再度接続を開始してください。",
				),
			);
			return;
		}

		const decision = params.decision === "approve" ? "approve" : "deny";
		if (decision === "deny") {
			this.pending.delete(pending.id);
			response.writeHead(303, {
				Location: buildRedirectUrl(pending.redirectUri, {
					error: "access_denied",
					error_description: "User denied the authorization request",
					state: pending.state,
				}),
				"Cache-Control": "no-store",
			});
			response.end();
			return;
		}

		const ownerAuthenticated = context.getAuthenticatedScope() === "full";
		let verifiedOwner = ownerAuthenticated;
		if (!verifiedOwner) {
			const submittedToken = params.owner_token?.trim();
			const store = this.getDeviceTokens();
			if (submittedToken && store) {
				const record = store.verify(submittedToken);
				if (record?.scope === "full") {
					verifiedOwner = true;
				}
			}
		}

		if (!verifiedOwner) {
			const rateKey = extractClientRateKey(request);
			const failLimit = this.ownerTokenFailLimiter.check(rateKey);
			if (!failLimit.allowed) {
				sendOAuthHtml(
					response,
					429,
					renderSimpleErrorPage(
						"認証試行回数が上限を超えました",
						"しばらく待ってから再度お試しいただくか、hCode 本体の「設定 > MCP」から承認してください。",
					),
					{ "Retry-After": String(failLimit.retryAfterSec) },
				);
				return;
			}
			sendOAuthHtml(
				response,
				403,
				renderConsentPage({
					pending,
					ownerAuthenticated: false,
					errorMessage:
						"承認に失敗しました。フル権限のデバイストークン（hct_...）を入力するか、hCode の「設定 > MCP」画面から承認してください。",
				}),
			);
			return;
		}

		const chosenScope: DeviceTokenScope = isValidDeviceScope(params.scope) ? params.scope : pending.requestedScope;
		const code = this.mintAuthCode(pending, chosenScope);
		this.pending.delete(pending.id);
		response.writeHead(303, {
			Location: buildRedirectUrl(pending.redirectUri, { code, state: pending.state }),
			"Cache-Control": "no-store",
		});
		response.end();
	}

	private async handleToken(
		request: IncomingMessage,
		response: ServerResponse,
		cors: Record<string, string>,
	): Promise<void> {
		const rateKey = extractClientRateKey(request);
		const tokenLimit = this.tokenLimiter.check(rateKey);
		if (!tokenLimit.allowed) {
			sendOAuthError(response, 429, "temporarily_unavailable", "Too many token requests", {
				...cors,
				"Retry-After": String(tokenLimit.retryAfterSec),
			});
			return;
		}
		const params = await readFormOrJsonParams(request);
		const authResult = this.authenticateClient(request, params);
		if (authResult.kind === "error") {
			sendOAuthError(response, authResult.status, authResult.error, authResult.description, cors);
			return;
		}
		const { client } = authResult;
		const grantType = params.grant_type?.trim();
		const store = this.getDeviceTokens();
		if (!store) {
			sendOAuthError(response, 503, "server_error", "Device token store is unavailable", cors);
			return;
		}

		if (grantType === "authorization_code") {
			const rawCode = params.code?.trim() ?? "";
			const redirectUri = params.redirect_uri?.trim() ?? "";
			const codeVerifier = params.code_verifier?.trim() ?? "";
			if (!rawCode || !redirectUri) {
				sendOAuthError(response, 400, "invalid_request", "code and redirect_uri are required", cors);
				return;
			}
			const codeRecord = this.authCodes.get(sha256Hex(rawCode));
			if (!codeRecord || codeRecord.expiresAt <= Date.now()) {
				sendOAuthError(response, 400, "invalid_grant", "Authorization code is invalid or expired", cors);
				return;
			}
			if (codeRecord.consumed) {
				// OAuth 2.1 replay mitigation: revoke previously issued tokens for this authorization code.
				if (codeRecord.issuedDeviceTokenId) {
					await store.revoke(codeRecord.issuedDeviceTokenId).catch(() => undefined);
				}
				if (codeRecord.issuedGrantId) {
					this.grants.delete(codeRecord.issuedGrantId);
					await this.persist().catch(() => undefined);
				}
				this.authCodes.delete(codeRecord.codeHash);
				sendOAuthError(response, 400, "invalid_grant", "Authorization code was already used", cors);
				return;
			}
			if (codeRecord.clientId !== client.clientId || codeRecord.redirectUri !== redirectUri) {
				sendOAuthError(
					response,
					400,
					"invalid_grant",
					"Authorization code does not match client or redirect_uri",
					cors,
				);
				return;
			}
			const pkceRequired = client.tokenEndpointAuthMethod === "none" || Boolean(codeRecord.codeChallenge);
			if (pkceRequired) {
				if (!codeVerifier || !codeRecord.codeChallenge || !PKCE_VERIFIER_RE.test(codeVerifier)) {
					sendOAuthError(response, 400, "invalid_grant", "Valid PKCE code_verifier is required", cors);
					return;
				}
				const computedChallenge = sha256Base64Url(codeVerifier);
				if (!safeEqualString(computedChallenge, codeRecord.codeChallenge)) {
					sendOAuthError(response, 400, "invalid_grant", "PKCE code_verifier verification failed", cors);
					return;
				}
			}
			if (params.resource && codeRecord.resource && params.resource.trim() !== codeRecord.resource) {
				sendOAuthError(response, 400, "invalid_target", "Requested resource does not match authorization", cors);
				return;
			}

			const accessExpiresAt = new Date(Date.now() + OAUTH_ACCESS_TOKEN_TTL_SEC * 1000).toISOString();
			const issued = await store.issue(`OAuth: ${client.clientName}`, codeRecord.scope, {
				expiresAt: accessExpiresAt,
				source: "oauth",
			});

			const refreshToken = `hcr_${randomBytes(32).toString("base64url")}`;
			const grantId = randomUUID();
			if (this.grants.size >= MAX_REFRESH_GRANTS) {
				const oldestKey = this.grants.keys().next().value;
				if (oldestKey) this.grants.delete(oldestKey);
			}
			this.grants.set(grantId, {
				id: grantId,
				refreshTokenHash: sha256Hex(refreshToken),
				clientId: client.clientId,
				clientName: client.clientName,
				deviceTokenId: issued.record.id,
				scope: codeRecord.scope,
				...(codeRecord.resource ? { resource: codeRecord.resource } : {}),
				createdAt: new Date().toISOString(),
				expiresAt: new Date(Date.now() + OAUTH_REFRESH_TOKEN_TTL_MS).toISOString(),
			});
			codeRecord.consumed = true;
			codeRecord.issuedDeviceTokenId = issued.record.id;
			codeRecord.issuedGrantId = grantId;
			await this.persist();

			sendOAuthJson(
				response,
				200,
				{
					access_token: issued.token,
					token_type: "Bearer",
					expires_in: OAUTH_ACCESS_TOKEN_TTL_SEC,
					refresh_token: refreshToken,
					scope: formatOAuthScope(codeRecord.scope),
				},
				cors,
			);
			return;
		}

		if (grantType === "refresh_token") {
			const rawRefresh = params.refresh_token?.trim() ?? "";
			if (!rawRefresh.startsWith("hcr_")) {
				sendOAuthError(response, 400, "invalid_grant", "Invalid refresh_token", cors);
				return;
			}
			const hash = sha256Hex(rawRefresh);
			let matched: StoredOAuthRefreshGrant | undefined;
			for (const entry of this.grants.values()) {
				if (safeEqualString(entry.refreshTokenHash, hash)) {
					matched = entry;
				}
			}
			if (!matched || matched.clientId !== client.clientId || Date.parse(matched.expiresAt) <= Date.now()) {
				sendOAuthError(response, 400, "invalid_grant", "Refresh token is invalid or expired", cors);
				return;
			}
			if (!store.has(matched.deviceTokenId)) {
				// Revoked by the user from device tokens management.
				this.grants.delete(matched.id);
				await this.persist();
				sendOAuthError(response, 400, "invalid_grant", "Grant has been revoked", cors);
				return;
			}

			// Rotate access token and refresh token atomically
			await store.revoke(matched.deviceTokenId).catch(() => undefined);
			const nextExpiresAt = new Date(Date.now() + OAUTH_ACCESS_TOKEN_TTL_SEC * 1000).toISOString();
			const nextIssued = await store.issue(`OAuth: ${client.clientName}`, matched.scope, {
				expiresAt: nextExpiresAt,
				source: "oauth",
			});
			const nextRefreshToken = `hcr_${randomBytes(32).toString("base64url")}`;
			this.grants.set(matched.id, {
				...matched,
				refreshTokenHash: sha256Hex(nextRefreshToken),
				deviceTokenId: nextIssued.record.id,
				expiresAt: new Date(Date.now() + OAUTH_REFRESH_TOKEN_TTL_MS).toISOString(),
			});
			await this.persist();

			sendOAuthJson(
				response,
				200,
				{
					access_token: nextIssued.token,
					token_type: "Bearer",
					expires_in: OAUTH_ACCESS_TOKEN_TTL_SEC,
					refresh_token: nextRefreshToken,
					scope: formatOAuthScope(matched.scope),
				},
				cors,
			);
			return;
		}

		sendOAuthError(
			response,
			400,
			"unsupported_grant_type",
			"Supported grant_types: authorization_code, refresh_token",
			cors,
		);
	}

	private async handleRevoke(
		request: IncomingMessage,
		response: ServerResponse,
		cors: Record<string, string>,
	): Promise<void> {
		const params = await readFormOrJsonParams(request);
		const rawToken = params.token?.trim() ?? "";
		const store = this.getDeviceTokens();
		if (rawToken && store) {
			if (rawToken.startsWith("hct_")) {
				const revokedId = await store.revokeByRawToken(rawToken);
				if (revokedId) {
					let changed = false;
					for (const [id, grant] of this.grants) {
						if (grant.deviceTokenId === revokedId) {
							this.grants.delete(id);
							changed = true;
						}
					}
					if (changed) await this.persist();
				}
			} else if (rawToken.startsWith("hcr_")) {
				const hash = sha256Hex(rawToken);
				for (const [id, grant] of this.grants) {
					if (safeEqualString(grant.refreshTokenHash, hash)) {
						this.grants.delete(id);
						await store.revoke(grant.deviceTokenId).catch(() => undefined);
						await this.persist();
						break;
					}
				}
			}
		}
		// Per RFC 7009 Section 2.2: always return 200 OK even if token was unknown/already revoked.
		sendOAuthJson(response, 200, { revoked: true }, cors);
	}

	dispose(): void {
		clearInterval(this.pruneTimer);
		this.pending.clear();
		this.authCodes.clear();
		this.registerLimiter.clear();
		this.registerGlobalLimiter.clear();
		this.authorizeLimiter.clear();
		this.tokenLimiter.clear();
		this.ownerTokenFailLimiter.clear();
	}
}
