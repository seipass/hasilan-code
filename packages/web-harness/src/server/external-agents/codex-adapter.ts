import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type { ImageContent } from "@hasilan-code/pi-ai";
import { estimateProjectedContextTokens, type SessionManager } from "@hasilan-code/pi-coding-agent";
import { isVisionImage, type PromptAttachment, parseAttachmentPrompt } from "../../shared/attachments.ts";
import type { CompactionSummaryResponse } from "../../shared/context-window.ts";
import {
	CODEX_APP_SERVER_PROVIDER,
	CODEX_BUILTIN_COMMANDS,
	type CodexAppServerConfig,
	type ExternalApprovalMode,
	type ExternalModelConfig,
	type ExternalSlashCommand,
	type ExternalSubagentSummary,
	isPlaceholderExternalModelId,
} from "../../shared/external-agents.ts";
import type { ExternalApprovalChoice, ExternalApprovalQuestion } from "../../shared/surfaces.ts";
import { upsertExternalPlan } from "../plugins/action-plan.ts";
import type { SudoAskpassService } from "../plugins/core-services.ts";
import { evaluateProjectPolicy, extractToolTargetPaths, loadProjectPolicy } from "../project-policy.ts";
import type { ExecutionAdapter, ModelSelection } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import { requestExternalDecision } from "./approval-surface.ts";
import { BaseExternalAdapter, extractMentionCandidates, isInsideRoot, type QueuedFollowUp } from "./base-adapter.ts";
import {
	buildCodexAppServerArgs,
	type CodexMcpElicitationDecision,
	describeCodexMcpElicitation,
	extractCodexMcpToolSurfaceSummary,
	toCodexMcpElicitationResponse,
} from "./codex-compat.ts";
import {
	buildCodexProcessEnv,
	listCodexModelsFromTransport,
	listCodexSkillsFromTransport,
	mapThinkingLevelToCodexEffort,
	readCodexAccountEmailFromTransport,
	readCodexRateLimitsFromTransport,
} from "./codex-discovery.ts";
import { revertCodexThreadAfterTurn } from "./codex-revert.ts";
import {
	type CodexRateLimitSnapshotInput,
	type NormalizedCodexUsageLimits,
	normalizeCodexUsageLimits,
} from "./codex-usage-limits.ts";
import { type JsonRpcNotificationHandler, JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";
import {
	asRecord,
	buildElicitationResponseContent,
	buildExternalContextHandoff,
	ExternalTurnSession,
	parseElicitationSchema,
} from "./message-builder.ts";

interface PendingCompaction {
	tokensBefore: number;
	turnId?: string;
	lastError?: string;
	sawCompactionDone: boolean;
	settleTimer?: ReturnType<typeof setTimeout>;
	timeoutTimer: ReturnType<typeof setTimeout>;
	resolve: (value: CompactionSummaryResponse) => void;
	reject: (reason: Error) => void;
}

export interface CodexAdapterOptions {
	sessionId: string;
	cwd: string;
	config: CodexAppServerConfig;
	modelId: string;
	contextWindow?: number;
	thinkingLevel?: ThinkingLevel;
	serviceTier?: string | null;
	approvalMode: ExternalApprovalMode;
	externalThreadId?: string;
	role?: string;
	systemPrompt?: string;
	manager: SessionManager;
	surfaces: SurfaceManager;
	readAttachments?: (attachments: PromptAttachment[]) => Promise<ImageContent[]>;
	getRuntimeSections?: () => readonly string[];
	getModelWindow?: (modelId: string) => number | undefined;
	onThreadId?: (threadId: string) => void;
	onModelResolved?: (modelId: string) => void;
	onModelsDiscovered?: (models: ExternalModelConfig[]) => void;
	onSkillsDiscovered?: (skills: readonly ExternalSlashCommand[]) => void;
	onAccountEmailDiscovered?: (email: string) => void;
	onModelRerouted?: (modelId: string) => void;
	onUsageLimitsUpdated?: (limits: NormalizedCodexUsageLimits) => void;
	onSubagentsUpdated?: (subagents: readonly ExternalSubagentSummary[]) => void;
	getSudoAskpass?: () => SudoAskpassService | undefined;
}

const MAX_MENTION_ITEMS = 10;
const MAX_TOOL_OUTPUT_BUFFER_CHARS = 256 * 1024;
const MAX_MCP_PROGRESS_LINES = 200;

function appendBoundedOutput(existing: string, delta: string): string {
	const combined = existing + delta;
	if (combined.length <= MAX_TOOL_OUTPUT_BUFFER_CHARS) return combined;
	return combined.slice(combined.length - MAX_TOOL_OUTPUT_BUFFER_CHARS);
}

async function resolveExistingConfinedPath(rootRealPath: string, rawPath: string): Promise<string | undefined> {
	if (!rawPath) return undefined;
	try {
		const resolved = resolve(rootRealPath, rawPath);
		const real = await realpath(resolved);
		if (!isInsideRoot(rootRealPath, real)) return undefined;
		const info = await stat(real);
		if (!info.isFile() && !info.isDirectory()) return undefined;
		return real;
	} catch {
		return undefined;
	}
}

type CodexReviewTarget =
	| { type: "uncommittedChanges" }
	| { type: "baseBranch"; branch: string }
	| { type: "commit"; sha: string; title: string | null }
	| { type: "custom"; instructions: string };

function parseCodexReviewCommand(text: string): CodexReviewTarget | undefined {
	const match = text.trim().match(/^\/review(?:\s+([\s\S]*))?$/i);
	if (!match) return undefined;
	const arg = (match[1] ?? "").trim();
	if (!arg) return { type: "uncommittedChanges" };
	const branchMatch = arg.match(/^(?:branch|--base|base)\s+(\S+)$/i);
	if (branchMatch?.[1]) return { type: "baseBranch", branch: branchMatch[1] };
	const commitMatch = arg.match(/^commit\s+([0-9a-f]{4,40})(?:\s+([\s\S]+))?$/i);
	if (commitMatch?.[1]) {
		return { type: "commit", sha: commitMatch[1], title: commitMatch[2]?.trim() || null };
	}
	return { type: "custom", instructions: arg };
}

function parseCodexPlanCommand(text: string): { instructions: string } | undefined {
	const match = text.trim().match(/^\/plan(?:\s+([\s\S]*))?$/i);
	if (!match) return undefined;
	return { instructions: (match[1] ?? "").trim() };
}

function parseLeadingCodexSkill(
	text: string,
	skills: readonly ExternalSlashCommand[],
): { skill: ExternalSlashCommand; rest: string } | undefined {
	const match = text.trim().match(/^\/([^\s/]+)(?:\s+([\s\S]*))?$/);
	if (!match?.[1]) return undefined;
	const cmdName = match[1].toLowerCase();
	const skill = skills.find((entry) => entry.name.toLowerCase() === cmdName && Boolean(entry.path));
	if (!skill) return undefined;
	return { skill, rest: (match[2] ?? "").trim() };
}

function sandboxPolicyFor(sandbox: CodexAppServerConfig["sandbox"], cwd: string): Record<string, unknown> {
	if (sandbox === "read-only") return { type: "readOnly" };
	if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
	return { type: "workspaceWrite", writableRoots: [cwd] };
}

function extractDiffPreview(changes: unknown): { paths: string[]; diffPreview: string } {
	if (!Array.isArray(changes)) return { paths: [], diffPreview: "" };
	const paths: string[] = [];
	const diffs: string[] = [];
	for (const change of changes) {
		const rec = asRecord(change);
		if (!rec) continue;
		const path = typeof rec.path === "string" ? rec.path : "";
		const diff = typeof rec.diff === "string" ? rec.diff : "";
		if (path) paths.push(path);
		if (diff) {
			if (path && !/^--- .+\r?\n\+\+\+ /m.test(diff)) {
				diffs.push(`--- a/${path}\n+++ b/${path}\n${diff}`);
			} else {
				diffs.push(diff);
			}
		}
	}
	return { paths, diffPreview: diffs.join("\n").slice(0, 12_000) };
}

function formatCodexCommand(raw: unknown): string {
	if (typeof raw === "string") return raw;
	if (Array.isArray(raw)) {
		return raw.filter((item): item is string => typeof item === "string").join(" ");
	}
	return "";
}

export class CodexAppServerAdapter extends BaseExternalAdapter implements ExecutionAdapter {
	private readonly options: CodexAdapterOptions;
	private readonly disposeAbort = new AbortController();
	private readonly commandOutputBuffers = new Map<string, string>();
	private readonly fileChangeOutputBuffers = new Map<string, string>();
	private readonly mcpProgressBuffers = new Map<string, string[]>();
	private readonly subagentsById = new Map<string, ExternalSubagentSummary>();
	private transport?: JsonRpcStdioTransport;
	private initPromise?: Promise<void>;
	private cwdRealPath?: string;
	private threadId?: string;
	private modelId: string;
	private thinkingLevel?: ThinkingLevel;
	private serviceTier?: string | null;
	private discoveredSkills: ExternalSlashCommand[];
	private approvalMode: ExternalApprovalMode;
	private activeTurnId?: string;
	private lastCompletedTurnId?: string;
	private activeTurnIsPlan = false;
	private lastTurnProposedPlan = false;
	private sawAgentMessageInTurn = false;
	private lastTurnError?: string;
	private pendingCompaction?: PendingCompaction;
	private compactionStarting = false;
	private latestUsageLimits?: NormalizedCodexUsageLimits;
	private activeAutoCompaction = false;

	constructor(options: CodexAdapterOptions) {
		super({
			manager: options.manager,
			getRuntimeSections: options.getRuntimeSections,
			modelContextWindow: options.contextWindow ?? 200_000,
		});
		this.options = options;
		this.threadId = options.externalThreadId;
		this.modelId = options.modelId;
		this.thinkingLevel = options.thinkingLevel;
		this.serviceTier = options.serviceTier;
		this.discoveredSkills = options.config.skills ? [...options.config.skills] : [];
		this.approvalMode = options.approvalMode;
	}

	protected isTurnRunning(): boolean {
		return Boolean(this.activeTurn && this.activeTurnId && this.threadId && this.transport);
	}

	protected ensureConnected(): Promise<void> {
		return this.ensureReady();
	}

	protected runTurn(rawText: string, options?: { suppressUserEntry?: boolean }): Promise<void> {
		return this.startSingleTurn(rawText, options);
	}

	protected async trySteerActiveTurn(text: string): Promise<boolean> {
		if (!this.activeTurn || !this.activeTurnId || !this.threadId || !this.transport) return false;
		await this.transport.request("turn/steer", {
			threadId: this.threadId,
			expectedTurnId: this.activeTurnId,
			input: [{ type: "text", text }],
		});
		return true;
	}

	protected async trySteerQueuedEntry(entry: QueuedFollowUp): Promise<boolean> {
		if (!this.activeTurn || !this.activeTurnId || !this.threadId || !this.transport) return false;
		const { input, images } = await this.buildUserInput(entry.text);
		await this.transport.request("turn/steer", {
			threadId: this.threadId,
			expectedTurnId: this.activeTurnId,
			input,
		});
		if (!entry.suppressUserEntry) {
			this.activeTurn?.emitSteeredUserMessage(entry.text, images);
		}
		return true;
	}

	setApprovalMode(mode: ExternalApprovalMode): void {
		this.approvalMode = mode;
	}

	private async ensureReady(): Promise<void> {
		if (this.disposed) throw new Error("Codex adapter is disposed");
		if (this.transport && !this.transport.isClosed && this.threadId) return;
		if (this.initPromise) {
			await this.initPromise;
			return;
		}
		this.initPromise = this.bootAndConnect().finally(() => {
			this.initPromise = undefined;
		});
		await this.initPromise;
	}

	private async bootAndConnect(): Promise<void> {
		const config = this.options.config;
		this.cwdRealPath = await realpath(this.options.cwd).catch(() => resolve(this.options.cwd));
		if (this.disposed) throw new Error("Codex adapter is disposed");
		const baseEnv = buildCodexProcessEnv(config);
		const sudoService = this.options.getSudoAskpass?.();
		const sudoEnv = sudoService
			? await sudoService
					.prepareSessionEnv(this.options.sessionId, this.cwdRealPath, { ...process.env, ...baseEnv })
					.catch(() => undefined)
			: undefined;
		const mergedEnv = sudoEnv ? { ...baseEnv, ...sudoEnv } : baseEnv;
		const transport = new JsonRpcStdioTransport({
			command: config.command,
			args: buildCodexAppServerArgs(config.args, config.version),
			cwd: this.options.cwd,
			env: mergedEnv,
			omitJsonrpcHeader: true,
			defaultTimeoutMs: 30_000,
		});
		this.transport = transport;
		const onNote: JsonRpcNotificationHandler = (method, params) => this.handleNotification(method, params);
		transport.onNotification(onNote);
		transport.onRequest((method, params) => this.handleServerRequest(method, params));
		transport.onClose(({ code, signal, error }) => {
			if (this.transport !== transport) return;
			this.transport = undefined;
			const stderrTail = transport.getStderrTail();
			const suffix = stderrTail ? ` (${stderrTail.slice(0, 400)})` : "";
			if (this.pendingCompaction) {
				const errMsg = this.abortRequested
					? "コンテキスト圧縮が中断されました。"
					: (error?.message ??
						this.pendingCompaction.lastError ??
						(signal
							? `Codex App Server terminated (${signal})${suffix}`
							: code && code !== 0
								? `Codex App Server exited with code ${code}${suffix}`
								: `Codex App Server が予期せず終了しました。${suffix}`));
				this.failCompaction(errMsg, this.abortRequested);
			}
			if (this.activeTurn) {
				const errMsg = this.abortRequested
					? undefined
					: (error?.message ??
						this.lastTurnError ??
						(signal
							? `Codex App Server terminated (${signal})${suffix}`
							: code && code !== 0
								? `Codex App Server exited with code ${code}${suffix}`
								: `Codex App Server が応答完了前に予期せず終了しました。${suffix}`));
				this.finishTurn({ aborted: this.abortRequested, errorMessage: errMsg });
			}
		});

		try {
			await transport.request("initialize", {
				clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
				capabilities: { experimentalApi: true },
			});
			transport.notify("initialized", {});

			// Refresh Codex catalog if missing or if the session still holds the placeholder model id.
			if (config.models.length === 0 || isPlaceholderExternalModelId(this.modelId)) {
				try {
					const contextWindowById = new Map<string, number>();
					for (const existing of config.models) {
						if (existing.contextWindow) contextWindowById.set(existing.id, existing.contextWindow);
					}
					const discovered = await listCodexModelsFromTransport(transport, contextWindowById);
					if (discovered.length > 0) {
						this.options.onModelsDiscovered?.(discovered);
						if (isPlaceholderExternalModelId(this.modelId)) {
							const preferred = discovered.find((entry) => entry.isDefault) ?? discovered[0];
							if (preferred) {
								this.modelId = preferred.id;
								if (preferred.contextWindow) this.modelContextWindow = preferred.contextWindow;
								this.options.onModelResolved?.(preferred.id);
							}
						}
					}
				} catch {
					// Model discovery refresh is optional during runtime bootstrap.
				}
			}

			if (config.skills === undefined) {
				const skills = await listCodexSkillsFromTransport(transport, this.cwdRealPath, 2_000);
				if (skills.length > 0) {
					this.discoveredSkills = skills;
					this.options.onSkillsDiscovered?.(skills);
				}
			}
			if (!config.accountEmail) {
				void readCodexAccountEmailFromTransport(transport, 2_000)
					.then((accountEmail) => {
						if (accountEmail) this.options.onAccountEmailDiscovered?.(accountEmail);
					})
					.catch(() => undefined);
			}
			if (!this.latestUsageLimits) {
				void readCodexRateLimitsFromTransport(transport, 2_000)
					.then((limits) => {
						if (limits && !this.disposed) {
							this.latestUsageLimits = limits;
							this.options.onUsageLimitsUpdated?.(limits);
						}
					})
					.catch(() => undefined);
			}

			const approvalPolicy = this.approvalMode === "auto" ? "never" : "on-request";
			const effectiveSandbox = this.approvalMode === "read-only" ? "read-only" : config.sandbox;
			const modelOverride = isPlaceholderExternalModelId(this.modelId) ? null : this.modelId;

			if (this.threadId) {
				try {
					const resumed = asRecord(
						await transport.request("thread/resume", {
							threadId: this.threadId,
							cwd: this.options.cwd,
							model: modelOverride,
							...(this.serviceTier !== undefined ? { serviceTier: this.serviceTier } : {}),
							approvalPolicy,
							sandbox: effectiveSandbox,
						}),
					);
					const resumedId = asRecord(resumed?.thread)?.id;
					if (typeof resumedId === "string" && resumedId) {
						this.threadId = resumedId;
						this.pendingHandoff = undefined;
						this.options.onThreadId?.(resumedId);
						return;
					}
				} catch {
					// If stored thread is unavailable, fall back to a fresh thread with handoff below.
					this.threadId = undefined;
				}
			}

			this.pendingHandoff = buildExternalContextHandoff(this.options.manager, {
				role: this.options.role,
				systemPrompt: this.options.systemPrompt,
				runtimeSections: this.options.getRuntimeSections?.(),
			});

			const started = asRecord(
				await transport.request("thread/start", {
					cwd: this.options.cwd,
					model: modelOverride,
					...(this.serviceTier !== undefined ? { serviceTier: this.serviceTier } : {}),
					approvalPolicy,
					sandbox: effectiveSandbox,
				}),
			);
			const threadObj = asRecord(started?.thread);
			const newId = typeof threadObj?.id === "string" ? threadObj.id : "";
			if (!newId) throw new Error("Codex App Server did not return a thread id");
			if (this.disposed) throw new Error("Codex adapter is disposed");
			this.threadId = newId;
			this.options.onThreadId?.(newId);
		} catch (error) {
			if (this.transport === transport) {
				this.transport = undefined;
			}
			transport.dispose();
			throw error;
		}
	}

	private async buildUserInput(
		rawText: string,
		handoffPrefix?: string,
		options?: { planOverride?: string },
	): Promise<{ input: unknown[]; images: ImageContent[] }> {
		const { text, attachments } = parseAttachmentPrompt(rawText);
		const images =
			attachments.length && this.options.readAttachments ? await this.options.readAttachments(attachments) : [];
		const input: unknown[] = [];
		const extraRefs: string[] = [];

		let bodyText = options?.planOverride ?? text;
		if (!options?.planOverride) {
			const matchedSkill = parseLeadingCodexSkill(bodyText, this.discoveredSkills);
			if (matchedSkill?.skill.path) {
				input.push({
					type: "skill",
					name: matchedSkill.skill.name,
					path: matchedSkill.skill.path,
				});
				bodyText = matchedSkill.rest || `Use the ${matchedSkill.skill.name} skill.`;
			}
		}

		const root = this.cwdRealPath ?? (await realpath(this.options.cwd).catch(() => resolve(this.options.cwd)));

		for (const attachment of attachments) {
			const confinedPath = await resolveExistingConfinedPath(root, attachment.path);
			if (!confinedPath) continue;
			if (isVisionImage(attachment.mimeType) && existsSync(confinedPath)) {
				input.push({ type: "localImage", path: confinedPath });
			} else {
				extraRefs.push(confinedPath);
			}
		}

		const seenMentions = new Set<string>();
		let mentionCount = 0;
		for (const rawCandidate of extractMentionCandidates(bodyText)) {
			if (mentionCount >= MAX_MENTION_ITEMS) break;
			const stripped = rawCandidate.replace(/[.,;:!?)\]}>、。]+$/, "");
			const variants = stripped && stripped !== rawCandidate ? [rawCandidate, stripped] : [rawCandidate];
			for (const variant of variants) {
				const confined = await resolveExistingConfinedPath(root, variant);
				if (!confined || seenMentions.has(confined)) continue;
				seenMentions.add(confined);
				mentionCount += 1;
				input.push({ type: "mention", name: basename(confined), path: confined });
				break;
			}
		}

		const userBody =
			extraRefs.length > 0
				? `${bodyText}\n\nAttached files:\n${extraRefs.map((p) => `- ${p}`).join("\n")}`
				: bodyText;
		const promptText = handoffPrefix
			? `${handoffPrefix}\n\n<current_user_message>\n${userBody || " "}\n</current_user_message>`
			: userBody || " ";
		input.unshift({ type: "text", text: promptText });
		return { input, images };
	}

	async prompt(text: string): Promise<void> {
		this.abortRequested = false;
		await this.ensureReady();
		await this.startSingleTurn(text);
	}

	private async startSingleTurn(rawText: string, options?: { suppressUserEntry?: boolean }): Promise<void> {
		if (!this.transport || !this.threadId) throw new Error("Codex App Server session is not connected");
		if (this.pendingCompaction || this.compactionStarting) {
			throw new Error("コンテキスト圧縮を実行中です。完了してから送信してください。");
		}
		this.lastTurnError = undefined;
		this.sawAgentMessageInTurn = false;
		this.commandOutputBuffers.clear();
		this.fileChangeOutputBuffers.clear();
		this.mcpProgressBuffers.clear();

		const { text: strippedText } = parseAttachmentPrompt(rawText);
		const reviewTarget = !options?.suppressUserEntry ? parseCodexReviewCommand(strippedText) : undefined;
		const planCommand =
			!options?.suppressUserEntry && !reviewTarget ? parseCodexPlanCommand(strippedText) : undefined;
		this.activeTurnIsPlan = Boolean(planCommand);
		this.lastTurnProposedPlan = false;

		const handoffToSend = reviewTarget ? undefined : this.resolveTurnHandoff(options?.suppressUserEntry);
		const planOverride = planCommand
			? planCommand.instructions
				? `Create a concrete implementation plan without modifying any files:\n\n${planCommand.instructions}`
				: "Create a concrete implementation plan for our current task without modifying any files."
			: undefined;
		const { input, images } = reviewTarget
			? { input: [] as unknown[], images: [] as ImageContent[] }
			: await this.buildUserInput(rawText, handoffToSend, { planOverride });
		if (!reviewTarget) this.pendingHandoff = undefined;
		this.activeTurnAbort = new AbortController();
		const turn = new ExternalTurnSession({
			emit: (event) => this.emit(event),
			manager: this.options.manager,
			provider: CODEX_APP_SERVER_PROVIDER,
			modelId: this.modelId,
			api: "codex-app-server",
		});
		this.activeTurn = turn;
		this.beginIdleWait();
		if (!options?.suppressUserEntry) {
			turn.beginUserPrompt(rawText, images);
		} else {
			turn.beginSyntheticTurn();
		}

		const approvalPolicy = this.approvalMode === "auto" ? "never" : "on-request";
		const effort = mapThinkingLevelToCodexEffort(this.thinkingLevel);
		try {
			const response = reviewTarget
				? asRecord(
						await this.transport.request("review/start", {
							threadId: this.threadId,
							target: reviewTarget,
							delivery: "inline",
						}),
					)
				: asRecord(
						await this.transport.request("turn/start", {
							threadId: this.threadId,
							input,
							cwd: this.options.cwd,
							...(!isPlaceholderExternalModelId(this.modelId) ? { model: this.modelId } : {}),
							...(effort ? { effort } : {}),
							...(this.serviceTier !== undefined ? { serviceTier: this.serviceTier } : {}),
							approvalPolicy,
							sandboxPolicy:
								planCommand || this.approvalMode === "read-only"
									? { type: "readOnly" }
									: sandboxPolicyFor(this.options.config.sandbox, this.options.cwd),
						}),
					);
			const turnRec = asRecord(response?.turn);
			const returnedTurnId = typeof turnRec?.id === "string" && turnRec.id ? turnRec.id : undefined;
			if (this.abortRequested || this.activeTurn !== turn) {
				if (returnedTurnId && this.transport && !this.transport.isClosed && this.threadId) {
					void this.transport
						.request("turn/interrupt", { threadId: this.threadId, turnId: returnedTurnId }, { timeoutMs: 5_000 })
						.catch(() => undefined);
				}
			} else if (!this.activeTurnId && returnedTurnId) {
				this.activeTurnId = returnedTurnId;
			}
		} catch (error) {
			if (handoffToSend && !this.pendingHandoff) this.pendingHandoff = handoffToSend;
			const msg = error instanceof Error ? error.message : String(error);
			this.finishTurn({ aborted: this.abortRequested, errorMessage: msg });
			throw error;
		}
	}

	async deliverInput(text: string, mode: "steer" | "followUp", inputId: string): Promise<void> {
		if (mode === "steer" && this.activeTurn && this.activeTurnId && this.threadId && this.transport) {
			try {
				const { input, images } = await this.buildUserInput(text);
				await this.transport.request("turn/steer", {
					threadId: this.threadId,
					expectedTurnId: this.activeTurnId,
					input,
				});
				this.activeTurn?.emitSteeredUserMessage(text, images);
				return;
			} catch {
				// Turn may have just finished or rejected steer; fall back to followUp queue.
			}
		}
		this.enqueueFollowUp({ inputId, text });
	}

	async abort(): Promise<void> {
		this.abortRequested = true;
		if (this.followUpQueue.length > 0) {
			this.followUpQueue.length = 0;
			this.emitQueueUpdate();
		}
		this.activeTurnAbort?.abort();
		const interruptTurnId = this.activeTurnId ?? this.pendingCompaction?.turnId;
		if (this.transport && !this.transport.isClosed && this.threadId && interruptTurnId) {
			try {
				await this.transport.request(
					"turn/interrupt",
					{ threadId: this.threadId, turnId: interruptTurnId },
					{ timeoutMs: 5_000 },
				);
			} catch {
				// If interrupt fails or times out, fall through to force turn completion.
				this.finishTurn({ aborted: true });
			}
		} else if (this.activeTurn) {
			this.finishTurn({ aborted: true });
		}
		if (this.pendingCompaction) {
			this.failCompaction("コンテキスト圧縮が中断されました。", true);
		}
		if (this.activeTurn) {
			const turnRef = this.activeTurn;
			const fallbackTimer = setTimeout(() => {
				if (this.activeTurn === turnRef) {
					this.finishTurn({ aborted: true });
				}
			}, 5_000);
			fallbackTimer.unref();
		}
	}

	async compact(_customInstructions?: string): Promise<CompactionSummaryResponse> {
		if (this.disposed) throw new Error("Codex App Server セッションは終了しています。");
		if (this.activeTurn) throw new Error("実行中の会話は圧縮できません。完了または停止してから実行してください。");
		if (this.pendingCompaction || this.compactionStarting) throw new Error("コンテキスト圧縮を実行中です。");
		if (!this.threadId) {
			throw new Error("Codex スレッドがまだ開始されていません。メッセージを1回送信してから圧縮してください。");
		}
		this.compactionStarting = true;
		try {
			this.abortRequested = false;
			await this.ensureReady();
			if (this.disposed) throw new Error("Codex App Server セッションは終了しています。");
			if (this.activeTurn) throw new Error("実行中の会話は圧縮できません。完了または停止してから実行してください。");
			if (!this.transport || this.transport.isClosed || !this.threadId) {
				throw new Error("Codex App Server に接続できませんでした。");
			}
		} catch (error) {
			this.compactionStarting = false;
			throw error;
		}

		const estimatedBefore = estimateProjectedContextTokens(
			this.options.manager.buildSessionProjection(),
			this.options.manager.getBranch(),
		).tokens;
		const tokensBefore = this.contextUsage?.tokens ?? estimatedBefore ?? 0;

		const completion = new Promise<CompactionSummaryResponse>((resolvePromise, rejectPromise) => {
			const timeoutTimer = setTimeout(() => {
				this.failCompaction("Codex のコンテキスト圧縮がタイムアウトしました。");
			}, 120_000);
			timeoutTimer.unref();
			this.pendingCompaction = {
				tokensBefore,
				sawCompactionDone: false,
				timeoutTimer,
				resolve: resolvePromise,
				reject: rejectPromise,
			};
			this.compactionStarting = false;
		});

		this.emit({ type: "compaction_start", reason: "manual" });

		try {
			await this.transport.request("thread/compact/start", { threadId: this.threadId });
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.failCompaction(msg);
		}

		return completion;
	}

	private completeCompaction(): void {
		const pending = this.pendingCompaction;
		if (!pending) return;
		this.pendingCompaction = undefined;
		clearTimeout(pending.timeoutTimer);
		if (pending.settleTimer) clearTimeout(pending.settleTimer);
		const tokensAfter = this.contextUsage?.tokens ?? pending.tokensBefore;
		const freedTokens = Math.max(0, pending.tokensBefore - tokensAfter);
		this.emit({
			type: "compaction_end",
			reason: "manual",
			result: undefined,
			aborted: false,
			willRetry: false,
		});
		pending.resolve({
			tokensBefore: pending.tokensBefore,
			tokensAfter,
			freedTokens,
			summary: "",
		});
	}

	private failCompaction(errorMessage: string, aborted = false): void {
		const pending = this.pendingCompaction;
		if (!pending) return;
		this.pendingCompaction = undefined;
		clearTimeout(pending.timeoutTimer);
		if (pending.settleTimer) clearTimeout(pending.settleTimer);
		this.emit({
			type: "compaction_end",
			reason: "manual",
			result: undefined,
			aborted,
			willRetry: false,
			...(!aborted && errorMessage ? { errorMessage } : {}),
		});
		pending.reject(new Error(errorMessage || "コンテキスト圧縮に失敗しました。"));
	}

	getThinkingLevel(): ThinkingLevel {
		return this.thinkingLevel ?? "medium";
	}

	setThinkingLevel(level: ThinkingLevel): void {
		this.thinkingLevel = level;
	}

	getServiceTier(): string | null | undefined {
		return this.serviceTier;
	}

	setServiceTier(tier: string | null | undefined): void {
		if (tier === null) {
			this.serviceTier = null;
			return;
		}
		this.serviceTier = tier?.trim() || undefined;
	}

	getAvailableCommands(): readonly ExternalSlashCommand[] {
		return [...CODEX_BUILTIN_COMMANDS, ...this.discoveredSkills];
	}

	async setModel(selection: ModelSelection): Promise<void> {
		this.modelId = selection.id;
		const nextWindow = this.options.getModelWindow?.(selection.id);
		if (nextWindow && nextWindow > 0) this.modelContextWindow = nextWindow;
	}

	getUsageLimits(): NormalizedCodexUsageLimits | undefined {
		return this.latestUsageLimits;
	}

	getLastExternalTurnId(): string | undefined {
		return this.lastCompletedTurnId;
	}

	getExternalSubagents(): readonly ExternalSubagentSummary[] {
		return [...this.subagentsById.values()];
	}

	hasProposedExternalPlan(): boolean {
		return this.lastTurnProposedPlan;
	}

	private upsertSubagent(entry: ExternalSubagentSummary): void {
		this.subagentsById.set(entry.id, entry);
		if (this.subagentsById.size > 64) {
			const oldestKey = this.subagentsById.keys().next().value;
			if (oldestKey) this.subagentsById.delete(oldestKey);
		}
		this.options.onSubagentsUpdated?.(this.getExternalSubagents());
	}

	async revertAfterTurn(keptTurnId: string): Promise<boolean> {
		await this.ensureReady();
		if (!this.transport || !this.threadId) {
			throw new Error("Codex App Server セッションが初期化されていません。");
		}
		await revertCodexThreadAfterTurn(this.transport, this.threadId, keptTurnId);
		this.lastCompletedTurnId = keptTurnId;
		return true;
	}

	dispose(): void {
		this.disposed = true;
		this.abortRequested = true;
		this.followUpQueue.length = 0;
		this.disposeAbort.abort();
		this.activeTurnAbort?.abort();
		if (this.pendingCompaction) {
			this.failCompaction("Codex App Server セッションが終了しました。", true);
		}
		this.finishTurn({ aborted: true });
		this.transport?.dispose();
		this.transport = undefined;
	}

	private finishTurn(options: { aborted: boolean; errorMessage?: string }): void {
		if (this.activeAutoCompaction) {
			this.activeAutoCompaction = false;
			this.emit({
				type: "compaction_end",
				reason: "threshold",
				result: undefined,
				aborted: options.aborted,
				willRetry: false,
			});
		}
		const turn = this.activeTurn;
		this.activeTurn = undefined;
		this.activeTurnId = undefined;
		this.activeTurnAbort = undefined;
		if (turn) turn.settle(options);
		this.settleIdleWait();
	}

	private handleNotification(method: string, params: unknown): void {
		const rec = asRecord(params);
		if (method === "thread/started") {
			const id = asRecord(rec?.thread)?.id;
			if (typeof id === "string" && id && id !== this.threadId) {
				this.threadId = id;
				this.options.onThreadId?.(id);
			}
			return;
		}
		if (method === "model/rerouted") {
			const toModel = typeof rec?.toModel === "string" && rec.toModel.trim() ? rec.toModel.trim() : undefined;
			if (toModel && toModel !== this.modelId) {
				this.modelId = toModel;
				const nextWindow = this.options.getModelWindow?.(toModel);
				if (nextWindow && nextWindow > 0) this.modelContextWindow = nextWindow;
				this.options.onModelRerouted?.(toModel);
			}
			return;
		}
		if (method === "account/rateLimits/updated" || method === "rateLimits/updated") {
			const payload = (asRecord(rec?.rateLimits) ?? rec) as CodexRateLimitSnapshotInput | undefined;
			if (payload) {
				const normalized = normalizeCodexUsageLimits(payload);
				if (normalized) {
					this.latestUsageLimits = normalized;
					this.options.onUsageLimitsUpdated?.(normalized);
				}
			}
			return;
		}
		if (method === "thread/tokenUsage/updated") {
			const usage = asRecord(rec?.tokenUsage);
			const last = asRecord(usage?.last);
			const contextWindow = typeof usage?.modelContextWindow === "number" ? usage.modelContextWindow : undefined;
			const rawInput = typeof last?.inputTokens === "number" ? last.inputTokens : 0;
			const output = typeof last?.outputTokens === "number" ? last.outputTokens : 0;
			const cacheRead = typeof last?.cachedInputTokens === "number" ? last.cachedInputTokens : 0;
			const cacheWrite = typeof last?.cacheWriteInputTokens === "number" ? last.cacheWriteInputTokens : 0;
			const input = Math.max(0, rawInput - cacheRead);
			const reasoning = typeof last?.reasoningOutputTokens === "number" ? last.reasoningOutputTokens : undefined;
			const totalTokens = typeof last?.totalTokens === "number" ? last.totalTokens : rawInput + output;
			if (this.activeTurn) {
				this.activeTurn.updateUsage({ input, output, cacheRead, cacheWrite, reasoning, totalTokens });
			}
			const reportedWindow = contextWindow && contextWindow > 0 ? contextWindow : this.modelContextWindow;
			if (reportedWindow > 0) {
				this.contextUsage = {
					tokens: totalTokens,
					contextWindow: reportedWindow,
					percent: (totalTokens / reportedWindow) * 100,
				};
			}
			return;
		}

		if (method === "turn/started") {
			const turnObj = asRecord(rec?.turn);
			if (typeof turnObj?.id === "string" && turnObj.id) {
				if (this.pendingCompaction && !this.activeTurn) {
					this.pendingCompaction.turnId = turnObj.id;
				} else if (this.activeTurn && !this.activeTurnId) {
					this.activeTurnId = turnObj.id;
				}
			}
			return;
		}

		if (method === "thread/compacted") {
			if (this.pendingCompaction) {
				this.pendingCompaction.sawCompactionDone = true;
				if (!this.pendingCompaction.settleTimer) {
					this.pendingCompaction.settleTimer = setTimeout(() => {
						this.completeCompaction();
					}, 1_500);
					this.pendingCompaction.settleTimer.unref();
				}
			} else if (this.activeAutoCompaction) {
				this.activeAutoCompaction = false;
				this.emit({
					type: "compaction_end",
					reason: "threshold",
					result: undefined,
					aborted: false,
					willRetry: false,
				});
			}
			return;
		}

		if (method === "item/started") {
			const item = asRecord(rec?.item);
			if (item?.type === "contextCompaction") {
				if (!this.pendingCompaction && !this.activeAutoCompaction) {
					this.activeAutoCompaction = true;
					this.emit({ type: "compaction_start", reason: "threshold" });
				}
				return;
			}
		}

		if (method === "item/completed") {
			const item = asRecord(rec?.item);
			if (item?.type === "contextCompaction") {
				if (this.pendingCompaction) {
					this.pendingCompaction.sawCompactionDone = true;
					if (!this.pendingCompaction.settleTimer) {
						this.pendingCompaction.settleTimer = setTimeout(() => {
							this.completeCompaction();
						}, 1_500);
						this.pendingCompaction.settleTimer.unref();
					}
				} else if (this.activeAutoCompaction) {
					this.activeAutoCompaction = false;
					this.emit({
						type: "compaction_end",
						reason: "threshold",
						result: undefined,
						aborted: false,
						willRetry: false,
					});
				}
				return;
			}
		}

		if (this.pendingCompaction && !this.activeTurn) {
			if (method === "error") {
				const errorRec = asRecord(rec?.error);
				const msg = typeof errorRec?.message === "string" ? errorRec.message : undefined;
				if (msg && rec?.willRetry !== true) {
					this.pendingCompaction.lastError = msg;
				}
				return;
			}
			if (method === "turn/completed") {
				const turnObj = asRecord(rec?.turn);
				const completedId = typeof turnObj?.id === "string" && turnObj.id ? turnObj.id : undefined;
				if (this.pendingCompaction.turnId && completedId && completedId !== this.pendingCompaction.turnId) {
					return;
				}
				const status = typeof turnObj?.status === "string" ? turnObj.status : "completed";
				const errorMsg = asRecord(turnObj?.error)?.message;
				if (status === "interrupted" || this.abortRequested) {
					this.failCompaction("コンテキスト圧縮が中断されました。", true);
				} else if (status === "failed") {
					this.failCompaction(
						typeof errorMsg === "string"
							? errorMsg
							: (this.pendingCompaction.lastError ?? "Codex のコンテキスト圧縮に失敗しました。"),
					);
				} else {
					this.completeCompaction();
				}
				return;
			}
		}

		const turn = this.activeTurn;
		if (!turn) return;

		if (method === "item/agentMessage/delta") {
			const itemId = typeof rec?.itemId === "string" ? rec.itemId : "msg";
			const delta = typeof rec?.delta === "string" ? rec.delta : "";
			if (delta) this.sawAgentMessageInTurn = true;
			turn.appendTextDelta(`text:${itemId}`, delta);
			return;
		}

		if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
			const itemId = typeof rec?.itemId === "string" ? rec.itemId : "reason";
			const delta = typeof rec?.delta === "string" ? rec.delta : "";
			turn.appendThinkingDelta(`thinking:${itemId}`, delta);
			return;
		}

		if (method === "item/plan/delta") {
			const itemId = typeof rec?.itemId === "string" ? rec.itemId : "plan";
			const delta = typeof rec?.delta === "string" ? rec.delta : "";
			turn.appendThinkingDelta(`plan:${itemId}`, delta);
			return;
		}

		if (method === "item/commandExecution/outputDelta") {
			const itemId = typeof rec?.itemId === "string" ? rec.itemId : "";
			const delta = typeof rec?.delta === "string" ? rec.delta : "";
			if (!itemId || !delta) return;
			const next = appendBoundedOutput(this.commandOutputBuffers.get(itemId) ?? "", delta);
			this.commandOutputBuffers.set(itemId, next);
			turn.updateTool(itemId, "bash", { text: next });
			return;
		}

		if (method === "item/fileChange/outputDelta") {
			const itemId = typeof rec?.itemId === "string" ? rec.itemId : "";
			const delta = typeof rec?.delta === "string" ? rec.delta : "";
			if (!itemId || !delta) return;
			const next = appendBoundedOutput(this.fileChangeOutputBuffers.get(itemId) ?? "", delta);
			this.fileChangeOutputBuffers.set(itemId, next);
			turn.updateTool(itemId, "edit", { text: next });
			return;
		}

		if (method === "item/mcpToolCall/progress") {
			const itemId = typeof rec?.itemId === "string" ? rec.itemId : "";
			const message = typeof rec?.message === "string" ? rec.message : "";
			if (!itemId || !message) return;
			const lines = this.mcpProgressBuffers.get(itemId) ?? [];
			lines.push(message);
			if (lines.length > MAX_MCP_PROGRESS_LINES) {
				lines.splice(0, lines.length - MAX_MCP_PROGRESS_LINES);
			}
			this.mcpProgressBuffers.set(itemId, lines);
			turn.updateTool(itemId, undefined, { text: lines.join("\n") });
			return;
		}

		if (method === "turn/plan/updated") {
			const rawPlan = Array.isArray(rec?.plan) ? rec.plan : [];
			const entries = rawPlan
				.map((item) => {
					const step = asRecord(item);
					const content = typeof step?.step === "string" ? step.step.trim() : "";
					if (!content) return undefined;
					return {
						content,
						...(typeof step?.status === "string" ? { status: step.status } : {}),
					};
				})
				.filter((entry): entry is { content: string; status?: string } => Boolean(entry));
			if (entries.length > 0) {
				const explanation =
					typeof rec?.explanation === "string" && rec.explanation.trim() ? rec.explanation.trim() : undefined;
				upsertExternalPlan(this.options.surfaces, this.options.sessionId, {
					...(explanation ? { title: explanation } : {}),
					entries,
				});
			}
			return;
		}

		if (method === "item/started") {
			const item = asRecord(rec?.item);
			if (!item || typeof item.id !== "string") return;
			const startObservedTool = (toolName: string, args: unknown) => {
				this.observedToolNames.add(toolName);
				turn.startTool(item.id as string, toolName, args);
			};
			switch (item.type) {
				case "commandExecution":
					startObservedTool("bash", {
						command: formatCodexCommand(item.command),
						...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
					});
					return;
				case "fileChange":
					startObservedTool("edit", { changes: item.changes });
					return;
				case "mcpToolCall":
					startObservedTool(
						typeof item.tool === "string"
							? item.tool
							: typeof item.server === "string"
								? item.server
								: "mcp_tool",
						item.arguments,
					);
					return;
				case "dynamicToolCall":
					startObservedTool(typeof item.tool === "string" ? item.tool : "dynamic_tool", item.arguments);
					return;
				case "webSearch":
					startObservedTool("web_search", { query: item.query });
					return;
				case "collabAgentToolCall": {
					const toolName = typeof item.tool === "string" ? item.tool : "collab";
					startObservedTool(toolName, {
						prompt: item.prompt,
						model: item.model,
					});
					const now = new Date().toISOString();
					this.upsertSubagent({
						id: item.id,
						parentSessionId: this.threadId,
						title: typeof item.tool === "string" && item.tool.trim() ? item.tool.trim() : "Collab Agent",
						status: "running",
						runtime: "codex-app-server",
						...(typeof item.model === "string" && item.model.trim() ? { model: item.model.trim() } : {}),
						...(typeof item.prompt === "string" && item.prompt.trim() ? { prompt: item.prompt.trim() } : {}),
						toolName,
						startedAt: now,
						updatedAt: now,
					});
					return;
				}
				case "subAgentActivity": {
					startObservedTool("subagent", {
						kind: item.kind,
						agentPath: item.agentPath,
						...(typeof item.model === "string" ? { model: item.model } : {}),
					});
					const now = new Date().toISOString();
					const title =
						(typeof item.agentPath === "string" && item.agentPath.trim()) ||
						(typeof item.kind === "string" && item.kind.trim()) ||
						"Subagent";
					this.upsertSubagent({
						id:
							typeof item.agentThreadId === "string" && item.agentThreadId.trim()
								? item.agentThreadId.trim()
								: item.id,
						parentSessionId: this.threadId,
						title,
						status: "running",
						runtime: "codex-app-server",
						...(typeof item.model === "string" && item.model.trim() ? { model: item.model.trim() } : {}),
						toolName: "subagent",
						startedAt: now,
						updatedAt: now,
					});
					return;
				}
				case "imageView":
					startObservedTool("read", { path: item.path });
					return;
				case "imageGeneration":
					startObservedTool("image_generation", {
						...(typeof item.prompt === "string" ? { prompt: item.prompt } : {}),
					});
					return;
			}
			return;
		}

		if (method === "item/completed") {
			const item = asRecord(rec?.item);
			if (!item || typeof item.id !== "string") return;
			switch (item.type) {
				case "agentMessage":
					if (typeof item.text === "string" && item.text) {
						this.sawAgentMessageInTurn = true;
						turn.setFinalText(`text:${item.id}`, item.text);
					}
					return;
				case "plan":
					if (typeof item.text === "string" && item.text) {
						this.activeTurnIsPlan = true;
						turn.setFinalThinking(`plan:${item.id}`, item.text);
					}
					return;
				case "enteredReviewMode":
					if (typeof item.review === "string" && item.review.trim()) {
						turn.setFinalThinking(`review:${item.id}`, `[Review Mode] ${item.review.trim()}`);
					}
					return;
				case "exitedReviewMode":
					if (typeof item.review === "string" && item.review.trim()) {
						if (!this.sawAgentMessageInTurn) {
							this.sawAgentMessageInTurn = true;
							turn.setFinalText(`review:${item.id}`, item.review.trim());
						} else {
							turn.setFinalThinking(`review-exit:${item.id}`, `[Review Complete] ${item.review.trim()}`);
						}
					}
					return;
				case "reasoning": {
					const summary = Array.isArray(item.summary)
						? item.summary.filter((s): s is string => typeof s === "string").join("\n")
						: "";
					const body = Array.isArray(item.content)
						? item.content.filter((s): s is string => typeof s === "string").join("\n")
						: "";
					const combined = [summary, body].filter(Boolean).join("\n\n");
					if (combined) turn.setFinalThinking(`thinking:${item.id}`, combined);
					return;
				}
				case "commandExecution": {
					const isError = item.status === "failed" || item.status === "declined";
					const output =
						typeof item.aggregatedOutput === "string"
							? item.aggregatedOutput
							: (this.commandOutputBuffers.get(item.id) ?? "");
					turn.endTool(
						item.id,
						"bash",
						{
							text: output,
							details: {
								exitCode: typeof item.exitCode === "number" ? item.exitCode : undefined,
								durationMs: typeof item.durationMs === "number" ? item.durationMs : undefined,
								status: item.status,
							},
						},
						isError,
					);
					return;
				}
				case "fileChange": {
					const { paths, diffPreview } = extractDiffPreview(item.changes);
					const isError = item.status === "failed" || item.status === "declined";
					const streamedOutput = this.fileChangeOutputBuffers.get(item.id);
					turn.endTool(
						item.id,
						"edit",
						{
							text:
								paths.length > 0
									? `Modified: ${paths.join(", ")}`
									: streamedOutput || `File change (${String(item.status)})`,
							details: {
								diff: diffPreview,
								...(paths.length === 1 ? { path: paths[0] } : {}),
								paths,
								status: item.status,
							},
						},
						isError,
					);
					return;
				}
				case "mcpToolCall": {
					const isError = item.status === "failed" || Boolean(item.error);
					const surfaceSummary = extractCodexMcpToolSurfaceSummary(item);
					const basePayload = item.error ?? item.result ?? {};
					const payload =
						surfaceSummary &&
						typeof basePayload === "object" &&
						basePayload !== null &&
						!Array.isArray(basePayload)
							? { surfaceSummary, ...(basePayload as Record<string, unknown>) }
							: basePayload;
					turn.endTool(item.id, typeof item.tool === "string" ? item.tool : "mcp_tool", payload, isError);
					return;
				}
				case "dynamicToolCall":
					turn.endTool(
						item.id,
						typeof item.tool === "string" ? item.tool : "dynamic_tool",
						item.contentItems ?? {},
						item.status === "failed" || item.success === false,
					);
					return;
				case "webSearch":
					turn.endTool(item.id, "web_search", item.results ?? { query: item.query }, false);
					return;
				case "collabAgentToolCall": {
					const failed = item.status === "failed";
					const existing = this.subagentsById.get(item.id);
					const now = new Date().toISOString();
					this.upsertSubagent({
						id: item.id,
						parentSessionId: this.threadId,
						title: existing?.title ?? (typeof item.tool === "string" ? item.tool : "Collab Agent"),
						status: failed ? "failed" : item.status === "cancelled" ? "cancelled" : "completed",
						runtime: "codex-app-server",
						...(existing?.model ? { model: existing.model } : {}),
						...(existing?.prompt ? { prompt: existing.prompt } : {}),
						toolName: existing?.toolName ?? (typeof item.tool === "string" ? item.tool : "collab"),
						startedAt: existing?.startedAt ?? now,
						updatedAt: now,
					});
					turn.endTool(
						item.id,
						typeof item.tool === "string" ? item.tool : "collab",
						{
							status: item.status,
							receiverThreadIds: item.receiverThreadIds,
							agentsStates: item.agentsStates,
						},
						failed,
					);
					return;
				}
				case "subAgentActivity": {
					const subId =
						typeof item.agentThreadId === "string" && item.agentThreadId.trim()
							? item.agentThreadId.trim()
							: item.id;
					const existing = this.subagentsById.get(subId) ?? this.subagentsById.get(item.id);
					const now = new Date().toISOString();
					this.upsertSubagent({
						id: subId,
						parentSessionId: this.threadId,
						title:
							existing?.title ??
							(typeof item.agentPath === "string" && item.agentPath.trim() ? item.agentPath.trim() : "Subagent"),
						status: item.status === "failed" ? "failed" : "completed",
						runtime: "codex-app-server",
						...(existing?.model ? { model: existing.model } : {}),
						...(existing?.prompt ? { prompt: existing.prompt } : {}),
						toolName: "subagent",
						startedAt: existing?.startedAt ?? now,
						updatedAt: now,
					});
					turn.endTool(
						item.id,
						"subagent",
						{
							kind: item.kind,
							agentPath: item.agentPath,
							agentThreadId: item.agentThreadId,
						},
						false,
					);
					return;
				}
				case "imageView":
					turn.endTool(
						item.id,
						"read",
						{ text: typeof item.path === "string" ? `Viewed image: ${item.path}` : "Viewed image" },
						false,
					);
					return;
				case "imageGeneration":
					turn.endTool(item.id, "image_generation", item, item.status === "failed");
					return;
				case "functionCallOutput":
					turn.endTool(item.id, typeof item.name === "string" ? item.name : "tool", item.output ?? {}, false);
					return;
			}
			return;
		}

		if (method === "error") {
			const errorRec = asRecord(rec?.error);
			const msg = typeof errorRec?.message === "string" ? errorRec.message : undefined;
			if (msg && rec?.willRetry !== true) {
				this.lastTurnError = msg;
			}
			return;
		}

		if (method === "turn/completed") {
			const turnObj = asRecord(rec?.turn);
			const completedId = typeof turnObj?.id === "string" && turnObj.id ? turnObj.id : undefined;
			if (this.activeTurnId && completedId && completedId !== this.activeTurnId) {
				return;
			}
			const status = typeof turnObj?.status === "string" ? turnObj.status : "completed";
			const errorMsg = asRecord(turnObj?.error)?.message;
			const finalTurnId = completedId ?? this.activeTurnId;
			if (status === "interrupted" || this.abortRequested) {
				this.activeTurnIsPlan = false;
				this.finishTurn({ aborted: true });
			} else if (status === "failed") {
				this.activeTurnIsPlan = false;
				this.finishTurn({
					aborted: false,
					errorMessage: typeof errorMsg === "string" ? errorMsg : (this.lastTurnError ?? "Codex turn failed"),
				});
			} else {
				if (finalTurnId) this.lastCompletedTurnId = finalTurnId;
				this.lastTurnProposedPlan = this.activeTurnIsPlan;
				this.activeTurnIsPlan = false;
				this.finishTurn({ aborted: false });
			}
		}
	}

	private serverRequestSignal(): AbortSignal {
		return this.activeTurnAbort
			? AbortSignal.any([this.disposeAbort.signal, this.activeTurnAbort.signal])
			: this.disposeAbort.signal;
	}

	private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
		const rec = asRecord(params);
		const signal = this.serverRequestSignal();

		if (method === "item/commandExecution/requestApproval") {
			const command = formatCodexCommand(rec?.command).trim() || undefined;
			const cwd = typeof rec?.cwd === "string" ? rec.cwd : undefined;
			const policyRoot = this.cwdRealPath ?? this.options.cwd;
			const policy = await loadProjectPolicy(policyRoot);
			let policyAllowed = false;
			if (policy) {
				const policyResult = evaluateProjectPolicy(policy, {
					toolName: "bash",
					kind: "command",
					cwd: cwd ?? policyRoot,
					...(command ? { command } : {}),
				});
				if (policyResult.decision === "deny") return { decision: "decline" };
				if (policyResult.decision === "allow") policyAllowed = true;
			}
			if (this.approvalMode === "read-only") return { decision: "decline" };
			if (this.approvalMode === "auto" || policyAllowed) return { decision: "accept" };
			const reason = typeof rec?.reason === "string" ? rec.reason : undefined;
			const choices: ExternalApprovalChoice[] = [
				{ id: "accept", label: "1回許可", kind: "allow_once" },
				{ id: "acceptForSession", label: "セッション中許可", kind: "allow_always" },
				{ id: "decline", label: "拒否して続行", kind: "reject_once" },
				{ id: "cancel", label: "中断", kind: "reject_always" },
			];
			const outcome = await requestExternalDecision(
				this.options.surfaces,
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "command",
					title: "コマンド実行の承認",
					...(reason ? { reason } : {}),
					...(command ? { command } : {}),
					...(cwd ? { cwd } : {}),
					choices,
				},
				signal,
			);
			return { decision: outcome.status === "choice" ? outcome.choiceId : "cancel" };
		}

		if (method === "item/fileChange/requestApproval") {
			const grantRoot = typeof rec?.grantRoot === "string" ? rec.grantRoot : undefined;
			const { paths: diffPaths, diffPreview } = extractDiffPreview(rec?.changes ?? rec?.fileChanges);
			const extractedPaths = new Set<string>(diffPaths);
			if (grantRoot) extractedPaths.add(grantRoot);
			for (const path of extractToolTargetPaths("edit", rec)) extractedPaths.add(path);
			const paths = [...extractedPaths];
			const policyRoot = this.cwdRealPath ?? this.options.cwd;
			const policy = await loadProjectPolicy(policyRoot);
			let policyAllowed = false;
			if (policy) {
				const policyResult = evaluateProjectPolicy(policy, {
					toolName: "edit",
					kind: "file_change",
					cwd: policyRoot,
					...(paths.length > 0 ? { paths } : {}),
				});
				if (policyResult.decision === "deny") return { decision: "decline" };
				if (policyResult.decision === "allow") policyAllowed = true;
			}
			if (this.approvalMode === "read-only") return { decision: "decline" };
			if (this.approvalMode === "auto" || this.approvalMode === "auto-edits" || policyAllowed) {
				return { decision: "accept" };
			}
			const reason = typeof rec?.reason === "string" ? rec.reason : undefined;
			const choices: ExternalApprovalChoice[] = [
				{ id: "accept", label: "1回許可", kind: "allow_once" },
				{ id: "acceptForSession", label: "セッション中許可", kind: "allow_always" },
				{ id: "decline", label: "拒否して続行", kind: "reject_once" },
				{ id: "cancel", label: "中断", kind: "reject_always" },
			];
			const outcome = await requestExternalDecision(
				this.options.surfaces,
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "file_change",
					title: "ファイル変更の承認",
					...(reason ? { reason } : {}),
					...(paths.length > 0 ? { paths } : {}),
					...(diffPreview ? { diffPreview } : {}),
					choices,
				},
				signal,
			);
			return { decision: outcome.status === "choice" ? outcome.choiceId : "cancel" };
		}

		if (method === "item/permissions/requestApproval") {
			if (this.approvalMode === "read-only") {
				return { permissions: {} };
			}
			if (this.approvalMode === "auto") {
				return { permissions: rec?.permissions ?? {}, scope: "turn" };
			}
			const reason = typeof rec?.reason === "string" ? rec.reason : undefined;
			const outcome = await requestExternalDecision(
				this.options.surfaces,
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "permission",
					title: "追加権限の承認",
					...(reason ? { reason } : {}),
					...(typeof rec?.cwd === "string" ? { cwd: rec.cwd } : {}),
					choices: [
						{ id: "turn", label: "このターンのみ許可", kind: "allow_once" },
						{ id: "session", label: "セッション中許可", kind: "allow_always" },
						{ id: "deny", label: "拒否", kind: "reject_once" },
					],
				},
				signal,
			);
			if (outcome.status === "choice" && (outcome.choiceId === "turn" || outcome.choiceId === "session")) {
				return { permissions: rec?.permissions ?? {}, scope: outcome.choiceId };
			}
			return { permissions: {} };
		}

		if (method === "item/tool/requestUserInput") {
			const rawQuestions = Array.isArray(rec?.questions) ? rec.questions : [];
			const questions: ExternalApprovalQuestion[] = rawQuestions
				.map((entry): ExternalApprovalQuestion | undefined => {
					const q = asRecord(entry);
					if (!q || typeof q.id !== "string" || typeof q.question !== "string") return undefined;
					const options = Array.isArray(q.options)
						? q.options
								.map((opt) => {
									const o = asRecord(opt);
									if (!o || typeof o.label !== "string") return undefined;
									return {
										label: o.label,
										...(typeof o.description === "string" ? { description: o.description } : {}),
									};
								})
								.filter((opt): opt is { label: string; description?: string } => opt !== undefined)
						: undefined;
					return {
						id: q.id,
						header: typeof q.header === "string" ? q.header : q.id,
						question: q.question,
						...(q.isSecret === true ? { isSecret: true } : {}),
						...(q.isOther === true ? { isOther: true } : {}),
						...(options && options.length > 0 ? { options } : {}),
					};
				})
				.filter((q): q is ExternalApprovalQuestion => q !== undefined);
			if (questions.length === 0) return { answers: {} };
			const outcome = await requestExternalDecision(
				this.options.surfaces,
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "user_input",
					title: "追加入力が必要です",
					questions,
				},
				signal,
			);
			if (outcome.status !== "answers") return { answers: {} };
			const formatted: Record<string, { answers: string[] }> = {};
			for (const question of questions) {
				formatted[question.id] = { answers: outcome.answers[question.id] ?? [] };
			}
			return { answers: formatted };
		}

		if (method === "mcpServer/elicitation/request") {
			const described = describeCodexMcpElicitation(rec);
			const appName = described.appName;
			const message = typeof rec?.message === "string" && rec.message ? rec.message : `${appName} からの入力要求`;
			const mode = typeof rec?.mode === "string" ? rec.mode : "";
			if (mode === "url") {
				const url = typeof rec?.url === "string" ? rec.url : undefined;
				const outcome = await requestExternalDecision(
					this.options.surfaces,
					this.options.sessionId,
					{
						runtime: "codex-app-server",
						requestKind: "permission",
						title: `${appName}: 外部認証の確認`,
						reason: url ? `${message}\n${url}` : message,
						choices: [
							{ id: "accept", label: "承認", kind: "allow_once" },
							{ id: "decline", label: "拒否", kind: "reject_once" },
							{ id: "cancel", label: "中断", kind: "reject_always" },
						],
					},
					signal,
				);
				const decision: CodexMcpElicitationDecision =
					outcome.status === "choice" &&
					(outcome.choiceId === "accept" || outcome.choiceId === "decline" || outcome.choiceId === "cancel")
						? outcome.choiceId
						: "cancel";
				return toCodexMcpElicitationResponse(rec, decision);
			}
			const { fields, required } = parseElicitationSchema(rec?.requestedSchema);
			if (fields.length > 0 && !described.isPersistenceOnlyForm) {
				const outcome = await requestExternalDecision(
					this.options.surfaces,
					this.options.sessionId,
					{
						runtime: "codex-app-server",
						requestKind: "user_input",
						title: `${appName}: 追加入力`,
						reason: message,
						questions: fields.map((f) => f.question),
					},
					signal,
				);
				if (outcome.status !== "answers") {
					return { action: outcome.status === "cancelled" ? "cancel" : "decline", content: null, _meta: null };
				}
				return {
					action: "accept",
					content: buildElicitationResponseContent(fields, required, outcome.answers),
					_meta: null,
				};
			}
			const outcome = await requestExternalDecision(
				this.options.surfaces,
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "permission",
					title: `${appName}: 確認`,
					reason: message,
					choices: described.choices,
				},
				signal,
			);
			const decision: CodexMcpElicitationDecision =
				outcome.status === "choice" &&
				(outcome.choiceId === "accept" ||
					outcome.choiceId === "acceptForSession" ||
					outcome.choiceId === "acceptAlways" ||
					outcome.choiceId === "decline" ||
					outcome.choiceId === "cancel")
					? outcome.choiceId
					: "cancel";
			return toCodexMcpElicitationResponse(rec, decision);
		}

		if (method === "execCommandApproval" || method === "applyPatchApproval") {
			const isPatch = method === "applyPatchApproval";
			const command = !isPatch ? formatCodexCommand(rec?.command).trim() || undefined : undefined;
			const { paths, diffPreview } = isPatch
				? extractDiffPreview(rec?.changes ?? rec?.fileChanges)
				: { paths: [] as string[], diffPreview: "" };
			const policyRoot = this.cwdRealPath ?? this.options.cwd;
			const policy = await loadProjectPolicy(policyRoot);
			let policyAllowed = false;
			if (policy) {
				const policyResult = evaluateProjectPolicy(policy, {
					toolName: isPatch ? "edit" : "bash",
					kind: isPatch ? "file_change" : "command",
					cwd: typeof rec?.cwd === "string" ? rec.cwd : policyRoot,
					...(command ? { command } : {}),
					...(paths.length > 0 ? { paths } : {}),
				});
				if (policyResult.decision === "deny") return { decision: "denied" };
				if (policyResult.decision === "allow") policyAllowed = true;
			}
			if (this.approvalMode === "read-only") return { decision: "denied" };
			if (this.approvalMode === "auto" || (this.approvalMode === "auto-edits" && isPatch) || policyAllowed) {
				return { decision: "approved" };
			}
			const outcome = await requestExternalDecision(
				this.options.surfaces,
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: isPatch ? "file_change" : "command",
					title: isPatch ? "パッチ適用の承認" : "コマンド実行の承認",
					...(typeof rec?.reason === "string" ? { reason: rec.reason } : {}),
					...(command ? { command } : {}),
					...(typeof rec?.cwd === "string" ? { cwd: rec.cwd } : {}),
					...(paths.length > 0 ? { paths } : {}),
					...(diffPreview ? { diffPreview } : {}),
					choices: [
						{ id: "approved", label: "1回許可", kind: "allow_once" },
						{ id: "approved_for_session", label: "セッション中許可", kind: "allow_always" },
						{ id: "denied", label: "拒否", kind: "reject_once" },
						{ id: "abort", label: "中断", kind: "reject_always" },
					],
				},
				signal,
			);
			return { decision: outcome.status === "choice" ? outcome.choiceId : "abort" };
		}

		throw new Error(`Unsupported Codex App Server request: ${method}`);
	}
}
