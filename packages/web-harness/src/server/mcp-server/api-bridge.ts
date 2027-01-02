import { SUDO_ASKPASS_ID } from "../../shared/plugin-profile.ts";
import { SUDO_AUTH_SURFACE_TYPE } from "../../shared/sudo-askpass.ts";
import type { DeviceTokenScope } from "../device-tokens.ts";
import type { HostRuntimeService } from "../plugins/core-services.ts";
import { HarnessError } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";

export interface InternalApiCallOptions {
	readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	readonly path: string;
	readonly query?: Record<string, string | number | boolean | undefined>;
	readonly body?: unknown;
	readonly scope: DeviceTokenScope;
	readonly signal?: AbortSignal;
}

export interface InternalApiResponse {
	readonly status: number;
	readonly data: unknown;
}

const BLOCKED_PATH_PREFIXES = [
	"/api/device-tokens",
	"/api/credentials",
	"/api/auth",
	"/api/mcp-server",
	"/api/external-agents/codex/auth",
] as const;

const SURFACE_ACTION_RE = /^\/api\/sessions\/([^/]+)\/surfaces\/([^/]+)\/action$/;
const SESSION_ABORT_RE = /^\/api\/sessions\/[^/]+\/abort$/;
const WEB_SEARCH_CREDS_RE = /^\/api\/plugins\/web-search\/credentials(?:\/|$)/;
const ACP_AUTH_RE = /^\/api\/external-agents\/acp\/[^/]+\/authenticate$/;

export function isSudoAuthSurface(surfaces: SurfaceManager | undefined, sessionId: string, surfaceId: string): boolean {
	const surface = surfaces?.get(sessionId, surfaceId);
	return (
		surface?.kind === "plugin_custom" &&
		surface.pluginId === SUDO_ASKPASS_ID &&
		surface.surfaceType === SUDO_AUTH_SURFACE_TYPE
	);
}

export function normalizeAndValidateMcpApiPath(
	rawPath: string,
	method: string,
	scope: DeviceTokenScope,
	surfaces?: SurfaceManager,
): string {
	const trimmed = rawPath.trim();
	if (!trimmed.startsWith("/api/") || trimmed.includes("..") || trimmed.includes("\\") || /[\r\n\0]/.test(trimmed)) {
		throw new HarnessError(`MCP から呼び出せない API パスです: ${rawPath}`, 400);
	}
	const parsed = new URL(trimmed, "http://127.0.0.1");
	const pathname = parsed.pathname;

	if (pathname === "/api/mcp" || (pathname.startsWith("/api/mcp/") && !pathname.startsWith("/api/mcp/servers"))) {
		throw new HarnessError("MCP エンドポイント自身は hcode_api から呼び出せません。", 403);
	}

	for (const prefix of BLOCKED_PATH_PREFIXES) {
		if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
			throw new HarnessError(`セキュリティ制限により、${prefix} は MCP から操作できません。`, 403);
		}
	}
	if (WEB_SEARCH_CREDS_RE.test(pathname) || ACP_AUTH_RE.test(pathname)) {
		throw new HarnessError("認証情報・シークレットの操作は MCP から許可されていません。", 403);
	}

	const surfaceMatch = SURFACE_ACTION_RE.exec(pathname);
	if (surfaceMatch) {
		const sessionId = decodeURIComponent(surfaceMatch[1]);
		const surfaceId = decodeURIComponent(surfaceMatch[2]);
		if (isSudoAuthSurface(surfaces, sessionId, surfaceId)) {
			throw new HarnessError(
				"sudo パスワード入力カードは MCP 経由では操作できません。hCode の画面から直接入力してください。",
				403,
			);
		}
	}

	const normalizedMethod = method.toUpperCase();
	if (scope === "read-only" && normalizedMethod !== "GET") {
		throw new HarnessError("読み取り専用（read-only）権限のため、変更操作は許可されていません。", 403);
	}
	if (scope === "approve-only" && normalizedMethod !== "GET") {
		const allowedApprovePost =
			normalizedMethod === "POST" && (Boolean(surfaceMatch) || SESSION_ABORT_RE.test(pathname));
		if (!allowedApprovePost) {
			throw new HarnessError("承認のみ（approve-only）権限のため、この操作は許可されていません。", 403);
		}
	}

	return parsed.pathname + parsed.search;
}

export class InternalDaemonApiClient {
	private readonly getHostRuntime: () => HostRuntimeService | undefined;
	private readonly getSurfaces: () => SurfaceManager | undefined;
	private cookiePair?: string;
	private cookieOrigin?: string;

	constructor(getHostRuntime: () => HostRuntimeService | undefined, getSurfaces: () => SurfaceManager | undefined) {
		this.getHostRuntime = getHostRuntime;
		this.getSurfaces = getSurfaces;
	}

	private async ensureAuthHeaders(origin: string, launchUrl?: string): Promise<Record<string, string>> {
		const headers: Record<string, string> = {
			Origin: origin,
		};
		if (this.cookiePair && this.cookieOrigin === origin) {
			headers.Cookie = this.cookiePair;
			return headers;
		}
		if (launchUrl?.includes("?token=")) {
			const probe = await fetch(launchUrl, {
				method: "GET",
				redirect: "manual",
				signal: AbortSignal.timeout(5_000),
			});
			const setCookie = probe.headers.get("set-cookie");
			const pair = setCookie?.split(";")[0]?.trim();
			if (pair) {
				this.cookiePair = pair;
				this.cookieOrigin = origin;
				headers.Cookie = pair;
			}
		}
		return headers;
	}

	async request(options: InternalApiCallOptions): Promise<InternalApiResponse> {
		const hostRuntime = this.getHostRuntime();
		const origin = hostRuntime?.getOrigin();
		if (!hostRuntime || !origin) {
			throw new HarnessError("HTTP ホストがまだ起動していません。", 503);
		}
		let normalizedPath = normalizeAndValidateMcpApiPath(
			options.path,
			options.method,
			options.scope,
			this.getSurfaces(),
		);
		if (options.query) {
			const url = new URL(normalizedPath, origin);
			for (const [key, value] of Object.entries(options.query)) {
				if (value !== undefined) url.searchParams.set(key, String(value));
			}
			normalizedPath = url.pathname + url.search;
		}

		const headers = await this.ensureAuthHeaders(origin, hostRuntime.getLaunchUrl());
		const hasBody = options.body !== undefined && options.method !== "GET";
		if (hasBody) headers["Content-Type"] = "application/json";

		const response = await fetch(`${origin}${normalizedPath}`, {
			method: options.method,
			headers,
			...(hasBody ? { body: JSON.stringify(options.body) } : {}),
			signal: options.signal,
		});

		const contentType = response.headers.get("content-type") ?? "";
		let data: unknown;
		if (response.status === 204) {
			data = null;
		} else if (contentType.includes("application/json")) {
			data = await response.json().catch(() => null);
		} else {
			data = await response.text().catch(() => "");
		}

		if (!response.ok) {
			const message =
				data &&
				typeof data === "object" &&
				"error" in data &&
				typeof (data as { error?: unknown }).error === "string"
					? (data as { error: string }).error
					: `HTTP ${response.status}`;
			throw new HarnessError(message, response.status);
		}
		return { status: response.status, data };
	}
}
