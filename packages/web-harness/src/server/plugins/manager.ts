import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import {
	type PluginChoice,
	type PluginManagementEntry,
	pluginManagementActionSchema,
} from "../../shared/plugin-profile.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { readPluginChoices } from "./profile-config.ts";
import {
	defineServerPlugin,
	type loadServerProfile,
	resolveExternalPluginEntry,
	type ServerPlugin,
} from "./server-profile.ts";

type FullRuntime = Awaited<ReturnType<typeof loadServerProfile>>;
type Runtime = Pick<FullRuntime, "profile" | "choices" | "builtinIds"> &
	Partial<
		Pick<
			FullRuntime,
			"getManifest" | "isHotReloadable" | "togglePlugin" | "addPlugin" | "removePlugin" | "configStore"
		>
	>;

const pluginConfigPayloadSchema = Type.Record(Type.String(), Type.Unknown());

export const PLUGIN_MANAGER_META = {
	label: "プラグイン管理",
	description: "この画面からプラグインの有効化・無効化とローカル登録を行います。",
	category: "core",
} as const;

export function pluginManager(agentDir: string, getRuntime: () => Runtime): ServerPlugin {
	const path = join(agentDir, "plugins.json");
	let pending = Promise.resolve();

	function read(): Map<string, PluginChoice> {
		try {
			return readPluginChoices(path);
		} catch (error) {
			throw new HttpError(409, error instanceof Error ? error.message : "Cannot read plugins.json");
		}
	}

	function entries(config: ReadonlyMap<string, PluginChoice>, runtime: Runtime): PluginManagementEntry[] {
		const current = new Map(runtime.profile.plugins.map((plugin) => [plugin.id, plugin]));
		return [...new Set([...current.keys(), ...config.keys()])].map((id) => {
			const builtin = runtime.builtinIds.includes(id);
			const next = config.get(id) ?? { enabled: builtin };
			const running = runtime.choices.get(id) ?? { enabled: builtin };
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
				enabled: next.enabled,
				canEnable: !!next.module || builtin,
				module: next.module,
				pending: next.enabled !== running.enabled || next.module !== running.module,
				...(manifest
					? { label: manifest.label, description: manifest.description, category: manifest.category }
					: {}),
				...(runtime.isHotReloadable?.(id) ? { hotReloadable: true } : {}),
			};
		});
	}

	return defineServerPlugin({
		apiVersion: 2,
		meta: PLUGIN_MANAGER_META,
		activate(ctx) {
			ctx.registerApi(async (request, response, url, parts) => {
				const runtime = getRuntime();
				if (parts[1] === "plugin-config" && parts[2] && parts.length === 3 && runtime.configStore) {
					const pluginId = parts[2];
					if (request.method === "GET") {
						sendJson(response, 200, (await runtime.configStore.get(pluginId)) ?? {});
						return true;
					}
					if (request.method === "PUT") {
						const payload = await readJson(request, pluginConfigPayloadSchema, 256 * 1024);
						sendJson(response, 200, await runtime.configStore.set(pluginId, payload));
						return true;
					}
					if (request.method === "PATCH") {
						const payload = await readJson(request, pluginConfigPayloadSchema, 256 * 1024);
						sendJson(response, 200, await runtime.configStore.patch(pluginId, payload));
						return true;
					}
					if (request.method === "DELETE") {
						sendJson(response, 200, { deleted: await runtime.configStore.delete(pluginId) });
						return true;
					}
					throw new HttpError(405, "Method is not allowed");
				}
				if (url.pathname !== "/api/plugin-management") return false;
				if (request.method === "GET") {
					sendJson(response, 200, entries(read(), runtime));
					return true;
				}
				if (request.method !== "PATCH") throw new HttpError(405, "Method is not allowed");
				const action = await readJson(request, pluginManagementActionSchema);
				const task = pending.then(async () => {
					const config = read();
					const builtin = runtime.builtinIds.includes(action.id);
					const current = config.get(action.id);
					if (action.op === "add") {
						try {
							resolveExternalPluginEntry(agentDir, action.module);
						} catch {
							throw new HttpError(400, "指定されたプラグインモジュールが見つかりません。");
						}
						config.set(action.id, { module: action.module, enabled: true });
					} else if (action.op === "remove") {
						if (!current?.module && (builtin || !current))
							throw new HttpError(404, "外部プラグインが見つかりません。");
						config.delete(action.id);
					} else {
						if (!builtin && !current?.module)
							throw new HttpError(404, "プラグインモジュールを登録してください。");
						if (builtin && !current?.module && action.enabled) config.delete(action.id);
						else config.set(action.id, { ...current, enabled: action.enabled });
					}
					const temp = `${path}.${randomUUID()}.tmp`;
					try {
						await writeFile(temp, `${JSON.stringify(Object.fromEntries(config), null, 2)}\n`, {
							flag: "wx",
							mode: 0o600,
						});
						await rename(temp, path);
					} finally {
						await rm(temp, { force: true });
					}
					if (action.op === "enable" && runtime.togglePlugin) {
						await runtime.togglePlugin(action.id, action.enabled);
					} else if (action.op === "add" && runtime.addPlugin) {
						await runtime.addPlugin(action.id, action.module);
					} else if (action.op === "remove" && runtime.removePlugin) {
						await runtime.removePlugin(action.id);
					}
					return entries(config, runtime);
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
