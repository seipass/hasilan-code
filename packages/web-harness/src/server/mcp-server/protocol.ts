import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MCP_SERVER_NAME, type McpServerTestResult } from "../../shared/mcp-server.ts";
import type { DeviceTokenScope } from "../device-tokens.ts";
import { HttpError, sendJson } from "../http-host.ts";
import { HarnessError } from "../session-registry.ts";
import type { HcodeMcpToolkit } from "./tools.ts";

export const MCP_SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const MCP_LATEST_VERSION = MCP_SUPPORTED_VERSIONS[0];

const MAX_RPC_BODY_BYTES = 4 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 20_000;
const SESSION_IDLE_TTL_MS = 6 * 60 * 60 * 1000;

type JsonRpcId = string | number;

interface JsonRpcRequest {
	readonly jsonrpc: "2.0";
	readonly id: JsonRpcId;
	readonly method: string;
	readonly params?: Record<string, unknown>;
}

interface JsonRpcNotification {
	readonly jsonrpc: "2.0";
	readonly method: string;
	readonly params?: Record<string, unknown>;
}

interface JsonRpcResponse {
	readonly jsonrpc: "2.0";
	readonly id: JsonRpcId;
	readonly result?: unknown;
	readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

interface McpSessionState {
	readonly id: string;
	readonly createdAt: number;
	lastSeenAt: number;
	readonly sseStreams: Set<ServerResponse>;
	readonly inFlight: Map<string, AbortController>;
}

const SERVER_INSTRUCTIONS =
	"Hasilan Code (hCode) MCP server. Use domain tools (hcode_workspace, hcode_session, hcode_chat, hcode_surface, hcode_goal, hcode_hyakki, hcode_terminal, hcode_files, hcode_git_pr, hcode_canvas, hcode_memory, hcode_settings, hcode_plugins, hcode_api) to operate the running hCode workbench headlessly. Prompts are asynchronous by default; pass wait=true or call hcode_chat action=wait to await turn completion or pending approvals.";

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcId(value: unknown): value is JsonRpcId {
	return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function writeSseMessage(response: ServerResponse, payload: unknown): boolean {
	if (response.writableEnded || response.destroyed) return false;
	try {
		response.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
		return true;
	} catch {
		return false;
	}
}

async function readRawJsonBody(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of request) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_RPC_BODY_BYTES) {
			throw new HttpError(413, "MCP request payload exceeds 4 MiB limit");
		}
		chunks.push(buf);
	}
	const text = Buffer.concat(chunks, total).toString("utf8");
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new HttpError(400, "Invalid JSON-RPC payload");
	}
}

function negotiateVersion(requested: unknown): string {
	if (typeof requested === "string" && (MCP_SUPPORTED_VERSIONS as readonly string[]).includes(requested)) {
		return requested;
	}
	return MCP_LATEST_VERSION;
}

function formatToolResultText(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "null";
	return JSON.stringify(value, null, 2);
}

export class HcodeMcpProtocolServer {
	private readonly toolkit: HcodeMcpToolkit;
	private readonly serverVersion: string;
	private readonly sessions = new Map<string, McpSessionState>();
	private readonly standaloneStreams = new Set<ServerResponse>();
	private readonly heartbeats = new Map<ServerResponse, ReturnType<typeof setInterval>>();
	private readonly pruneTimer: ReturnType<typeof setInterval>;

	constructor(toolkit: HcodeMcpToolkit, serverVersion = "0.6.0") {
		this.toolkit = toolkit;
		this.serverVersion = serverVersion;
		this.pruneTimer = setInterval(() => this.pruneIdleSessions(), 10 * 60 * 1000);
		this.pruneTimer.unref();
	}

	private pruneIdleSessions(): void {
		const now = Date.now();
		for (const [id, session] of this.sessions) {
			if (
				session.sseStreams.size === 0 &&
				session.inFlight.size === 0 &&
				now - session.lastSeenAt > SESSION_IDLE_TTL_MS
			) {
				this.sessions.delete(id);
			}
		}
	}

	private createSession(): McpSessionState {
		const session: McpSessionState = {
			id: randomUUID(),
			createdAt: Date.now(),
			lastSeenAt: Date.now(),
			sseStreams: new Set(),
			inFlight: new Map(),
		};
		this.sessions.set(session.id, session);
		return session;
	}

	private attachSse(response: ServerResponse, session?: McpSessionState): void {
		response.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
			...(session ? { "MCP-Session-Id": session.id } : {}),
		});
		response.write(": connected\n\n");
		const bucket = session ? session.sseStreams : this.standaloneStreams;
		bucket.add(response);

		const heartbeat = setInterval(() => {
			if (response.writableEnded || response.destroyed) {
				cleanup();
				return;
			}
			try {
				response.write(": ping\n\n");
			} catch {
				cleanup();
			}
		}, SSE_HEARTBEAT_MS);
		heartbeat.unref();
		this.heartbeats.set(response, heartbeat);

		const cleanup = () => {
			const timer = this.heartbeats.get(response);
			if (timer) {
				clearInterval(timer);
				this.heartbeats.delete(response);
			}
			bucket.delete(response);
		};
		response.once("close", cleanup);
		response.once("error", cleanup);
	}

	notifyToolsListChanged(): void {
		const notification: JsonRpcNotification = {
			jsonrpc: "2.0",
			method: "notifications/tools/list_changed",
		};
		for (const session of this.sessions.values()) {
			for (const stream of [...session.sseStreams]) {
				writeSseMessage(stream, notification);
			}
		}
		for (const stream of [...this.standaloneStreams]) {
			writeSseMessage(stream, notification);
		}
	}

	async handleHttp(request: IncomingMessage, response: ServerResponse, scope: DeviceTokenScope): Promise<void> {
		const sessionHeader = request.headers["mcp-session-id"];
		const sessionId = typeof sessionHeader === "string" && sessionHeader.trim() ? sessionHeader.trim() : undefined;

		if (request.method === "GET") {
			const session = sessionId ? this.sessions.get(sessionId) : undefined;
			if (sessionId && !session) {
				sendJson(response, 404, { error: "Unknown MCP-Session-Id" });
				return;
			}
			if (session) session.lastSeenAt = Date.now();
			this.attachSse(response, session);
			return;
		}

		if (request.method === "DELETE") {
			if (sessionId) {
				this.terminateSession(sessionId);
			}
			response.writeHead(204, { "Cache-Control": "no-store" });
			response.end();
			return;
		}

		if (request.method !== "POST") {
			throw new HttpError(405, "Method is not allowed");
		}

		const parsed = await readRawJsonBody(request);
		const messages = Array.isArray(parsed) ? parsed : [parsed];
		if (messages.length === 0) {
			sendJson(response, 400, {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32600, message: "Empty JSON-RPC batch" },
			});
			return;
		}

		const isInitBatch = messages.some((msg) => isObjectRecord(msg) && msg.method === "initialize" && isRpcId(msg.id));
		let session = sessionId ? this.sessions.get(sessionId) : undefined;
		if (sessionId && !session && !isInitBatch) {
			sendJson(response, 404, {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32001, message: "MCP session not found; re-initialize" },
			});
			return;
		}
		if (isInitBatch && !session) {
			session = this.createSession();
		}
		if (session) session.lastSeenAt = Date.now();

		const acceptHeader = typeof request.headers.accept === "string" ? request.headers.accept : "";
		const clientAcceptsSse = acceptHeader.includes("text/event-stream");
		const hasProgressToken =
			!Array.isArray(parsed) &&
			isObjectRecord(parsed) &&
			isObjectRecord(parsed.params) &&
			isObjectRecord(parsed.params._meta) &&
			(typeof parsed.params._meta.progressToken === "string" ||
				typeof parsed.params._meta.progressToken === "number");

		if (hasProgressToken && clientAcceptsSse && isObjectRecord(parsed) && isRpcId(parsed.id)) {
			response.writeHead(200, {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
				...(session ? { "MCP-Session-Id": session.id } : {}),
			});
			const rpcResponse = await this.dispatchRequest(
				parsed as unknown as JsonRpcRequest,
				scope,
				session,
				(notification) => {
					writeSseMessage(response, notification);
				},
			);
			writeSseMessage(response, rpcResponse);
			response.end();
			return;
		}

		const responses: JsonRpcResponse[] = [];
		for (const item of messages) {
			if (!isObjectRecord(item) || item.jsonrpc !== "2.0" || typeof item.method !== "string") {
				responses.push({
					jsonrpc: "2.0",
					id: isObjectRecord(item) && isRpcId(item.id) ? item.id : 0,
					error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
				});
				continue;
			}
			if (!Object.hasOwn(item, "id") || item.id === undefined || item.id === null) {
				this.handleNotification(item as unknown as JsonRpcNotification, session);
				continue;
			}
			if (!isRpcId(item.id)) {
				responses.push({
					jsonrpc: "2.0",
					id: 0,
					error: { code: -32600, message: "Invalid JSON-RPC request id" },
				});
				continue;
			}
			const res = await this.dispatchRequest(item as unknown as JsonRpcRequest, scope, session);
			responses.push(res);
		}

		if (responses.length === 0) {
			response.writeHead(202, {
				"Cache-Control": "no-store",
				...(session ? { "MCP-Session-Id": session.id } : {}),
			});
			response.end();
			return;
		}

		if (session) {
			response.setHeader("MCP-Session-Id", session.id);
		}
		const payload = Array.isArray(parsed) ? responses : responses[0];
		sendJson(response, 200, payload);
	}

	private handleNotification(notification: JsonRpcNotification, session?: McpSessionState): void {
		if (notification.method === "notifications/cancelled" && session && isObjectRecord(notification.params)) {
			const reqId = notification.params.requestId;
			if (isRpcId(reqId)) {
				const controller = session.inFlight.get(String(reqId));
				controller?.abort();
			}
		}
	}

	async dispatchRequest(
		request: JsonRpcRequest,
		scope: DeviceTokenScope,
		session?: McpSessionState,
		directNotify?: (notification: JsonRpcNotification) => void,
	): Promise<JsonRpcResponse> {
		const params = isObjectRecord(request.params) ? request.params : {};
		try {
			switch (request.method) {
				case "initialize": {
					const protocolVersion = negotiateVersion(params.protocolVersion);
					return {
						jsonrpc: "2.0",
						id: request.id,
						result: {
							protocolVersion,
							capabilities: {
								tools: { listChanged: true },
								resources: { subscribe: false, listChanged: false },
								logging: {},
							},
							serverInfo: {
								name: MCP_SERVER_NAME,
								version: this.serverVersion,
								title: "Hasilan Code (hCode)",
							},
							instructions: SERVER_INSTRUCTIONS,
						},
					};
				}
				case "ping":
					return { jsonrpc: "2.0", id: request.id, result: {} };
				case "logging/setLevel":
					return { jsonrpc: "2.0", id: request.id, result: {} };
				case "tools/list":
					return {
						jsonrpc: "2.0",
						id: request.id,
						result: { tools: this.toolkit.listTools() },
					};
				case "tools/call": {
					const toolName = typeof params.name === "string" ? params.name : "";
					if (!toolName) {
						return {
							jsonrpc: "2.0",
							id: request.id,
							error: { code: -32602, message: "tools/call requires a tool name" },
						};
					}
					const toolArgs = isObjectRecord(params.arguments) ? params.arguments : {};
					const meta = isObjectRecord(params._meta) ? params._meta : undefined;
					const progressToken =
						meta && (typeof meta.progressToken === "string" || typeof meta.progressToken === "number")
							? meta.progressToken
							: undefined;

					const controller = new AbortController();
					const reqKey = String(request.id);
					session?.inFlight.set(reqKey, controller);
					try {
						const result = await this.toolkit.callTool(toolName, toolArgs, {
							scope,
							signal: controller.signal,
							onProgress:
								progressToken !== undefined
									? (progress, total, message) => {
											const note: JsonRpcNotification = {
												jsonrpc: "2.0",
												method: "notifications/progress",
												params: {
													progressToken,
													progress,
													...(total !== undefined ? { total } : {}),
													...(message ? { message } : {}),
												},
											};
											if (directNotify) {
												directNotify(note);
											} else if (session) {
												for (const stream of [...session.sseStreams]) {
													writeSseMessage(stream, note);
												}
											}
										}
									: undefined,
						});
						return {
							jsonrpc: "2.0",
							id: request.id,
							result: {
								content: [{ type: "text", text: formatToolResultText(result) }],
								...(isObjectRecord(result) ? { structuredContent: result } : {}),
							},
						};
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						return {
							jsonrpc: "2.0",
							id: request.id,
							result: {
								content: [{ type: "text", text: message }],
								isError: true,
							},
						};
					} finally {
						session?.inFlight.delete(reqKey);
					}
				}
				case "resources/list":
					return {
						jsonrpc: "2.0",
						id: request.id,
						result: { resources: this.toolkit.listResources() },
					};
				case "resources/templates/list":
					return {
						jsonrpc: "2.0",
						id: request.id,
						result: { resourceTemplates: this.toolkit.listResourceTemplates() },
					};
				case "resources/read": {
					const uri = typeof params.uri === "string" ? params.uri : "";
					if (!uri) {
						return {
							jsonrpc: "2.0",
							id: request.id,
							error: { code: -32602, message: "resources/read requires uri" },
						};
					}
					const content = await this.toolkit.readResource(uri, { scope });
					return {
						jsonrpc: "2.0",
						id: request.id,
						result: { contents: [content] },
					};
				}
				default:
					return {
						jsonrpc: "2.0",
						id: request.id,
						error: { code: -32601, message: `Method not found: ${request.method}` },
					};
			}
		} catch (error) {
			const code = error instanceof HarnessError && error.statusCode === 400 ? -32602 : -32603;
			return {
				jsonrpc: "2.0",
				id: request.id,
				error: {
					code,
					message: error instanceof Error ? error.message : String(error),
				},
			};
		}
	}

	async runSelfTest(scope: DeviceTokenScope = "full"): Promise<McpServerTestResult> {
		const startedAt = performance.now();
		try {
			const initRes = await this.dispatchRequest(
				{
					jsonrpc: "2.0",
					id: "self-test-init",
					method: "initialize",
					params: {
						protocolVersion: MCP_LATEST_VERSION,
						capabilities: {},
						clientInfo: { name: "hcode-self-test", version: this.serverVersion },
					},
				},
				scope,
			);
			if (initRes.error || !isObjectRecord(initRes.result)) {
				return {
					ok: false,
					latencyMs: Math.round(performance.now() - startedAt),
					error: initRes.error?.message ?? "initialize failed",
				};
			}
			const toolsRes = await this.dispatchRequest(
				{ jsonrpc: "2.0", id: "self-test-tools", method: "tools/list", params: {} },
				scope,
			);
			const resourcesRes = await this.dispatchRequest(
				{ jsonrpc: "2.0", id: "self-test-resources", method: "resources/list", params: {} },
				scope,
			);
			const serverInfo = isObjectRecord(initRes.result.serverInfo) ? initRes.result.serverInfo : undefined;
			const tools =
				isObjectRecord(toolsRes.result) && Array.isArray(toolsRes.result.tools) ? toolsRes.result.tools : [];
			const resources =
				isObjectRecord(resourcesRes.result) && Array.isArray(resourcesRes.result.resources)
					? resourcesRes.result.resources
					: [];
			return {
				ok: true,
				protocolVersion:
					typeof initRes.result.protocolVersion === "string" ? initRes.result.protocolVersion : MCP_LATEST_VERSION,
				serverName: typeof serverInfo?.name === "string" ? serverInfo.name : MCP_SERVER_NAME,
				serverVersion: typeof serverInfo?.version === "string" ? serverInfo.version : this.serverVersion,
				toolCount: tools.length,
				resourceCount: resources.length,
				latencyMs: Math.max(1, Math.round(performance.now() - startedAt)),
			};
		} catch (error) {
			return {
				ok: false,
				latencyMs: Math.round(performance.now() - startedAt),
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	private terminateSession(sessionId: string): void {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		this.sessions.delete(sessionId);
		for (const controller of session.inFlight.values()) controller.abort();
		session.inFlight.clear();
		for (const stream of [...session.sseStreams]) {
			const timer = this.heartbeats.get(stream);
			if (timer) {
				clearInterval(timer);
				this.heartbeats.delete(stream);
			}
			if (!stream.writableEnded && !stream.destroyed) stream.end();
		}
		session.sseStreams.clear();
	}

	dispose(): void {
		clearInterval(this.pruneTimer);
		for (const id of [...this.sessions.keys()]) {
			this.terminateSession(id);
		}
		for (const stream of [...this.standaloneStreams]) {
			const timer = this.heartbeats.get(stream);
			if (timer) {
				clearInterval(timer);
				this.heartbeats.delete(stream);
			}
			if (!stream.writableEnded && !stream.destroyed) stream.end();
		}
		this.standaloneStreams.clear();
	}
}
