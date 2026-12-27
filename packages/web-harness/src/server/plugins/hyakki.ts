import { isAbsolute, relative, resolve, sep } from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import { pathWithinOwned, workspaceSwarmStartSchema } from "../../shared/swarm.ts";
import { readJson, sendJson } from "../http-host.ts";
import { extractToolTargetPaths } from "../project-policy.ts";
import { HarnessError } from "../session-registry.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { HyakkiEngine } from "./hyakki-engine.ts";
import { swarmContextSections } from "./runtime-context.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const HYAKKI_META = {
	label: "百鬼夜行（スウォーム）",
	description: "/hyakki コマンドで自律エージェント群による大規模作業を実行します。",
	category: "workspace",
} as const;

const emptyBodySchema = Type.Object({}, { additionalProperties: true });

const taskPatchSchema = Type.Object(
	{
		status: Type.Optional(
			Type.Union([
				Type.Literal("todo"),
				Type.Literal("in_progress"),
				Type.Literal("in_review"),
				Type.Literal("done"),
				Type.Literal("blocked"),
				Type.Literal("cancelled"),
			]),
		),
		ownerAgentId: Type.Optional(Type.String({ minLength: 1 })),
		resultSummary: Type.Optional(Type.String({ maxLength: 4096 })),
	},
	{ additionalProperties: false },
);

const checkRunSchema = Type.Object({ force: Type.Optional(Type.Boolean()) }, { additionalProperties: false });

const MUTATING_TOOLS = new Set(["edit", "hashline_edit", "write", "ast_edit"]);
const MUTATING_LSP_ACTIONS = new Set(["rename", "rename_file", "format"]);

function isMutatingOwnedPathTool(toolName: string, args: unknown): boolean {
	if (MUTATING_TOOLS.has(toolName)) return true;
	if (toolName !== "lsp" || !args || typeof args !== "object") return false;
	const rec = args as Record<string, unknown>;
	if (typeof rec.action !== "string") return false;
	if (MUTATING_LSP_ACTIONS.has(rec.action)) return true;
	return rec.action === "code_actions" && rec.apply === true;
}

function normalizeRelativeTarget(cwd: string, targetPath: string): string {
	const root = resolve(cwd);
	const full = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
	const rel = relative(root, full).split(sep).join("/");
	return rel.replace(/^(?:\.\/)+/, "");
}

async function readOptionalJson<T extends TSchema>(
	request: Parameters<typeof readJson>[0],
	schema: T,
): Promise<Partial<Static<T>>> {
	const contentType = request.headers["content-type"];
	const contentLength = request.headers["content-length"];
	if (!contentType && (!contentLength || contentLength === "0")) {
		return {};
	}
	return readJson(request, schema);
}

function sendHarnessError(response: Parameters<typeof sendJson>[0], error: unknown): boolean {
	if (!(error instanceof HarnessError)) return false;
	sendJson(response, error.statusCode, {
		error: error.message,
		...(error.conflictFiles ? { conflictFiles: error.conflictFiles } : {}),
	});
	return true;
}

export function hyakkiPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: HYAKKI_META,
		requires: ["team-tools"],
		hotReloadable: true,
		activate(ctx) {
			let engine: HyakkiEngine | undefined;
			ctx.onServiceAvailable(CORE_SERVICES.teams, (teams) => {
				const instance = new HyakkiEngine(teams);
				engine = instance;
				const unprovide = ctx.provideService(CORE_SERVICES.hyakkiEngine, instance);
				return () => {
					unprovide();
					instance.dispose();
					if (engine === instance) engine = undefined;
				};
			});
			const requireEngine = (): HyakkiEngine => {
				if (!engine) throw new HarnessError("Hyakki-Yako engine is not ready", 503);
				return engine;
			};
			ctx.registerContext(({ sessionId }) => {
				const registry = ctx.getService(CORE_SERVICES.registry);
				if (!registry || !registry.swarmEnabled) return [];
				return swarmContextSections(registry.descriptor(sessionId), registry.state);
			});
			ctx.registerHooks({
				beforeToolCall: ({ session, toolName, args }) => {
					if (!engine || !isMutatingOwnedPathTool(toolName, args)) return undefined;
					const ownership = engine.getWorkerOwnedPathsContext(session.sessionId);
					if (!ownership) return undefined;
					const targets = extractToolTargetPaths(toolName, args);
					if (targets.length === 0) return undefined;
					for (const target of targets) {
						const normalized = normalizeRelativeTarget(session.cwd, target);
						const escapes = normalized === ".." || normalized.startsWith("../") || isAbsolute(normalized);
						if (!escapes && pathWithinOwned(normalized, ownership.ownedPaths)) continue;
						const ownerTask = escapes
							? undefined
							: ownership.otherTasks.find(
									(task) => task.ownedPaths && pathWithinOwned(normalized, task.ownedPaths),
								);
						const ownerHint = ownerTask
							? ` This path is owned by task ${ownerTask.id} (${ownerTask.title}${ownerTask.ownerName ? `, ${ownerTask.ownerName}` : ""}).`
							: "";
						return {
							block: true,
							reason: `Write blocked: "${normalized || target}" is outside task ${ownership.task.id}'s ownedPaths (${ownership.ownedPaths.join(", ")}).${ownerHint} Coordinate with the manager or post a note via team action=board.`,
						};
					}
					return undefined;
				},
			});
			ctx.registerApi(async (request, response, _url, parts) => {
				const [, section, id, feature, action, subAction] = parts;
				// Human intervention routes: /api/hyakki/:sessionId/...
				if (section === "hyakki" && id) {
					const hyakkiEngine = requireEngine();
					const teams = ctx.requireService(CORE_SERVICES.teams);
					try {
						if (
							request.method === "POST" &&
							feature === "worktrees" &&
							action &&
							parts.length === 6 &&
							(subAction === "adopt" || subAction === "discard" || subAction === "sync")
						) {
							await readOptionalJson(request, emptyBodySchema);
							const targetAgent = teams.agentById(action);
							const outcome = await teams.agentWork(targetAgent.sessionId, subAction, id);
							if (subAction === "adopt") {
								sendJson(response, 200, { agentId: action, adopted: true, ...outcome });
							} else if (subAction === "discard") {
								sendJson(response, 200, { agentId: action, discarded: true, ...outcome });
							} else {
								sendJson(response, 200, { agentId: action, synced: true, ...outcome });
							}
							return true;
						}
						if (request.method === "PATCH" && feature === "tasks" && action && parts.length === 5) {
							const patch = await readJson(request, taskPatchSchema);
							sendJson(response, 200, await hyakkiEngine.humanUpdateTask(id, action, patch));
							return true;
						}
						if (
							request.method === "POST" &&
							feature === "checks" &&
							action &&
							subAction === "run" &&
							parts.length === 6
						) {
							const body = await readOptionalJson(request, checkRunSchema);
							sendJson(response, 200, await hyakkiEngine.humanRunCheck(id, action, body));
							return true;
						}
					} catch (error) {
						if (sendHarnessError(response, error)) return true;
						throw error;
					}
					return false;
				}
				if (request.method !== "POST" || !id || feature !== "swarm") return false;
				const hyakkiEngine = requireEngine();
				try {
					if (section === "workspaces" && parts.length === 4) {
						sendJson(
							response,
							202,
							await hyakkiEngine.startWorkspaceSwarm(id, await readJson(request, workspaceSwarmStartSchema)),
						);
						return true;
					}
					if (section === "sessions" && parts.length === 5 && action === "continue") {
						sendJson(response, 202, await hyakkiEngine.continueSwarm(id));
						return true;
					}
					if (section === "sessions" && parts.length === 5 && action === "pause") {
						sendJson(response, 200, await hyakkiEngine.pauseSwarm(id));
						return true;
					}
				} catch (error) {
					if (sendHarnessError(response, error)) return true;
					throw error;
				}
				return false;
			});
		},
	});
}
