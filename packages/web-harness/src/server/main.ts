import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyHttpProxySettings, configureHttpDispatcher, ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { toString as qrCodeText } from "qrcode";
import { Type } from "typebox";
import { workspaceCreateSchema, workspacePickerSchema } from "../shared/contracts.ts";
import { normalizeMinimalTools } from "../shared/harness-mode.ts";
import { GOAL_ID, HYAKKI_ID, NATIVE_PI_RUNTIME_ID, TEAM_TOOLS_ID } from "../shared/plugin-profile.ts";
import { AgentWorktrees } from "./agent-worktrees.ts";
import { ArtifactStore } from "./artifacts.ts";
import { markBootCleanShutdown, markBootHealthy, recordBootStart, STABLE_BOOT_MS } from "./boot-health.ts";
import { CLI_HELP, type CliOptions, openBrowser, parseCliArgs, resolveCliWorkspace } from "./cli.ts";
import { createHarnessSettings, getHarnessAgentDir } from "./config.ts";
import { removeDaemonEndpoint, writeDaemonEndpoint } from "./daemon-endpoint.ts";
import { DeviceTokenStore } from "./device-tokens.ts";
import { EventHub } from "./events.ts";
import { pickWorkspaceFolder } from "./folder-picker.ts";
import { createHttpHost, getRequestAuthScope, HttpError, readJson, sendJson } from "./http-host.ts";
import { hydrateProcessEnvironment } from "./login-env.ts";
import { ModelCatalogService } from "./model-catalog.ts";
import { createBuiltinPluginCatalog } from "./plugins/builtin-catalog.ts";
import { CORE_SERVICES, createEnvironmentStatusRegistry, createPublicHttpRegistry } from "./plugins/core-services.ts";
import { createExecutionRuntimeRegistry } from "./plugins/execution-runtime.ts";
import { loadServerProfile } from "./plugins/server-profile.ts";
import { pluginSession } from "./plugins/session.ts";
import type { TeamToolsConfig } from "./plugins/team-tools.ts";
import { acquireProfile } from "./profile-lock.ts";
import { readAttachmentImages } from "./prompt-attachments.ts";
import { handleSessionsRoute } from "./routes/sessions.ts";
import { reconcileOrphanedRuntimeState } from "./runtime-recovery.ts";
import { SessionRegistry } from "./session-registry.ts";
import { TeamManager } from "./team-manager.ts";
import { UiPreferencesStore } from "./ui-preferences.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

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

function isPortBindError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) return false;
	const code = (error as { code?: unknown }).code;
	return code === "EADDRINUSE" || code === "EACCES" || code === "EADDRNOTAVAIL";
}

/** Minimal recovery-only harness that depends solely on the locked recovery-mode plugin and HTTP host. */
async function createRecoveryHarness(
	options: CliOptions,
	hooks: HarnessHooks,
	onPluginsLoaded: (close: () => Promise<void>) => void,
	recoveryReason?: string,
) {
	const agentDir = getHarnessAgentDir();
	const artifacts = new ArtifactStore();
	const plugins: Awaited<ReturnType<typeof loadServerProfile>> = await loadServerProfile(
		agentDir,
		createBuiltinPluginCatalog(agentDir, () => plugins),
		{ recoveryMode: true, recoveryReason },
	);
	onPluginsLoaded(plugins.close);

	const hub = new EventHub(
		() => undefined,
		() => () => {},
	);
	hub.registerChannel("plugin-profile", { snapshot: () => plugins.profile });
	plugins.setProfileChangedListener(() => hub.publish("plugin-profile", "global"));

	let shuttingDown = false;
	const host = createHttpHost({
		port: options.port,
		lan: options.lan,
		allowInsecureLan: options.allowInsecureLan,
		development: options.development,
		staticDir: hooks.staticDir ?? fileURLToPath(new URL("../client/", import.meta.url)),
		artifacts,
		deviceTokens: new DeviceTokenStore(agentDir),
		acceptWebSocket: (url) => !shuttingDown && url.pathname === "/api/events",
		handleWebSocket: (socket, _request, url) => {
			if (url.pathname === "/api/events") hub.attach(socket);
			else socket.close(1008, "WebSocket endpoint unavailable");
		},
		handleApi: async (request, response, url) => {
			try {
				if (shuttingDown) throw new HttpError(503, "Host shutting down");
				const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
				if (url.pathname === "/api/ui-preferences" && (request.method === "GET" || request.method === "PATCH")) {
					sendJson(response, 200, { revision: "recovery:0", values: {}, attachments: {} });
					return true;
				}
				if (url.pathname === "/api/plugin-profile" && request.method === "GET") {
					sendJson(response, 200, plugins.profile);
					return true;
				}
				return await plugins.handleApi(request, response, url, parts);
			} catch (error) {
				if (error instanceof HttpError) throw error;
				if (
					error instanceof Error &&
					"statusCode" in error &&
					typeof (error as { statusCode?: unknown }).statusCode === "number"
				) {
					throw new HttpError((error as { statusCode: number }).statusCode, error.message);
				}
				throw error;
			}
		},
	});
	const launch = await host.listen();
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		const results = await Promise.allSettled([
			closeWithinDeadline(() => host.close(), "HTTP host"),
			closeWithinDeadline(() => hub.close(), "Event hub"),
			closeWithinDeadline(() => plugins.close(), "Plugins"),
			closeWithinDeadline(() => artifacts.close(), "Artifacts"),
		]);
		const failed = results.find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
	};
	return {
		launch,
		shutdown,
		recoveryMode: true,
		activePluginIds: () => [...plugins.profile.activeIds],
		activity: () => ({ runs: 0, queued: 0, terminals: 0, activities: {} }),
	};
}

/** The CLI and desktop own the same services, API and persistence format. */
export async function startHarness(options: CliOptions, hooks: HarnessHooks = {}) {
	hydrateProcessEnvironment();
	const cwd = await resolveCliWorkspace(options);
	const agentDir = getHarnessAgentDir();
	const release = await acquireProfile(agentDir);
	let closePlugins: (() => Promise<void>) | undefined;
	let stableTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		const setClose = (close: () => Promise<void>) => {
			closePlugins = close;
		};
		let harness: Awaited<ReturnType<typeof createHarness>>;
		let recordedBootStart = false;
		if (options.recovery) {
			harness = await createRecoveryHarness(options, hooks, setClose);
		} else {
			const bootCheck = await recordBootStart(agentDir).catch(() => ({
				crashLoopDetected: false,
				consecutiveCrashes: 0,
				reason: undefined,
			}));
			if (bootCheck.crashLoopDetected) {
				console.warn(bootCheck.reason ?? "Crash loop detected. Starting in Recovery Mode...");
				harness = await createRecoveryHarness(options, hooks, setClose, bootCheck.reason);
			} else {
				recordedBootStart = true;
				try {
					harness = await createHarness(options, cwd, hooks, setClose);
					if (!harness.recoveryMode) {
						stableTimer = setTimeout(() => {
							stableTimer = undefined;
							void markBootHealthy(agentDir).catch(() => {});
						}, STABLE_BOOT_MS);
						stableTimer.unref();
					}
				} catch (error) {
					if (isPortBindError(error)) {
						await markBootCleanShutdown(agentDir).catch(() => {});
						throw error;
					}
					const reason = error instanceof Error ? error.message : String(error);
					console.warn(`Normal startup failed (${reason}). Automatically starting in Recovery Mode...`);
					await closePlugins?.().catch(() => {});
					closePlugins = undefined;
					harness = await createRecoveryHarness(options, hooks, setClose, reason);
				}
			}
		}
		await writeDaemonEndpoint(agentDir, {
			url: harness.launch.url,
			launchUrl: harness.launch.launchUrl,
		}).catch(() => {});
		let stopping: Promise<void> | undefined;
		return {
			...harness,
			shutdown: () => {
				stopping ??= (async () => {
					if (stableTimer) {
						clearTimeout(stableTimer);
						stableTimer = undefined;
					}
					const endpointRemoval = removeDaemonEndpoint(agentDir).catch(() => {});
					try {
						await harness.shutdown();
					} finally {
						await endpointRemoval;
						if (recordedBootStart) {
							await markBootCleanShutdown(agentDir).catch(() => {});
						}
						await release();
					}
				})();
				return stopping;
			},
		};
	} catch (error) {
		if (stableTimer) clearTimeout(stableTimer);
		await closePlugins?.();
		await release();
		throw error;
	}
}

async function createHarness(
	options: CliOptions,
	cwd: string,
	hooks: HarnessHooks,
	onPluginsLoaded: (close: () => Promise<void>) => void,
) {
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
	const publicHttp = createPublicHttpRegistry();
	const executionRuntimes = createExecutionRuntimeRegistry();
	const uiPreferences = await UiPreferencesStore.open(agentDir);

	const plugins: Awaited<ReturnType<typeof loadServerProfile>> = await loadServerProfile(
		agentDir,
		createBuiltinPluginCatalog(agentDir, () => plugins),
		{
			recoveryMode: Boolean(options.recovery),
			initialServices(services) {
				services.provide(CORE_SERVICES.cwd, cwd);
				services.provide(CORE_SERVICES.agentDir, agentDir);
				services.provide(CORE_SERVICES.artifacts, artifacts);
				services.provide(CORE_SERVICES.files, files);
				services.provide(CORE_SERVICES.isolatedFiles, isolatedFiles);
				services.provide(CORE_SERVICES.agentWorktrees, agentWorktrees);
				services.provide(CORE_SERVICES.environmentStatus, environmentStatus);
				services.provide(CORE_SERVICES.publicHttp, publicHttp);
				services.provide(CORE_SERVICES.executionRuntimes, executionRuntimes);
				services.provide(CORE_SERVICES.uiPreferences, uiPreferences);
				services.provide(CORE_SERVICES.getDeviceId, () => agentSettings.getOrCreateDeviceId());
			},
		},
	);
	onPluginsLoaded(plugins.close);
	plugins.services.provide(CORE_SERVICES.runOnCompaction, (session, instructions) =>
		plugins.runOnCompaction(session, instructions),
	);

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
	await plugins.services.get(CORE_SERVICES.customProvidersReady);

	await reconcileOrphanedRuntimeState(agentDir).catch(() => {});
	const modelCatalog = new ModelCatalogService(modelRuntime);
	plugins.services.provide(CORE_SERVICES.modelCatalog, modelCatalog);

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
		getHarnessMode: (id) => plugins.getHarnessMode(id),
		readAttachments: (workspaceId, attachments) => readAttachmentImages(files, workspaceId, attachments),
		pluginOwnedTools: ["read", "edit", "write"],
		customTools: (descriptor) => plugins.toolsForSession(pluginSession(descriptor), { wrapToolHooks: false }),
		piExtensions: (descriptor) => plugins.getPiExtensions(pluginSession(descriptor)),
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
				: { sessions: registry.list(id), teams: { teams: [], agents: [], runs: [] } },
		(channel, id) => (channel === "session" ? registry.retainHistory(id) : () => {}),
	);
	const hub = events;
	hub.registerChannel("plugin-profile", { snapshot: () => plugins.profile });
	const profileListeners = new Set<() => void>();
	plugins.setProfileChangedListener(() => {
		hub.publish("plugin-profile", "global");
		for (const listener of [...profileListeners]) {
			try {
				listener();
			} catch {
				// isolate listener errors
			}
		}
	});
	plugins.services.provide(CORE_SERVICES.events, hub);

	const deviceTokens = new DeviceTokenStore(agentDir);
	let listeningHost: { origin: string; launchUrl: string; lanLaunchUrls: string[] } | undefined;
	plugins.services.provide(CORE_SERVICES.hostRuntime, {
		getOrigin: () => listeningHost?.origin,
		getLanOrigins: () =>
			(listeningHost?.lanLaunchUrls ?? []).map((entry) => {
				try {
					return new URL(entry).origin;
				} catch {
					return entry;
				}
			}),
		getLaunchUrl: () => listeningHost?.launchUrl,
		getDeviceTokens: () => deviceTokens,
		getRequestScope: (request) => getRequestAuthScope(request),
		getPluginProfile: () => plugins.profile,
		onPluginProfileChanged: (listener) => {
			profileListeners.add(listener);
			return () => profileListeners.delete(listener);
		},
	});

	registry.subscribe((event) => {
		if (event.sessionId) {
			if (event.type === "session_deleted") hub.removeSession(event.sessionId);
			else hub.publish("session", event.sessionId);
		}
		hub.publish("workspace", event.workspaceId);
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
		allowInsecureLan: options.allowInsecureLan,
		development: options.development,
		staticDir: hooks.staticDir ?? fileURLToPath(new URL("../client/", import.meta.url)),
		artifacts,
		deviceTokens,
		handlePublicRequest: (request, response, url, getAuthenticatedScope) => {
			if (shuttingDown) return false;
			return publicHttp.handleRequest(request, response, url, getAuthenticatedScope);
		},
		getUnauthorizedChallenge: (request, url) => publicHttp.getUnauthorizedChallenge(request, url),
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
				if (url.pathname === "/api/models" && method === "GET") {
					await modelCatalog.refreshModelsIfStale();
					return reply(modelCatalog.getModels());
				}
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
						artifacts,
						getSplitClassifier: () => plugins.services.get(CORE_SERVICES.splitClassifier),
						getSudoAskpass: () => plugins.services.get(CORE_SERVICES.sudoAskpass),
						closePluginSession: (sessionId) => plugins.closeSession(sessionId),
						runBeforePrompt: (session, text) => plugins.runBeforePrompt(session, text),
						runAfterPrompt: (session, text) => plugins.runAfterPrompt(session, text),
						runOnSessionAbort: (sessionId) => plugins.runOnSessionAbort(sessionId),
						reply,
					})
				) {
					return true;
				}
				return await plugins.handleApi(request, response, url, parts);
			} catch (error) {
				if (error instanceof HttpError) throw error;
				if (
					error instanceof Error &&
					"statusCode" in error &&
					typeof (error as { statusCode?: unknown }).statusCode === "number"
				) {
					throw new HttpError((error as { statusCode: number }).statusCode, error.message);
				}
				throw error;
			}
		},
	});
	const launch = await host.listen();
	listeningHost = launch;
	registry.startHistoryHydration();
	void Promise.allSettled(registry.listWorkspaces().map((workspace) => files.ignoreHarnessDirectory(workspace.id)));

	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		const authLogin = plugins.services.get(CORE_SERVICES.authLogin);
		const transport = Promise.allSettled([
			closeWithinDeadline(() => host.close(), "HTTP host"),
			closeWithinDeadline(() => hub.close(), "Event hub"),
			closeWithinDeadline(() => {
				folderPickerAbort.abort();
			}, "Workspace picker"),
		]);
		const owners = await Promise.allSettled([
			...(authLogin ? [closeWithinDeadline(() => authLogin.close(), "Authentication login")] : []),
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
		recoveryMode: plugins.recoveryMode,
		activePluginIds: () => [...plugins.profile.activeIds],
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
	const { launch, shutdown, recoveryMode } = await startHarness(options);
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
	if (recoveryMode) {
		console.log(
			"Recovery Mode active: external and optional plugins are paused. Open the URL below to repair hCode.",
		);
	}
	if (!(await openBrowser(launch.launchUrl, { noOpen: options.noOpen })))
		console.log(
			`${options.development ? "Open development URL" : "Open authenticated launch URL"}: ${launch.launchUrl}`,
		);
	for (const url of launch.lanLaunchUrls) {
		console.log(`LAN authenticated launch URL: ${url}`);
		if (process.stdout.isTTY)
			console.log(await qrCodeText(url, { type: "utf8", margin: 4, color: { dark: "#ffffff", light: "#000000" } }));
	}
	if (options.lan) {
		if (options.allowInsecureLan) {
			console.warn(
				"WARNING: --allow-insecure-lan enables UNENCRYPTED HTTP over private LAN. Launch tokens, session cookies, and full local account/terminal control can be intercepted on shared Wi-Fi/LAN. Use only on a strictly trusted network or switch to Tailscale.",
			);
		} else {
			console.log(
				"Tailscale LAN mode enabled (100.64.0.0/10). Access grants control of this account's files and terminal.",
			);
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : "Web harness startup failed");
		process.exitCode = 1;
	});
}
