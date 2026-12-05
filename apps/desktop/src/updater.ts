import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DesktopUpdateState } from "./protocol.ts";

const INITIAL_CHECK_DELAY_MS = 15_000;
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const PROGRESS_THROTTLE_MS = 250;
const MAX_LOG_BYTES = 256 * 1024;

export interface UpdaterInfoLike {
	version: string;
	releaseDate?: string;
}

export interface ProgressInfoLike {
	percent: number;
	transferred: number;
	total: number;
	bytesPerSecond: number;
}

export interface UpdaterLoggerLike {
	info(message?: unknown): void;
	warn(message?: unknown): void;
	error(message?: unknown): void;
	debug?(message: string): void;
}

export interface AutoUpdaterLike {
	autoDownload: boolean;
	autoInstallOnAppQuit: boolean;
	logger: UpdaterLoggerLike | null;
	on(event: "checking-for-update", listener: () => void): this;
	on(event: "update-available", listener: (info: UpdaterInfoLike) => void): this;
	on(event: "update-not-available", listener: (info: UpdaterInfoLike) => void): this;
	on(event: "download-progress", listener: (progress: ProgressInfoLike) => void): this;
	on(event: "update-downloaded", listener: (info: UpdaterInfoLike) => void): this;
	on(event: "error", listener: (error: Error) => void): this;
	checkForUpdates(): Promise<unknown>;
	downloadUpdate(): Promise<unknown>;
}

export interface DesktopUpdaterOptions {
	autoUpdater: AutoUpdaterLike;
	dataDir: string;
	currentVersion: string;
	isPackaged: boolean;
	autoInstallSupported?: boolean;
	unsupportedReason?: string;
	initialDelayMs?: number;
	pollIntervalMs?: number;
	onStateChange?: (state: DesktopUpdateState) => void;
	onInstallRequested?: () => Promise<void>;
	onInstallError?: (error: Error) => void;
}

function releaseUrl(version: string): string {
	return `https://github.com/seipass/hasilan-code/releases/tag/hasilan-v${version.replace(/^v/, "")}`;
}

function formatError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error ?? "");
	if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|ERR_NETWORK/i.test(raw)) {
		return "ネットワークに接続できないため更新を確認できませんでした。";
	}
	if (/404|Cannot find latest\.yml|No published versions/i.test(raw)) {
		return "配布ファイル（latest.yml）が見つかりませんでした。リリース公開直後は数分待ってから再試行してください。";
	}
	if (/sha512|checksum|signature|integrity/i.test(raw)) {
		return "ダウンロードした更新ファイルの整合性検証に失敗しました。時間をおいて再試行してください。";
	}
	const trimmed = raw.trim().split(/\r?\n/)[0]?.slice(0, 180);
	return trimmed
		? `更新の処理に失敗しました: ${trimmed}`
		: "更新を取得できませんでした。接続と配布状況を確認してください。";
}

export class DesktopUpdater {
	private readonly autoUpdater: AutoUpdaterLike;
	private readonly settingsPath: string;
	private readonly logPath: string;
	private readonly initialDelayMs: number;
	private readonly pollIntervalMs: number;
	private readonly onStateChange?: (state: DesktopUpdateState) => void;
	private readonly onInstallRequested?: () => Promise<void>;
	private readonly onInstallError?: (error: Error) => void;
	private state: DesktopUpdateState;
	private started = false;
	private checking = false;
	private downloading = false;
	private lastProgressEmit = 0;
	private initialTimer?: ReturnType<typeof setTimeout>;
	private pollTimer?: ReturnType<typeof setInterval>;

	constructor(options: DesktopUpdaterOptions) {
		this.autoUpdater = options.autoUpdater;
		this.settingsPath = join(options.dataDir, "update-settings.json");
		this.logPath = join(options.dataDir, "updater.log");
		this.initialDelayMs = options.initialDelayMs ?? INITIAL_CHECK_DELAY_MS;
		this.pollIntervalMs = options.pollIntervalMs ?? PERIODIC_CHECK_INTERVAL_MS;
		this.onStateChange = options.onStateChange;
		this.onInstallRequested = options.onInstallRequested;
		this.onInstallError = options.onInstallError;
		const autoUpdate = this.loadAutoUpdatePreference();
		this.state =
			options.isPackaged && options.autoInstallSupported !== false
				? {
						runtime: "desktop",
						currentVersion: options.currentVersion,
						status: "idle",
						autoUpdate,
						canAutoInstall: true,
					}
				: {
						runtime: "desktop",
						currentVersion: options.currentVersion,
						status: "unsupported",
						autoUpdate,
						canAutoInstall: false,
						unsupportedReason:
							options.unsupportedReason ??
							(options.isPackaged
								? "この配布版ではアプリ内自動更新に対応していません。"
								: "開発実行では自動更新を使用できません。配布版アプリで利用できます。"),
					};
	}

	getState(): DesktopUpdateState {
		return {
			...this.state,
			progress: this.state.progress ? { ...this.state.progress } : undefined,
		};
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		if (!this.state.canAutoInstall) {
			this.emit();
			return;
		}
		this.autoUpdater.autoDownload = false;
		this.autoUpdater.autoInstallOnAppQuit = false;
		this.autoUpdater.logger = {
			info: (message) => this.writeLog("INFO", message),
			warn: (message) => this.writeLog("WARN", message),
			error: (message) => this.writeLog("ERROR", message),
			debug: (message) => this.writeLog("DEBUG", message),
		};
		this.autoUpdater.on("checking-for-update", () => {
			if (this.state.status === "downloaded" || this.state.status === "downloading") return;
			this.setState({ status: "checking", error: undefined });
		});
		this.autoUpdater.on("update-available", (info) => {
			this.checking = false;
			const now = new Date().toISOString();
			this.setState({
				status: "available",
				latestVersion: info.version,
				releaseUrl: releaseUrl(info.version),
				releaseDate: info.releaseDate,
				lastCheckedAt: now,
				error: undefined,
				progress: undefined,
			});
			if (this.state.autoUpdate) {
				void this.downloadUpdate();
			}
		});
		this.autoUpdater.on("update-not-available", (info) => {
			this.checking = false;
			this.setState({
				status: "up-to-date",
				latestVersion: info?.version ?? this.state.currentVersion,
				releaseUrl: undefined,
				releaseDate: info?.releaseDate,
				lastCheckedAt: new Date().toISOString(),
				error: undefined,
				progress: undefined,
			});
		});
		this.autoUpdater.on("download-progress", (progress) => {
			const now = Date.now();
			const percent = Math.max(0, Math.min(100, Number.isFinite(progress.percent) ? progress.percent : 0));
			if (
				this.state.status === "downloading" &&
				now - this.lastProgressEmit < PROGRESS_THROTTLE_MS &&
				percent < 100
			) {
				return;
			}
			this.lastProgressEmit = now;
			this.setState({
				status: "downloading",
				error: undefined,
				progress: {
					percent,
					transferred: Math.max(0, progress.transferred),
					total: Math.max(0, progress.total),
					bytesPerSecond: Math.max(0, progress.bytesPerSecond),
				},
			});
		});
		this.autoUpdater.on("update-downloaded", (info) => {
			this.downloading = false;
			this.setState({
				status: "downloaded",
				latestVersion: info.version,
				releaseUrl: releaseUrl(info.version),
				releaseDate: info.releaseDate,
				error: undefined,
				progress: undefined,
			});
		});
		this.autoUpdater.on("error", (error) => {
			this.checking = false;
			this.downloading = false;
			this.writeLog("ERROR", error?.stack ?? error?.message ?? String(error));
			this.setState({
				status: "error",
				lastCheckedAt: new Date().toISOString(),
				error: formatError(error),
				progress: undefined,
			});
			this.onInstallError?.(error instanceof Error ? error : new Error(String(error)));
		});
		this.rescheduleTimers();
		this.emit();
	}

	stop(): void {
		if (this.initialTimer) {
			clearTimeout(this.initialTimer);
			this.initialTimer = undefined;
		}
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
	}

	async checkForUpdates(): Promise<DesktopUpdateState> {
		if (!this.state.canAutoInstall) return this.getState();
		if (this.checking || this.downloading || this.state.status === "downloaded") {
			return this.getState();
		}
		this.checking = true;
		this.setState({ status: "checking", error: undefined });
		try {
			const result = await this.autoUpdater.checkForUpdates();
			if (result == null && this.state.status === "checking") {
				this.stop();
				this.setState({
					status: "unsupported",
					canAutoInstall: false,
					unsupportedReason: "この実行環境ではアプリ内自動更新に対応していません。",
				});
			}
		} catch (error) {
			if (this.state.status !== "error") {
				this.writeLog("ERROR", error instanceof Error ? (error.stack ?? error.message) : String(error));
				this.setState({
					status: "error",
					lastCheckedAt: new Date().toISOString(),
					error: formatError(error),
					progress: undefined,
				});
			}
		} finally {
			this.checking = false;
		}
		return this.getState();
	}

	async downloadUpdate(): Promise<DesktopUpdateState> {
		if (!this.state.canAutoInstall) return this.getState();
		if (this.downloading || this.state.status === "downloaded") return this.getState();
		if (this.state.status !== "available" && this.state.status !== "error") return this.getState();
		this.downloading = true;
		this.lastProgressEmit = 0;
		this.setState({
			status: "downloading",
			error: undefined,
			progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
		});
		try {
			await this.autoUpdater.downloadUpdate();
		} catch (error) {
			if (this.state.status !== "error") {
				this.writeLog("ERROR", error instanceof Error ? (error.stack ?? error.message) : String(error));
				this.setState({
					status: "error",
					error: formatError(error),
					progress: undefined,
				});
			}
		} finally {
			this.downloading = false;
		}
		return this.getState();
	}

	async installUpdate(): Promise<void> {
		if (!this.state.canAutoInstall || this.state.status !== "downloaded") return;
		await this.onInstallRequested?.();
	}

	setAutoUpdate(enabled: boolean): DesktopUpdateState {
		if (this.state.autoUpdate === enabled) return this.getState();
		this.saveAutoUpdatePreference(enabled);
		this.setState({ autoUpdate: enabled });
		if (this.state.canAutoInstall && this.started) {
			this.rescheduleTimers();
			if (enabled && this.state.status === "available") {
				void this.downloadUpdate();
			}
		}
		return this.getState();
	}

	private rescheduleTimers(): void {
		this.stop();
		if (!this.state.canAutoInstall || !this.state.autoUpdate) return;
		this.initialTimer = setTimeout(() => {
			this.initialTimer = undefined;
			if (this.state.autoUpdate && this.state.status === "idle") {
				void this.checkForUpdates();
			}
		}, this.initialDelayMs);
		this.initialTimer.unref();
		this.pollTimer = setInterval(() => {
			if (
				this.state.autoUpdate &&
				this.state.status !== "downloading" &&
				this.state.status !== "downloaded" &&
				this.state.status !== "checking"
			) {
				void this.checkForUpdates();
			}
		}, this.pollIntervalMs);
		this.pollTimer.unref();
	}

	private setState(patch: Partial<DesktopUpdateState>): void {
		this.state = { ...this.state, ...patch };
		this.emit();
	}

	private emit(): void {
		this.onStateChange?.(this.getState());
	}

	private loadAutoUpdatePreference(): boolean {
		try {
			const raw = JSON.parse(readFileSync(this.settingsPath, "utf8")) as { autoUpdate?: unknown };
			if (typeof raw.autoUpdate === "boolean") return raw.autoUpdate;
		} catch {
			/* First launch or unreadable preference defaults to automatic updates enabled. */
		}
		return true;
	}

	private saveAutoUpdatePreference(autoUpdate: boolean): void {
		try {
			mkdirSync(join(this.settingsPath, ".."), { recursive: true });
			writeFileSync(this.settingsPath, JSON.stringify({ autoUpdate }, null, 2));
		} catch {
			/* Persistence errors must not break the updater UI. */
		}
	}

	private writeLog(level: string, message: unknown): void {
		try {
			mkdirSync(join(this.logPath, ".."), { recursive: true });
			try {
				if (statSync(this.logPath).size > MAX_LOG_BYTES) {
					writeFileSync(this.logPath, "");
				}
			} catch {
				/* File does not exist yet. */
			}
			const text =
				typeof message === "string"
					? message
					: message instanceof Error
						? (message.stack ?? message.message)
						: String(message);
			appendFileSync(this.logPath, `[${new Date().toISOString()}] [${level}] ${text}\n`);
		} catch {
			/* Logging failures are non-fatal. */
		}
	}
}
