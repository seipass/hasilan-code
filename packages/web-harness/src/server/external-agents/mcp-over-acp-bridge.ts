import { randomUUID } from "node:crypto";
import { JsonRpcResponseError } from "./jsonrpc-stdio.ts";

export interface HostMcpServerEndpoint {
	readonly name: string;
	readonly url: string;
	readonly headers?: Readonly<Record<string, string>>;
}

interface BridgeConnection {
	readonly id: string;
	readonly endpoint: HostMcpServerEndpoint;
	sessionId?: string;
	initPromise?: Promise<void>;
	readonly inflightControllers: Set<AbortController>;
}

const MAX_CONNECTIONS = 16;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const DISCONNECT_TIMEOUT_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Bridges host HTTP MCP servers into ACP agents via `mcp/connect`, `mcp/message`,
 * `mcp/notification`, and `mcp/disconnect` requests.
 */
export class McpOverAcpBridge {
	private readonly endpoints = new Map<string, HostMcpServerEndpoint>();
	private readonly connections = new Map<string, BridgeConnection>();
	private readonly fetchImpl: typeof fetch;

	constructor(endpoints: readonly HostMcpServerEndpoint[] = [], fetchImpl: typeof fetch = fetch) {
		this.fetchImpl = fetchImpl;
		for (const endpoint of endpoints) {
			this.endpoints.set(endpoint.name, endpoint);
		}
	}

	registerEndpoint(endpoint: HostMcpServerEndpoint): void {
		this.endpoints.set(endpoint.name, endpoint);
	}

	get connectionCount(): number {
		return this.connections.size;
	}

	isMcpBridgeMethod(method: string): boolean {
		return (
			method === "mcp/connect" ||
			method === "mcp/message" ||
			method === "mcp/notification" ||
			method === "mcp/disconnect"
		);
	}

	async handleRequest(method: string, params: unknown): Promise<unknown> {
		const rec = isRecord(params) ? params : {};
		switch (method) {
			case "mcp/connect":
				return this.handleConnect(rec);
			case "mcp/message":
				return this.handleMessage(rec, true);
			case "mcp/notification":
				await this.handleMessage(rec, false);
				return {};
			case "mcp/disconnect":
				return this.handleDisconnect(rec);
			default:
				throw new JsonRpcResponseError(-32601, `Unsupported MCP bridge method: ${method}`);
		}
	}

	private async handleConnect(params: Record<string, unknown>): Promise<{ connectionId: string }> {
		if (this.connections.size >= MAX_CONNECTIONS) {
			throw new JsonRpcResponseError(-32000, `MCP-over-ACP connection limit reached (${MAX_CONNECTIONS}).`);
		}
		const name =
			typeof params.name === "string" ? params.name : typeof params.server === "string" ? params.server : "";
		const endpoint = this.endpoints.get(name);
		if (!endpoint) {
			throw new JsonRpcResponseError(-32602, `Unknown MCP server endpoint: ${name || "(empty)"}`);
		}
		const id = randomUUID();
		this.connections.set(id, {
			id,
			endpoint,
			inflightControllers: new Set(),
		});
		return { connectionId: id };
	}

	private async handleMessage(params: Record<string, unknown>, expectResponse: boolean): Promise<unknown> {
		const connectionId = typeof params.connectionId === "string" ? params.connectionId : "";
		const conn = this.connections.get(connectionId);
		if (!conn) {
			throw new JsonRpcResponseError(-32602, `Unknown MCP bridge connectionId: ${connectionId}`);
		}
		const body = JSON.stringify(params.message ?? params.payload ?? {});
		if (Buffer.byteLength(body, "utf8") > MAX_MESSAGE_BYTES) {
			throw new JsonRpcResponseError(-32602, `MCP-over-ACP message exceeds ${MAX_MESSAGE_BYTES} bytes.`);
		}

		// Serialize the first initialize call per connection so sessionId is established cleanly.
		const parsedMsg = isRecord(params.message) ? params.message : undefined;
		if (parsedMsg?.method === "initialize") {
			let resolveInit!: () => void;
			conn.initPromise = new Promise<void>((resolve) => {
				resolveInit = resolve;
			});
			try {
				return await this.sendHttp(conn, body, expectResponse);
			} finally {
				resolveInit();
				conn.initPromise = undefined;
			}
		}

		if (conn.initPromise) {
			await conn.initPromise;
		}
		return this.sendHttp(conn, body, expectResponse);
	}

	private async sendHttp(conn: BridgeConnection, body: string, expectResponse: boolean): Promise<unknown> {
		const controller = new AbortController();
		conn.inflightControllers.add(controller);
		try {
			const headers: Record<string, string> = {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				...(conn.endpoint.headers ?? {}),
			};
			if (conn.sessionId) headers["mcp-session-id"] = conn.sessionId;
			const response = await this.fetchImpl(conn.endpoint.url, {
				method: "POST",
				headers,
				body,
				signal: controller.signal,
			});
			const nextSessionId = response.headers.get("mcp-session-id");
			if (nextSessionId) conn.sessionId = nextSessionId;
			if (!response.ok) {
				const errText = (await response.text().catch(() => "")).slice(0, 512);
				throw new JsonRpcResponseError(-32000, `MCP HTTP ${response.status}: ${errText || response.statusText}`);
			}
			if (!expectResponse || response.status === 202 || response.status === 204) {
				return {};
			}
			const text = await response.text();
			if (Buffer.byteLength(text, "utf8") > MAX_MESSAGE_BYTES) {
				throw new JsonRpcResponseError(-32000, "MCP HTTP response exceeds size limit.");
			}
			return text.trim() ? JSON.parse(text) : {};
		} finally {
			conn.inflightControllers.delete(controller);
		}
	}

	private async handleDisconnect(params: Record<string, unknown>): Promise<{ disconnected: boolean }> {
		const connectionId = typeof params.connectionId === "string" ? params.connectionId : "";
		const conn = this.connections.get(connectionId);
		if (!conn) return { disconnected: false };
		this.connections.delete(connectionId);
		for (const controller of conn.inflightControllers) {
			controller.abort();
		}
		conn.inflightControllers.clear();
		if (conn.sessionId) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), DISCONNECT_TIMEOUT_MS);
			timer.unref();
			try {
				await this.fetchImpl(conn.endpoint.url, {
					method: "DELETE",
					headers: {
						...(conn.endpoint.headers ?? {}),
						"mcp-session-id": conn.sessionId,
					},
					signal: controller.signal,
				});
			} catch {
				// Best-effort remote session close.
			} finally {
				clearTimeout(timer);
			}
		}
		return { disconnected: true };
	}

	/** Cancels all in-flight MCP HTTP calls (e.g., when a turn is aborted or stopped). */
	stopCalls(): void {
		for (const conn of this.connections.values()) {
			for (const controller of conn.inflightControllers) {
				controller.abort();
			}
			conn.inflightControllers.clear();
		}
	}

	async dispose(): Promise<void> {
		this.stopCalls();
		const ids = [...this.connections.keys()];
		await Promise.allSettled(ids.map((connectionId) => this.handleDisconnect({ connectionId })));
	}
}
