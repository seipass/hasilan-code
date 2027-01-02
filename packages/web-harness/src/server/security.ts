import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type DeviceTokenScope, type DeviceTokenStore, isRequestAllowedForScope } from "./device-tokens.ts";
import { isLanAddress, isPrivateLanAddress, isTailscaleAddress } from "./network.ts";

export const LOOPBACK_HOST = "127.0.0.1";

export class HttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "HttpError";
		this.status = status;
	}
}

function equalSecret(actual: string, expected: string): boolean {
	const actualBytes = Buffer.from(actual, "utf8");
	const expectedBytes = Buffer.from(expected, "utf8");
	return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function singleHeader(request: IncomingMessage, name: string): string | undefined {
	let count = 0;
	for (let i = 0; i < request.rawHeaders.length; i += 2) {
		if (request.rawHeaders[i].toLowerCase() === name) count++;
	}
	if (count > 1) throw new HttpError(400, `Duplicate ${name} header`);
	const value = request.headers[name];
	return typeof value === "string" ? value : undefined;
}

/** Secrets are scoped to this host launch and are never part of service projections. */
export class LoopbackSecurity {
	private readonly launchToken = randomBytes(32).toString("base64url");
	private readonly cookieToken = randomBytes(32).toString("base64url");
	private port: number | undefined;
	private readonly allowedHosts = new Set<string>();
	private readonly lanAddresses: readonly string[];
	private readonly development: boolean;
	private readonly deviceTokens?: DeviceTokenStore;

	constructor(lanAddresses: readonly string[] = [], development = false, deviceTokens?: DeviceTokenStore) {
		if (development && process.env.NODE_ENV !== "development")
			throw new Error("Authentication-free development requires NODE_ENV=development");
		if (development && lanAddresses.length) throw new Error("Authentication-free development is loopback only");
		if (lanAddresses.some((address) => !isLanAddress(address)))
			throw new Error("LAN addresses must be private or Tailscale IPv4 addresses");
		this.lanAddresses = lanAddresses;
		this.development = development;
		this.deviceTokens = deviceTokens;
	}

	setPort(port: number): void {
		if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid listening port");
		if (this.port !== undefined) throw new Error("Listening port is already assigned");
		this.port = port;
		this.allowedHosts.add(`${LOOPBACK_HOST}:${port}`);
		for (const address of this.lanAddresses) this.allowedHosts.add(`${address}:${port}`);
	}

	get origin(): string {
		if (this.port === undefined) throw new Error("Host has not started listening");
		return `http://${LOOPBACK_HOST}:${this.port}`;
	}

	get launchUrl(): string {
		if (this.development) return `${this.origin}/`;
		return `${this.origin}/?token=${this.launchToken}`;
	}

	get lanLaunchUrls(): string[] {
		if (this.port === undefined) throw new Error("Host has not started listening");
		return this.lanAddresses.map((address) => `http://${address}:${this.port}/?token=${this.launchToken}`);
	}

	private get cookieName(): string {
		if (this.port === undefined) throw new Error("Host has not started listening");
		return `pi_web_harness_${this.port}`;
	}

	private requestOrigin(request: IncomingMessage): string {
		const host = singleHeader(request, "host");
		if (!host || !this.allowedHosts.has(host)) throw new HttpError(403, "Host is not allowed");
		const peer = request.socket.remoteAddress;
		if (this.development && peer !== LOOPBACK_HOST) throw new HttpError(403, "Development access is loopback only");
		if (peer !== LOOPBACK_HOST && (!peer || !isLanAddress(peer)))
			throw new HttpError(403, "Only local network clients are allowed");
		if (peer && isTailscaleAddress(peer) && !this.lanAddresses.some(isTailscaleAddress))
			throw new HttpError(403, "Tailscale access requires a local Tailscale address");
		if (peer && isPrivateLanAddress(peer) && !this.lanAddresses.some(isPrivateLanAddress))
			throw new HttpError(403, "Private LAN access requires --allow-insecure-lan");
		return `http://${host}`;
	}

	checkHost(request: IncomingMessage): void {
		this.requestOrigin(request);
	}

	parseUrl(request: IncomingMessage): URL {
		const target = request.url ?? "/";
		if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\")) {
			throw new HttpError(400, "Invalid request target");
		}
		const origin = this.requestOrigin(request);
		const url = new URL(target, origin);
		if (url.origin !== origin) throw new HttpError(400, "Invalid request target");
		return url;
	}

	exchangeLaunchToken(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
		if (request.method !== "GET" || url.pathname !== "/" || !url.searchParams.has("token")) return false;
		const tokens = url.searchParams.getAll("token");
		if (tokens.length !== 1) throw new HttpError(401, "Invalid launch token");
		let cookieValue: string | undefined;
		if (equalSecret(tokens[0], this.launchToken)) {
			cookieValue = this.cookieToken;
		} else if (this.deviceTokens?.verify(tokens[0])) {
			cookieValue = `dt:${tokens[0]}`;
		}
		if (!cookieValue) {
			throw new HttpError(401, "Invalid launch token");
		}
		response.setHeader("Set-Cookie", `${this.cookieName}=${cookieValue}; HttpOnly; SameSite=Strict; Path=/`);
		response.setHeader("Cache-Control", "private, no-store");
		response.setHeader("Referrer-Policy", "no-referrer");
		response.writeHead(303, { Location: "/" });
		response.end();
		return true;
	}

	requireAuthentication(request: IncomingMessage): DeviceTokenScope {
		if (this.development) {
			this.checkHost(request);
			return "full";
		}
		const authHeader = singleHeader(request, "authorization");
		if (authHeader?.startsWith("Bearer ")) {
			const bearer = authHeader.slice("Bearer ".length).trim();
			const record = this.deviceTokens?.verify(bearer);
			if (record) return record.scope;
			throw new HttpError(401, "Invalid or revoked device token");
		}
		const cookieHeader = singleHeader(request, "cookie") ?? "";
		const matches: string[] = [];
		for (const cookie of cookieHeader.split(";")) {
			const separator = cookie.indexOf("=");
			if (separator === -1) continue;
			if (cookie.slice(0, separator).trim() === this.cookieName) {
				matches.push(cookie.slice(separator + 1).trim());
			}
		}
		if (matches.length === 1) {
			if (equalSecret(matches[0], this.cookieToken)) return "full";
			if (matches[0].startsWith("dt:")) {
				const record = this.deviceTokens?.verify(matches[0].slice(3));
				if (record) return record.scope;
			}
		}
		throw new HttpError(401, "Authentication required; open the launch URL");
	}

	tryAuthenticate(request: IncomingMessage): DeviceTokenScope | undefined {
		try {
			return this.requireAuthentication(request);
		} catch {
			return undefined;
		}
	}

	requireOrigin(request: IncomingMessage): void {
		if (singleHeader(request, "origin") !== this.requestOrigin(request))
			throw new HttpError(403, "Origin is not allowed");
	}

	authorizeApi(request: IncomingMessage, pathname?: string): DeviceTokenScope {
		const scope = this.requireAuthentication(request);
		const usesBearer = Boolean(singleHeader(request, "authorization")?.startsWith("Bearer "));
		if (!usesBearer && request.method !== "GET" && request.method !== "HEAD") this.requireOrigin(request);
		if (pathname && !isRequestAllowedForScope(scope, request.method, pathname)) {
			throw new HttpError(
				403,
				scope === "read-only"
					? "このデバイストークンは読み取り専用（read-only）のため変更操作はできません。"
					: "このデバイストークンは承認専用（approve-only）のため、この操作は許可されていません。",
			);
		}
		return scope;
	}

	authorizeWebSocket(request: IncomingMessage, pathname?: string): DeviceTokenScope {
		this.checkHost(request);
		const scope = this.requireAuthentication(request);
		this.requireOrigin(request);
		if (scope !== "full" && pathname?.startsWith("/api/terminals/")) {
			throw new HttpError(403, "このデバイストークンでは統合ターミナルに接続できません。");
		}
		return scope;
	}
}

export function setSecurityHeaders(response: ServerResponse): void {
	response.setHeader("X-Content-Type-Options", "nosniff");
	response.setHeader("Referrer-Policy", "no-referrer");
	response.setHeader("X-Frame-Options", "DENY");
	response.setHeader(
		"Content-Security-Policy",
		"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
	);
}
