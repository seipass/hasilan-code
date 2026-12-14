import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	PLUGIN_MANAGER_ID,
	type PluginChoice,
	type PluginManagementEntry,
	SESSION_STORAGE_ID,
	WORKSPACE_UI_ID,
} from "../../shared/plugin-profile.ts";
import {
	type RecoveryActionResult,
	type RecoveryDiagnosticItem,
	type RecoveryFileTarget,
	type RecoveryStatus,
	recoveryActionSchema,
} from "../../shared/recovery.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { reconcileOrphanedRuntimeState } from "../runtime-recovery.ts";
import { readPluginChoices } from "./profile-config.ts";
import { defineServerPlugin, type loadServerProfile, type ServerPlugin } from "./server-profile.ts";

type FullRuntime = Awaited<ReturnType<typeof loadServerProfile>>;
type RecoveryRuntime = Pick<
	FullRuntime,
	"profile" | "choices" | "builtinIds" | "recoveryMode" | "recoveryReason" | "pluginsJsonError" | "isLocked"
> &
	Partial<Pick<FullRuntime, "getManifest" | "isHotReloadable" | "togglePlugin" | "removePlugin">>;

const CREATOR_BACKUP_FILE = "plugins.json.creator-backup";

interface CreatorBackupPayload {
	existed: boolean;
	raw?: string;
	installedIds?: string[];
	createdAt?: string;
}

export const RECOVERY_MODE_META = {
	label: "リカバリーモード",
	description: "プラグイン設定や各種データ破損・起動障害からハーネスを復旧するための常時有効なセーフモード機能です。",
	category: "core",
} as const;

function backupStamp(): string {
	return new Date().toISOString().replace(/[:.]/g, "-");
}

async function writeAtomicJson(targetPath: string, content: string): Promise<void> {
	const temp = `${targetPath}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, content, { flag: "wx", mode: 0o600 });
		await rename(temp, targetPath);
	} finally {
		await rm(temp, { force: true });
	}
}

async function backupFile(targetPath: string): Promise<string | undefined> {
	if (!existsSync(targetPath)) return undefined;
	const backupPath = `${targetPath}.recovery-backup-${backupStamp()}`;
	await copyFile(targetPath, backupPath);
	return backupPath;
}

async function backupDirectoryByMove(dirPath: string): Promise<string | undefined> {
	if (!existsSync(dirPath)) return undefined;
	const backupPath = `${dirPath}.recovery-backup-${backupStamp()}`;
	await rename(dirPath, backupPath);
	return backupPath;
}

async function checkJsonFile(
	target: RecoveryFileTarget,
	label: string,
	description: string,
	filePath: string,
	extraError?: string,
): Promise<RecoveryDiagnosticItem> {
	if (!existsSync(filePath)) {
		return { target, label, description, path: filePath, status: "missing" };
	}
	try {
		const raw = await readFile(filePath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return {
				target,
				label,
				description,
				path: filePath,
				status: "corrupt",
				error: "JSON オブジェクトではありません。",
			};
		}
		if (extraError) {
			return { target, label, description, path: filePath, status: "corrupt", error: extraError };
		}
		return { target, label, description, path: filePath, status: "ok" };
	} catch (error) {
		return {
			target,
			label,
			description,
			path: filePath,
			status: "corrupt",
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

async function checkJsonDirectory(
	target: RecoveryFileTarget,
	label: string,
	description: string,
	dirPath: string,
): Promise<RecoveryDiagnosticItem> {
	if (!existsSync(dirPath)) {
		return { target, label, description, path: dirPath, status: "missing" };
	}
	try {
		const entries = (await readdir(dirPath)).filter((name) => name.endsWith(".json"));
		const broken: string[] = [];
		for (const name of entries) {
			try {
				const parsed: unknown = JSON.parse(await readFile(join(dirPath, name), "utf8"));
				if (!parsed || typeof parsed !== "object") broken.push(name);
			} catch {
				broken.push(name);
			}
		}
		if (broken.length > 0) {
			return {
				target,
				label,
				description,
				path: dirPath,
				status: "corrupt",
				detail: `${entries.length} ファイル中 ${broken.length} 件破損`,
				error: `破損ファイル: ${broken.slice(0, 5).join(", ")}${broken.length > 5 ? " …" : ""}`,
			};
		}
		return {
			target,
			label,
			description,
			path: dirPath,
			status: "ok",
			detail: `${entries.length} ファイル正常`,
		};
	} catch (error) {
		return {
			target,
			label,
			description,
			path: dirPath,
			status: "corrupt",
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

async function readCreatorBackup(agentDir: string): Promise<CreatorBackupPayload | undefined> {
	const backupPath = join(agentDir, CREATOR_BACKUP_FILE);
	if (!existsSync(backupPath)) return undefined;
	try {
		const raw = await readFile(backupPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return undefined;
		const candidate = parsed as Record<string, unknown>;
		if (typeof candidate.existed !== "boolean") return undefined;
		return {
			existed: candidate.existed,
			raw: typeof candidate.raw === "string" ? candidate.raw : undefined,
			installedIds: Array.isArray(candidate.installedIds)
				? candidate.installedIds.filter((item): item is string => typeof item === "string")
				: undefined,
			createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : undefined,
		};
	} catch {
		return undefined;
	}
}

function buildEntries(config: ReadonlyMap<string, PluginChoice>, runtime: RecoveryRuntime): PluginManagementEntry[] {
	const current = new Map(runtime.profile.plugins.map((plugin) => [plugin.id, plugin]));
	return [...new Set([...current.keys(), ...config.keys()])].map((id) => {
		const builtin = runtime.builtinIds.includes(id);
		const locked = runtime.isLocked(id);
		const next = locked ? { enabled: true } : (config.get(id) ?? { enabled: builtin });
		const running = locked ? { enabled: true } : (runtime.choices.get(id) ?? { enabled: builtin });
		const base = current.get(id) ?? {
			id,
			title: id,
			source: "external" as const,
			status: "disabled" as const,
			requires: [],
		};
		const manifest = base.source === "built-in" ? runtime.getManifest?.(id) : undefined;
		return {
			...base,
			...(locked ? { locked: true } : {}),
			enabled: next.enabled,
			canEnable: !locked && (!!next.module || builtin),
			module: locked ? undefined : next.module,
			pending: !locked && (next.enabled !== running.enabled || next.module !== running.module),
			...(manifest ? { label: manifest.label, description: manifest.description, category: manifest.category } : {}),
			...(runtime.isHotReloadable?.(id) ? { hotReloadable: true } : {}),
		};
	});
}

export function recoveryModePlugin(agentDir: string, getRuntime: () => RecoveryRuntime): ServerPlugin {
	const pluginsJsonPath = join(agentDir, "plugins.json");
	const settingsJsonPath = join(agentDir, "settings.json");
	const modelsJsonPath = join(agentDir, "models.json");
	const modelsStoreJsonPath = join(agentDir, "models-store.json");
	const authJsonPath = join(agentDir, "auth.json");
	const stateJsonPath = join(agentDir, "web-harness", "state.json");
	const pluginConfigDir = join(agentDir, "plugin-config");
	const uiPreferencesDir = join(agentDir, "web-harness", "ui-preferences");
	let pending = Promise.resolve();

	function tryReadConfig(): { config: Map<string, PluginChoice>; error?: string } {
		try {
			return { config: readPluginChoices(pluginsJsonPath) };
		} catch (error) {
			return {
				config: new Map(),
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	async function collectDiagnostics(
		runtime: RecoveryRuntime,
		pluginsConfigError?: string,
	): Promise<RecoveryDiagnosticItem[]> {
		const sessionStorageStatus = runtime.profile.plugins.find((plugin) => plugin.id === SESSION_STORAGE_ID);
		const stateError = sessionStorageStatus?.status === "failed" ? sessionStorageStatus.reason : undefined;
		return Promise.all([
			checkJsonFile(
				"plugins-json",
				"プラグイン設定 (plugins.json)",
				"有効/無効や外部プラグインの登録情報",
				pluginsJsonPath,
				pluginsConfigError,
			),
			checkJsonFile("settings-json", "全体設定 (settings.json)", "プロキシ・圧縮・Pi 共通設定", settingsJsonPath),
			checkJsonFile("models-json", "モデル設定 (models.json)", "カスタムモデルやエンドポイント定義", modelsJsonPath),
			checkJsonFile(
				"models-store-json",
				"モデルキャッシュ (models-store.json)",
				"プロバイダーごとのモデル一覧キャッシュ",
				modelsStoreJsonPath,
			),
			checkJsonFile("auth-json", "プロバイダー認証 (auth.json)", "API キー・OAuth トークン保存先", authJsonPath),
			checkJsonFile(
				"state-json",
				"会話インデックス (state.json)",
				"ワークスペースとセッション一覧のメタデータ（会話本体は別保存）",
				stateJsonPath,
				stateError,
			),
			checkJsonDirectory(
				"plugin-configs",
				"プラグイン個別設定 (plugin-config/)",
				"各プラグインの設定 JSON ファイル群",
				pluginConfigDir,
			),
			checkJsonDirectory(
				"ui-preferences",
				"UI 表示設定 (ui-preferences/)",
				"テーマ配色・フォント・背景画像・画面配置",
				uiPreferencesDir,
			),
		]);
	}

	async function resetFileTarget(target: RecoveryFileTarget): Promise<string> {
		switch (target) {
			case "plugins-json": {
				const backupPath = await backupFile(pluginsJsonPath);
				await writeAtomicJson(pluginsJsonPath, "{}\n");
				return backupPath
					? `plugins.json を初期状態にリセットしました（バックアップ: ${backupPath}）。再起動すると反映されます。`
					: "plugins.json を初期状態にリセットしました。再起動すると反映されます。";
			}
			case "settings-json": {
				const backupPath = await backupFile(settingsJsonPath);
				await rm(settingsJsonPath, { force: true });
				return backupPath
					? `settings.json をリセットしました（バックアップ: ${backupPath}）。再起動すると反映されます。`
					: "settings.json は既に空または未作成でした。";
			}
			case "models-json": {
				const backupPath = await backupFile(modelsJsonPath);
				await rm(modelsJsonPath, { force: true });
				return backupPath
					? `models.json をリセットしました（バックアップ: ${backupPath}）。再起動すると反映されます。`
					: "models.json は既に空または未作成でした。";
			}
			case "models-store-json": {
				const backupPath = await backupFile(modelsStoreJsonPath);
				await rm(modelsStoreJsonPath, { force: true });
				return backupPath
					? `models-store.json キャッシュをリセットしました（バックアップ: ${backupPath}）。再起動すると再生成されます。`
					: "models-store.json は既に空または未作成でした。";
			}
			case "auth-json": {
				const backupPath = await backupFile(authJsonPath);
				await rm(authJsonPath, { force: true });
				return backupPath
					? `auth.json を退避してリセットしました（バックアップ: ${backupPath}）。再起動後に再認証してください。`
					: "auth.json は既に空または未作成でした。";
			}
			case "state-json": {
				const backupPath = await backupFile(stateJsonPath);
				await rm(stateJsonPath, { force: true });
				return backupPath
					? `state.json を退避してリセットしました（バックアップ: ${backupPath}）。再起動すると反映されます。`
					: "state.json をリセットしました。再起動すると反映されます。";
			}
			case "plugin-configs": {
				const backupPath = await backupDirectoryByMove(pluginConfigDir);
				return backupPath
					? `plugin-config/ を退避してリセットしました（バックアップ: ${backupPath}）。再起動すると反映されます。`
					: "plugin-config/ は未作成でした。";
			}
			case "ui-preferences": {
				const backupPath = await backupDirectoryByMove(uiPreferencesDir);
				return backupPath
					? `UI 表示設定（ui-preferences/）を退避してリセットしました（バックアップ: ${backupPath}）。再起動すると既定表示に戻ります。`
					: "UI 表示設定（ui-preferences/）は未作成でした。";
			}
		}
	}

	async function buildStatus(runtime: RecoveryRuntime): Promise<RecoveryStatus> {
		const { config, error } = tryReadConfig();
		const [creatorBackup, diagnostics] = await Promise.all([
			readCreatorBackup(agentDir),
			collectDiagnostics(runtime, error),
		]);
		const profile = runtime.profile;
		const pluginsJsonError = error ?? runtime.pluginsJsonError;
		const stateItem = diagnostics.find((item) => item.target === "state-json");
		const stateJsonCorrupt = stateItem?.status === "corrupt";
		const reason = runtime.recoveryReason
			? `通常起動に失敗したためリカバリーモードを自動起動しました: ${runtime.recoveryReason}`
			: pluginsJsonError
				? `plugins.json の読み込みに失敗したためリカバリーモードを自動起動しました: ${pluginsJsonError}`
				: runtime.recoveryMode
					? "--recovery オプションによりリカバリーモードで起動しています。"
					: undefined;
		return {
			recoveryMode: runtime.recoveryMode,
			...(reason ? { reason } : {}),
			agentDir,
			pluginsJsonPath,
			pluginsJsonCorrupt: error !== undefined,
			...(pluginsJsonError ? { pluginsJsonError } : {}),
			...(stateJsonCorrupt ? { stateJsonCorrupt: true } : {}),
			hasCreatorBackup: creatorBackup !== undefined,
			...(creatorBackup?.createdAt ? { creatorBackupCreatedAt: creatorBackup.createdAt } : {}),
			diagnostics,
			entries: buildEntries(config, runtime),
			activeIds: [...profile.activeIds],
			application: profile.application,
		};
	}

	return defineServerPlugin({
		apiVersion: 2,
		locked: true,
		meta: RECOVERY_MODE_META,
		activate(ctx) {
			ctx.registerApi(async (request, response, url) => {
				if (url.pathname === "/api/recovery/status") {
					if (request.method !== "GET") throw new HttpError(405, "Method is not allowed");
					sendJson(response, 200, await buildStatus(getRuntime()));
					return true;
				}
				if (url.pathname !== "/api/recovery/action") return false;
				if (request.method !== "POST") throw new HttpError(405, "Method is not allowed");
				const action = await readJson(request, recoveryActionSchema);
				const task = pending.then(async (): Promise<RecoveryActionResult> => {
					const runtime = getRuntime();
					let message = "";
					let restartRecommended = runtime.recoveryMode;

					switch (action.op) {
						case "reset-plugins": {
							message = await resetFileTarget("plugins-json");
							restartRecommended = true;
							break;
						}
						case "reset-state": {
							message = await resetFileTarget("state-json");
							restartRecommended = true;
							break;
						}
						case "reset-file": {
							message = await resetFileTarget(action.target);
							restartRecommended = true;
							break;
						}
						case "reconcile-surfaces": {
							const summary = await reconcileOrphanedRuntimeState(agentDir);
							message = `サーフェス ${summary.scannedFiles} 件を確認し、応答不能な保留 ${summary.reconciledSurfaces} 件を解消しました${summary.errors > 0 ? `（読取エラー ${summary.errors} 件）` : ""}。`;
							break;
						}
						case "disable-external": {
							const { config, error } = tryReadConfig();
							if (error) {
								throw new HttpError(
									409,
									`plugins.json が破損しているため編集できません (${error})。初期状態にリセットしてください。`,
								);
							}
							let count = 0;
							const disabledIds: string[] = [];
							for (const [id, choice] of config) {
								const isExternal = Boolean(choice.module) || !runtime.builtinIds.includes(id);
								if (isExternal && choice.enabled !== false) {
									config.set(id, { ...choice, enabled: false });
									disabledIds.push(id);
									count++;
								}
							}
							await writeAtomicJson(pluginsJsonPath, `${JSON.stringify(Object.fromEntries(config), null, 2)}\n`);
							if (!runtime.recoveryMode && runtime.togglePlugin) {
								for (const id of disabledIds) {
									const res = await runtime.togglePlugin(id, false);
									if (!res.appliedLive) restartRecommended = true;
								}
							} else if (count > 0) {
								restartRecommended = true;
							}
							message =
								count > 0
									? `外部プラグイン ${count} 件を無効化しました。${restartRecommended ? "再起動すると完全に反映されます。" : ""}`
									: "有効な外部プラグインはありませんでした。";
							break;
						}
						case "enable-core-ui": {
							const { config, error } = tryReadConfig();
							if (error) {
								await backupFile(pluginsJsonPath);
							}
							config.delete(WORKSPACE_UI_ID);
							config.delete(PLUGIN_MANAGER_ID);
							for (const panel of runtime.profile.panels) {
								if (panel.scope === "application") {
									const existing = config.get(panel.id);
									if (existing) config.set(panel.id, { ...existing, enabled: false });
								}
							}
							await writeAtomicJson(pluginsJsonPath, `${JSON.stringify(Object.fromEntries(config), null, 2)}\n`);
							restartRecommended = true;
							message =
								"標準ワークスペース UI とプラグイン管理を有効化しました。再起動すると通常画面に戻ります。";
							break;
						}
						case "rollback-creator": {
							const backup = await readCreatorBackup(agentDir);
							if (!backup) {
								throw new HttpError(404, "Creator Mode のバックアップが見つかりません。");
							}
							if (backup.existed && backup.raw !== undefined) {
								await writeAtomicJson(pluginsJsonPath, backup.raw);
							} else {
								await rm(pluginsJsonPath, { force: true });
							}
							await rm(join(agentDir, CREATOR_BACKUP_FILE), { force: true });
							restartRecommended = true;
							message =
								"Creator Mode のバックアップから plugins.json を復元しました。再起動すると反映されます。";
							break;
						}
						case "toggle": {
							if (runtime.isLocked(action.id)) {
								throw new HttpError(400, "このプラグインは固定で有効なため無効化できません。");
							}
							const { config, error } = tryReadConfig();
							if (error) {
								throw new HttpError(
									409,
									`plugins.json が破損しているため編集できません (${error})。初期状態にリセットしてください。`,
								);
							}
							const builtin = runtime.builtinIds.includes(action.id);
							const current = config.get(action.id);
							if (!builtin && !current?.module) {
								throw new HttpError(404, "対象のプラグインが見つかりません。");
							}
							if (builtin && !current?.module && action.enabled) {
								config.delete(action.id);
							} else {
								config.set(action.id, { ...current, enabled: action.enabled });
							}
							await writeAtomicJson(pluginsJsonPath, `${JSON.stringify(Object.fromEntries(config), null, 2)}\n`);
							if (!runtime.recoveryMode && runtime.togglePlugin) {
								const res = await runtime.togglePlugin(action.id, action.enabled);
								if (!res.appliedLive) restartRecommended = true;
							} else {
								restartRecommended = true;
							}
							message = `${action.id} を${action.enabled ? "有効化" : "無効化"}しました。${restartRecommended ? "再起動すると反映されます。" : ""}`;
							break;
						}
						case "remove": {
							if (runtime.isLocked(action.id)) {
								throw new HttpError(400, "このプラグインは固定で有効なため削除できません。");
							}
							const { config, error } = tryReadConfig();
							if (error) {
								throw new HttpError(
									409,
									`plugins.json が破損しているため編集できません (${error})。初期状態にリセットしてください。`,
								);
							}
							const builtin = runtime.builtinIds.includes(action.id);
							const current = config.get(action.id);
							if (!current?.module && (builtin || !current)) {
								throw new HttpError(404, "外部プラグインが見つかりません。");
							}
							config.delete(action.id);
							await writeAtomicJson(pluginsJsonPath, `${JSON.stringify(Object.fromEntries(config), null, 2)}\n`);
							if (!runtime.recoveryMode && runtime.removePlugin) {
								const res = await runtime.removePlugin(action.id);
								if (!res.appliedLive) restartRecommended = true;
							} else {
								restartRecommended = true;
							}
							message = `外部プラグイン ${action.id} の登録を解除しました。${restartRecommended ? "再起動すると反映されます。" : ""}`;
							break;
						}
					}

					return {
						status: await buildStatus(runtime),
						message,
						restartRecommended,
					};
				});
				pending = task.then(
					() => undefined,
					() => undefined,
				);
				sendJson(response, 200, await task);
				return true;
			});
		},
	});
}
