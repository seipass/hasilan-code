import {
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type ImageContent,
	isContextOverflow,
	isRetryableAssistantError,
} from "@hasilan-code/pi-ai";
import {
	createAgentSession,
	createBashToolDefinition,
	createLocalBashOperations,
	DEFAULT_COMPACTION_SETTINGS,
	DefaultResourceLoader,
	estimateProjectedContextTokens,
	type ModelRuntime,
	type ToolDefinition,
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
import { evaluateProjectPolicy, extractToolTargetPaths, loadProjectPolicy } from "../project-policy.ts";
import { appendRuntimeContext } from "../runtime-context.ts";
import { type ExecutionAdapter, HarnessError } from "../session-registry.ts";
import {
	applyBeforeAgentStartPromptPolicy,
	resolveAppendSystemPrompt,
	resolveResourceLoaderPromptFlags,
	resolveSystemPromptPolicy,
} from "../system-prompt-policy.ts";
import { limitToolContext } from "../tool-context.ts";
import { PluginConfigValidationError } from "./config-store.ts";
import { CORE_SERVICES, type CommandSandboxService, type SudoAskpassService } from "./core-services.ts";
import type { ExecutionRuntimeContext, ExecutionRuntimePlugin } from "./execution-runtime.ts";
import type { HarnessModeSetupContext } from "./harness-mode.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";
import { pluginSession } from "./session.ts";

export const NATIVE_PI_RUNTIME_META = {
	label: "標準 Pi 実行ランタイム",
	description: "ネイティブモデル実行および Minimal モードの許可ツールを管理します。",
	category: "core",
} as const;

const READ_ONLY_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"glob",
	"web_search",
	"webfetch",
	"ast_grep",
	"memory_recall",
	"todo_write",
]);
const FILE_MUTATION_TOOLS = new Set(["edit", "write", "hashline_edit", "ast_edit"]);
const COMMAND_TOOLS = new Set(["bash", "shell_process", "python_exec"]);
const LSP_MUTATING_ACTIONS = new Set(["rename", "rename_file", "format"]);
const MANAGER_ALLOWED_TOOLS = new Set([
	"read",
	"grep",
	"glob",
	"find",
	"ls",
	"lsp",
	"ast_grep",
	"webfetch",
	"web_search",
	"codemode",
	"tool_search",
	"edit",
	"bash",
	"shell_process",
]);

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
		const title =
			toolName === "shell_process"
				? "バックグラウンドプロセスの操作承認"
				: toolName === "python_exec"
					? "Python コード実行の承認"
					: "コマンド実行の承認";
		return {
			title,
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
	options?: {
		bare?: boolean;
		getCommandSandbox?: () => CommandSandboxService | undefined;
		getSudoAskpass?: () => SudoAskpassService | undefined;
	},
): Promise<ExecutionAdapter> {
	const { descriptor, manager, modelRuntime: runtime } = ctx;
	if (!runtime) throw new Error("Model runtime is not configured");
	if (!descriptor.model) throw new HarnessError("No model selected; choose a model in the composer");

	const bare = options?.bare === true;
	const settingsManager = createHarnessSettings(descriptor.cwd, ctx.agentDir);
	const managedImages = new Map<string, ImageContent[]>();
	const minimalMode = !bare && descriptor.harnessMode === "minimal";
	const customMode =
		!bare && descriptor.harnessMode && descriptor.harnessMode !== "standard" && descriptor.harnessMode !== "minimal"
			? ctx.getHarnessMode?.(descriptor.harnessMode)
			: undefined;
	if (
		!bare &&
		descriptor.harnessMode &&
		descriptor.harnessMode !== "standard" &&
		descriptor.harnessMode !== "minimal" &&
		!customMode
	) {
		throw new HarnessError(`ハーネスモード "${descriptor.harnessMode}" は利用できません。`, 400);
	}
	const modeRuntime = customMode?.runtime;
	if (modeRuntime?.disableAutoCompaction) {
		settingsManager.applyOverrides({ compaction: { enabled: false } });
	}
	const minimalTools = minimalMode ? normalizeMinimalTools(descriptor.tools ?? ctx.getMinimalTools?.()) : undefined;
	const minimalToolSet = minimalTools ? new Set(minimalTools) : undefined;
	const model = runtime.getModel(descriptor.model.provider, descriptor.model.id);
	if (!model) throw new HarnessError("Configured model is unavailable; select a model in the composer");
	const setupCtx: HarnessModeSetupContext = {
		agentDir: ctx.agentDir,
		descriptor,
		manager,
		model,
		runtimeGoal: () => ctx.runtimeGoal(descriptor),
		runtimeSwarm: () => ctx.runtimeSwarm(descriptor),
		getCommandSandbox: options?.getCommandSandbox,
	};
	const promptPolicy = resolveSystemPromptPolicy(minimalMode, modeRuntime);
	const resourceFlags = resolveResourceLoaderPromptFlags(promptPolicy);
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
		...resourceFlags,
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
					if (!bare && event.toolName === "bash" && event.input && typeof event.input === "object") {
						// Wrap bash commands AFTER policy and approval checks so rules and prompts see the original command.
						const sandbox = options?.getCommandSandbox?.();
						const sandboxMode = sandbox?.getMode() ?? "off";
						if (sandbox && sandboxMode !== "off") {
							const target = event.input as Record<string, unknown>;
							const originalCommand = typeof target.command === "string" ? target.command : undefined;
							if (originalCommand !== undefined) {
								try {
									target.command = await sandbox.wrapCommand(originalCommand, {
										cwd: descriptor.cwd,
										mode: sandboxMode,
									});
								} catch (error) {
									return {
										block: true,
										reason: error instanceof Error ? error.message : String(error),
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
				pi.on("before_agent_start", (event, hookCtx) =>
					applyBeforeAgentStartPromptPolicy(event, hookCtx.model?.id, promptPolicy, setupCtx, {
						bare,
						collectPluginGuidelines: () =>
							pluginHooks?.systemPromptGuidelines?.(pluginSession(descriptor), hookCtx.model?.id) ?? [],
					}),
				);
			},
			...(!bare && !minimalMode && !modeRuntime?.suppressStandardExtensions
				? (ctx.piExtensions?.(descriptor) ?? [])
				: []),
			...(modeRuntime?.piExtensions?.(setupCtx) ?? []),
		],
		appendSystemPrompt: resolveAppendSystemPrompt(descriptor, promptPolicy, setupCtx),
	});
	await loader.reload();

	const modeAllowedTools = modeRuntime?.allowedTools;
	const modeAllowedSet = modeAllowedTools !== undefined ? new Set(modeAllowedTools) : undefined;
	const selectedTools =
		modeAllowedTools !== undefined
			? [...modeAllowedTools]
			: minimalMode
				? minimalTools
				: descriptor.tools?.includes("bash")
					? [...new Set([...descriptor.tools, "shell_process"])]
					: descriptor.tools;
	const reserved =
		minimalMode || modeAllowedTools !== undefined || modeRuntime?.lockActiveTools || !selectedTools
			? []
			: ["team", ...(!descriptor.parentSessionId ? ["goal"] : [])].filter((name) => !selectedTools.includes(name));
	const rawPluginTools = ctx.customTools?.(descriptor) ?? [];
	const modeCustomTools = modeRuntime?.customTools?.(setupCtx) ?? [];
	const modeCustomToolNames = new Set(modeCustomTools.map((tool) => tool.name));
	const baseCustomTools = modeAllowedSet
		? rawPluginTools.filter((tool) => modeAllowedSet.has(tool.name) && !modeCustomToolNames.has(tool.name))
		: minimalToolSet
			? rawPluginTools.filter((tool) => minimalToolSet.has(tool.name) && !modeCustomToolNames.has(tool.name))
			: rawPluginTools.filter((tool) => !modeCustomToolNames.has(tool.name));
	const customTools = [...baseCustomTools, ...modeCustomTools];
	// Standard mode only (never Minimal/Freehand/bare): inject dynamic sudo-askpass env hook into bash.
	const isStandardMode = !bare && !minimalMode && !customMode;
	const bashSelected = !selectedTools || selectedTools.includes("bash");
	if (isStandardMode && bashSelected && options?.getSudoAskpass && !customTools.some((tool) => tool.name === "bash")) {
		const shellPath = settingsManager.getShellPath();
		const commandPrefix = settingsManager.getShellCommandPrefix();
		let preparedSudoEnv: Record<string, string> | undefined;
		const baseBash = createBashToolDefinition(descriptor.cwd, {
			operations: createLocalBashOperations({ shellPath }),
			commandPrefix,
			shellPath,
			spawnHook: (spawnCtx) => {
				if (!preparedSudoEnv) return spawnCtx;
				return {
					...spawnCtx,
					env: { ...spawnCtx.env, ...preparedSudoEnv },
				};
			},
		});
		const wrappedExecute: typeof baseBash.execute = async (toolCallId, params, signal, onUpdate, extCtx) => {
			const sudoService = options.getSudoAskpass?.();
			preparedSudoEnv = sudoService
				? await sudoService
						.prepareSessionEnv(descriptor.sessionId, extCtx?.cwd || descriptor.cwd, process.env)
						.catch(() => undefined)
				: undefined;
			try {
				return await baseBash.execute(toolCallId, params, signal, onUpdate, extCtx);
			} finally {
				preparedSudoEnv = undefined;
			}
		};
		const standardBashTool: ToolDefinition = {
			...baseBash,
			execute: wrappedExecute,
		} as unknown as ToolDefinition;
		customTools.push(standardBashTool);
	}
	const excludeTools = ctx.pluginOwnedTools?.filter((name) => !customTools.some((tool) => tool.name === name));
	const noToolsAll =
		(minimalMode && minimalTools!.length === 0) || (modeAllowedTools !== undefined && modeAllowedTools.length === 0);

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
		noTools: noToolsAll ? "all" : undefined,
		tools: noToolsAll ? undefined : selectedTools ? [...selectedTools, ...reserved] : undefined,
	});
	if (descriptor.thinkingLevel) session.setThinkingLevel(descriptor.thinkingLevel);
	await session.bindExtensions({});
	const modeHandle = modeRuntime?.createSessionHook
		? await modeRuntime.createSessionHook({
				...setupCtx,
				session,
				getContextUsage: () => session.getContextUsage(),
			})
		: undefined;

	let pendingContinuation: string | undefined;
	const setActiveToolsIfChanged = (next: readonly string[]) => {
		const current = [...session.getActiveToolNames()].sort();
		const sortedNext = [...new Set(next)].sort();
		if (current.length === sortedNext.length && current.every((name, index) => name === sortedNext[index])) {
			return;
		}
		session.setActiveToolsByName(sortedNext);
	};

	const prepareRequest = session.agent.prepareRequest;
	session.agent.prepareRequest = async (request, signal) => {
		const prepared = (await prepareRequest?.(request, signal)) ?? undefined;
		await ctx.flushMutations();
		if (signal?.aborted) return prepared;
		const context = prepared?.context ?? request.context;
		const continuation = pendingContinuation;
		pendingContinuation = undefined;
		let messages = context.messages;
		if (!modeRuntime?.suppressDefaultRuntimeContext) {
			const baseSections = ctx.getRuntimeSections(descriptor);
			const sections = continuation ? [...baseSections, continuation] : baseSections;
			messages = appendRuntimeContext(manager, messages, sections);
		}
		if (modeHandle?.prepareRequest) {
			messages = await modeHandle.prepareRequest(messages, signal);
		}
		if (modeRuntime?.suppressDefaultRuntimeContext && continuation) {
			messages = appendRuntimeContext(manager, messages, [continuation]);
		}
		return messages === context.messages ? prepared : { ...prepared, context: { ...context, messages } };
	};
	if (reserved.length) setActiveToolsIfChanged(selectedTools!);
	if (ctx.consumeResetStandardTools(descriptor.sessionId) && !minimalMode && !customMode && !selectedTools) {
		const defaultBuiltins = settingsManager.getDefaultTools() ?? ["read", "bash", "edit", "write"];
		const standardTools = [
			...new Set([
				...defaultBuiltins.filter((name) => !excludeTools?.includes(name)),
				...customTools.map((tool) => tool.name),
			]),
		].sort();
		setActiveToolsIfChanged(standardTools);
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
			retry: { enabled: retryEnabled },
		});
		if (modeRuntime?.lockActiveTools) {
			return;
		}
		if (minimalMode && !activeSwarm) {
			return;
		}
		if (activeSwarm || isManager) {
			let delegated = ctx.getDelegatedTools(descriptor.sessionId);
			if (!delegated) {
				delegated = session.getAllTools().map((tool) => tool.name);
				ctx.setDelegatedTools(descriptor.sessionId, delegated);
			}
			setActiveToolsIfChanged([
				...delegated.filter((name) => MANAGER_ALLOWED_TOOLS.has(name)),
				"team",
				...(activeGoal ? ["goal"] : []),
			]);
		} else {
			const delegated = ctx.getDelegatedTools(descriptor.sessionId);
			if (delegated) {
				setActiveToolsIfChanged(delegated);
				ctx.setDelegatedTools(descriptor.sessionId, undefined);
			}
			if (activeGoal && !session.getActiveToolNames().includes("goal"))
				setActiveToolsIfChanged([...session.getActiveToolNames(), "goal"]);
		}
		if (isSpecialist && !session.getActiveToolNames().includes("team"))
			setActiveToolsIfChanged([...session.getActiveToolNames(), "team"]);
	};

	return {
		subscribe: (listener) =>
			session.subscribe((event) => {
				listener(event);
				if (
					(ctx.runtimeGoal(descriptor)?.status === "active" ||
						ctx.runtimeSwarm(descriptor)?.status === "active") &&
					event.type === "message_end" &&
					event.message.role === "assistant"
				) {
					const { stopReason } = event.message;
					if (stopReason === "aborted" || stopReason === "length") {
						void session.abort().catch(() => undefined);
					} else if (stopReason === "error") {
						const retrySettings = settingsManager.getRetrySettings();
						const willRetry =
							retrySettings.enabled &&
							session.retryAttempt < retrySettings.maxRetries &&
							!isContextOverflow(event.message, session.model?.contextWindow ?? 0) &&
							isRetryableAssistantError(event.message);
						if (!willRetry) {
							void session.abort().catch(() => undefined);
						}
					}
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
			const parts: string[] = [];
			const goal = ctx.runtimeGoal(descriptor);
			if (goal?.status === "active") {
				parts.push(
					"Continue the active goal from existing context. Handle queued user input and child results first.",
				);
			}
			const swarm = ctx.runtimeSwarm(descriptor);
			if (swarm?.status === "active") {
				parts.push(
					"Continue managing the unfinished objective. Handle queued user input and member results first. Update planning records and integrate accepted changes directly when appropriate. Reuse existing members for substantial corrections and next assignments with team send. Explicitly complete or block with the team tool.",
				);
			}
			if (parts.length > 0) {
				const messages = session.agent.state.messages;
				const lastRole = messages.at(-1)?.role;
				const hasNonSystem = messages.some((message) => message.role !== "system");
				const needsWakeMessage = (!hasNonSystem || lastRole === "assistant") && !session.agent.hasQueuedMessages();
				if (needsWakeMessage) {
					// agent-session.ts `_shouldResumeContext()` refuses to continue from an empty/system-only
					// transcript or an assistant tail without a queued message; fall back only in those cases
					// until an ephemeral wake API exists.
					await session.sendCustomMessage(
						{
							customType:
								swarm?.status === "active" ? "harness-swarm-continuation" : "harness-goal-continuation",
							content: parts.join("\n\n"),
							display: false,
							details: swarm?.status === "active" ? { swarmId: swarm.id } : { goalId: goal!.id },
						},
						{ triggerTurn: false },
					);
				} else {
					pendingContinuation = parts.join("\n\n");
				}
			}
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
		setActiveTools: (tools) => setActiveToolsIfChanged(tools),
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
			if (modeHandle?.onDispose) {
				try {
					const result = modeHandle.onDispose();
					if (result && typeof (result as Promise<void>).then === "function") {
						void (result as Promise<void>).catch((error: unknown) => {
							console.error(`Harness mode "${customMode?.id}" dispose failed:`, error);
						});
					}
				} catch (error) {
					console.error(`Harness mode "${customMode?.id}" dispose failed:`, error);
				}
			}
			return session.dispose();
		},
	};
}

export function createNativePiRuntimePlugin(
	getModelRuntime: () => ModelRuntime | undefined,
	getCommandSandbox?: () => CommandSandboxService | undefined,
	getSudoAskpass?: () => SudoAskpassService | undefined,
): ExecutionRuntimePlugin {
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
			return createNativePiAdapter(ctx, { getCommandSandbox, getSudoAskpass });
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
				runtimes.register(
					createNativePiRuntimePlugin(
						() => ctx.getService(CORE_SERVICES.modelRuntime),
						() => ctx.getService(CORE_SERVICES.commandSandbox),
						() => ctx.getService(CORE_SERVICES.sudoAskpass),
					),
				),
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
