import {
	CANVAS_ID,
	GIT_REVIEW_ID,
	GITHUB_DASHBOARD_ID,
	GOAL_ID,
	HYAKKI_ID,
	MEMORY_ID,
	PR_LIFECYCLE_ID,
	SUDO_ASKPASS_ID,
	TEAM_TOOLS_ID,
	TERMINAL_ID,
	WORKSPACE_FILES_ID,
} from "../../shared/plugin-profile.ts";
import { SUDO_AUTH_SURFACE_TYPE } from "../../shared/sudo-askpass.ts";
import type { SessionSurface, SurfaceAction } from "../../shared/surfaces.ts";
import type { DeviceTokenScope } from "../device-tokens.ts";
import type { HostRuntimeService, SudoAskpassService } from "../plugins/core-services.ts";
import type { SessionRegistry } from "../session-registry.ts";
import { HarnessError } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import type { TeamManager } from "../team-manager.ts";
import type { TerminalManager } from "../terminal-manager.ts";
import type { WorkspaceFiles } from "../workspace-files.ts";
import type { InternalDaemonApiClient } from "./api-bridge.ts";
import { isSudoAuthSurface } from "./api-bridge.ts";

export interface McpToolSpec {
	readonly name: string;
	readonly title: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
	readonly annotations?: {
		readonly readOnlyHint?: boolean;
		readonly destructiveHint?: boolean;
		readonly idempotentHint?: boolean;
		readonly openWorldHint?: boolean;
	};
}

export interface McpResourceSpec {
	readonly uri: string;
	readonly name: string;
	readonly description: string;
	readonly mimeType: string;
}

export interface McpResourceTemplateSpec {
	readonly uriTemplate: string;
	readonly name: string;
	readonly description: string;
	readonly mimeType: string;
}

export interface McpToolCallContext {
	readonly scope: DeviceTokenScope;
	readonly signal?: AbortSignal;
	readonly onProgress?: (progress: number, total?: number, message?: string) => void;
}

export interface McpToolRegistryDeps {
	readonly getRegistry: () => SessionRegistry | undefined;
	readonly getTeams: () => TeamManager | undefined;
	readonly getSurfaces: () => SurfaceManager | undefined;
	readonly getFiles: () => WorkspaceFiles | undefined;
	readonly getTerminals: () => TerminalManager | undefined;
	readonly getSudoAskpass: () => SudoAskpassService | undefined;
	readonly getHostRuntime: () => HostRuntimeService | undefined;
	readonly apiClient: InternalDaemonApiClient;
}

interface InternalToolEntry {
	readonly spec: McpToolSpec;
	readonly isEnabled: (activeIds: ReadonlySet<string>) => boolean;
	readonly execute: (args: Record<string, unknown>, ctx: McpToolCallContext) => Promise<unknown>;
}

const SCOPE_ORDER: Record<DeviceTokenScope, number> = {
	"read-only": 0,
	"approve-only": 1,
	full: 2,
};

function requireScope(actual: DeviceTokenScope, minimum: DeviceTokenScope, actionLabel: string): void {
	if (SCOPE_ORDER[actual] < SCOPE_ORDER[minimum]) {
		throw new HarnessError(
			`権限不足: "${actionLabel}" には "${minimum}" 権限が必要です（現在のトークン権限: "${actual}"）。`,
			403,
		);
	}
}

function reqStr(args: Record<string, unknown>, key: string): string {
	const value = args[key];
	if (typeof value !== "string" || !value.trim()) {
		throw new HarnessError(`パラメータ "${key}"（空でない文字列）が必要です。`, 400);
	}
	return value.trim();
}

function optStr(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optNum(args: Record<string, unknown>, key: string): number | undefined {
	const value = args[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optBool(args: Record<string, unknown>, key: string): boolean | undefined {
	const value = args[key];
	return typeof value === "boolean" ? value : undefined;
}

function optRecord(args: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
	const value = args[key];
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function isPendingApprovalSurface(surface: SessionSurface): boolean {
	if (surface.kind === "external_approval") return surface.status === "pending";
	if (surface.kind === "action_plan") return surface.phase === "draft";
	if (surface.kind === "split_proposal") return surface.status === "pending";
	if (surface.kind === "plugin_custom") {
		if (surface.pluginId === SUDO_ASKPASS_ID && surface.surfaceType === SUDO_AUTH_SURFACE_TYPE) {
			return surface.status === "pending";
		}
		return surface.status === "pending";
	}
	return false;
}

function extractLatestAssistantText(messages: readonly unknown[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || typeof msg !== "object") continue;
		const rec = msg as Record<string, unknown>;
		if (rec.role !== "assistant") continue;
		if (typeof rec.text === "string" && rec.text.trim()) return rec.text;
		if (Array.isArray(rec.content)) {
			const texts = rec.content
				.filter((part): part is { type: "text"; text: string } => {
					if (!part || typeof part !== "object") return false;
					const p = part as Record<string, unknown>;
					return p.type === "text" && typeof p.text === "string";
				})
				.map((part) => part.text);
			if (texts.length > 0) return texts.join("\n");
		}
	}
	return undefined;
}

async function waitForSessionState(
	registry: SessionRegistry,
	surfaces: SurfaceManager | undefined,
	sessionId: string,
	timeoutMs: number,
	ctx: McpToolCallContext,
): Promise<Record<string, unknown>> {
	const clampedTimeout = Math.max(100, Math.min(300_000, Math.round(timeoutMs)));
	const inspect = () => {
		const page = registry.page(sessionId);
		const sessionSurfaces = surfaces?.list(sessionId) ?? page.surfaces ?? [];
		const pendingSurfaces = sessionSurfaces.filter(isPendingApprovalSurface);
		const isRunning = Boolean(page.currentRun);
		const latestAssistantText = extractLatestAssistantText(page.messages);
		return { page, pendingSurfaces, isRunning, latestAssistantText };
	};

	const initial = inspect();
	if (initial.pendingSurfaces.length > 0) {
		return {
			status: "waiting_for_approval",
			sessionId,
			pendingSurfaces: initial.pendingSurfaces,
			currentRun: initial.page.currentRun ?? null,
			latestRun: initial.page.latestRun ?? null,
			latestAssistantText: initial.latestAssistantText,
		};
	}
	if (!initial.isRunning) {
		return {
			status: "idle",
			sessionId,
			pendingSurfaces: [],
			currentRun: null,
			latestRun: initial.page.latestRun ?? null,
			latestAssistantText: initial.latestAssistantText,
		};
	}

	return new Promise<Record<string, unknown>>((resolveWait, rejectWait) => {
		let settled = false;
		let tick = 0;
		const finish = (result: Record<string, unknown>) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			unsubscribe();
			ctx.signal?.removeEventListener("abort", onAbort);
			resolveWait(result);
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			unsubscribe();
			rejectWait(new HarnessError("待機がキャンセルされました。", 499));
		};
		const check = () => {
			if (settled) return;
			let current: ReturnType<typeof inspect>;
			try {
				current = inspect();
			} catch (error) {
				settled = true;
				clearTimeout(timer);
				unsubscribe();
				ctx.signal?.removeEventListener("abort", onAbort);
				rejectWait(error);
				return;
			}
			if (current.pendingSurfaces.length > 0) {
				finish({
					status: "waiting_for_approval",
					sessionId,
					pendingSurfaces: current.pendingSurfaces,
					currentRun: current.page.currentRun ?? null,
					latestRun: current.page.latestRun ?? null,
					latestAssistantText: current.latestAssistantText,
				});
				return;
			}
			if (!current.isRunning) {
				finish({
					status: "idle",
					sessionId,
					pendingSurfaces: [],
					currentRun: null,
					latestRun: current.page.latestRun ?? null,
					latestAssistantText: current.latestAssistantText,
				});
				return;
			}
			tick += 1;
			ctx.onProgress?.(tick, undefined, `実行中 (${current.page.currentRun?.status ?? "running"})`);
		};

		const unsubscribe = registry.subscribe((event) => {
			if (event.sessionId && event.sessionId !== sessionId) return;
			check();
		});
		const timer = setTimeout(() => {
			const snap = inspect();
			finish({
				status: "timeout",
				sessionId,
				pendingSurfaces: snap.pendingSurfaces,
				currentRun: snap.page.currentRun ?? null,
				latestRun: snap.page.latestRun ?? null,
				latestAssistantText: snap.latestAssistantText,
			});
		}, clampedTimeout);
		timer.unref();
		if (ctx.signal) {
			if (ctx.signal.aborted) {
				onAbort();
				return;
			}
			ctx.signal.addEventListener("abort", onAbort, { once: true });
		}
		// Re-check immediately after subscribing to close any race window.
		check();
	});
}

export class HcodeMcpToolkit {
	private readonly deps: McpToolRegistryDeps;
	private readonly tools: readonly InternalToolEntry[];

	constructor(deps: McpToolRegistryDeps) {
		this.deps = deps;
		this.tools = this.buildTools();
	}

	private activePluginSet(): ReadonlySet<string> {
		const profile = this.deps.getHostRuntime()?.getPluginProfile();
		return new Set(profile?.activeIds ?? []);
	}

	listTools(): McpToolSpec[] {
		const active = this.activePluginSet();
		const hasProfile = active.size > 0;
		return this.tools.filter((entry) => !hasProfile || entry.isEnabled(active)).map((entry) => entry.spec);
	}

	async callTool(name: string, args: Record<string, unknown>, ctx: McpToolCallContext): Promise<unknown> {
		const entry = this.tools.find((item) => item.spec.name === name);
		if (!entry) {
			throw new HarnessError(`不明な MCP ツールです: ${name}`, 404);
		}
		const active = this.activePluginSet();
		if (active.size > 0 && !entry.isEnabled(active)) {
			throw new HarnessError(`ツール "${name}" に対応するプラグインが無効化されています。`, 404);
		}
		return entry.execute(args, ctx);
	}

	listResources(): McpResourceSpec[] {
		return [
			{
				uri: "hcode://workspaces",
				name: "Workspaces",
				description: "hCode に登録されている全ワークスペース一覧",
				mimeType: "application/json",
			},
			{
				uri: "hcode://sessions",
				name: "Sessions",
				description: "全ワークスペースの会話セッション一覧",
				mimeType: "application/json",
			},
			{
				uri: "hcode://plugins",
				name: "Plugins",
				description: "現在のプラグイン構成と有効/無効状態",
				mimeType: "application/json",
			},
			{
				uri: "hcode://models",
				name: "Models",
				description: "利用可能な LLM モデル・外部エージェント一覧",
				mimeType: "application/json",
			},
			{
				uri: "hcode://work-overview",
				name: "Work Overview",
				description: "全ワークスペース横断の実行中・最近の作業一覧",
				mimeType: "application/json",
			},
		];
	}

	listResourceTemplates(): McpResourceTemplateSpec[] {
		return [
			{
				uriTemplate: "hcode://sessions/{sessionId}",
				name: "Session Detail",
				description: "指定セッションの会話履歴・状態・保留中カード",
				mimeType: "application/json",
			},
			{
				uriTemplate: "hcode://workspaces/{workspaceId}/sessions",
				name: "Workspace Sessions",
				description: "指定ワークスペース内の会話セッション一覧",
				mimeType: "application/json",
			},
			{
				uriTemplate: "hcode://workspaces/{workspaceId}/files",
				name: "Workspace Root Files",
				description: "指定ワークスペース直下のファイル一覧",
				mimeType: "application/json",
			},
		];
	}

	async readResource(uri: string, ctx: McpToolCallContext): Promise<{ uri: string; mimeType: string; text: string }> {
		const registry = this.deps.getRegistry();
		if (uri === "hcode://workspaces") {
			const data = registry
				? registry.listWorkspaces().map((item) => ({ ...item, workspaceId: item.id }))
				: (await this.deps.apiClient.request({ method: "GET", path: "/api/workspaces", scope: ctx.scope })).data;
			return { uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) };
		}
		if (uri === "hcode://sessions") {
			const data = registry
				? registry.list()
				: (await this.deps.apiClient.request({ method: "GET", path: "/api/sessions", scope: ctx.scope })).data;
			return { uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) };
		}
		if (uri === "hcode://plugins") {
			const data =
				this.deps.getHostRuntime()?.getPluginProfile() ??
				(await this.deps.apiClient.request({ method: "GET", path: "/api/plugin-profile", scope: ctx.scope })).data;
			return { uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) };
		}
		if (uri === "hcode://models") {
			const res = await this.deps.apiClient.request({ method: "GET", path: "/api/models", scope: ctx.scope });
			return { uri, mimeType: "application/json", text: JSON.stringify(res.data, null, 2) };
		}
		if (uri === "hcode://work-overview") {
			const res = await this.deps.apiClient.request({ method: "GET", path: "/api/work-overview", scope: ctx.scope });
			return { uri, mimeType: "application/json", text: JSON.stringify(res.data, null, 2) };
		}
		const sessionMatch = /^hcode:\/\/sessions\/([^/]+)$/.exec(uri);
		if (sessionMatch) {
			const sessionId = decodeURIComponent(sessionMatch[1]);
			const data = registry
				? registry.page(sessionId)
				: (
						await this.deps.apiClient.request({
							method: "GET",
							path: `/api/sessions/${encodeURIComponent(sessionId)}`,
							scope: ctx.scope,
						})
					).data;
			return { uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) };
		}
		const wsSessionsMatch = /^hcode:\/\/workspaces\/([^/]+)\/sessions$/.exec(uri);
		if (wsSessionsMatch) {
			const workspaceId = decodeURIComponent(wsSessionsMatch[1]);
			const data = registry
				? registry.list(workspaceId)
				: (
						await this.deps.apiClient.request({
							method: "GET",
							path: "/api/sessions",
							query: { workspaceId },
							scope: ctx.scope,
						})
					).data;
			return { uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) };
		}
		const wsFilesMatch = /^hcode:\/\/workspaces\/([^/]+)\/files$/.exec(uri);
		if (wsFilesMatch) {
			const workspaceId = decodeURIComponent(wsFilesMatch[1]);
			const res = await this.deps.apiClient.request({
				method: "GET",
				path: `/api/workspaces/${encodeURIComponent(workspaceId)}/files`,
				scope: ctx.scope,
			});
			return { uri, mimeType: "application/json", text: JSON.stringify(res.data, null, 2) };
		}
		throw new HarnessError(`リソースが見つかりません: ${uri}`, 404);
	}

	private buildTools(): readonly InternalToolEntry[] {
		const { apiClient } = this.deps;

		return [
			{
				spec: {
					name: "hcode_workspace",
					title: "Workspace Management",
					description:
						"Manage hCode workspaces: list registered workspaces, add a directory, remove a workspace, or route a prompt to the best matching workspace/session.",
					inputSchema: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["list", "add", "remove", "route"] },
							path: { type: "string", description: "Absolute directory path (for action=add)" },
							workspaceId: { type: "string", description: "Target workspace ID (for action=remove)" },
							text: { type: "string", description: "Prompt text to route (for action=route)" },
						},
						required: ["action"],
					},
				},
				isEnabled: () => true,
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					if (action === "list") {
						const registry = this.deps.getRegistry();
						if (registry) return registry.listWorkspaces().map((item) => ({ ...item, workspaceId: item.id }));
						return (await apiClient.request({ method: "GET", path: "/api/workspaces", scope: ctx.scope })).data;
					}
					if (action === "add") {
						requireScope(ctx.scope, "full", "hcode_workspace.add");
						const path = reqStr(args, "path");
						return (
							await apiClient.request({
								method: "POST",
								path: "/api/workspaces",
								body: { path },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "remove") {
						requireScope(ctx.scope, "full", "hcode_workspace.remove");
						const workspaceId = reqStr(args, "workspaceId");
						return (
							await apiClient.request({
								method: "DELETE",
								path: `/api/workspaces/${encodeURIComponent(workspaceId)}`,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "route") {
						const text = reqStr(args, "text");
						return (
							await apiClient.request({
								method: "POST",
								path: "/api/workspaces/route",
								body: { text },
								scope: ctx.scope,
							})
						).data;
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_session",
					title: "Session Management",
					description:
						"Manage hCode conversations: list, get, create, rename, delete, search, paginate history, fetch tool results, view usage/todos, archive/restore, and import external sessions.",
					inputSchema: {
						type: "object",
						properties: {
							action: {
								type: "string",
								enum: [
									"list",
									"get",
									"create",
									"rename",
									"delete",
									"search",
									"history",
									"tool_result",
									"usage",
									"todos",
									"archive_list",
									"archive_restore",
									"import_sources",
									"import_discover",
									"import_preview",
									"import_run",
								],
							},
							workspaceId: { type: "string" },
							sessionId: { type: "string" },
							title: { type: "string" },
							model: {
								type: "object",
								properties: { provider: { type: "string" }, id: { type: "string" } },
							},
							thinkingLevel: { type: "string" },
							harnessMode: { type: "string" },
							approvalMode: { type: "string" },
							query: { type: "string" },
							limit: { type: "number" },
							before: { type: "string" },
							key: { type: "string" },
							offset: { type: "number" },
							source: { type: "string" },
							externalId: { type: "string" },
							payload: { type: "object" },
						},
						required: ["action"],
					},
				},
				isEnabled: () => true,
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					if (action === "list") {
						const workspaceId = optStr(args, "workspaceId");
						const registry = this.deps.getRegistry();
						if (registry) return registry.list(workspaceId);
						return (
							await apiClient.request({
								method: "GET",
								path: "/api/sessions",
								query: { workspaceId },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "get") {
						const sessionId = reqStr(args, "sessionId");
						const registry = this.deps.getRegistry();
						if (registry) return registry.page(sessionId);
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/sessions/${encodeURIComponent(sessionId)}`,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "create") {
						requireScope(ctx.scope, "full", "hcode_session.create");
						const body: Record<string, unknown> = {
							workspaceId: reqStr(args, "workspaceId"),
							...(optStr(args, "title") ? { title: optStr(args, "title") } : {}),
							...(optRecord(args, "model") ? { model: optRecord(args, "model") } : {}),
							...(optStr(args, "thinkingLevel") ? { thinkingLevel: optStr(args, "thinkingLevel") } : {}),
							...(optStr(args, "harnessMode") ? { harnessMode: optStr(args, "harnessMode") } : {}),
							...(optStr(args, "approvalMode") ? { approvalMode: optStr(args, "approvalMode") } : {}),
						};
						return (await apiClient.request({ method: "POST", path: "/api/sessions", body, scope: ctx.scope }))
							.data;
					}
					if (action === "rename") {
						requireScope(ctx.scope, "full", "hcode_session.rename");
						const sessionId = reqStr(args, "sessionId");
						const title = reqStr(args, "title");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/sessions/${encodeURIComponent(sessionId)}`,
								body: { title },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "delete") {
						requireScope(ctx.scope, "full", "hcode_session.delete");
						const sessionId = reqStr(args, "sessionId");
						return (
							await apiClient.request({
								method: "DELETE",
								path: `/api/sessions/${encodeURIComponent(sessionId)}`,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "search") {
						return (
							await apiClient.request({
								method: "GET",
								path: "/api/sessions/search",
								query: {
									q: reqStr(args, "query"),
									workspaceId: optStr(args, "workspaceId"),
									limit: optNum(args, "limit"),
								},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "history") {
						const sessionId = reqStr(args, "sessionId");
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/history`,
								query: { before: reqStr(args, "before") },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "tool_result") {
						const sessionId = reqStr(args, "sessionId");
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/tool-result`,
								query: { key: reqStr(args, "key"), offset: optNum(args, "offset") ?? 0 },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "usage") {
						const sessionId = reqStr(args, "sessionId");
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/usage-attribution`,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "todos") {
						const sessionId = reqStr(args, "sessionId");
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/todos`,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "archive_list") {
						return (await apiClient.request({ method: "GET", path: "/api/session-archive", scope: ctx.scope }))
							.data;
					}
					if (action === "archive_restore") {
						requireScope(ctx.scope, "full", "hcode_session.archive_restore");
						const sessionId = reqStr(args, "sessionId");
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/session-archive/${encodeURIComponent(sessionId)}/restore`,
								body: {},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "import_sources") {
						return (
							await apiClient.request({ method: "GET", path: "/api/session-imports/sources", scope: ctx.scope })
						).data;
					}
					if (action === "import_discover") {
						requireScope(ctx.scope, "full", "hcode_session.import_discover");
						const body = optRecord(args, "payload") ?? {
							...(optStr(args, "source") ? { source: optStr(args, "source") } : {}),
							...(optStr(args, "workspaceId") ? { workspaceId: optStr(args, "workspaceId") } : {}),
						};
						return (
							await apiClient.request({
								method: "POST",
								path: "/api/session-imports/discover",
								body,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "import_preview") {
						requireScope(ctx.scope, "full", "hcode_session.import_preview");
						const body = optRecord(args, "payload") ?? {
							source: reqStr(args, "source"),
							externalId: reqStr(args, "externalId"),
							...(optStr(args, "workspaceId") ? { workspaceId: optStr(args, "workspaceId") } : {}),
						};
						return (
							await apiClient.request({
								method: "POST",
								path: "/api/session-imports/preview",
								body,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "import_run") {
						requireScope(ctx.scope, "full", "hcode_session.import_run");
						const body = optRecord(args, "payload") ?? {
							source: reqStr(args, "source"),
							externalId: reqStr(args, "externalId"),
							workspaceId: reqStr(args, "workspaceId"),
							...(optRecord(args, "model") ? { model: optRecord(args, "model") } : {}),
							...(optStr(args, "thinkingLevel") ? { thinkingLevel: optStr(args, "thinkingLevel") } : {}),
						};
						return (
							await apiClient.request({ method: "POST", path: "/api/session-imports", body, scope: ctx.scope })
						).data;
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_chat",
					title: "Conversation Execution & Controls",
					description:
						"Send prompts/steer/follow_up (async by default, optional wait=true), wait for completion/approvals with progress streaming, abort runs, configure model/thinking/approval/harness/external/service-tier modes, compact context, and manage checkpoints, fork, handoff, or worktree split.",
					inputSchema: {
						type: "object",
						properties: {
							action: {
								type: "string",
								enum: [
									"prompt",
									"steer",
									"follow_up",
									"wait",
									"abort",
									"pending_input",
									"set_model",
									"set_thinking",
									"set_approval_mode",
									"set_harness_mode",
									"set_external_mode",
									"set_config_option",
									"set_service_tier",
									"compact",
									"checkpoints_list",
									"checkpoint_restore",
									"fork",
									"handoff",
									"split",
								],
							},
							sessionId: { type: "string" },
							text: { type: "string" },
							wait: { type: "boolean", description: "If true, wait for turn completion or approval prompt" },
							timeoutMs: { type: "number", description: "Wait timeout in ms (default 60000, max 300000)" },
							inputId: { type: "string" },
							pendingAction: { type: "string", enum: ["promote_steer", "edit", "cancel"] },
							provider: { type: "string" },
							modelId: { type: "string" },
							level: { type: "string" },
							approvalMode: { type: "string" },
							harnessMode: { type: "string" },
							modeId: { type: "string" },
							configId: { type: "string" },
							value: { type: "string" },
							serviceTier: { type: ["string", "null"] },
							instructions: { type: "string" },
							checkpointId: { type: "string" },
							restoreScope: { type: "string", enum: ["both", "conversation", "files"] },
							entryId: { type: "string" },
							title: { type: "string" },
							goal: { type: "string" },
							branchName: { type: "string" },
						},
						required: ["action", "sessionId"],
					},
				},
				isEnabled: () => true,
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					const sessionId = reqStr(args, "sessionId");

					if (action === "prompt" || action === "steer" || action === "follow_up") {
						requireScope(ctx.scope, "full", `hcode_chat.${action}`);
						const text = reqStr(args, "text");
						const registry = this.deps.getRegistry();
						const teams = this.deps.getTeams();
						if (!registry || !teams) {
							throw new HarnessError("Session registry or team manager is unavailable", 503);
						}
						// Mark MCP origin so sudo-askpass preserves non-interactive pre-hook behavior.
						this.deps.getSudoAskpass()?.setSessionOrigin(sessionId, "mcp");
						const mode = action === "steer" ? "steer" : action === "follow_up" ? "followUp" : "prompt";
						const result = await teams.prompt(sessionId, { text, mode });
						if (optBool(args, "wait")) {
							const waited = await waitForSessionState(
								registry,
								this.deps.getSurfaces(),
								sessionId,
								optNum(args, "timeoutMs") ?? 60_000,
								ctx,
							);
							return { dispatched: result, ...waited };
						}
						return result;
					}
					if (action === "wait") {
						const registry = this.deps.getRegistry();
						if (!registry) throw new HarnessError("Session registry is unavailable", 503);
						return waitForSessionState(
							registry,
							this.deps.getSurfaces(),
							sessionId,
							optNum(args, "timeoutMs") ?? 60_000,
							ctx,
						);
					}
					if (action === "abort") {
						requireScope(ctx.scope, "approve-only", "hcode_chat.abort");
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/abort`,
								body: {},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "pending_input") {
						requireScope(ctx.scope, "full", "hcode_chat.pending_input");
						const inputId = reqStr(args, "inputId");
						const pendingAction = reqStr(args, "pendingAction");
						const body: Record<string, unknown> = { action: pendingAction };
						if (optStr(args, "text")) body.text = optStr(args, "text");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/pending-inputs/${encodeURIComponent(inputId)}`,
								body,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "set_model") {
						requireScope(ctx.scope, "full", "hcode_chat.set_model");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/model`,
								body: { provider: reqStr(args, "provider"), id: reqStr(args, "modelId") },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "set_thinking") {
						requireScope(ctx.scope, "full", "hcode_chat.set_thinking");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/thinking`,
								body: { level: reqStr(args, "level") },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "set_approval_mode") {
						requireScope(ctx.scope, "full", "hcode_chat.set_approval_mode");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/approval-mode`,
								body: { approvalMode: reqStr(args, "approvalMode") },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "set_harness_mode") {
						requireScope(ctx.scope, "full", "hcode_chat.set_harness_mode");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/harness-mode`,
								body: { harnessMode: reqStr(args, "harnessMode") },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "set_external_mode") {
						requireScope(ctx.scope, "full", "hcode_chat.set_external_mode");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/external-mode`,
								body: { modeId: reqStr(args, "modeId") },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "set_config_option") {
						requireScope(ctx.scope, "full", "hcode_chat.set_config_option");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/config-option`,
								body: { configId: reqStr(args, "configId"), value: reqStr(args, "value") },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "set_service_tier") {
						requireScope(ctx.scope, "full", "hcode_chat.set_service_tier");
						const serviceTier = args.serviceTier === null ? null : reqStr(args, "serviceTier");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/service-tier`,
								body: { serviceTier },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "compact") {
						requireScope(ctx.scope, "full", "hcode_chat.compact");
						const instructions = optStr(args, "instructions");
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/compact`,
								body: instructions ? { instructions } : {},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "checkpoints_list") {
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "checkpoint_restore") {
						requireScope(ctx.scope, "full", "hcode_chat.checkpoint_restore");
						const checkpointId = reqStr(args, "checkpointId");
						const restoreScope = optStr(args, "restoreScope") ?? "both";
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
								body: { scope: restoreScope },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "fork") {
						requireScope(ctx.scope, "full", "hcode_chat.fork");
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
								body: {
									...(optStr(args, "entryId") ? { entryId: optStr(args, "entryId") } : {}),
									...(optStr(args, "title") ? { title: optStr(args, "title") } : {}),
								},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "handoff") {
						requireScope(ctx.scope, "full", "hcode_chat.handoff");
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/handoff`,
								body: {
									...(optStr(args, "goal") ? { goal: optStr(args, "goal") } : {}),
									...(optStr(args, "title") ? { title: optStr(args, "title") } : {}),
								},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "split") {
						requireScope(ctx.scope, "full", "hcode_chat.split");
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/split`,
								body: {
									...(optStr(args, "text") ? { prompt: optStr(args, "text") } : {}),
									...(optStr(args, "branchName") ? { branchName: optStr(args, "branchName") } : {}),
									...(optStr(args, "title") ? { title: optStr(args, "title") } : {}),
								},
								scope: ctx.scope,
							})
						).data;
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_surface",
					title: "Approvals & Interactive Cards",
					description:
						"List or respond to session surfaces (action_plan, external_approval, split_proposal, pr_lifecycle, plugin_custom). Note: sudo_auth password cards cannot be submitted via MCP.",
					inputSchema: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["list", "respond"] },
							sessionId: { type: "string" },
							pendingOnly: { type: "boolean" },
							surfaceId: { type: "string" },
							surfaceAction: {
								type: "object",
								description:
									"SurfaceAction payload (e.g. { type: 'respond_external_approval', choiceId: 'accept' } or { type: 'approve_plan', steps: [...] })",
							},
						},
						required: ["action", "sessionId"],
					},
				},
				isEnabled: () => true,
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					const sessionId = reqStr(args, "sessionId");
					const surfaces = this.deps.getSurfaces();
					if (action === "list") {
						const all = surfaces?.list(sessionId) ?? this.deps.getRegistry()?.page(sessionId).surfaces ?? [];
						return optBool(args, "pendingOnly") ? all.filter(isPendingApprovalSurface) : all;
					}
					if (action === "respond") {
						requireScope(ctx.scope, "approve-only", "hcode_surface.respond");
						const surfaceId = reqStr(args, "surfaceId");
						if (isSudoAuthSurface(surfaces, sessionId, surfaceId)) {
							throw new HarnessError(
								"sudo パスワード入力カードは MCP 経由では操作できません。hCode の画面から直接入力してください。",
								403,
							);
						}
						const surfaceAction = optRecord(args, "surfaceAction") as SurfaceAction | undefined;
						if (!surfaceAction) throw new HarnessError("surfaceAction オブジェクトが必要です。", 400);
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/surfaces/${encodeURIComponent(surfaceId)}/action`,
								body: surfaceAction,
								scope: ctx.scope,
							})
						).data;
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_goal",
					title: "Goal Mode",
					description: "Get, set, pause, resume, complete, or drop Goal mode on a session.",
					inputSchema: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["get", "set", "pause", "resume", "complete", "drop"] },
							sessionId: { type: "string" },
							objective: { type: "string" },
							reason: { type: "string" },
						},
						required: ["action", "sessionId"],
					},
				},
				isEnabled: (active) => active.has(GOAL_ID),
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					const sessionId = reqStr(args, "sessionId");
					if (action === "get") {
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/goal`,
								scope: ctx.scope,
							})
						).data;
					}
					requireScope(ctx.scope, "full", `hcode_goal.${action}`);
					this.deps.getSudoAskpass()?.setSessionOrigin(sessionId, "mcp");
					const body: Record<string, unknown> = { op: action };
					if (optStr(args, "objective")) body.objective = optStr(args, "objective");
					if (optStr(args, "reason")) body.reason = optStr(args, "reason");
					return (
						await apiClient.request({
							method: "POST",
							path: `/api/sessions/${encodeURIComponent(sessionId)}/goal`,
							body,
							scope: ctx.scope,
						})
					).data;
				},
			},
			{
				spec: {
					name: "hcode_hyakki",
					title: "Hyakki-Yako (Swarm) & Teams",
					description:
						"Start/pause/continue Hyakki-Yako swarms, update board tasks, run verification checks, adopt/discard/sync worker worktrees, inspect work overview & agent diffs, and message team agents.",
					inputSchema: {
						type: "object",
						properties: {
							action: {
								type: "string",
								enum: [
									"start",
									"pause",
									"continue",
									"update_task",
									"run_check",
									"worktree",
									"work_overview",
									"agent_diff",
									"team_message",
									"list_agents",
								],
							},
							workspaceId: { type: "string" },
							sessionId: { type: "string" },
							objective: { type: "string" },
							taskId: { type: "string" },
							checkId: { type: "string" },
							agentId: { type: "string" },
							worktreeOp: { type: "string", enum: ["adopt", "discard", "sync"] },
							message: { type: "string" },
							patch: { type: "object" },
							force: { type: "boolean" },
							payload: { type: "object" },
						},
						required: ["action"],
					},
				},
				isEnabled: (active) => active.has(HYAKKI_ID) || active.has(TEAM_TOOLS_ID),
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					if (action === "work_overview") {
						return (await apiClient.request({ method: "GET", path: "/api/work-overview", scope: ctx.scope }))
							.data;
					}
					if (action === "agent_diff") {
						const agentId = reqStr(args, "agentId");
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/work/${encodeURIComponent(agentId)}/diff`,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "list_agents") {
						const workspaceId = reqStr(args, "workspaceId");
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/workspaces/${encodeURIComponent(workspaceId)}/agents`,
								scope: ctx.scope,
							})
						).data;
					}
					requireScope(ctx.scope, "full", `hcode_hyakki.${action}`);
					if (action === "start") {
						const workspaceId = reqStr(args, "workspaceId");
						const body = optRecord(args, "payload") ?? { objective: reqStr(args, "objective") };
						const res = await apiClient.request({
							method: "POST",
							path: `/api/workspaces/${encodeURIComponent(workspaceId)}/swarm`,
							body,
							scope: ctx.scope,
						});
						const startedSessionId =
							res.data &&
							typeof res.data === "object" &&
							typeof (res.data as { sessionId?: unknown }).sessionId === "string"
								? (res.data as { sessionId: string }).sessionId
								: undefined;
						if (startedSessionId) this.deps.getSudoAskpass()?.setSessionOrigin(startedSessionId, "mcp");
						return res.data;
					}
					if (action === "pause" || action === "continue") {
						const sessionId = reqStr(args, "sessionId");
						if (action === "continue") this.deps.getSudoAskpass()?.setSessionOrigin(sessionId, "mcp");
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/swarm/${action}`,
								body: {},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "update_task") {
						const sessionId = reqStr(args, "sessionId");
						const taskId = reqStr(args, "taskId");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/hyakki/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}`,
								body: optRecord(args, "patch") ?? {},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "run_check") {
						const sessionId = reqStr(args, "sessionId");
						const checkId = reqStr(args, "checkId");
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/hyakki/${encodeURIComponent(sessionId)}/checks/${encodeURIComponent(checkId)}/run`,
								body: optBool(args, "force") !== undefined ? { force: optBool(args, "force") } : {},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "worktree") {
						const sessionId = reqStr(args, "sessionId");
						const agentId = reqStr(args, "agentId");
						const op = reqStr(args, "worktreeOp");
						if (op !== "adopt" && op !== "discard" && op !== "sync") {
							throw new HarnessError("worktreeOp は adopt / discard / sync のいずれかを指定してください。", 400);
						}
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/hyakki/${encodeURIComponent(sessionId)}/worktrees/${encodeURIComponent(agentId)}/${op}`,
								body: {},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "team_message") {
						const sessionId = reqStr(args, "sessionId");
						const agentId = reqStr(args, "agentId");
						const message = reqStr(args, "message");
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/team-message`,
								body: { agentId, message },
								scope: ctx.scope,
							})
						).data;
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_terminal",
					title: "Integrated Terminal",
					description:
						"List, create, write input to, read screen buffer from, resize, and close hCode integrated PTY terminals.",
					inputSchema: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["list", "create", "write", "read", "resize", "close"] },
							workspaceId: { type: "string" },
							terminalId: { type: "string" },
							data: { type: "string", description: "Text/keystrokes to send (include \\n for Enter)" },
							cols: { type: "number" },
							rows: { type: "number" },
							maxChars: { type: "number" },
						},
						required: ["action"],
					},
				},
				isEnabled: (active) => active.has(TERMINAL_ID),
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					const terminals = this.deps.getTerminals();
					if (!terminals) {
						throw new HarnessError(
							"統合ターミナルが利用できません（node-pty 未導入またはプラグイン無効）。",
							503,
						);
					}
					if (action === "list") {
						const workspaceId = reqStr(args, "workspaceId");
						this.deps.getFiles()?.getWorkspaceRoot(workspaceId);
						return terminals.list(workspaceId);
					}
					if (action === "read") {
						const terminalId = reqStr(args, "terminalId");
						return terminals.readScreen(terminalId, { maxChars: optNum(args, "maxChars") });
					}
					requireScope(ctx.scope, "full", `hcode_terminal.${action}`);
					if (action === "create") {
						return terminals.create({
							workspaceId: reqStr(args, "workspaceId"),
							cols: Math.round(optNum(args, "cols") ?? 120),
							rows: Math.round(optNum(args, "rows") ?? 32),
						});
					}
					if (action === "write") {
						const terminalId = reqStr(args, "terminalId");
						const data = typeof args.data === "string" ? args.data : "";
						if (!data) throw new HarnessError("送信する data が空です。", 400);
						terminals.writeInput(terminalId, data);
						return { sent: true, bytes: Buffer.byteLength(data, "utf8") };
					}
					if (action === "resize") {
						return terminals.resize(
							reqStr(args, "terminalId"),
							Math.round(optNum(args, "cols") ?? 120),
							Math.round(optNum(args, "rows") ?? 32),
						);
					}
					if (action === "close") {
						await terminals.close(reqStr(args, "terminalId"));
						return { closed: true };
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_files",
					title: "Workspace Files & Editor",
					description:
						"Browse file tree, search files, read previews/editable files, create new files, or save edited files inside a workspace.",
					inputSchema: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["tree", "search", "read", "read_editable", "write", "create"] },
							workspaceId: { type: "string" },
							path: { type: "string" },
							query: { type: "string" },
							offset: { type: "number" },
							limit: { type: "number" },
							text: { type: "string" },
							revision: { type: "string" },
						},
						required: ["action", "workspaceId"],
					},
				},
				isEnabled: (active) => active.has(WORKSPACE_FILES_ID),
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					const workspaceId = reqStr(args, "workspaceId");
					const ws = encodeURIComponent(workspaceId);
					if (action === "tree") {
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/workspaces/${ws}/files`,
								query: { path: optStr(args, "path") ?? "" },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "search") {
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/workspaces/${ws}/file-search`,
								query: { q: optStr(args, "query") ?? "", limit: optNum(args, "limit") ?? 100 },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "read") {
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/workspaces/${ws}/file`,
								query: {
									path: reqStr(args, "path"),
									offset: optNum(args, "offset") ?? 1,
									limit: optNum(args, "limit") ?? 200,
								},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "read_editable") {
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/workspaces/${ws}/file-edit`,
								query: { path: reqStr(args, "path") },
								scope: ctx.scope,
							})
						).data;
					}
					requireScope(ctx.scope, "full", `hcode_files.${action}`);
					if (action === "create") {
						const files = this.deps.getFiles();
						if (!files) throw new HarnessError("WorkspaceFiles service is unavailable", 503);
						const path = reqStr(args, "path");
						const text = typeof args.text === "string" ? args.text : "";
						return files.create(workspaceId, path, Buffer.from(text, "utf8"));
					}
					if (action === "write") {
						const path = reqStr(args, "path");
						const text = typeof args.text === "string" ? args.text : "";
						let revision = optStr(args, "revision");
						if (!revision) {
							const current = await apiClient.request({
								method: "GET",
								path: `/api/workspaces/${ws}/file-edit`,
								query: { path },
								scope: ctx.scope,
							});
							if (
								current.data &&
								typeof current.data === "object" &&
								typeof (current.data as { revision?: unknown }).revision === "string"
							) {
								revision = (current.data as { revision: string }).revision;
							}
						}
						if (!revision) throw new HarnessError("ファイル保存には revision が必要です。", 400);
						return (
							await apiClient.request({
								method: "PUT",
								path: `/api/workspaces/${ws}/file-edit`,
								query: { path },
								body: { revision, text },
								scope: ctx.scope,
							})
						).data;
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_git_pr",
					title: "Git Review & Pull Requests",
					description:
						"Inspect Git status, Git diff review, GitHub dashboard, and create or attach Pull Requests.",
					inputSchema: {
						type: "object",
						properties: {
							action: {
								type: "string",
								enum: ["git_status", "git_review", "pr_create_or_attach", "github_dashboard"],
							},
							workspaceId: { type: "string" },
							sessionId: { type: "string" },
							payload: { type: "object" },
						},
						required: ["action"],
					},
				},
				isEnabled: (active) =>
					active.has(PR_LIFECYCLE_ID) || active.has(GIT_REVIEW_ID) || active.has(GITHUB_DASHBOARD_ID),
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					if (action === "github_dashboard") {
						return (await apiClient.request({ method: "GET", path: "/api/home/github", scope: ctx.scope })).data;
					}
					if (action === "git_status") {
						const sessionId = optStr(args, "sessionId");
						if (sessionId) {
							return (
								await apiClient.request({
									method: "GET",
									path: `/api/sessions/${encodeURIComponent(sessionId)}/git-status`,
									scope: ctx.scope,
								})
							).data;
						}
						const workspaceId = reqStr(args, "workspaceId");
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/workspaces/${encodeURIComponent(workspaceId)}/git-status`,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "git_review") {
						const sessionId = reqStr(args, "sessionId");
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/git-review`,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "pr_create_or_attach") {
						requireScope(ctx.scope, "full", "hcode_git_pr.pr_create_or_attach");
						const sessionId = reqStr(args, "sessionId");
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/sessions/${encodeURIComponent(sessionId)}/pr`,
								body: optRecord(args, "payload") ?? {},
								scope: ctx.scope,
							})
						).data;
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_canvas",
					title: "Design Canvas",
					description: "Read, save, or compose a workspace Design Canvas document.",
					inputSchema: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["get", "save", "compose"] },
							workspaceId: { type: "string" },
							document: { type: "object" },
						},
						required: ["action", "workspaceId"],
					},
				},
				isEnabled: (active) => active.has(CANVAS_ID),
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					const ws = encodeURIComponent(reqStr(args, "workspaceId"));
					if (action === "get") {
						return (
							await apiClient.request({ method: "GET", path: `/api/workspaces/${ws}/canvas`, scope: ctx.scope })
						).data;
					}
					requireScope(ctx.scope, "full", `hcode_canvas.${action}`);
					const document = optRecord(args, "document");
					if (!document) throw new HarnessError("document オブジェクトが必要です。", 400);
					if (action === "save") {
						return (
							await apiClient.request({
								method: "PUT",
								path: `/api/workspaces/${ws}/canvas`,
								body: document,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "compose") {
						return (
							await apiClient.request({
								method: "POST",
								path: `/api/workspaces/${ws}/canvas/compose`,
								body: document,
								scope: ctx.scope,
							})
						).data;
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_memory",
					title: "Long-Term Memory",
					description: "List, search, create, update, and delete persistent hCode memories.",
					inputSchema: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["list", "create", "update", "delete"] },
							id: { type: "string" },
							workspaceId: { type: "string" },
							query: { type: "string" },
							kind: { type: "string" },
							payload: { type: "object" },
						},
						required: ["action"],
					},
				},
				isEnabled: (active) => active.has(MEMORY_ID),
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					if (action === "list") {
						return (
							await apiClient.request({
								method: "GET",
								path: "/api/memories",
								query: {
									workspaceId: optStr(args, "workspaceId"),
									q: optStr(args, "query"),
									kind: optStr(args, "kind"),
								},
								scope: ctx.scope,
							})
						).data;
					}
					requireScope(ctx.scope, "full", `hcode_memory.${action}`);
					if (action === "create") {
						return (
							await apiClient.request({
								method: "POST",
								path: "/api/memories",
								body: optRecord(args, "payload") ?? {},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "update") {
						const id = reqStr(args, "id");
						return (
							await apiClient.request({
								method: "PATCH",
								path: `/api/memories/${encodeURIComponent(id)}`,
								body: optRecord(args, "payload") ?? {},
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "delete") {
						const id = reqStr(args, "id");
						return (
							await apiClient.request({
								method: "DELETE",
								path: `/api/memories/${encodeURIComponent(id)}`,
								scope: ctx.scope,
							})
						).data;
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_settings",
					title: "Settings, Policy, External Agents & Telemetry",
					description:
						"Inspect models, environment status, account usage, storage, telemetry, TTSR rules, UI preferences, project policy, external agents, and outbound mcp.json servers.",
					inputSchema: {
						type: "object",
						properties: {
							action: {
								type: "string",
								enum: [
									"models",
									"environment_status",
									"account_usage",
									"storage",
									"policy_get",
									"policy_set",
									"mcp_clients_list",
									"mcp_clients_add",
									"mcp_clients_patch",
									"mcp_clients_delete",
									"external_agents_list",
									"external_agents_health",
									"ttsr_list",
									"ui_preferences_get",
									"ui_preferences_patch",
									"telemetry_summary",
									"telemetry_traces",
								],
							},
							workspaceId: { type: "string" },
							name: { type: "string" },
							key: { type: "string" },
							scope: { type: "string" },
							payload: { type: "object" },
						},
						required: ["action"],
					},
				},
				isEnabled: () => true,
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					switch (action) {
						case "models":
							return (await apiClient.request({ method: "GET", path: "/api/models", scope: ctx.scope })).data;
						case "environment_status":
							return (
								await apiClient.request({ method: "GET", path: "/api/environment-status", scope: ctx.scope })
							).data;
						case "account_usage":
							return (await apiClient.request({ method: "GET", path: "/api/account-usage", scope: ctx.scope }))
								.data;
						case "storage":
							return (await apiClient.request({ method: "GET", path: "/api/storage", scope: ctx.scope })).data;
						case "policy_get": {
							const ws = encodeURIComponent(reqStr(args, "workspaceId"));
							return (
								await apiClient.request({
									method: "GET",
									path: `/api/workspaces/${ws}/policy`,
									scope: ctx.scope,
								})
							).data;
						}
						case "policy_set": {
							requireScope(ctx.scope, "full", "hcode_settings.policy_set");
							const ws = encodeURIComponent(reqStr(args, "workspaceId"));
							return (
								await apiClient.request({
									method: "PUT",
									path: `/api/workspaces/${ws}/policy`,
									body: optRecord(args, "payload") ?? {},
									scope: ctx.scope,
								})
							).data;
						}
						case "mcp_clients_list":
							return (
								await apiClient.request({
									method: "GET",
									path: "/api/mcp/servers",
									query: { workspaceId: optStr(args, "workspaceId") },
									scope: ctx.scope,
								})
							).data;
						case "mcp_clients_add":
							requireScope(ctx.scope, "full", "hcode_settings.mcp_clients_add");
							return (
								await apiClient.request({
									method: "POST",
									path: "/api/mcp/servers",
									body: optRecord(args, "payload") ?? {},
									scope: ctx.scope,
								})
							).data;
						case "mcp_clients_patch": {
							requireScope(ctx.scope, "full", "hcode_settings.mcp_clients_patch");
							const name = encodeURIComponent(reqStr(args, "name"));
							return (
								await apiClient.request({
									method: "PATCH",
									path: `/api/mcp/servers/${name}`,
									body: optRecord(args, "payload") ?? {},
									scope: ctx.scope,
								})
							).data;
						}
						case "mcp_clients_delete": {
							requireScope(ctx.scope, "full", "hcode_settings.mcp_clients_delete");
							const name = encodeURIComponent(reqStr(args, "name"));
							return (
								await apiClient.request({
									method: "DELETE",
									path: `/api/mcp/servers/${name}`,
									query: { workspaceId: optStr(args, "workspaceId"), scope: optStr(args, "scope") },
									scope: ctx.scope,
								})
							).data;
						}
						case "external_agents_list":
							return (await apiClient.request({ method: "GET", path: "/api/external-agents", scope: ctx.scope }))
								.data;
						case "external_agents_health":
							return (
								await apiClient.request({
									method: "GET",
									path: "/api/external-agents/health",
									scope: ctx.scope,
								})
							).data;
						case "ttsr_list":
							return (await apiClient.request({ method: "GET", path: "/api/ttsr/rules", scope: ctx.scope }))
								.data;
						case "ui_preferences_get":
							return (
								await apiClient.request({
									method: "GET",
									path: "/api/ui-preferences",
									query: { key: optStr(args, "key") },
									scope: ctx.scope,
								})
							).data;
						case "ui_preferences_patch":
							requireScope(ctx.scope, "full", "hcode_settings.ui_preferences_patch");
							return (
								await apiClient.request({
									method: "PATCH",
									path: "/api/ui-preferences",
									body: optRecord(args, "payload") ?? {},
									scope: ctx.scope,
								})
							).data;
						case "telemetry_summary":
							return (
								await apiClient.request({ method: "GET", path: "/api/telemetry/summary", scope: ctx.scope })
							).data;
						case "telemetry_traces":
							return (
								await apiClient.request({ method: "GET", path: "/api/telemetry/traces", scope: ctx.scope })
							).data;
						default:
							throw new HarnessError(`不明な action: ${action}`, 400);
					}
				},
			},
			{
				spec: {
					name: "hcode_plugins",
					title: "Plugin Management",
					description:
						"Inspect active plugin profile, toggle plugins live, register/remove external plugins, and get/update plugin configuration.",
					inputSchema: {
						type: "object",
						properties: {
							action: {
								type: "string",
								enum: [
									"profile",
									"list",
									"set_enabled",
									"add_external",
									"remove_external",
									"config_get",
									"config_set",
									"config_patch",
									"config_delete",
								],
							},
							pluginId: { type: "string" },
							enabled: { type: "boolean" },
							module: { type: "string" },
							config: { type: "object" },
						},
						required: ["action"],
					},
				},
				isEnabled: () => true,
				execute: async (args, ctx) => {
					const action = reqStr(args, "action");
					if (action === "profile") {
						return (
							this.deps.getHostRuntime()?.getPluginProfile() ??
							(await apiClient.request({ method: "GET", path: "/api/plugin-profile", scope: ctx.scope })).data
						);
					}
					if (action === "list") {
						return (await apiClient.request({ method: "GET", path: "/api/plugin-management", scope: ctx.scope }))
							.data;
					}
					if (action === "config_get") {
						const pluginId = encodeURIComponent(reqStr(args, "pluginId"));
						return (
							await apiClient.request({
								method: "GET",
								path: `/api/plugin-config/${pluginId}`,
								scope: ctx.scope,
							})
						).data;
					}
					requireScope(ctx.scope, "full", `hcode_plugins.${action}`);
					if (action === "set_enabled") {
						const id = reqStr(args, "pluginId");
						const enabled = optBool(args, "enabled");
						if (enabled === undefined) throw new HarnessError("enabled (boolean) が必要です。", 400);
						return (
							await apiClient.request({
								method: "PATCH",
								path: "/api/plugin-management",
								body: { op: "enable", id, enabled },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "add_external") {
						return (
							await apiClient.request({
								method: "PATCH",
								path: "/api/plugin-management",
								body: { op: "add", id: reqStr(args, "pluginId"), module: reqStr(args, "module") },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "remove_external") {
						return (
							await apiClient.request({
								method: "PATCH",
								path: "/api/plugin-management",
								body: { op: "remove", id: reqStr(args, "pluginId") },
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "config_set" || action === "config_patch") {
						const pluginId = encodeURIComponent(reqStr(args, "pluginId"));
						const config = optRecord(args, "config");
						if (!config) throw new HarnessError("config オブジェクトが必要です。", 400);
						return (
							await apiClient.request({
								method: action === "config_set" ? "PUT" : "PATCH",
								path: `/api/plugin-config/${pluginId}`,
								body: config,
								scope: ctx.scope,
							})
						).data;
					}
					if (action === "config_delete") {
						const pluginId = encodeURIComponent(reqStr(args, "pluginId"));
						return (
							await apiClient.request({
								method: "DELETE",
								path: `/api/plugin-config/${pluginId}`,
								scope: ctx.scope,
							})
						).data;
					}
					throw new HarnessError(`不明な action: ${action}`, 400);
				},
			},
			{
				spec: {
					name: "hcode_api",
					title: "Generic hCode API Fallback",
					description:
						"Invoke any allowed hCode /api/* endpoint (including third-party plugin routes) under the caller's token scope. Blocked for device tokens, raw credentials/auth, and sudo_auth cards.",
					inputSchema: {
						type: "object",
						properties: {
							method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
							path: { type: "string", description: "API path starting with /api/" },
							query: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } },
							body: {},
						},
						required: ["method", "path"],
					},
				},
				isEnabled: () => true,
				execute: async (args, ctx) => {
					const method = reqStr(args, "method").toUpperCase();
					if (
						method !== "GET" &&
						method !== "POST" &&
						method !== "PUT" &&
						method !== "PATCH" &&
						method !== "DELETE"
					) {
						throw new HarnessError(`未対応の HTTP メソッドです: ${method}`, 400);
					}
					const path = reqStr(args, "path");
					const rawQuery = optRecord(args, "query");
					const query: Record<string, string | number | boolean | undefined> | undefined = rawQuery
						? (Object.fromEntries(
								Object.entries(rawQuery).filter(
									([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
								),
							) as Record<string, string | number | boolean>)
						: undefined;
					const res = await apiClient.request({
						method,
						path,
						query,
						body: args.body,
						scope: ctx.scope,
						signal: ctx.signal,
					});
					return res.data;
				},
			},
		];
	}
}
