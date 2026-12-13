import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyHttpProxySettings, configureHttpDispatcher, ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { toString as qrCodeText } from "qrcode";
import { Type } from "typebox";
import {
	credentialSchema,
	responsibilitySchema,
	workspaceCreateSchema,
	workspacePickerSchema,
} from "../shared/contracts.ts";
import { normalizeMinimalTools } from "../shared/harness-mode.ts";
import {
	ACCOUNT_USAGE_ID,
	ACTION_PLAN_ID,
	BROWSER_ADJUSTMENTS_ID,
	BROWSER_TOOLS_ID,
	CANVAS_ID,
	COMPUTER_TOOLS_ID,
	DEFAULT_THEME_ID,
	EXTERNAL_AGENTS_ID,
	GIT_REVIEW_ID,
	GITHUB_DASHBOARD_ID,
	GOAL_ID,
	HASHLINE_ID,
	HYAKKI_ID,
	JEV_COMPUTER_ID,
	LAYOUT_SWITCHER_ID,
	MODEL_PROVIDERS_ID,
	MULTI_SESSION_TRAY_ID,
	NATIVE_PI_RUNTIME_ID,
	PLAN_EXECUTION_ID,
	PLUGIN_MANAGER_ID,
	RUNTIME_CONTEXT_ID,
	SESSION_ARCHIVE_ID,
	SESSION_IMPORT_ID,
	SESSION_SEARCH_ID,
	SESSION_STORAGE_ID,
	SHELL_PROCESS_ID,
	STORAGE_USAGE_ID,
	standardTheme,
	TEAM_TOOLS_ID,
	TERMINAL_ID,
	TEXT_TRANSFORM_ID,
	UPDATES_ID,
	WEB_SEARCH_ID,
	WORK_OVERVIEW_ID,
	WORKSPACE_FILES_ID,
	WORKSPACE_ROUTER_ID,
	WORKSPACE_UI_ID,
} from "../shared/plugin-profile.ts";
import type { JevSelection } from "../shared/workspace-routing.ts";
import { AgentWorktrees } from "./agent-worktrees.ts";
import { ArtifactStore } from "./artifacts.ts";
import { AuthLoginManager, authLoginPromptSchema, authLoginSchema } from "./auth-login.ts";
import { CLI_HELP, type CliOptions, openBrowser, parseCliArgs, resolveCliWorkspace } from "./cli.ts";
import { createHarnessSettings, getHarnessAgentDir } from "./config.ts";
import { CustomProviderError, CustomProviders, customProviderCreateSchema } from "./custom-providers.ts";
import { EventHub } from "./events.ts";
import { ExternalAgentsValidationError } from "./external-agents/store.ts";
import { pickWorkspaceFolder } from "./folder-picker.ts";
import { createHttpHost, HttpError, readJson, sendJson } from "./http-host.ts";
import { serveWorkspaceImage } from "./image-content.ts";
import { hydrateProcessEnvironment } from "./login-env.ts";
import { ModelCatalogService, ModelCatalogValidationError } from "./model-catalog.ts";
import { ACTION_PLAN_META, actionPlanPlugin } from "./plugins/action-plan.ts";
import { BROWSER_TOOLS_META, browserToolsPlugin } from "./plugins/browser-tools.ts";
import { CANVAS_META, canvasPlugin } from "./plugins/canvas.ts";
import { COMPUTER_TOOLS_META, computerToolsPlugin } from "./plugins/computer-tools.ts";
import { PluginConfigValidationError } from "./plugins/config-store.ts";
import { CORE_SERVICES, createEnvironmentStatusRegistry } from "./plugins/core-services.ts";
import { createExecutionRuntimeRegistry } from "./plugins/execution-runtime.ts";
import { EXTERNAL_AGENTS_META, externalAgentsPlugin } from "./plugins/external-agents.ts";
import { GOAL_META, goalPlugin } from "./plugins/goal.ts";
import { HYAKKI_META, hyakkiPlugin } from "./plugins/hyakki.ts";
import {
	ACCOUNT_USAGE_META,
	accountUsagePlugin,
	GITHUB_DASHBOARD_META,
	githubDashboardPlugin,
} from "./plugins/integrations.ts";
import { JEV_COMPUTER_META, jevComputerPlugin } from "./plugins/jev-computer.ts";
import { PLUGIN_MANAGER_META, pluginManager } from "./plugins/manager.ts";
import { NATIVE_PI_RUNTIME_META, nativePiRuntimePlugin } from "./plugins/native-pi-runtime.ts";
import {
	BROWSER_ADJUSTMENTS_META,
	browserAdjustmentsPlugin,
	GIT_REVIEW_META,
	gitReviewPlugin,
	TEXT_TRANSFORM_META,
	textTransformPlugin,
	WORKSPACE_ROUTER_META,
	workspaceRouterPlugin,
} from "./plugins/product-features.ts";
import { RUNTIME_CONTEXT_META, runtimeContextPlugin } from "./plugins/runtime-context.ts";
import {
	type BuiltinPluginSpec,
	defineBuiltinPlugin,
	defineServerPlugin,
	loadServerProfile,
} from "./plugins/server-profile.ts";
import { pluginSession } from "./plugins/session.ts";
import {
	SESSION_ARCHIVE_META,
	SESSION_IMPORT_META,
	SESSION_SEARCH_META,
	STORAGE_USAGE_META,
	sessionArchivePlugin,
	sessionImportPlugin,
	sessionSearchPlugin,
	storageUsagePlugin,
} from "./plugins/session-history.ts";
import { fileSessionStorage } from "./plugins/session-storage.ts";
import { TEAM_TOOLS_META, type TeamToolsConfig, teamToolsPlugin } from "./plugins/team-tools.ts";
import { TERMINAL_META, terminalPlugin } from "./plugins/terminal.ts";
import { UPDATES_META, updatesPlugin } from "./plugins/updates.ts";
import { WEB_SEARCH_META, webSearchPlugin } from "./plugins/web-search.ts";
import { WORKSPACE_FILES_META, workspaceFilesPlugin } from "./plugins/workspace-files.ts";
import { HASHLINE_META, hashlinePlugin, SHELL_PROCESS_META, shellProcessPlugin } from "./plugins/workspace-tools.ts";
import { PrLifecycleManager } from "./pr-lifecycle.ts";
import { acquireProfile } from "./profile-lock.ts";
import { readAttachmentImages } from "./prompt-attachments.ts";
import { handleSessionsRoute } from "./routes/sessions.ts";
import { reconcileOrphanedRuntimeState } from "./runtime-recovery.ts";
import { HarnessError, SessionRegistry } from "./session-registry.ts";
import { addSplitNoticeSurface } from "./session-splitter.ts";
import { TeamManager } from "./team-manager.ts";
import { UiPreferencesStore } from "./ui-preferences.ts";
import { FILE_PREVIEW_LIMIT, WorkspaceFiles } from "./workspace-files.ts";

const pluginConfigPayloadSchema = Type.Record(Type.String(), Type.Unknown());

async function closeWithinDeadline(operation: () => void | Promise<void>, name: string): Promise<void> {
	const { promise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error(`${name} shutdown timed out`)), 15_000);
	try {
		await Promise.race([Promise.resolve().then(operation), promise]);
	} finally {
		clearTimeout(timer);
	}
}

export interface HarnessHooks {
	pickFolder?: (cwd: string, signal: AbortSignal) => Promise<string | undefined>;
	modelRuntime?: ModelRuntime;
	staticDir?: string;
}

/** The CLI and desktop own the same services, API and persistence format. */
export async function startHarness(options: CliOptions, hooks: HarnessHooks = {}) {
	hydrateProcessEnvironment();
	const release = await acquireProfile(getHarnessAgentDir());
	let closePlugins: (() => Promise<void>) | undefined;
	try {
		const harness = await createHarness(options, hooks, (close) => {
			closePlugins = close;
		});
		let stopping: Promise<void> | undefined;
		return {
			...harness,
			shutdown: () => {
				stopping ??= harness.shutdown().finally(release);
				return stopping;
			},
		};
	} catch (error) {
		await closePlugins?.();
		await release();
		throw error;
	}
}

function clientFeatureSpec(
	id: string,
	meta: { readonly label: string; readonly description: string; readonly category: "workspace" | "sessions" },
): BuiltinPluginSpec {
	return defineBuiltinPlugin({
		id,
		meta,
		requires: [WORKSPACE_UI_ID],
		clientFeature: true,
		load: () =>
			defineServerPlugin({
				apiVersion: 2,
				meta,
				requires: [WORKSPACE_UI_ID],
				clientFeature: true,
				activate() {},
			}),
	});
}

async function createHarness(
	options: CliOptions,
	hooks: HarnessHooks,
	onPluginsLoaded: (close: () => Promise<void>) => void,
) {
	const cwd = await resolveCliWorkspace(options);
	const agentDir = getHarnessAgentDir();
	const agentSettings = createHarnessSettings(cwd, agentDir);
	applyHttpProxySettings(agentSettings.getGlobalSettings().httpProxy);
	configureHttpDispatcher(agentSettings.getHttpIdleTimeoutMs());
	const artifacts = new ArtifactStore();
	let events: EventHub | undefined;
	const files = new WorkspaceFiles({ onChanged: (event) => events?.publish("workspace", event.workspaceId, event) });
	const agentWorktrees = new AgentWorktrees(agentDir);
	const isolatedFiles = new WorkspaceFiles();
	const environmentStatus = createEnvironmentStatusRegistry();
	const executionRuntimes = createExecutionRuntimeRegistry();
	const uiPreferences = await UiPreferencesStore.open(agentDir);

	const builtinSpecs: BuiltinPluginSpec[] = [
		defineBuiltinPlugin({
			id: NATIVE_PI_RUNTIME_ID,
			meta: NATIVE_PI_RUNTIME_META,
			load: () => nativePiRuntimePlugin(),
		}),
		defineBuiltinPlugin({
			id: HASHLINE_ID,
			meta: HASHLINE_META,
			hotReloadable: true,
			load: () => hashlinePlugin(),
		}),
		defineBuiltinPlugin({
			id: SHELL_PROCESS_ID,
			meta: SHELL_PROCESS_META,
			hotReloadable: true,
			load: () => shellProcessPlugin(),
		}),
		defineBuiltinPlugin({
			id: BROWSER_TOOLS_ID,
			meta: BROWSER_TOOLS_META,
			hotReloadable: true,
			load: () => browserToolsPlugin(),
		}),
		defineBuiltinPlugin({
			id: COMPUTER_TOOLS_ID,
			meta: COMPUTER_TOOLS_META,
			hotReloadable: true,
			load: () => computerToolsPlugin(),
		}),
		defineBuiltinPlugin({
			id: JEV_COMPUTER_ID,
			meta: JEV_COMPUTER_META,
			requires: [COMPUTER_TOOLS_ID],
			hotReloadable: true,
			load: () => jevComputerPlugin(),
		}),
		defineBuiltinPlugin({
			id: WEB_SEARCH_ID,
			meta: WEB_SEARCH_META,
			hotReloadable: true,
			load: () => webSearchPlugin(),
		}),
		defineBuiltinPlugin({
			id: TEAM_TOOLS_ID,
			meta: TEAM_TOOLS_META,
			hotReloadable: true,
			load: () => teamToolsPlugin(),
		}),
		defineBuiltinPlugin({
			id: ACTION_PLAN_ID,
			meta: ACTION_PLAN_META,
			hotReloadable: true,
			load: () => actionPlanPlugin(),
		}),
		defineBuiltinPlugin({
			id: MODEL_PROVIDERS_ID,
			meta: {
				label: "標準モデルプロバイダー",
				description: "組み込みAIプロバイダーと標準モデル定義を読み込みます。",
				category: "core",
			},
			bundledModelProviders: true,
			load: () =>
				defineServerPlugin({
					apiVersion: 2,
					meta: {
						label: "標準モデルプロバイダー",
						description: "組み込みAIプロバイダーと標準モデル定義を読み込みます。",
						category: "core",
					},
					bundledModelProviders: true,
					activate() {},
				}),
		}),
		defineBuiltinPlugin({
			id: DEFAULT_THEME_ID,
			meta: {
				label: "標準テーマ",
				description: "カスタマイズ可能な標準ダーク・ライト配色を提供します。",
				category: "core",
			},
			hotReloadable: true,
			load: () =>
				defineServerPlugin({
					apiVersion: 2,
					meta: {
						label: "標準テーマ",
						description: "カスタマイズ可能な標準ダーク・ライト配色を提供します。",
						category: "core",
					},
					hotReloadable: true,
					activate(ctx) {
						ctx.registerTheme(standardTheme);
					},
				}),
		}),
		defineBuiltinPlugin({
			id: HYAKKI_ID,
			meta: HYAKKI_META,
			requires: [TEAM_TOOLS_ID],
			hotReloadable: true,
			load: () => hyakkiPlugin(),
		}),
		defineBuiltinPlugin({
			id: GOAL_ID,
			meta: GOAL_META,
			hotReloadable: true,
			load: () => goalPlugin(),
		}),
		defineBuiltinPlugin({
			id: PLUGIN_MANAGER_ID,
			meta: PLUGIN_MANAGER_META,
			load: () => pluginManager(agentDir, () => plugins),
		}),
		defineBuiltinPlugin({
			id: WORKSPACE_UI_ID,
			meta: {
				label: "ワークスペースUI",
				description: "hCode の標準Webインターフェースを提供します。",
				category: "core",
			},
			bundledApplication: true,
			load: () =>
				defineServerPlugin({
					apiVersion: 2,
					meta: {
						label: "ワークスペースUI",
						description: "hCode の標準Webインターフェースを提供します。",
						category: "core",
					},
					bundledApplication: true,
					activate() {},
				}),
		}),
		defineBuiltinPlugin({
			id: RUNTIME_CONTEXT_ID,
			meta: RUNTIME_CONTEXT_META,
			hotReloadable: true,
			load: () => runtimeContextPlugin(),
		}),
		defineBuiltinPlugin({
			id: SESSION_STORAGE_ID,
			meta: {
				label: "会話データの永続化",
				description: "会話履歴とワークスペース状態をディスクに保存・復元します。",
				category: "sessions",
			},
			load: () =>
				defineServerPlugin({
					apiVersion: 2,
					meta: {
						label: "会話データの永続化",
						description: "会話履歴とワークスペース状態をディスクに保存・復元します。",
						category: "sessions",
					},
					async activate(ctx) {
						await ctx.registerSessionStorage(fileSessionStorage(ctx.agentDir));
					},
				}),
		}),
		defineBuiltinPlugin({
			id: SESSION_SEARCH_ID,
			meta: SESSION_SEARCH_META,
			hotReloadable: true,
			load: () => sessionSearchPlugin(),
		}),
		defineBuiltinPlugin({
			id: SESSION_IMPORT_ID,
			meta: SESSION_IMPORT_META,
			hotReloadable: true,
			load: () => sessionImportPlugin(),
		}),
		defineBuiltinPlugin({
			id: SESSION_ARCHIVE_ID,
			meta: SESSION_ARCHIVE_META,
			hotReloadable: true,
			load: () => sessionArchivePlugin(),
		}),
		defineBuiltinPlugin({
			id: STORAGE_USAGE_ID,
			meta: STORAGE_USAGE_META,
			hotReloadable: true,
			load: () => storageUsagePlugin(),
		}),
		defineBuiltinPlugin({
			id: WORKSPACE_FILES_ID,
			meta: WORKSPACE_FILES_META,
			hotReloadable: true,
			load: () => workspaceFilesPlugin(),
		}),
		defineBuiltinPlugin({
			id: TERMINAL_ID,
			meta: TERMINAL_META,
			hotReloadable: true,
			load: () => terminalPlugin(),
		}),
		defineBuiltinPlugin({
			id: GIT_REVIEW_ID,
			meta: GIT_REVIEW_META,
			hotReloadable: true,
			load: () => gitReviewPlugin(),
		}),
		defineBuiltinPlugin({
			id: TEXT_TRANSFORM_ID,
			meta: TEXT_TRANSFORM_META,
			hotReloadable: true,
			load: () => textTransformPlugin(),
		}),
		defineBuiltinPlugin({
			id: BROWSER_ADJUSTMENTS_ID,
			meta: BROWSER_ADJUSTMENTS_META,
			hotReloadable: true,
			load: () => browserAdjustmentsPlugin(),
		}),
		defineBuiltinPlugin({
			id: WORKSPACE_ROUTER_ID,
			meta: WORKSPACE_ROUTER_META,
			hotReloadable: true,
			load: () => workspaceRouterPlugin(),
		}),
		defineBuiltinPlugin({
			id: GITHUB_DASHBOARD_ID,
			meta: GITHUB_DASHBOARD_META,
			hotReloadable: true,
			load: () => githubDashboardPlugin(),
		}),
		defineBuiltinPlugin({
			id: ACCOUNT_USAGE_ID,
			meta: ACCOUNT_USAGE_META,
			hotReloadable: true,
			load: () => accountUsagePlugin(),
		}),
		defineBuiltinPlugin({
			id: CANVAS_ID,
			meta: CANVAS_META,
			hotReloadable: true,
			load: () => canvasPlugin(),
		}),
		defineBuiltinPlugin({
			id: EXTERNAL_AGENTS_ID,
			meta: EXTERNAL_AGENTS_META,
			hotReloadable: true,
			load: () => externalAgentsPlugin(),
		}),
		clientFeatureSpec(PLAN_EXECUTION_ID, {
			label: "プラン実装バー",
			description: "Planモード完了後に入力欄の上からワンクリックで実装モードへ切り替えます。",
			category: "workspace",
		}),
		clientFeatureSpec(WORK_OVERVIEW_ID, {
			label: "作業一覧オーバーレイ",
			description: "全ワークスペースの進行中・最近の作業を一覧表示して素早く切り替えます。",
			category: "workspace",
		}),
		clientFeatureSpec(LAYOUT_SWITCHER_ID, {
			label: "レイアウト切替",
			description: "フォーカス・標準・エディタ・チーム・キャンバスなどの画面配置を切り替えます。",
			category: "workspace",
		}),
		clientFeatureSpec(MULTI_SESSION_TRAY_ID, {
			label: "並列会話トレイ",
			description: "同じワークスペース内の関連・実行中スレッドを入力欄の上から切り替えます。",
			category: "sessions",
		}),
		defineBuiltinPlugin({
			id: UPDATES_ID,
			meta: UPDATES_META,
			hotReloadable: true,
			load: () => updatesPlugin(),
		}),
	];

	const plugins: Awaited<ReturnType<typeof loadServerProfile>> = await loadServerProfile(
		agentDir,
		new Map(builtinSpecs.map((spec) => [spec.id, spec])),
		{
			initialServices(services) {
				services.provide(CORE_SERVICES.cwd, cwd);
				services.provide(CORE_SERVICES.agentDir, agentDir);
				services.provide(CORE_SERVICES.artifacts, artifacts);
				services.provide(CORE_SERVICES.files, files);
				services.provide(CORE_SERVICES.isolatedFiles, isolatedFiles);
				services.provide(CORE_SERVICES.agentWorktrees, agentWorktrees);
				services.provide(CORE_SERVICES.environmentStatus, environmentStatus);
				services.provide(CORE_SERVICES.executionRuntimes, executionRuntimes);
				services.provide(CORE_SERVICES.uiPreferences, uiPreferences);
			},
		},
	);
	onPluginsLoaded(plugins.close);

	const modelRuntime =
		hooks.modelRuntime ??
		(await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			modelsStorePath: join(agentDir, "models-store.json"),
			includeBuiltinProviders: plugins.includeBuiltinProviders,
			providers: plugins.providers,
		}));
	if (hooks.modelRuntime) {
		for (const provider of plugins.providers) modelRuntime.registerNativeProvider(provider);
	}
	plugins.services.provide(CORE_SERVICES.modelRuntime, modelRuntime);

	const customProviders = await CustomProviders.open(agentDir, modelRuntime);
	await reconcileOrphanedRuntimeState(agentDir).catch(() => {});
	const modelCatalog = new ModelCatalogService(modelRuntime);
	plugins.services.provide(CORE_SERVICES.modelCatalog, modelCatalog);

	const authLogin = new AuthLoginManager(modelRuntime, { getDeviceId: () => agentSettings.getOrCreateDeviceId() });
	const registry = new SessionRegistry({
		agentWorktrees,
		isolatedFiles,
		agentDir,
		modelRuntime,
		executionRuntimes,
		workspaceFiles: files,
		persistence: plugins.takePersistence(),
		goalEnabled: () => plugins.isBuiltinActive(GOAL_ID),
		swarmEnabled: () => plugins.isBuiltinActive(HYAKKI_ID),
		getMinimalTools: () =>
			normalizeMinimalTools(plugins.configStore.getSync<{ tools?: string[] }>(NATIVE_PI_RUNTIME_ID)?.tools),
		readAttachments: (workspaceId, attachments) => readAttachmentImages(files, workspaceId, attachments),
		pluginOwnedTools: ["read", "edit", "write"],
		customTools: (descriptor) => plugins.toolsForSession(pluginSession(descriptor), { wrapToolHooks: false }),
		runtimeContext: plugins.contextForSession,
		pluginHooks: {
			beforeToolCall: (session, toolName, args) => plugins.runBeforeToolCall(session, toolName, args),
			afterToolCall: (session, toolName, isError, args, result) =>
				plugins.runAfterToolCall(session, toolName, isError, args, result),
			onPermissionRequest: (session, toolName, args) => plugins.runOnPermissionRequest(session, toolName, args),
			beforeTurn: (session, runId) => plugins.runBeforeTurn(session, runId),
			afterTurn: (session, runId, outcome) => plugins.runAfterTurn(session, runId, outcome),
			onSessionCreate: (session) => plugins.runOnSessionCreate(session),
			onSessionDelete: (sessionId) => plugins.runOnSessionDelete(sessionId),
			onExecutionEvent: (sessionId, event) => plugins.runOnExecutionEvent(sessionId, event),
			systemPromptGuidelines: (session, modelId) => plugins.collectSystemPromptGuidelines(session, modelId),
		},
	});
	const teams = new TeamManager(registry, {
		agentWorktrees,
		getAgentModels: () => plugins.configStore.getSync<TeamToolsConfig>(TEAM_TOOLS_ID)?.agentModels ?? {},
		agentDir,
		getLimits: () => {
			const cfg = plugins.configStore.getSync<TeamToolsConfig>(TEAM_TOOLS_ID);
			return {
				maxConcurrentAgents: cfg?.maxConcurrentAgents ?? 4,
				maxDepth: cfg?.maxDepth ?? 3,
			};
		},
		onStopSession: async (id) => {
			await plugins.closeSession(id);
		},
	});
	plugins.services.provide(CORE_SERVICES.registry, registry);
	plugins.services.provide(CORE_SERVICES.surfaces, registry.surfaces);
	plugins.services.provide(CORE_SERVICES.teams, teams);
	await registry.initialize();
	await teams.initialize();
	await registry.addWorkspace(cwd);
	events = new EventHub(
		(channel, id) =>
			channel === "session"
				? registry.state.sessions.some((session) => session.sessionId === id)
					? registry.projection(id)
					: undefined
				: { sessions: registry.list(id), teams: teams.snapshot(id) },
		(channel, id) => (channel === "session" ? registry.retainHistory(id) : () => {}),
	);
	const hub = events;
	hub.registerChannel("plugin-profile", {
		snapshot: () => plugins.profile,
	});
	plugins.setProfileChangedListener(() => {
		hub.publish("plugin-profile", "global");
	});
	plugins.services.provide(CORE_SERVICES.events, hub);
	const prLifecycle = new PrLifecycleManager(registry.surfaces);
	plugins.services.provide(CORE_SERVICES.prLifecycle, prLifecycle);
	registry.subscribe((event) => {
		if (event.sessionId) {
			if (event.type === "session_deleted") hub.removeSession(event.sessionId);
			else hub.publish("session", event.sessionId);
		}
		hub.publish("workspace", event.workspaceId);
	});
	registry.onExecutionEvent((sessionId, event) => {
		if (event.type !== "agent_settled") return;
		const sessionRecord = registry.state.sessions.find((entry) => entry.sessionId === sessionId);
		if (sessionRecord) {
			void prLifecycle.onAgentSettled(sessionId, sessionRecord.cwd);
		}
		const child = sessionRecord;
		if (!child?.splitFromSessionId) return;
		if (!registry.state.sessions.some((entry) => entry.sessionId === child.splitFromSessionId)) return;
		const snapshot = registry.projection(sessionId);
		const failed = snapshot.latestRun?.status === "failed";
		addSplitNoticeSurface(registry.surfaces, child.splitFromSessionId, {
			childSessionId: sessionId,
			childTitle: snapshot.title ?? "分割セッション",
			branchName: child.worktree?.branch,
			changedFiles: registry.changedFileCount(sessionId),
			status: failed ? "failed" : "completed",
		});
	});
	teams.subscribe((event) => {
		hub.publish("workspace", event.workspaceId);
	});
	let shuttingDown = false;
	const folderPickerAbort = new AbortController();
	let selectingWorkspace = false;
	const host = createHttpHost({
		port: options.port,
		lan: options.lan,
		development: options.development,
		staticDir: hooks.staticDir ?? fileURLToPath(new URL("../client/", import.meta.url)),
		artifacts,
		acceptWebSocket: (url) => !shuttingDown && (url.pathname === "/api/events" || !!plugins.webSocketHandler(url)),
		handleWebSocket: (socket, request, url) => {
			if (url.pathname === "/api/events") hub.attach(socket);
			else {
				const handle = plugins.webSocketHandler(url);
				if (handle) handle(socket, request);
				else socket.close(1008, "WebSocket endpoint unavailable");
			}
		},
		handleApi: async (request, response, url) => {
			try {
				if (shuttingDown) throw new HttpError(503, "Host shutting down");
				const method = request.method;
				const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
				const reply = (data: unknown, status = 200) => {
					sendJson(response, status, data);
					return true;
				};
				if (await uiPreferences.handle(request, response, url)) return true;
				if (url.pathname === "/api/plugin-profile" && method === "GET") return reply(plugins.profile);
				if (parts[1] === "plugin-config" && parts[2] && parts.length === 3) {
					const pluginId = parts[2];
					if (method === "GET") return reply(await plugins.configStore.getTransformed(pluginId));
					if (method === "PUT") {
						const payload = await readJson(request, pluginConfigPayloadSchema, 256 * 1024);
						return reply(await plugins.configStore.set(pluginId, payload));
					}
					if (method === "PATCH") {
						const payload = await readJson(request, pluginConfigPayloadSchema, 256 * 1024);
						return reply(await plugins.configStore.patch(pluginId, payload));
					}
					if (method === "DELETE") {
						return reply({ deleted: await plugins.configStore.delete(pluginId) });
					}
					throw new HttpError(405, "Method is not allowed");
				}
				if (url.pathname === "/api/environment-status" && method === "GET") {
					return reply(await environmentStatus.collect());
				}
				if (
					parts[1] === "plugin-profile" &&
					parts.length === 4 &&
					(parts[3] === "panel.js" || parts[3] === "client.js") &&
					method === "GET"
				) {
					const script =
						parts[3] === "panel.js" ? await plugins.panelScript(parts[2]) : await plugins.clientScript(parts[2]);
					if (!script) throw new HttpError(404, "Plugin script not found");
					response.writeHead(200, {
						"Content-Type": "application/javascript; charset=utf-8",
						"Cache-Control": "no-store",
					});
					response.end(script);
					return true;
				}
				if (url.pathname === "/api/usage/daily" && method === "GET") return reply({ days: registry.dailyUsage() });
				if (url.pathname === "/api/work" && method === "GET") return reply(teams.workOverview());
				if (parts[1] === "work" && parts.length === 4 && parts[3] === "diff" && method === "GET")
					return reply(await teams.agentWork(parts[2], "diff"));
				if (url.pathname === "/api/workspaces") {
					if (method === "GET")
						return reply(registry.listWorkspaces().map((item) => ({ ...item, workspaceId: item.id })));
					if (method === "POST") {
						const { path } = await readJson(request, workspaceCreateSchema);
						const workspace = await registry.addWorkspace(path);
						return reply({ ...workspace, workspaceId: workspace.id }, 201);
					}
				}
				if (parts[1] === "workspaces" && parts[2] && parts.length === 3 && method === "DELETE") {
					await registry.removeWorkspace(parts[2]);
					return reply({ removed: true });
				}
				if (
					parts[1] === "workspaces" &&
					parts[2] &&
					parts[3] === "git-status" &&
					parts.length === 4 &&
					method === "GET"
				) {
					const folder = registry.listWorkspaces().find((entry) => entry.id === parts[2]);
					if (!folder) throw new HttpError(404, "ワークスペースが見つかりません。");
					return reply(await prLifecycle.inspect(folder.path));
				}
				if (url.pathname === "/api/workspaces/pick" && method === "POST") {
					await readJson(request, workspacePickerSchema);
					if (selectingWorkspace) throw new HttpError(409, "フォルダー選択はすでに開いています。");
					selectingWorkspace = true;
					try {
						const selected = await (hooks.pickFolder ?? pickWorkspaceFolder)(cwd, folderPickerAbort.signal);
						if (!selected) return reply({ workspace: null });
						const workspace = await registry.addWorkspace(selected);
						return reply({ workspace: { ...workspace, workspaceId: workspace.id } }, 201);
					} finally {
						selectingWorkspace = false;
					}
				}
				if (
					await handleSessionsRoute({
						request,
						url,
						method,
						parts,
						registry,
						teams,
						files,
						modelRuntime,
						getJevModel: () => plugins.configStore.getSync<{ model?: JevSelection }>(WORKSPACE_ROUTER_ID)?.model,
						prLifecycle,
						artifacts,
						closePluginSession: (sessionId) => plugins.closeSession(sessionId),
						runBeforePrompt: (session, text) => plugins.runBeforePrompt(session, text),
						runAfterPrompt: (session, text) => plugins.runAfterPrompt(session, text),
						runOnCompaction: (session, instructions) => plugins.runOnCompaction(session, instructions),
						runOnSessionAbort: (sessionId) => plugins.runOnSessionAbort(sessionId),
						reply,
					})
				) {
					return true;
				}
				if (url.pathname === "/api/models" && method === "GET") {
					await modelCatalog.refreshModelsIfStale();
					return reply(modelCatalog.getModels());
				}
				if (url.pathname === "/api/providers" && method === "POST") {
					await customProviders.add(await readJson(request, customProviderCreateSchema, 64 * 1024));
					return reply(modelCatalog.getModels(), 201);
				}
				if (url.pathname === "/api/auth/login" && method === "POST") {
					const { provider } = await readJson(request, authLoginSchema, 64 * 1024);
					return reply(authLogin.start(provider), 202);
				}
				if (parts[1] === "auth" && parts[2] === "login" && parts[3]) {
					const id = parts[3];
					if (parts.length === 4 && method === "GET") return reply(authLogin.get(id));
					if (parts.length === 4 && method === "DELETE") return reply(authLogin.cancel(id));
					if (parts.length === 5 && parts[4] === "prompt" && method === "POST") {
						const { promptId, value } = await readJson(request, authLoginPromptSchema, 64 * 1024);
						return reply(authLogin.submit(id, promptId, value));
					}
				}
				if (parts[1] === "credentials" && parts[2] === "llm" && parts[3] && method === "PUT") {
					const { key } = await readJson(request, credentialSchema);
					await modelCatalog.saveApiKey(parts[3], key);
					return reply({ configured: true, persistent: true });
				}
				if (parts[1] === "workspaces" && parts[2]) {
					const id = parts[2];
					if (parts[3] === "agents" && parts[4] && parts.length === 5 && method === "PATCH") {
						const { responsibility } = await readJson(request, responsibilitySchema);
						const team = teams.snapshot(id).teams.find((entry) => entry.scope === "workspace");
						const root = registry.state.agents.find((agent) => agent.agentId === team?.rootAgentId);
						if (!root) throw new HttpError(404, "Workspace team not found");
						return reply(await teams.describe(root.sessionId, parts[4], responsibility));
					}
					if (parts[3] === "file-content" && (method === "GET" || method === "HEAD")) {
						const path = url.searchParams.get("path") ?? "";
						const revision = url.searchParams.get("revision");
						// Existing chat projections use this URL for uploaded images.
						const attachment = /^\.hasilan-code\/attachments\/([0-9a-f]{64})-[^/\\]+$/.exec(path);
						if (
							!plugins.profile.activeIds.includes(WORKSPACE_FILES_ID) &&
							attachment &&
							attachment[1] === revision
						) {
							await serveWorkspaceImage(
								{ read: (wsId, filePath) => files.read(wsId, filePath, FILE_PREVIEW_LIMIT) },
								id,
								path,
								revision,
								request,
								response,
							);
							return true;
						}
					}
				}
				return await plugins.handleApi(request, response, url, parts);
			} catch (error) {
				if (error instanceof HarnessError) throw new HttpError(error.statusCode, error.message);
				if (
					error instanceof CustomProviderError ||
					error instanceof ModelCatalogValidationError ||
					error instanceof PluginConfigValidationError ||
					error instanceof ExternalAgentsValidationError
				)
					throw new HttpError(400, error.message);
				throw error;
			}
		},
	});
	const launch = await host.listen();
	registry.startHistoryHydration();
	// Workspaces registered before this rule existed still get the exclude entry.
	void Promise.allSettled(registry.listWorkspaces().map((workspace) => files.ignoreHarnessDirectory(workspace.id)));
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		const transport = Promise.allSettled([
			closeWithinDeadline(() => host.close(), "HTTP host"),
			closeWithinDeadline(() => hub.close(), "Event hub"),
			closeWithinDeadline(() => {
				folderPickerAbort.abort();
				prLifecycle.close();
			}, "Workspace picker and PR lifecycle"),
		]);
		const owners = await Promise.allSettled([
			closeWithinDeadline(() => authLogin.close(), "Authentication login"),
			closeWithinDeadline(() => teams.close(), "Teams"),
		]);
		const results = await Promise.allSettled([
			closeWithinDeadline(() => registry.close(), "Session registry"),
			closeWithinDeadline(() => plugins.close(), "Plugins"),
			closeWithinDeadline(() => uiPreferences.close(), "UI preferences"),
		]);
		const [artifactsResult] = await Promise.allSettled([closeWithinDeadline(() => artifacts.close(), "Artifacts")]);
		const failed = [...(await transport), ...owners, ...results, artifactsResult].find(
			(result) => result.status === "rejected",
		);
		if (failed?.status === "rejected") throw failed.reason;
	};
	return {
		launch,
		shutdown,
		activity: () => ({
			runs: registry.list().filter((session) => session.currentRun).length,
			queued: registry.list().reduce((count, session) => count + session.pendingInput.length, 0),
			terminals: plugins.runningTerminals(),
			activities: plugins.runningActivities(),
		}),
	};
}

async function main() {
	const options = parseCliArgs(process.argv.slice(2));
	if (options.help) {
		console.log(CLI_HELP);
		return;
	}
	const { launch, shutdown } = await startHarness(options);
	process.once("SIGINT", () => {
		void shutdown().catch(() => {
			process.exitCode = 1;
		});
	});
	process.once("SIGTERM", () => {
		void shutdown().catch(() => {
			process.exitCode = 1;
		});
	});
	console.log(`hCode: ${launch.url}`);
	if (!(await openBrowser(launch.launchUrl, { noOpen: options.noOpen })))
		console.log(
			`${options.development ? "Open development URL" : "Open authenticated launch URL"}: ${launch.launchUrl}`,
		);
	for (const url of launch.lanLaunchUrls) {
		console.log(`LAN authenticated launch URL: ${url}`);
		if (process.stdout.isTTY)
			console.log(await qrCodeText(url, { type: "utf8", margin: 4, color: { dark: "#ffffff", light: "#000000" } }));
	}
	if (options.lan)
		console.log(
			"LAN access grants control of this account's files and terminal. Use only a trusted network; HTTP is not encrypted.",
		);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : "Web harness startup failed");
		process.exitCode = 1;
	});
}
