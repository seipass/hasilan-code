import { lookup as nodeDnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { ToolDefinition } from "@hasilan-code/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

export const WEB_FETCH_TIMEOUT_MS = 20_000;
export const WEB_FETCH_MAX_BYTES = 4 * 1024 * 1024;
export const WEB_FETCH_MAX_REDIRECTS = 5;
export const WEB_FETCH_DEFAULT_LIMIT = 200;
export const WEB_FETCH_CACHE_TTL_MS = 15 * 60 * 1000;
export const WEB_FETCH_CACHE_MAX_ENTRIES = 32;

export const webFetchSchema = Type.Object(
	{
		url: Type.String({ minLength: 1 }),
		offset: Type.Optional(Type.Integer({ minimum: 1 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
		raw: Type.Optional(Type.Boolean()),
		maxChars: Type.Optional(Type.Integer({ minimum: 1000, maximum: 100000 })),
	},
	{ additionalProperties: false },
);

export type WebFetchInput = Static<typeof webFetchSchema>;

export interface DnsAddress {
	address: string;
	family: number;
}

export type DnsResolver = (hostname: string) => Promise<readonly DnsAddress[]>;

export type WebFetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface WebFetchDetails {
	url: string;
	finalUrl: string;
	status: number;
	contentType: string;
	offset: number;
	limit: number;
	endLine: number;
	totalLines: number;
	nextOffset: number | null;
	truncated: boolean;
	cached: boolean;
	fallback?: "firecrawl";
}

interface CacheEntry {
	finalUrl: string;
	status: number;
	contentType: string;
	content: string;
	fallback?: "firecrawl";
	expiresAt: number;
}

export interface WebFetchServiceOptions {
	fetcher?: WebFetchFn;
	resolveHost?: DnsResolver;
	getFirecrawlKey?: () => string | undefined | Promise<string | undefined>;
	now?: () => number;
	timeoutMs?: number;
	maxBytes?: number;
	maxRedirects?: number;
	cacheTtlMs?: number;
	cacheMaxEntries?: number;
}

const defaultDnsResolver: DnsResolver = (hostname) => nodeDnsLookup(hostname, { all: true });

function parseIpv4(ip: string): number[] | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const value = Number(part);
		if (value < 0 || value > 255) return null;
		octets.push(value);
	}
	return octets;
}

function isBlockedIpv4(ip: string): boolean {
	const octets = parseIpv4(ip);
	if (!octets) return true;
	const [a, b] = octets;
	if (a === 0) return true; // 0.0.0.0/8 unspecified
	if (a === 10) return true; // 10.0.0.0/8 private
	if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
	if (a === 127) return true; // 127.0.0.0/8 loopback
	if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
	if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
	if (a >= 224) return true; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved & 255.255.255.255
	return false;
}

function expandIpv6(ip: string): number[] | null {
	let addr = ip.toLowerCase();
	const zoneIdx = addr.indexOf("%");
	if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

	// Handle trailing dotted IPv4 in IPv6 (e.g. ::ffff:127.0.0.1)
	const lastColon = addr.lastIndexOf(":");
	if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
		const ipv4 = parseIpv4(addr.slice(lastColon + 1));
		if (!ipv4) return null;
		const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
		const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
		addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
	}

	const halves = addr.split("::");
	if (halves.length > 2) return null;
	const left = halves[0] ? halves[0].split(":") : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
	if (missing < 0) return null;
	const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
	if (groups.length !== 8) return null;

	const values: number[] = [];
	for (const g of groups) {
		if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
		values.push(Number.parseInt(g, 16));
	}
	return values;
}

function isBlockedIpv6(ip: string): boolean {
	const groups = expandIpv6(ip);
	if (!groups) return true;
	const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
	// Unspecified ::, IPv4-compatible ::/96, loopback ::1
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
	// Unique local fc00::/7
	if ((g0 & 0xfe00) === 0xfc00) return true;
	// Link-local fe80::/10
	if ((g0 & 0xffc0) === 0xfe80) return true;
	// Multicast ff00::/8
	if ((g0 & 0xff00) === 0xff00) return true;
	// NAT64 well-known prefix 64:ff9b::/96
	if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
	// IPv4-mapped ::ffff:0:0/96
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
		const ipv4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
		return isBlockedIpv4(ipv4);
	}
	return false;
}

export function isBlockedIpAddress(address: string): boolean {
	const normalized = address.trim().replace(/^\[|\]$/g, "");
	const family = isIP(normalized);
	if (family === 4) return isBlockedIpv4(normalized);
	if (family === 6) return isBlockedIpv6(normalized);
	return true;
}

export async function validateFetchUrl(rawUrl: string, resolveHost: DnsResolver = defaultDnsResolver): Promise<URL> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error(`Invalid URL: ${rawUrl}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`Unsupported URL protocol "${parsed.protocol}"; only http: and https: are allowed`);
	}
	const rawHostname = parsed.hostname.replace(/^\[|\]$/g, "");
	if (!rawHostname) {
		throw new Error("URL hostname is empty");
	}
	if (isIP(rawHostname) !== 0) {
		if (isBlockedIpAddress(rawHostname)) {
			throw new Error(`Blocked SSRF target IP address: ${rawHostname}`);
		}
		return parsed;
	}
	const lower = rawHostname.toLowerCase();
	if (lower === "localhost" || lower.endsWith(".localhost")) {
		throw new Error(`Blocked SSRF target hostname: ${rawHostname}`);
	}
	const addresses = await resolveHost(rawHostname);
	if (addresses.length === 0) {
		throw new Error(`Could not resolve hostname: ${rawHostname}`);
	}
	for (const entry of addresses) {
		if (isBlockedIpAddress(entry.address)) {
			throw new Error(`Blocked SSRF target address ${entry.address} resolved from ${rawHostname}`);
		}
	}
	return parsed;
}

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	copy: "©",
	reg: "®",
	trade: "™",
	middot: "·",
	bull: "•",
	laquo: "«",
	raquo: "»",
	times: "×",
	divide: "÷",
};

function decodeHtmlEntities(text: string): string {
	return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
		if (entity.startsWith("#x") || entity.startsWith("#X")) {
			const code = Number.parseInt(entity.slice(2), 16);
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
		}
		if (entity.startsWith("#")) {
			const code = Number.parseInt(entity.slice(1), 10);
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
		}
		return NAMED_ENTITIES[entity.toLowerCase()] ?? full;
	});
}

function stripTags(html: string): string {
	return decodeHtmlEntities(html.replace(/<[^>]+>/g, ""));
}

function resolveHref(href: string, baseUrl?: string): string {
	const trimmed = decodeHtmlEntities(href.trim());
	if (!trimmed) return "";
	const lower = trimmed.toLowerCase();
	if (lower.startsWith("javascript:") || lower.startsWith("data:") || lower.startsWith("vbscript:")) return "";
	if (!baseUrl) return trimmed;
	try {
		return new URL(trimmed, baseUrl).href;
	} catch {
		return trimmed;
	}
}

function convertTableToMarkdown(tableHtml: string): string {
	const rows: string[][] = [];
	const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
	let rowMatch = rowRegex.exec(tableHtml);
	while (rowMatch !== null) {
		const cells: string[] = [];
		const cellRegex = /<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi;
		let cellMatch = cellRegex.exec(rowMatch[1]);
		while (cellMatch !== null) {
			const text = stripTags(cellMatch[2]).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
			cells.push(text);
			cellMatch = cellRegex.exec(rowMatch[1]);
		}
		if (cells.length > 0) rows.push(cells);
		rowMatch = rowRegex.exec(tableHtml);
	}
	if (rows.length === 0) return "";
	const colCount = Math.max(...rows.map((r) => r.length));
	const padRow = (r: string[]) => {
		const out = [...r];
		while (out.length < colCount) out.push("");
		return `| ${out.join(" | ")} |`;
	};
	const lines = [padRow(rows[0]), `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`];
	for (let i = 1; i < rows.length; i++) {
		lines.push(padRow(rows[i]));
	}
	return `\n\n${lines.join("\n")}\n\n`;
}

function convertListToMarkdown(listHtml: string, ordered: boolean): string {
	const items: string[] = [];
	const liRegex = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
	let match = liRegex.exec(listHtml);
	let index = 1;
	while (match !== null) {
		const content = match[1].replace(/\s+/g, " ").trim();
		const prefix = ordered ? `${index++}. ` : "- ";
		if (content) items.push(`${prefix}${content}`);
		match = liRegex.exec(listHtml);
	}
	return items.length > 0 ? `\n\n${items.join("\n")}\n\n` : "";
}

export function htmlToMarkdown(html: string, baseUrl?: string): string {
	let work = html;

	// Remove comments and non-content elements
	work = work.replace(/<!--[\s\S]*?-->/g, "");
	work = work.replace(/<(script|style|noscript|nav|footer|svg|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
	work = work.replace(/<(script|style|noscript|nav|footer|svg|iframe|object|embed)\b[^>]*\/>/gi, "");

	// Extract title if present to preserve it when helpful
	const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(work);
	const pageTitle = titleMatch ? stripTags(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

	// Strip head section after capturing title
	work = work.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "");

	// Protect <pre> blocks before inline/whitespace collapsing
	const codeBlocks: string[] = [];
	work = work.replace(
		/<pre\b[^>]*>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/gi,
		(_m, attrs: string, code: string) => {
			const langMatch = /class=["'][^"']*(?:language-|lang-)([a-zA-Z0-9_+-]+)/i.exec(attrs);
			const lang = langMatch ? langMatch[1] : "";
			const decoded = decodeHtmlEntities(code.replace(/<[^>]+>/g, ""))
				.replace(/\r\n/g, "\n")
				.replace(/\n$/, "");
			const idx = codeBlocks.length;
			codeBlocks.push(`\n\n\`\`\`${lang}\n${decoded}\n\`\`\`\n\n`);
			return `\u0000CODEBLOCK_${idx}\u0000`;
		},
	);
	work = work.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, code: string) => {
		const decoded = decodeHtmlEntities(code.replace(/<[^>]+>/g, ""))
			.replace(/\r\n/g, "\n")
			.replace(/\n$/, "");
		const idx = codeBlocks.length;
		codeBlocks.push(`\n\n\`\`\`\n${decoded}\n\`\`\`\n\n`);
		return `\u0000CODEBLOCK_${idx}\u0000`;
	});

	// Inline code (protect so decoded < / > inside code are not stripped as HTML tags)
	work = work.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, code: string) => {
		const decoded = decodeHtmlEntities(code.replace(/<[^>]+>/g, "")).trim();
		if (!decoded) return "";
		const idx = codeBlocks.length;
		codeBlocks.push(`\`${decoded}\``);
		return `\u0000CODEBLOCK_${idx}\u0000`;
	});

	// Links
	work = work.replace(/<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
		const label = stripTags(inner).replace(/\s+/g, " ").trim();
		const resolved = resolveHref(href, baseUrl);
		if (!label) return resolved ? `[${resolved}](${resolved})` : "";
		if (!resolved) return label;
		return `[${label}](${resolved})`;
	});

	// Headings
	work = work.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
		const hashes = "#".repeat(Number(level));
		const text = inner.replace(/\s+/g, " ").trim();
		return text ? `\n\n${hashes} ${text}\n\n` : "";
	});

	// Emphasis / Strong
	work = work.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t: string, inner: string) => {
		const text = inner.trim();
		return text ? `**${text}**` : "";
	});
	work = work.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t: string, inner: string) => {
		const text = inner.trim();
		return text ? `*${text}*` : "";
	});

	// Tables
	work = work.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_m, tableInner: string) =>
		convertTableToMarkdown(tableInner),
	);

	// Lists
	work = work.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_m, listInner: string) =>
		convertListToMarkdown(listInner, true),
	);
	work = work.replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (_m, listInner: string) =>
		convertListToMarkdown(listInner, false),
	);

	// Blockquotes
	work = work.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
		const text = stripTags(inner).trim();
		if (!text) return "";
		const quoted = text
			.split(/\r?\n/)
			.map((line) => `> ${line.trim()}`)
			.join("\n");
		return `\n\n${quoted}\n\n`;
	});

	// Structural breaks
	work = work.replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n");
	work = work.replace(/<br\b[^>]*\/?>/gi, "\n");
	work = work.replace(/<\/(p|div|section|article|header|main|aside|tr|li|dt|dd)>/gi, "\n\n");
	work = work.replace(/<(p|div|section|article|header|main|aside)\b[^>]*>/gi, "\n");

	// Strip all remaining tags and decode entities
	work = decodeHtmlEntities(work.replace(/<[^>]+>/g, ""));

	// Normalize whitespace outside code blocks
	work = work
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	// Restore protected code blocks
	work = work.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? "");
	work = work.replace(/\n{3,}/g, "\n\n").trim();

	if (pageTitle && !work.startsWith(`# ${pageTitle}`) && !work.includes(pageTitle)) {
		return work ? `# ${pageTitle}\n\n${work}` : `# ${pageTitle}`;
	}
	return work;
}

function isHtmlResponse(contentType: string, body: string): boolean {
	const lowerCt = contentType.toLowerCase();
	if (lowerCt.includes("text/html") || lowerCt.includes("application/xhtml+xml")) return true;
	if (lowerCt.includes("application/json") || lowerCt.includes("+json") || lowerCt.includes("text/markdown")) {
		return false;
	}
	if (!lowerCt || lowerCt.includes("application/octet-stream")) {
		const head = body.trimStart().slice(0, 64).toLowerCase();
		return head.startsWith("<!doctype html") || head.startsWith("<html");
	}
	return false;
}

function looksLikeJsShell(rawHtml: string, markdown: string): boolean {
	const stripped = markdown.trim();
	if (stripped.length < 120) return true;
	if (/enable javascript|requires javascript|javascript is required/i.test(stripped) && stripped.length < 400) {
		return true;
	}
	if (/<div\s+id=["'](?:root|app|__next)["'][^>]*>\s*<\/div>/i.test(rawHtml) && stripped.length < 300) {
		return true;
	}
	return false;
}

async function readResponseWithLimit(response: Response, maxBytes: number): Promise<string> {
	const contentLength = response.headers.get("content-length");
	if (contentLength) {
		const declared = Number(contentLength);
		if (Number.isFinite(declared) && declared > maxBytes) {
			throw new Error(`Response exceeds maximum size of ${maxBytes} bytes (Content-Length: ${declared})`);
		}
	}
	if (!response.body) {
		const buf = new Uint8Array(await response.arrayBuffer());
		if (buf.byteLength > maxBytes) {
			throw new Error(`Response exceeds maximum size of ${maxBytes} bytes`);
		}
		return new TextDecoder("utf-8").decode(buf);
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new Error(`Response exceeds maximum size of ${maxBytes} bytes`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder("utf-8").decode(combined);
}

function combineSignals(
	callerSignal: AbortSignal | undefined,
	timeoutMs: number,
): {
	signal: AbortSignal;
	cleanup: () => void;
} {
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort(new Error(`webfetch timed out after ${timeoutMs}ms`));
	}, timeoutMs);
	const onAbort = () => {
		controller.abort(callerSignal?.reason ?? new Error("webfetch aborted"));
	};
	if (callerSignal) {
		if (callerSignal.aborted) onAbort();
		else callerSignal.addEventListener("abort", onAbort, { once: true });
	}
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timer);
			callerSignal?.removeEventListener("abort", onAbort);
		},
	};
}

export class WebFetchService {
	private readonly fetcher: WebFetchFn;
	private readonly resolveHost: DnsResolver;
	private readonly getFirecrawlKey?: () => string | undefined | Promise<string | undefined>;
	private readonly now: () => number;
	private readonly timeoutMs: number;
	private readonly maxBytes: number;
	private readonly maxRedirects: number;
	private readonly cacheTtlMs: number;
	private readonly cacheMaxEntries: number;
	private readonly sessionCaches = new Map<string, Map<string, CacheEntry>>();

	constructor(options: WebFetchServiceOptions = {}) {
		this.fetcher = options.fetcher ?? ((url, init) => fetch(url, init));
		this.resolveHost = options.resolveHost ?? defaultDnsResolver;
		this.getFirecrawlKey = options.getFirecrawlKey;
		this.now = options.now ?? (() => Date.now());
		this.timeoutMs = options.timeoutMs ?? WEB_FETCH_TIMEOUT_MS;
		this.maxBytes = options.maxBytes ?? WEB_FETCH_MAX_BYTES;
		this.maxRedirects = options.maxRedirects ?? WEB_FETCH_MAX_REDIRECTS;
		this.cacheTtlMs = options.cacheTtlMs ?? WEB_FETCH_CACHE_TTL_MS;
		this.cacheMaxEntries = options.cacheMaxEntries ?? WEB_FETCH_CACHE_MAX_ENTRIES;
	}

	private getSessionCache(sessionId: string): Map<string, CacheEntry> {
		let cache = this.sessionCaches.get(sessionId);
		if (!cache) {
			cache = new Map();
			this.sessionCaches.set(sessionId, cache);
		}
		return cache;
	}

	private readCache(sessionId: string, key: string): CacheEntry | undefined {
		const cache = this.sessionCaches.get(sessionId);
		if (!cache) return undefined;
		const entry = cache.get(key);
		if (!entry) return undefined;
		if (this.now() >= entry.expiresAt) {
			cache.delete(key);
			return undefined;
		}
		// Refresh LRU position
		cache.delete(key);
		cache.set(key, entry);
		return entry;
	}

	private writeCache(sessionId: string, key: string, entry: CacheEntry): void {
		const cache = this.getSessionCache(sessionId);
		cache.delete(key);
		cache.set(key, entry);
		while (cache.size > this.cacheMaxEntries) {
			const oldest = cache.keys().next().value;
			if (oldest === undefined) break;
			cache.delete(oldest);
		}
	}

	closeSession(sessionId: string): void {
		this.sessionCaches.delete(sessionId);
	}

	clear(): void {
		this.sessionCaches.clear();
	}

	private async fetchWithSsrfGuard(
		initialUrl: URL,
		signal: AbortSignal,
	): Promise<{
		finalUrl: string;
		response: Response;
	}> {
		let currentUrl = initialUrl;
		for (let hop = 0; hop <= this.maxRedirects; hop++) {
			const validated = hop === 0 ? currentUrl : await validateFetchUrl(currentUrl.href, this.resolveHost);
			const response = await this.fetcher(validated.href, {
				method: "GET",
				redirect: "manual",
				signal,
				headers: {
					Accept: "text/html,application/xhtml+xml,text/markdown,application/json,text/plain;q=0.9,*/*;q=0.8",
				},
			});
			const isRedirect = response.status >= 300 && response.status < 400 && response.status !== 304;
			if (!isRedirect) {
				return { finalUrl: validated.href, response };
			}
			await response.body?.cancel().catch(() => undefined);
			const location = response.headers.get("location");
			if (!location) {
				throw new Error(`Redirect response (${response.status}) missing Location header`);
			}
			if (hop === this.maxRedirects) {
				throw new Error(`Too many redirects (exceeded maximum of ${this.maxRedirects})`);
			}
			currentUrl = new URL(location, validated.href);
		}
		throw new Error(`Too many redirects (exceeded maximum of ${this.maxRedirects})`);
	}

	private async tryFirecrawlFallback(url: string, signal: AbortSignal): Promise<string | undefined> {
		if (!this.getFirecrawlKey) return undefined;
		const key = await this.getFirecrawlKey();
		if (!key) return undefined;
		try {
			const response = await this.fetcher("https://api.firecrawl.dev/v2/scrape", {
				method: "POST",
				redirect: "manual",
				signal,
				headers: {
					Authorization: `Bearer ${key}`,
					"Content-Type": "application/json",
					Accept: "application/json",
				},
				body: JSON.stringify({ url, formats: ["markdown"] }),
			});
			if (!response.ok) return undefined;
			const rawJson = await readResponseWithLimit(response, this.maxBytes);
			const payload = JSON.parse(rawJson) as {
				success?: boolean;
				data?: { markdown?: unknown };
			};
			if (payload.success && typeof payload.data?.markdown === "string" && payload.data.markdown.trim()) {
				return payload.data.markdown;
			}
		} catch {
			// Fallback is best-effort only.
		}
		return undefined;
	}

	async fetchPage(
		sessionId: string,
		input: unknown,
		callerSignal?: AbortSignal,
	): Promise<{ text: string; details: WebFetchDetails }> {
		if (!Check(webFetchSchema, input)) {
			throw new Error("Invalid webfetch arguments; expected { url, offset?, limit?, raw?, maxChars? }");
		}
		const raw = input.raw === true;
		const offset = input.offset ?? 1;
		const limit = input.limit ?? WEB_FETCH_DEFAULT_LIMIT;
		const maxChars = input.maxChars;
		const requestedUrl = input.url.trim();
		const parsedUrl = await validateFetchUrl(requestedUrl, this.resolveHost);
		const normalizedUrl = parsedUrl.href;
		const cacheKey = `${raw ? "raw" : "md"}:${normalizedUrl}`;

		let cached = false;
		let entry = this.readCache(sessionId, cacheKey);
		if (entry) {
			cached = true;
		} else {
			const { signal, cleanup } = combineSignals(callerSignal, this.timeoutMs);
			try {
				const { finalUrl, response } = await this.fetchWithSsrfGuard(parsedUrl, signal);
				const contentType = response.headers.get("content-type") ?? "";
				const body = await readResponseWithLimit(response, this.maxBytes);
				let content = body;
				let fallback: "firecrawl" | undefined;
				if (!raw && isHtmlResponse(contentType, body)) {
					const markdown = htmlToMarkdown(body, finalUrl);
					if (looksLikeJsShell(body, markdown)) {
						const scraped = await this.tryFirecrawlFallback(finalUrl, signal);
						if (scraped) {
							content = scraped;
							fallback = "firecrawl";
						} else {
							content = markdown;
						}
					} else {
						content = markdown;
					}
				}
				entry = {
					finalUrl,
					status: response.status,
					contentType,
					content,
					...(fallback ? { fallback } : {}),
					expiresAt: this.now() + this.cacheTtlMs,
				};
				this.writeCache(sessionId, cacheKey, entry);
			} finally {
				cleanup();
			}
		}

		const lines = entry.content.split(/\r?\n/);
		const totalLines = lines.length;
		const startIdx = Math.min(offset - 1, totalLines);
		const endIdx = Math.min(startIdx + limit, totalLines);
		const pageLines = lines.slice(startIdx, endIdx);
		let pageText = pageLines.join("\n");
		let truncated = endIdx < totalLines;
		if (maxChars !== undefined && pageText.length > maxChars) {
			pageText = pageText.slice(0, maxChars);
			truncated = true;
		}
		const endLine = pageLines.length === 0 ? startIdx : endIdx;
		const nextOffset = endIdx < totalLines ? endIdx + 1 : null;

		const headerParts = [
			`URL: ${entry.finalUrl}`,
			`Status: ${entry.status}`,
			...(entry.contentType ? [`Type: ${entry.contentType}`] : []),
			`Lines: ${totalLines === 0 ? 0 : startIdx + 1}-${endLine} of ${totalLines}`,
			...(cached ? ["Cached: true"] : []),
			...(entry.fallback ? [`Fallback: ${entry.fallback}`] : []),
		];
		const footerParts: string[] = [];
		if (nextOffset !== null) {
			footerParts.push(`More content available. Call webfetch with offset=${nextOffset} to continue reading.`);
		}
		if (maxChars !== undefined && pageLines.join("\n").length > maxChars) {
			footerParts.push(`Output truncated at maxChars=${maxChars}.`);
		}

		const formatted = [
			headerParts.join(" | "),
			"",
			pageText,
			...(footerParts.length > 0 ? ["", footerParts.join(" ")] : []),
		].join("\n");

		return {
			text: formatted,
			details: {
				url: normalizedUrl,
				finalUrl: entry.finalUrl,
				status: entry.status,
				contentType: entry.contentType,
				offset,
				limit,
				endLine,
				totalLines,
				nextOffset,
				truncated,
				cached,
				...(entry.fallback ? { fallback: entry.fallback } : {}),
			},
		};
	}

	createTool(sessionId: string): ToolDefinition<typeof webFetchSchema, WebFetchDetails> {
		return {
			name: "webfetch",
			label: "Web fetch",
			description:
				"Fetch an http/https URL safely (SSRF-protected, 20s timeout, 4 MiB cap). Converts HTML to Markdown (preserving JSON, plaintext, and Markdown as-is), caches responses per session for 15 minutes (max 32 URLs), and supports 1-based line offset/limit pagination.",
			promptSnippet: "Fetch a web page as Markdown or raw text with pagination and session caching",
			parameters: webFetchSchema,
			execute: async (_toolCallId, params, signal) => {
				const result = await this.fetchPage(sessionId, params, signal);
				return {
					content: [{ type: "text", text: result.text }],
					details: result.details,
				};
			},
		};
	}
}
