import { clampThinkingLevel, getSupportedThinkingLevels, type ImageContent } from "@hasilan-code/pi-ai";
import {
	createAgentSession,
	DEFAULT_COMPACTION_SETTINGS,
	DefaultResourceLoader,
	estimateProjectedContextTokens,
	type ModelRuntime,
} from "@hasilan-code/pi-coding-agent";
import { Check } from "typebox/value";
import { parseAttachmentPrompt } from "../../shared/attachments.ts";
import { CONTEXT_INJECTION_CUSTOM_TYPE } from "../../shared/context-injection.ts";
import type { PendingInputAction } from "../../shared/contracts.ts";
import type { ExternalApprovalMode } from "../../shared/external-agents.ts";
import {
	MINIMAL_TOOL_IDS,
	type MinimalModeSettings,
	minimalModeSettingsSchema,
	normalizeMinimalTools,
} from "../../shared/harness-mode.ts";
import type { ExternalApprovalChoice } from "../../shared/surfaces.ts";
import { createHarnessSettings } from "../config.ts";
import {
	registerExternalApprovalSurfaceHandler,
	requestExternalDecision,
} from "../external-agents/approval-surface.ts";
import { modelGuidance } from "../model-guidance.ts";
import { evaluateProjectPolicy, extractToolTargetPaths, loadProjectPolicy } from "../project-policy.ts";
import { appendRuntimeContext } from "../runtime-context.ts";
import { type ExecutionAdapter, HarnessError } from "../session-registry.ts";
import { limitToolContext } from "../tool-context.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { CORE_SERVICES } from "./core-services.ts";
import type { ExecutionRuntimeContext, ExecutionRuntimePlugin } from "./execution-runtime.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";
import { pluginSession } from "./session.ts";

export const NATIVE_PI_RUNTIME_META = {
	label: "標準 Pi 実行ランタイム",
	description: "ネイティブモデル実行および Minimal モードの許可ツールを管理します。",
	category: "core",
} as const;

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "glob", "web_search", "ast_grep"]);
const FILE_MUTATION_TOOLS = new Set(["edit", "write", "hashline_edit", "ast_edit"]);
const COMMAND_TOOLS = new Set(["bash", "shell_process"]);
const LSP_MUTATING_ACTIONS = new Set(["rename", "rename_file", "format"]);

function classifyNativeToolKind(toolName: string, input?: unknown): "read" | "file_change" | "command" | "permission" {
	if (toolName === "lsp") {
		const rec = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
		const action = typeof rec?.action === "string" ? rec.action : undefined;
		if (action && LSP_MUTATING_ACTIONS.has(action)) return "file_change";
		if (action === "code_actions" && rec?.apply === true) return "file_change";
		return "read";
	}
	if (READ_ONLY_TOOLS.has(toolName)) return "read";
	if (FILE_MUTATION_TOOLS.has(toolName)) return "file_change";
	if (COMMAND_TOOLS.has(toolName)) return "command";
	return "permission";
}

function summarizeNativeToolInput(
	toolName: string,
	input: unknown,
): { title: string; command?: string; paths?: string[]; reason?: string } {
	const rec = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
	if (COMMAND_TOOLS.has(toolName)) {
		const cmd = typeof rec?.command === "string" ? rec.command.trim() : undefined;
		return {
			title: toolName === "shell_process" ? "バックグラウンドプロセスの操作承認" : "コマンド実行の承認",
			...(cmd ? { command: cmd } : {}),
		};
	}
	if (
		FILE_MUTATION_TOOLS.has(toolName) ||
		(toolName === "lsp" && classifyNativeToolKind(toolName, input) === "file_change")
	) {
		const paths = extractToolTargetPaths(toolName, input);
		return {
			title: `ファイル変更の承認 (${toolName})`,
			...(paths.length > 0 ? { paths } : {}),
		};
	}
	const action = typeof rec?.action === "string" ? rec.action : undefined;
	return {
		title: `ツール実行の承認 (${toolName})`,
		...(action ? { reason: `アクション: ${action}` } : {}),
	};
}

export async function createNativePiAdapter(
	ctx: ExecutionRuntimeContext,
	options?: { bare?: boolean },
): Promise<ExecutionAdapter> {
	const { descriptor, manager, modelRuntime: runtime } = ctx;
	if (!runtime) throw new Error("Model runtime is not configured");
	if (!descriptor.model) throw new HarnessError("No model selected; choose a model in the composer");

	const bare = options?.bare === true;
	const settingsManager = createHarnessSettings(descriptor.cwd, ctx.agentDir);
	const managedImages = new Map<string, ImageContent[]>();
	const minimalMode = !bare && descriptor.harnessMode === "minimal";
	const minimalTools = minimalMode ? normalizeMinimalTools(descriptor.tools ?? ctx.getMinimalTools?.()) : undefined;
	const minimalToolSet = minimalTools ? new Set(minimalTools) : undefined;
	const pluginHooks = ctx.pluginHooks;
	let approvalMode: ExternalApprovalMode = descriptor.approvalMode ?? "auto";
	const sessionAllowedTools = new Set<string>();
	let approvalAbort = new AbortController();
	const cancelPendingApprovals = () => {
		approvalAbort.abort();
		approvalAbort = new AbortController();
	};

	const loader = new DefaultResourceLoader({
		cwd: descriptor.cwd,
		agentDir: ctx.agentDir,
		projectConfigDirName: ".hasilan-code",
		settingsManager,
		extensionFactories: [
			limitToolContext,
			(pi) => {
				if (!bare) {
					pi.on("input", (event) => {
						const { attachments } = parseAttachmentPrompt(event.text);
						const images = managedImages.get(JSON.stringify(attachments));
						if (!images?.length) return { action: "continue" };
						return {
							action: "transform",
							text: event.text,
							images: [...(event.images ?? []), ...images],
						};
					});
				}
				pi.on("tool_call", async (event) => {
					const toolSession = pluginSession(descriptor);
					if (pluginHooks?.beforeToolCall) {
						const decision = await pluginHooks.beforeToolCall(toolSession, event.toolName, event.input);
						if (decision.block) {
							return {
								block: true,
								reason: decision.reason || `Tool ${event.toolName} was blocked by a plugin hook.`,
							};
						}
						if (decision.updatedArgs && event.input && typeof event.input === "object") {
							// Full-replacement semantics matching runBeforeToolCall; mutated before policy/approval checks.
							const target = event.input as Record<string, unknown>;
							for (const key of Object.keys(target)) {
								if (!Object.hasOwn(decision.updatedArgs, key)) {
									delete target[key];
								}
							}
							Object.assign(target, decision.updatedArgs);
						}
					}
					if (pluginHooks?.onPermissionRequest) {
						const perm = await pluginHooks.onPermissionRequest(toolSession, event.toolName, event.input);
						if (perm.decision === "deny") {
							return {
								block: true,
								reason: perm.reason || `Tool ${event.toolName} was denied by a plugin permission hook.`,
							};
						}
					}
					const kind = classifyNativeToolKind(event.toolName, event.input);
					let policyAllowed = false;
					if (!bare) {
						const policy = await loadProjectPolicy(descriptor.cwd);
						if (policy) {
							const rec =
								event.input && typeof event.input === "object"
									? (event.input as Record<string, unknown>)
									: undefined;
							const command = typeof rec?.command === "string" ? rec.command : undefined;
							const paths = extractToolTargetPaths(event.toolName, event.input);
							const policyResult = evaluateProjectPolicy(policy, {
								toolName: event.toolName,
								kind,
								cwd: descriptor.cwd,
								...(command ? { command } : {}),
								...(paths.length > 0 ? { paths } : {}),
							});
							if (policyResult.decision === "deny") {
								return { block: true, reason: policyResult.reason };
							}
							if (policyResult.decision === "allow") {
								policyAllowed = true;
							}
						}
					}
					if (!bare && approvalMode !== "auto") {
						if (kind !== "read") {
							if (approvalMode === "read-only") {
								return {
									block: true,
									reason: `現在の権限モードは「読み取り専用」のため、ツール ${event.toolName} の実行は拒否されました。`,
								};
							}
							const allowedByAutoEdits = approvalMode === "auto-edits" && kind === "file_change";
							if (!policyAllowed && !allowedByAutoEdits && !sessionAllowedTools.has(event.toolName)) {
								const summary = summarizeNativeToolInput(event.toolName, event.input);
								const choices: ExternalApprovalChoice[] = [
									{ id: "accept", label: "1回許可", kind: "allow_once" },
									{ id: "acceptForSession", label: "セッション中許可", kind: "allow_always" },
									{ id: "decline", label: "拒否して続行", kind: "reject_once" },
								];
								const outcome = await requestExternalDecision(
									ctx.surfaces,
									descriptor.sessionId,
									{
										runtime: "native",
										requestKind: kind,
										title: summary.title,
										...(summary.reason ? { reason: summary.reason } : {}),
										...(summary.command ? { command: summary.command } : {}),
										cwd: descriptor.cwd,
										...(summary.paths ? { paths: summary.paths } : {}),
										choices,
									},
									approvalAbort.signal,
								);
								if (outcome.status === "choice" && outcome.choiceId === "acceptForSession") {
									sessionAllowedTools.add(event.toolName);
								} else if (outcome.status !== "choice" || outcome.choiceId !== "accept") {
									return {
										block: true,
										reason: `ツール ${event.toolName} の実行はユーザーにより拒否されました。`,
									};
								}
							}
						}
					}
					return undefined;
				});
				if (pluginHooks?.afterToolCall) {
					pi.on("tool_result", async (event) => {
						const afterResult = await pluginHooks.afterToolCall?.(
							pluginSession(descriptor),
							event.toolName,
							event.isError,
							event.input,
							event.content,
						);
						if (afterResult?.appendText && afterResult.appendText.length > 0) {
							return {
								content: [...event.content, { type: "text", text: afterResult.appendText }],
							};
						}
						return undefined;
					});
				}
				pi.on("before_agent_start", (event, hookCtx) => {
					event.systemPromptOptions.defaultPreamble = minimalMode
						? "You are a concise, capable coding assistant. Use the available tools directly to accomplish the user's task."
						: "You are an expert coding assistant. You help users by reading files, executing commands, editing code, and writing new files.";
					event.systemPromptOptions.includeDocumentation = false;
					const pluginGuidelines =
						pluginHooks?.systemPromptGuidelines?.(pluginSession(descriptor), hookCtx.model?.id) ?? [];
					event.systemPromptOptions.promptGuidelines.push(
						...(bare ? [] : modelGuidance(hookCtx.model?.id)),
						...pluginGuidelines,
					);
					event.systemPromptOptions.selectedTools.sort();
				});
			},
			...(!bare && !minimalMode ? (ctx.piExtensions?.(descriptor) ?? []) : []),
		],
		appendSystemPrompt: [
			descriptor.role ? `Agent role: ${descriptor.role}` : "",
			descriptor.systemPrompt ?? "",
		].filter(Boolean),
	});
	await loader.reload();

	const model = runtime.getModel(descriptor.model.provider, descriptor.model.id);
	if (!model) throw new HarnessError("Configured model is unavailable; select a model in the composer");

	const selectedTools = minimalMode
		? minimalTools
		: descriptor.tools?.includes("bash")
			? [...new Set([...descriptor.tools, "shell_process"])]
			: descriptor.tools;
	const reserved =
		minimalMode || !selectedTools
			? []
			: ["team", ...(!descriptor.parentSessionId ? ["goal"] : [])].filter((name) => !selectedTools.includes(name));
	const rawPluginTools = ctx.customTools?.(descriptor) ?? [];
	const customTools = minimalToolSet ? rawPluginTools.filter((tool) => minimalToolSet.has(tool.name)) : rawPluginTools;
	const excludeTools = ctx.pluginOwnedTools?.filter((name) => !customTools.some((tool) => tool.name === name));

	const { session } = await createAgentSession({
		cwd: descriptor.cwd,
		agentDir: ctx.agentDir,
		modelRuntime: runtime,
		model,
		sessionManager: manager,
		settingsManager,
		resourceLoader: loader,
		customTools,
		excludeTools,
		noTools: minimalMode && minimalTools!.length === 0 ? "all" : undefined,
		tools:
			minimalMode && minimalTools!.length === 0
				? undefined
				: selectedTools
					? [...selectedTools, ...reserved]
					: undefined,
	});
	if (descriptor.thinkingLevel) session.setThinkingLevel(descriptor.thinkingLevel);
	await session.bindExtensions({});

	const prepareRequest = session.agent.prepareRequest;
	session.agent.prepareRequest = async (request, signal) => {
		const prepared = (await prepareRequest?.(request, signal)) ?? undefined;
		await ctx.flushMutations();
		if (signal?.aborted) return prepared;
		const context = prepared?.context ?? request.context;
		const sections = ctx.getRuntimeSections(descriptor);
		const messages = appendRuntimeContext(manager, context.messages, sections);
		return messages === context.messages ? prepared : { ...prepared, context: { ...context, messages } };
	};
	if (reserved.length) session.setActiveToolsByName(selectedTools!);
	if (ctx.consumeResetStandardTools(descriptor.sessionId) && !minimalMode && !selectedTools) {
		const defaultBuiltins = settingsManager.getDefaultTools() ?? ["read", "bash", "edit", "write"];
		const standardTools = [
			...new Set([
				...defaultBuiltins.filter((name) => !excludeTools?.includes(name)),
				...customTools.map((tool) => tool.name),
			]),
		].sort();
		session.setActiveToolsByName(standardTools);
	}

	const managedSession = session as unknown as {
		queueManagedInput(text: string, mode: "steer" | "followUp", inputId: string): Promise<unknown>;
		hasQueuedInput(inputId: string): boolean;
		mutateQueuedInput(inputId: string, action: PendingInputAction): boolean;
		resumeContext(): Promise<void>;
	};
	const prepareImages = async (text: string) => {
		const { attachments } = parseAttachmentPrompt(text);
		if (!attachments.length) return [];
		if (!ctx.readAttachments) throw new Error("添付ファイルを読み込めません。");
		const images = await ctx.readAttachments(descriptor.workspaceId, attachments);
		if (images.length && !session.model?.input.includes("image"))
			throw new Error("このモデルは画像入力に対応していません。画像対応モデルを選択してください。");
		return images;
	};
	const retryEnabled = settingsManager.getRetryEnabled();
	const configureExecution = () => {
		if (bare) return;
		const activeGoal = ctx.runtimeGoal(descriptor)?.status === "active";
		const activeSwarm = ctx.runtimeSwarm(descriptor)?.status === "active";
		const isManager = ctx.isWorkspaceManager(descriptor.sessionId);
		const isSpecialist = ctx.isWorkspaceSpecialist(descriptor.sessionId);
		settingsManager.applyOverrides({
			retry: { enabled: activeGoal || activeSwarm ? false : retryEnabled },
		});
		if (minimalMode && !activeSwarm) {
			return;
		}
		if (activeSwarm || isManager) {
			let delegated = ctx.getDelegatedTools(descriptor.sessionId);
			if (!delegated) {
				delegated = session.getAllTools().map((tool) => tool.name);
				ctx.setDelegatedTools(descriptor.sessionId, delegated);
			}
			session.setActiveToolsByName(
				[
					...delegated.filter((name) =>
						["read", "grep", "glob", "web_search", "edit", "bash", "shell_process"].includes(name),
					),
					"team",
					...(activeGoal ? ["goal"] : []),
				].sort(),
			);
		} else {
			const delegated = ctx.getDelegatedTools(descriptor.sessionId);
			if (delegated) {
				session.setActiveToolsByName([...delegated].sort());
				ctx.setDelegatedTools(descriptor.sessionId, undefined);
			}
			if (activeGoal && !session.getActiveToolNames().includes("goal"))
				session.setActiveToolsByName([...session.getActiveToolNames(), "goal"].sort());
		}
		if (isSpecialist && !session.getActiveToolNames().includes("team"))
			session.setActiveToolsByName([...session.getActiveToolNames(), "team"].sort());
	};

	return {
		subscribe: (listener) =>
			session.subscribe((event) => {
				listener(event);
				if (
					(ctx.runtimeGoal(descriptor)?.status === "active" ||
						ctx.runtimeSwarm(descriptor)?.status === "active") &&
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					["error", "aborted", "length"].includes(event.message.stopReason)
				) {
					void session.abort().catch(() => undefined);
				}
			}),
		prompt: async (text) => {
			configureExecution();
			const images = await prepareImages(text);
			return session.prompt(text, { expandPromptTemplates: false, images });
		},
		deliverInput: async (text, mode, inputId) => {
			const images = await prepareImages(text);
			const key = JSON.stringify(parseAttachmentPrompt(text).attachments);
			if (images.length) managedImages.set(key, images);
			try {
				await managedSession.queueManagedInput(text, mode, inputId);
			} finally {
				managedImages.delete(key);
			}
		},
		injectContext: async (injection, activeOnly) => {
			if (activeOnly && !session.isStreaming) return false;
			const injected = session.sendCustomMessage(
				{
					customType: CONTEXT_INJECTION_CUSTOM_TYPE,
					content: injection.content,
					display: true,
					details: structuredClone(injection),
				},
				{ triggerTurn: false },
			);
			const resumed = activeOnly ? managedSession.resumeContext() : undefined;
			await injected;
			await resumed;
			return true;
		},
		resumeContext: async () => {
			configureExecution();
			const goal = ctx.runtimeGoal(descriptor);
			if (goal?.status === "active")
				await session.sendCustomMessage(
					{
						customType: "harness-goal-continuation",
						content:
							"Continue the active goal from existing context. Handle queued user input and child results first.",
						display: false,
						details: { goalId: goal.id },
					},
					{ triggerTurn: false },
				);
			const swarm = ctx.runtimeSwarm(descriptor);
			if (swarm?.status === "active")
				await session.sendCustomMessage(
					{
						customType: "harness-swarm-continuation",
						content:
							"Continue managing the unfinished objective. Handle queued user input and member results first. Update planning records and integrate accepted changes directly when appropriate. Reuse existing members for substantial corrections and next assignments with team send. Explicitly complete or block with the team tool.",
						display: false,
						details: { swarmId: swarm.id },
					},
					{ triggerTurn: false },
				);
			await managedSession.resumeContext();
		},
		hasQueuedInput: (inputId) => managedSession.hasQueuedInput(inputId),
		mutateQueuedInput: (inputId, action) => managedSession.mutateQueuedInput(inputId, action),
		abort: () => {
			cancelPendingApprovals();
			return session.abort();
		},
		waitForIdle: async () => {
			await session.waitForIdle();
			if (ctx.runtimeSwarm(descriptor)?.status !== "active" && ctx.getDelegatedTools(descriptor.sessionId)) {
				configureExecution();
			}
		},
		clearQueue: () => session.clearQueue(),
		getActiveToolNames: () => session.getActiveToolNames(),
		setActiveTools: (tools) => {
			const current = session.getActiveToolNames();
			const nextSet = new Set(tools);
			if (current.length === nextSet.size && current.every((name) => nextSet.has(name))) {
				return;
			}
			session.setActiveToolsByName([...nextSet]);
		},
		getActiveToolSchemas: () => {
			const active = new Set(session.getActiveToolNames());
			return session
				.getAllTools()
				.filter((tool) => active.has(tool.name))
				.map((tool) => ({
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters,
				}));
		},
		getCompactionLimits: () => {
			const compaction = settingsManager.getSettings().compaction;
			return {
				reserveTokens: compaction?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens,
				maxContextTokens: compaction?.maxContextTokens,
			};
		},
		getContextUsage: () => session.getContextUsage(),
		compact: async (customInstructions?: string) => {
			const result = await session.compact(customInstructions);
			const tokensAfter =
				result.estimatedTokensAfter ??
				estimateProjectedContextTokens(manager.buildSessionProjection(), manager.getBranch()).tokens;
			return {
				tokensBefore: result.tokensBefore,
				tokensAfter,
				freedTokens: Math.max(0, result.tokensBefore - tokensAfter),
				summary: result.summary,
			};
		},
		getThinkingLevel: () => session.thinkingLevel,
		setThinkingLevel: (level) => session.setThinkingLevel(level),
		setModel: async (selection) => {
			const selected = runtime.getModel(selection.provider, selection.id);
			if (!selected) throw new HarnessError("Model not found");
			await session.setModel(selected);
		},
		setApprovalMode: (mode) => {
			approvalMode = mode;
			if (mode === "ask" || mode === "read-only") sessionAllowedTools.clear();
		},
		dispose: () => {
			cancelPendingApprovals();
			return session.dispose();
		},
	};
}

export function createNativePiRuntimePlugin(getModelRuntime: () => ModelRuntime | undefined): ExecutionRuntimePlugin {
	return {
		id: "native-pi-runtime",
		priority: 0,
		supportsHarnessMode: true,
		matchesProvider(provider) {
			const runtime = getModelRuntime();
			if (!runtime) return false;
			return runtime.getProviders().some((entry) => entry.id === provider);
		},
		assertSelectable(selection) {
			const runtime = getModelRuntime();
			if (runtime && !runtime.getModel(selection.provider, selection.id)) {
				throw new HarnessError("Model not found; select a model in the composer");
			}
		},
		async assertReady(selection) {
			const runtime = getModelRuntime();
			if (!runtime?.getModel(selection.provider, selection.id)) {
				throw new HarnessError("Configured model is unavailable; select a model in the composer");
			}
			if (!runtime.hasConfiguredAuth(selection.provider) && !(await runtime.checkAuth(selection.provider))) {
				throw new HarnessError(`No authentication configured for ${selection.provider}`);
			}
		},
		getContextWindow(selection) {
			return getModelRuntime()?.getModel(selection.provider, selection.id)?.contextWindow;
		},
		getSupportedThinkingLevels(selection) {
			const model = getModelRuntime()?.getModel(selection.provider, selection.id);
			return model ? getSupportedThinkingLevels(model) : undefined;
		},
		clampThinkingLevel(selection, level) {
			const model = getModelRuntime()?.getModel(selection.provider, selection.id);
			return model ? clampThinkingLevel(model, level) : level;
		},
		createAdapter(ctx) {
			return createNativePiAdapter(ctx);
		},
	};
}

export function nativePiRuntimePlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: NATIVE_PI_RUNTIME_META,
		activate(ctx) {
			ctx.onServiceAvailable(CORE_SERVICES.surfaces, (surfaces) => registerExternalApprovalSurfaceHandler(surfaces));
			ctx.onServiceAvailable(CORE_SERVICES.executionRuntimes, (runtimes) =>
				runtimes.register(createNativePiRuntimePlugin(() => ctx.getService(CORE_SERVICES.modelRuntime))),
			);
			ctx.registerConfigHandler({
				validate(next) {
					if (!Check(minimalModeSettingsSchema, next)) {
						throw new PluginConfigValidationError("Minimal モードの設定形式が正しくありません。");
					}
					if (next.tools.some((tool) => !MINIMAL_TOOL_IDS.has(tool))) {
						throw new PluginConfigValidationError("Minimal モードに指定できないツールが含まれています。");
					}
					return { tools: normalizeMinimalTools(next.tools) };
				},
				transformGet(stored) {
					const tools = Array.isArray(stored?.tools)
						? normalizeMinimalTools(stored.tools.filter((item): item is string => typeof item === "string"))
						: normalizeMinimalTools(undefined);
					return { tools } satisfies MinimalModeSettings;
				},
				onChange() {
					ctx.getService(CORE_SERVICES.registry)?.resetIdleMinimalAdapters();
				},
			});
		},
	});
}
