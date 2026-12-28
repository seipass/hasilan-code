import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	app,
	BrowserWindow,
	dialog,
	ipcMain,
	Menu,
	nativeImage,
	screen,
	session,
	shell,
	Tray,
	webContents,
} from "electron";
import { autoUpdater } from "electron-updater";
import { installContextMenu } from "./context-menu.ts";
import { type AttachedDaemon, discoverRunningDaemon } from "./daemon-client.ts";
import { DesktopHost } from "./host.ts";
import {
	clampWindowBounds,
	type DesktopUpdateState,
	type DesktopWindowState,
	describeActivity,
	externalLink,
	localOrigin,
	MIN_WINDOW_HEIGHT,
	MIN_WINDOW_WIDTH,
	parseDesktopUpdateAction,
	readBrowserHistory,
	totalActiveCount,
} from "./protocol.ts";
import { DesktopUpdater } from "./updater.ts";

app.setName("hCode");
if (process.env.HASILAN_CODE_DESKTOP_DATA_DIR) {
	const directory = process.env.HASILAN_CODE_DESKTOP_DATA_DIR;
	if (!isAbsolute(directory)) throw new Error("HASILAN_CODE_DESKTOP_DATA_DIR must be absolute");
	mkdirSync(directory, { recursive: true });
	app.setPath("userData", directory);
	app.setPath("sessionData", directory);
}
if (!app.requestSingleInstanceLock()) app.quit();
else
	void app
		.whenReady()
		.then(start)
		.catch((error: unknown) => {
			dialog.showErrorBox(
				"hCodeを起動できませんでした",
				error instanceof Error ? error.message : "起動に失敗しました",
			);
			quitting = true;
			app.quit();
		});

let window: BrowserWindow;
let tray: Tray | undefined;
let host: DesktopHost | undefined;
let attachedDaemon: AttachedDaemon | undefined;
let updater: DesktopUpdater | undefined;
let updatesPluginEnabled = true;
let browserPluginEnabled = true;
let browserSessionConfigured = false;
let applyPluginCapabilities: ((activeIds: readonly string[] | undefined) => void) | undefined;
let quitting = false;
let installingUpdate = false;
let checkingQuit = false;
let starting = false;
const shellAssets = join(app.getAppPath(), "dist");
const fallbackPage = join(shellAssets, "startup.html");
const fallbackUrl = pathToFileURL(fallbackPage).href;
const boundsPath = join(app.getPath("userData"), "window.json");
const devOrigin =
	!app.isPackaged && process.env.HASILAN_CODE_DESKTOP_DEV_URL
		? localOrigin(process.env.HASILAN_CODE_DESKTOP_DEV_URL)
		: undefined;
const devUrl = devOrigin ? `${devOrigin}/` : undefined;

function activeOrigin(): string | undefined {
	return devOrigin ?? attachedDaemon?.origin ?? host?.origin;
}

function activeUrl(): string | undefined {
	return devUrl ?? attachedDaemon?.url ?? host?.url;
}

function showWindow(): void {
	if (!window || window.isDestroyed()) return;
	if (window.isMinimized()) window.restore();
	window.show();
	window.focus();
}

async function status(message: string, failed = false, action: "retry" | "reload" = "retry"): Promise<void> {
	if (!window || window.isDestroyed()) return;
	try {
		await window.loadFile(fallbackPage, { query: { message, failed: String(failed), action } });
	} catch (error) {
		console.error("Could not load the desktop status page", error);
	}
}

async function reloadWorkbench(): Promise<void> {
	try {
		await flushPreferences();
		const target = activeUrl();
		if (target) await window.loadURL(target);
		else await launchHost();
	} catch (error) {
		dialog.showErrorBox(
			"再読み込みできませんでした",
			error instanceof Error ? error.message : "設定を保存できませんでした",
		);
	}
}

async function launchHost(): Promise<void> {
	if (starting || quitting || installingUpdate) return;
	starting = true;
	try {
		await flushPreferences();
		if (devUrl && devOrigin) {
			try {
				const response = await fetch(`${devOrigin}/api/plugin-profile`);
				if (response.ok) {
					const profile = (await response.json()) as { activeIds?: unknown };
					if (Array.isArray(profile.activeIds) && profile.activeIds.every((item) => typeof item === "string")) {
						applyPluginCapabilities?.(profile.activeIds as string[]);
					}
				}
			} catch {
				/* Keep default desktop capabilities if the dev backend is still warming up. */
			}
			if (!quitting && !installingUpdate) await window.loadURL(devUrl);
			return;
		}
		await status("ワークスペースを準備しています…");
		const runningDaemon = await discoverRunningDaemon();
		if (runningDaemon) {
			await host?.stop();
			host = undefined;
			attachedDaemon = runningDaemon;
			applyPluginCapabilities?.(runningDaemon.activePluginIds);
			if (!quitting && !installingUpdate) await window.loadURL(runningDaemon.launchUrl);
			return;
		}
		attachedDaemon = undefined;
		await host?.stop();
		host = new DesktopHost();
		host.on("crashed", () => {
			if (!starting && !quitting && !installingUpdate)
				void status("サーバーが終了しました。再起動して作業を再開できます。", true);
		});
		const root = app.isPackaged
			? join(process.resourcesPath, "harness/node_modules/hasilan-code")
			: resolve(app.getAppPath(), "../../packages/web-harness");
		const launchUrl = await host.start({
			executable: process.execPath,
			entry: join(root, "dist/server/desktop-host.js"),
			cwd: homedir(),
			pickFolder: async (cwd) => {
				showWindow();
				const result = await dialog.showOpenDialog(window, {
					title: "ワークスペースを選択",
					defaultPath: cwd,
					properties: ["openDirectory", "createDirectory"],
				});
				return result.canceled ? undefined : result.filePaths[0];
			},
		});
		applyPluginCapabilities?.(host.activePluginIds);
		if (!quitting && !installingUpdate) await window.loadURL(launchUrl);
	} catch (error) {
		if (!quitting && !installingUpdate) {
			await status(
				error instanceof Error ? error.message : "サーバーを起動できませんでした。",
				true,
				activeUrl() ? "reload" : "retry",
			);
		}
	} finally {
		starting = false;
	}
}

async function requestQuit(install = false): Promise<void> {
	if (checkingQuit || quitting || installingUpdate) return;
	checkingQuit = true;
	try {
		if (host?.url) {
			try {
				const activity = await host.activity();
				if (totalActiveCount(activity) > 0) {
					showWindow();
					const result = await dialog.showMessageBox(window, {
						type: "question",
						title: "作業を停止して終了しますか？",
						message: describeActivity(activity),
						buttons: ["作業を続ける", install ? "停止して更新" : "停止して終了"],
						defaultId: 0,
						cancelId: 0,
					});
					if (result.response !== 1) return;
				}
			} catch {
				const result = await dialog.showMessageBox(window, {
					type: "warning",
					message: "作業状態を確認できません。サーバーを停止して終了しますか？",
					buttons: ["戻る", "終了する"],
					defaultId: 0,
					cancelId: 0,
				});
				if (result.response !== 1) return;
			}
		}
		try {
			await flushPreferences();
		} catch {
			showWindow();
			const result = await dialog.showMessageBox(window, {
				type: "warning",
				message: "設定を保存できませんでした。",
				buttons: ["戻る", install ? "保存せずに更新" : "保存せずに終了"],
				defaultId: 0,
				cancelId: 0,
			});
			if (result.response !== 1) return;
		}
		await host?.stop();
		if (install) {
			installingUpdate = true;
			autoUpdater.quitAndInstall(false, true);
		} else {
			quitting = true;
			app.quit();
		}
	} catch (error) {
		if (installingUpdate) recoverFromInstallError();
		dialog.showErrorBox(
			"終了を完了できませんでした",
			error instanceof Error ? error.message : "終了処理に失敗しました",
		);
	} finally {
		checkingQuit = false;
	}
}

function recoverFromInstallError(): void {
	if (!installingUpdate) return;
	installingUpdate = false;
	showWindow();
	void status("更新を適用できませんでした。サーバーを再起動して作業を再開できます。", true);
}

async function flushPreferences(): Promise<void> {
	const origin = activeOrigin();
	if (!window || window.isDestroyed() || !origin || !window.webContents.getURL().startsWith(`${origin}/`)) return;
	const deadline = Promise.withResolvers<never>();
	const timeout = setTimeout(() => deadline.reject(new Error("設定の保存がタイムアウトしました。")), 3_000);
	try {
		await Promise.race([
			window.webContents.executeJavaScript("window.hasilanFlushPreferences?.()"),
			deadline.promise,
		]);
	} finally {
		clearTimeout(timeout);
	}
}

function openUpdateSettings(): void {
	showWindow();
	if (window && !window.isDestroyed()) window.webContents.send("hasilan:open-updates");
}

async function start(): Promise<void> {
	app.setAppUserModelId("dev.hasilan.code");
	let bounds = { width: 1360, height: 900, x: undefined as number | undefined, y: undefined as number | undefined };
	try {
		const stored = JSON.parse(readFileSync(boundsPath, "utf8")) as Record<string, unknown>;
		if (
			[stored.width, stored.height, stored.x, stored.y].every(
				(value) => typeof value === "number" && Number.isSafeInteger(value),
			)
		) {
			const rectangle = {
				width: stored.width as number,
				height: stored.height as number,
				x: stored.x as number,
				y: stored.y as number,
			};
			if (rectangle.width > 0 && rectangle.height > 0) {
				bounds = clampWindowBounds(rectangle, screen.getDisplayMatching(rectangle).workArea);
			}
		}
	} catch {
		/* First launch uses the centered default. */
	}
	const icon = nativeImage.createFromPath(join(shellAssets, "icon.png"));
	window = new BrowserWindow({
		...bounds,
		minWidth: MIN_WINDOW_WIDTH,
		minHeight: MIN_WINDOW_HEIGHT,
		show: false,
		title: "hCode",
		backgroundColor: "#141414",
		titleBarStyle: "hidden",
		titleBarOverlay: process.platform === "darwin" ? { height: 35 } : false,
		autoHideMenuBar: false,
		icon,
		webPreferences: {
			preload: join(shellAssets, "preload.cjs"),
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: true,
			webviewTag: true,
			partition: "persist:hasilan-desktop",
		},
	});
	window.once("ready-to-show", showWindow);
	window.webContents.on("before-input-event", (event, input) => {
		if (
			input.type === "keyDown" &&
			(input.control || input.meta) &&
			!input.alt &&
			(input.key.toLowerCase() === "r" || input.code === "KeyR")
		) {
			event.preventDefault();
		}
	});
	const history = window.webContents.navigationHistory;
	const trustedWindowRequest = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean => {
		if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return false;
		try {
			const url = new URL(event.senderFrame.url);
			const origin = activeOrigin();
			return (
				(!!origin && url.origin === origin) || (url.protocol === "file:" && url.href.split("?")[0] === fallbackUrl)
			);
		} catch {
			return false;
		}
	};
	const windowState = (): DesktopWindowState => ({
		maximized: window.isMaximized(),
		fullscreen: window.isFullScreen(),
		focused: window.isFocused(),
		canGoBack: history.canGoBack(),
		canGoForward: history.canGoForward(),
	});
	const publishWindowState = () => {
		if (!window.isDestroyed()) window.webContents.send("hasilan:window-state", windowState());
	};
	window.webContents.on("did-navigate", (_event, url) => {
		if (url.split("?")[0] === fallbackUrl) {
			history.clear();
		} else {
			const entries = history.getAllEntries();
			for (let index = entries.length - 1; index >= 0; index--) {
				if (entries[index].url.split("?")[0] === fallbackUrl) history.removeEntryAtIndex(index);
			}
		}
		publishWindowState();
	});
	window.webContents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
		if (isMainFrame) publishWindowState();
	});
	ipcMain.handle("hasilan:window-state", (event) => {
		if (!trustedWindowRequest(event)) throw new Error("Window request is unavailable");
		return windowState();
	});
	ipcMain.on("hasilan:window-action", (event, action: unknown) => {
		if (!trustedWindowRequest(event)) return;
		if (action === "minimize") window.minimize();
		else if (action === "toggle-maximize") {
			if (window.isMaximized()) window.unmaximize();
			else window.maximize();
		} else if (action === "close") window.close();
		else if (action === "back" && history.canGoBack()) history.goBack();
		else if (action === "forward" && history.canGoForward()) history.goForward();
	});
	ipcMain.on("hasilan:open-external", (event, value: unknown) => {
		if (!trustedWindowRequest(event) || typeof value !== "string") return;
		const url = externalLink(value);
		if (url) void shell.openExternal(url);
	});
	window.on("maximize", publishWindowState);
	window.on("unmaximize", publishWindowState);
	window.on("enter-full-screen", publishWindowState);
	window.on("leave-full-screen", publishWindowState);
	window.on("focus", publishWindowState);
	window.on("blur", publishWindowState);
	window.on("close", (event) => {
		if (quitting || installingUpdate) return;
		event.preventDefault();
		if (tray && !devUrl) window.hide();
		else void requestQuit();
	});
	window.on("resize", saveBounds);
	window.on("move", saveBounds);
	let boundsTimer: ReturnType<typeof setTimeout> | undefined;
	function saveBounds(): void {
		clearTimeout(boundsTimer);
		boundsTimer = setTimeout(() => {
			if (window.isDestroyed() || window.isMaximized() || window.isMinimized() || window.isFullScreen()) return;
			try {
				writeFileSync(boundsPath, JSON.stringify(window.getNormalBounds()));
			} catch {
				/* Window placement must not prevent normal use when the disk is unavailable. */
			}
		}, 250);
		boundsTimer.unref();
	}
	// The web UI puts run counts and the conversation name in document.title.
	window.on("page-title-updated", (event, title) => {
		event.preventDefault();
		const label = title.trim() || "hCode";
		window.setTitle(label);
		tray?.setToolTip(label);
		// The web UI prefixes "(n) 実行中" or "(n) 完了"; mirror that count on the dock/taskbar.
		const pending = /^\((\d+)\)/.exec(label)?.[1];
		app.setBadgeCount(pending ? Number(pending) : 0);
	});
	const navigate = (event: Electron.Event, url: string, isMainFrame = true) => {
		try {
			const origin = activeOrigin();
			if (origin && new URL(url).origin === origin) return;
		} catch {
			/* Malformed links are blocked below. */
		}
		event.preventDefault();
		const external = externalLink(url);
		if (external && isMainFrame) void shell.openExternal(external).catch(console.error);
	};
	window.webContents.on("will-navigate", (event, url) => {
		if (
			(url === "hasilan-desktop:retry" || url === "hasilan-desktop:reload") &&
			window.webContents.getURL().split("?")[0] === fallbackUrl
		) {
			event.preventDefault();
			if (url === "hasilan-desktop:retry") void launchHost();
			else void reloadWorkbench();
			return;
		}
		navigate(event, url);
	});
	window.webContents.on("will-redirect", (event) => navigate(event, event.url, event.isMainFrame));
	const pendingBrowserRestores = new WeakMap<
		Electron.WebContents,
		NonNullable<ReturnType<typeof readBrowserHistory>>
	>();
	window.webContents.on("will-attach-webview", (event, webPreferences, params) => {
		if (!browserPluginEnabled) {
			event.preventDefault();
			return;
		}
		const prefix = "about:blank#resume=";
		const restore = params.src?.startsWith(prefix) ? readBrowserHistory(params.src.slice(prefix.length)) : undefined;
		const origin = activeOrigin();
		if (
			!origin ||
			!window.webContents.getURL().startsWith(`${origin}/`) ||
			(params.src !== "about:blank" && !restore)
		) {
			event.preventDefault();
			return;
		}
		delete params.preload;
		params.partition = "persist:hasilan-browser";
		webPreferences.preload = join(shellAssets, "browser-preload.cjs");
		webPreferences.nodeIntegration = false;
		webPreferences.contextIsolation = true;
		webPreferences.sandbox = true;
		webPreferences.webSecurity = true;
		webPreferences.partition = "persist:hasilan-browser";
		if (restore) {
			// History must be restored before Electron starts the guest's first navigation.
			params.src = "";
			app.once("web-contents-created", (_event, guest) => {
				pendingBrowserRestores.set(guest, restore);
			});
		}
	});
	window.webContents.on("did-attach-webview", (_event, contents) => {
		const restore = pendingBrowserRestores.get(contents);
		pendingBrowserRestores.delete(contents);
		if (restore) {
			void contents.navigationHistory.restore(restore).catch(() => {
				if (!contents.isDestroyed())
					void contents.loadURL(restore.entries[restore.index].url).catch(() => undefined);
			});
		}
		installContextMenu(contents, true);
		contents.setWindowOpenHandler(({ url }) => {
			const target = externalLink(url);
			if (target && (target.startsWith("https:") || target.startsWith("http:"))) void contents.loadURL(target);
			return { action: "deny" };
		});
		const navigateGuest = (event: Electron.Event, url: string) => {
			const target = externalLink(url);
			if (!target || !(target.startsWith("https:") || target.startsWith("http:"))) event.preventDefault();
		};
		contents.on("will-navigate", navigateGuest);
		contents.on("will-redirect", (event) => navigateGuest(event, event.url));
	});
	const ownsBrowser = (event: Electron.IpcMainInvokeEvent) =>
		event.sender.getType() === "webview" &&
		event.sender.hostWebContents === window.webContents &&
		event.senderFrame === event.sender.mainFrame;
	ipcMain.handle("hasilan:browser-history-snapshot", (event) => {
		if (!ownsBrowser(event) || event.sender.isLoading() || event.sender.isCurrentlyAudible()) return;
		const history = event.sender.navigationHistory;
		const entries = history.getAllEntries().map(({ url, title }) => ({ url, title }));
		const encoded = encodeURIComponent(JSON.stringify({ entries, index: history.getActiveIndex() }));
		return readBrowserHistory(encoded) ? encoded : undefined;
	});
	window.on("app-command", (event, command) => {
		if (command !== "browser-backward" && command !== "browser-forward") return;
		const focused = webContents.getFocusedWebContents();
		if (focused === window.webContents) {
			window.webContents.send("hasilan:browser-side-navigation", command);
			return;
		}
		if (focused?.getType() !== "webview" || focused.hostWebContents !== window.webContents) return;
		event.preventDefault();
		const history = focused.navigationHistory;
		if (command === "browser-backward" && history.canGoBack()) history.goBack();
		if (command === "browser-forward" && history.canGoForward()) history.goForward();
	});
	window.webContents.setWindowOpenHandler(({ url }) => {
		const external = externalLink(url);
		if (external) void shell.openExternal(external);
		return { action: "deny" };
	});
	window.webContents.on("render-process-gone", () => {
		if (!quitting && !installingUpdate)
			void status("画面が終了しました。再読み込みして作業を再開できます。", true, "reload");
	});
	const desktopSession = window.webContents.session;
	const allowsClipboardAccess = (contents: Electron.WebContents | null, permission: string) => {
		const origin = activeOrigin();
		return (
			(permission === "clipboard-sanitized-write" || permission === "clipboard-read") &&
			contents === window.webContents &&
			!contents.isDestroyed() &&
			!!origin &&
			contents.getURL().startsWith(`${origin}/`)
		);
	};
	desktopSession.setPermissionCheckHandler(
		(contents, permission, requestingOrigin, details) =>
			details.isMainFrame && requestingOrigin === activeOrigin() && allowsClipboardAccess(contents, permission),
	);
	desktopSession.setPermissionRequestHandler((contents, permission, callback, details) => {
		const origin = activeOrigin();
		callback(
			details.isMainFrame &&
				allowsClipboardAccess(contents, permission) &&
				!!origin &&
				details.requestingUrl.startsWith(`${origin}/`),
		);
	});
	const configureBrowserSession = () => {
		if (browserSessionConfigured || !browserPluginEnabled) return;
		browserSessionConfigured = true;
		const browserSession = session.fromPartition("persist:hasilan-browser");
		browserSession.setPermissionCheckHandler(() => false);
		browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
	};
	const buildUpdateMenuItem = (state: DesktopUpdateState): Electron.MenuItemConstructorOptions => {
		if (state.status === "downloaded") {
			return {
				label: state.latestVersion ? `v${state.latestVersion} に再起動して更新` : "再起動して更新",
				click: () => {
					void updater?.installUpdate();
				},
			};
		}
		if (state.status === "downloading") {
			return {
				label: `更新をダウンロード中 (${Math.round(state.progress?.percent ?? 0)}%)…`,
				click: openUpdateSettings,
			};
		}
		return {
			label: "更新を確認…",
			click: () => {
				openUpdateSettings();
				void updater?.checkForUpdates();
			},
		};
	};
	const viewSubmenu: Electron.MenuItemConstructorOptions[] = [
		{
			label: "再読み込み",
			click: reloadWorkbench,
		},
		{
			label: "サーバーを再起動",
			click: async () => {
				const result = await dialog.showMessageBox(window, {
					message: "処理を停止してサーバーを再起動しますか？",
					buttons: ["戻る", "再起動"],
					defaultId: 0,
					cancelId: 0,
				});
				if (result.response === 1) await launchHost();
			},
		},
		{ role: "resetZoom" },
		{ role: "zoomIn" },
		{ role: "zoomOut" },
		{ role: "togglefullscreen" },
		...(!app.isPackaged ? [{ role: "toggleDevTools" as const }] : []),
	];
	let lastMenuSignature = "";
	const refreshMenus = (state?: DesktopUpdateState) => {
		const updateItem = updatesPluginEnabled && state ? buildUpdateMenuItem(state) : undefined;
		const signature =
			!updatesPluginEnabled || !state
				? "updates:disabled"
				: state.status === "downloading"
					? `downloading:${Math.floor((state.progress?.percent ?? 0) / 10)}`
					: `${state.status}:${state.latestVersion ?? ""}`;
		if (signature === lastMenuSignature) return;
		lastMenuSignature = signature;
		const menu: Electron.MenuItemConstructorOptions[] = [
			{
				label: "hCode",
				submenu: [
					{ label: "ウィンドウを表示", click: showWindow },
					...(updateItem ? [updateItem] : []),
					{ type: "separator" },
					{
						label: "終了",
						accelerator: "CmdOrCtrl+Q",
						click: () => {
							void requestQuit();
						},
					},
				],
			},
			{
				label: "編集",
				submenu: [
					{ role: "undo" },
					{ role: "redo" },
					{ type: "separator" },
					{ role: "cut" },
					{ role: "copy" },
					{ role: "paste" },
					{ role: "selectAll" },
				],
			},
			{
				label: "表示",
				submenu: viewSubmenu,
			},
		];
		Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
		if (process.platform !== "darwin") window.setMenuBarVisibility(false);
		tray?.setContextMenu(
			Menu.buildFromTemplate([
				{ label: "hCodeを開く", click: showWindow },
				...(updateItem ? [updateItem] : []),
				{ type: "separator" },
				{ label: "表示", submenu: viewSubmenu },
				{
					label: "終了",
					click: () => {
						void requestQuit();
					},
				},
			]),
		);
	};
	try {
		tray = new Tray(icon.resize({ width: 20, height: 20 }));
		tray.setToolTip("hCode — ウィンドウを閉じても作業を続けます");
		tray.on("click", showWindow);
	} catch {
		tray = undefined;
	}
	const publishUpdateState = (state: DesktopUpdateState) => {
		if (!window.isDestroyed()) window.webContents.send("hasilan:update-state", state);
	};
	const unsupportedLinuxPackage = app.isPackaged && process.platform === "linux" && !process.env.APPIMAGE;
	const createDesktopUpdater = () =>
		new DesktopUpdater({
			autoUpdater,
			dataDir: app.getPath("userData"),
			currentVersion: app.getVersion(),
			isPackaged: app.isPackaged,
			autoInstallSupported: !unsupportedLinuxPackage,
			unsupportedReason: unsupportedLinuxPackage
				? "AppImage 以外の Linux 配布ではアプリ内自動更新に対応していません。パッケージを更新してください。"
				: undefined,
			onStateChange: (state) => {
				publishUpdateState(state);
				refreshMenus(state);
			},
			onInstallRequested: () => requestQuit(true),
			onInstallError: recoverFromInstallError,
		});
	ipcMain.handle("hasilan:update-state", (event) => {
		if (!trustedWindowRequest(event) || !updatesPluginEnabled) throw new Error("Update request is unavailable");
		return updater?.getState();
	});
	ipcMain.on("hasilan:update-action", (event, payload: unknown) => {
		if (!trustedWindowRequest(event) || !updatesPluginEnabled || !updater) return;
		const parsed = parseDesktopUpdateAction(payload);
		if (!parsed) return;
		if (parsed.action === "sync") publishUpdateState(updater.getState());
		else if (parsed.action === "check") void updater.checkForUpdates();
		else if (parsed.action === "download") void updater.downloadUpdate();
		else if (parsed.action === "install") void updater.installUpdate();
		else if (parsed.action === "set-auto-update") updater.setAutoUpdate(parsed.enabled);
	});
	applyPluginCapabilities = (activeIds) => {
		updatesPluginEnabled = !activeIds || activeIds.includes("updates");
		browserPluginEnabled = !activeIds || activeIds.includes("browser-adjustments");
		if (browserPluginEnabled) configureBrowserSession();
		if (updatesPluginEnabled) {
			if (!updater) {
				updater = createDesktopUpdater();
				updater.start();
			}
			refreshMenus(updater.getState());
		} else {
			updater?.stop();
			updater = undefined;
			refreshMenus(undefined);
		}
	};
	refreshMenus(undefined);
	await launchHost();
}

app.on("second-instance", showWindow);
app.on("activate", showWindow);
app.on("window-all-closed", () => {
	/* The tray owns the host lifetime. */
});
app.on("before-quit", (event) => {
	if (!quitting && !installingUpdate) {
		event.preventDefault();
		void requestQuit();
	}
});
app.on("will-quit", () => {
	updater?.stop();
	tray?.destroy();
});

// Packaging errors fail explicitly before attempting to spawn a missing backend.
if (
	app.isPackaged &&
	!existsSync(join(process.resourcesPath, "harness/node_modules/hasilan-code/dist/server/desktop-host.js"))
) {
	dialog.showErrorBox("hCode", "サーバーファイルが見つかりません。アプリを再インストールしてください。");
	quitting = true;
	app.quit();
}
