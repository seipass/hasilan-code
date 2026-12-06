import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type { ImageContent } from "@hasilan-code/pi-ai";
import {
	type AgentSessionEvent,
	estimateProjectedContextTokens,
	type SessionManager,
} from "@hasilan-code/pi-coding-agent";
import { isVisionImage, type PromptAttachment, parseAttachmentPrompt } from "../../shared/attachments.ts";
import { CONTEXT_INJECTION_CUSTOM_TYPE, type ContextInjection } from "../../shared/context-injection.ts";
import type { CompactionSummaryResponse } from "../../shared/context-window.ts";
import type { PendingInputAction } from "../../shared/contracts.ts";
import {
	CODEX_APP_SERVER_PROVIDER,
	CODEX_BUILTIN_COMMANDS,
	type CodexAppServerConfig,
	type ExternalApprovalMode,
	type ExternalModelConfig,
	type ExternalSlashCommand,
} from "../../shared/external-agents.ts";
import type { ExternalApprovalChoice, ExternalApprovalQuestion } from "../../shared/surfaces.ts";
import type { ContextUsageSnapshot, ExecutionAdapter, ModelSelection } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import { type JsonRpcNotificationHandler, JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";
import {
	asRecord,
	buildExternalContextHandoff,
	buildExternalResumePrompt,
	ExternalTurnSession,
	extractActiveGoalSection,
} from "./message-builder.ts";
import {
	listCodexModelsFromTransport,
	listCodexSkillsFromTransport,
	mapThinkingLevelToCodexEffort,
	readCodexAccountEmailFromTransport,
} from "./store.ts";

interface QueuedFollowUp {
	inputId: string;
	text: string;
}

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
	serviceTier?: string;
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
}

const MAX_MENTION_ITEMS = 10;

function extractMentionCandidates(text: string): string[] {
	const candidates: string[] = [];
	const seen = new Set<string>();
	const pattern = /(?:^|\s)@([^\s@]+)/g;
	for (;;) {
		const match = pattern.exec(text);
		if (!match) break;
		const raw = match[1]?.trim();
		if (!raw || seen.has(raw)) continue;
		seen.add(raw);
		candidates.push(raw);
	}
	return candidates;
}

function isInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
	const rel = relative(rootRealPath, candidateRealPath);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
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

function buildElicitationQuestions(
	requestedSchema: unknown,
): Array<{ question: ExternalApprovalQuestion; schemaType: string }> {
	const schemaRec = asRecord(requestedSchema);
	const props = asRecord(schemaRec?.properties);
	if (!props) return [];
	const results: Array<{ question: ExternalApprovalQuestion; schemaType: string }> = [];
	for (const [key, rawProp] of Object.entries(props)) {
		const prop = asRecord(rawProp);
		if (!prop) continue;
		const schemaType = typeof prop.type === "string" ? prop.type : "string";
		const header = typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : key;
		const prompt =
			typeof prop.description === "string" && prop.description.trim()
				? prop.description.trim()
				: `値を選択または入力してください (${header})`;
		let options: { label: string; description?: string }[] | undefined;
		if (schemaType === "boolean") {
			options = [{ label: "true" }, { label: "false" }];
		} else if (Array.isArray(prop.enum)) {
			options = prop.enum
				.filter((val): val is string | number | boolean => val !== null && val !== undefined)
				.map((val) => ({ label: String(val) }));
		} else if (Array.isArray(prop.oneOf)) {
			options = prop.oneOf
				.map((item) => {
					const o = asRecord(item);
					const val = o?.const ?? o?.title;
					if (val === undefined || val === null) return undefined;
					return {
						label: String(val),
						...(typeof o?.title === "string" && o.title !== String(val) ? { description: o.title } : {}),
					};
				})
				.filter((item): item is { label: string; description?: string } => item !== undefined);
		}
		results.push({
			schemaType,
			question: {
				id: key,
				header,
				question: prompt,
				...(options && options.length > 0 ? { options } : {}),
				...(prop.format === "password" ? { isSecret: true } : {}),
			},
		});
	}
	return results;
}

function coerceElicitationValue(raw: string, schemaType: string): unknown {
	if (schemaType === "boolean") {
		const normalized = raw.trim().toLowerCase();
		return normalized === "true" || normalized === "1" || normalized === "yes";
	}
	if (schemaType === "integer" || schemaType === "number") {
		const parsed = Number(raw);
		return Number.isFinite(parsed) ? parsed : raw;
	}
	return raw;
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
		if (diff) diffs.push(path ? `--- ${path}\n${diff}` : diff);
	}
	return { paths, diffPreview: diffs.join("\n").slice(0, 12_000) };
}

function summarizePlanSteps(plan: unknown, explanation?: string | null): string {
	const lines: string[] = [];
	if (explanation?.trim()) lines.push(explanation.trim());
	if (Array.isArray(plan)) {
		for (const item of plan) {
			const step = asRecord(item);
			const text = typeof step?.step === "string" ? step.step : "";
			const status = typeof step?.status === "string" ? step.status : "pending";
			if (text) lines.push(`[${status}] ${text}`);
		}
	}
	return lines.join("\n");
}

export class CodexAppServerAdapter implements ExecutionAdapter {
	private readonly options: CodexAdapterOptions;
	private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
	private readonly followUpQueue: QueuedFollowUp[] = [];
	private readonly pendingContextInjections: string[] = [];
	private readonly commandOutputBuffers = new Map<string, string>();
	private readonly fileChangeOutputBuffers = new Map<string, string>();
	private readonly mcpProgressBuffers = new Map<string, string[]>();
	private transport?: JsonRpcStdioTransport;
	private initPromise?: Promise<void>;
	private cwdRealPath?: string;
	private threadId?: string;
	private modelId: string;
	private modelContextWindow: number;
	private thinkingLevel?: ThinkingLevel;
	private serviceTier?: string;
	private serviceTierExplicitlyCleared = false;
	private discoveredSkills: ExternalSlashCommand[];
	private approvalMode: ExternalApprovalMode;
	private pendingHandoff?: string;
	private lastRuntimeGoalSection?: string;
	private activeTurn?: ExternalTurnSession;
	private activeTurnId?: string;
	private activeTurnAbort?: AbortController;
	private sawAgentMessageInTurn = false;
	private idlePromise: Promise<void> = Promise.resolve();
	private resolveIdle?: () => void;
	private abortRequested = false;
	private lastTurnError?: string;
	private contextUsage?: ContextUsageSnapshot;
	private pendingCompaction?: PendingCompaction;
	private activeAutoCompaction = false;
	private disposed = false;

	constructor(options: CodexAdapterOptions) {
		this.options = options;
		this.threadId = options.externalThreadId;
		this.modelId = options.modelId;
		this.modelContextWindow = options.contextWindow ?? 200_000;
		this.thinkingLevel = options.thinkingLevel;
		this.serviceTier = options.serviceTier;
		this.discoveredSkills = options.config.skills ? [...options.config.skills] : [];
		this.approvalMode = options.approvalMode;
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(event: AgentSessionEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// Keep event dispatch resilient across listeners.
			}
		}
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
		const transport = new JsonRpcStdioTransport({
			command: config.command,
			args: [...config.args, "app-server", "--stdio"],
			cwd: this.options.cwd,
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
			if (this.pendingCompaction) {
				const errMsg = this.abortRequested
					? "コンテキスト圧縮が中断されました。"
					: (error?.message ??
						this.pendingCompaction.lastError ??
						(signal
							? `Codex App Server terminated (${signal})`
							: code && code !== 0
								? `Codex App Server exited with code ${code}`
								: "Codex App Server が予期せず終了しました。"));
				this.failCompaction(errMsg, this.abortRequested);
			}
			if (this.activeTurn) {
				const errMsg = this.abortRequested
					? undefined
					: (error?.message ??
						this.lastTurnError ??
						(signal
							? `Codex App Server terminated (${signal})`
							: code && code !== 0
								? `Codex App Server exited with code ${code}`
								: undefined));
				this.finishTurn({ aborted: this.abortRequested, errorMessage: errMsg });
			}
		});

		try {
			await transport.request("initialize", {
				clientInfo: { name: "hasilan-code", title: "Hasilan Code", version: "0.1.0" },
				capabilities: { experimentalApi: true },
			});

			// Refresh Codex catalog if missing or if the session still holds legacy "default".
			if (config.models.length === 0 || this.modelId === "default") {
				try {
					const contextWindowById = new Map<string, number>();
					for (const existing of config.models) {
						if (existing.contextWindow) contextWindowById.set(existing.id, existing.contextWindow);
					}
					const discovered = await listCodexModelsFromTransport(transport, contextWindowById);
					if (discovered.length > 0) {
						this.options.onModelsDiscovered?.(discovered);
						if (this.modelId === "default") {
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

			const approvalPolicy = this.approvalMode === "auto" ? "never" : "on-request";
			const modelOverride = this.modelId === "default" ? null : this.modelId;

			if (this.threadId) {
				try {
					const resumed = asRecord(
						await transport.request("thread/resume", {
							threadId: this.threadId,
							cwd: this.options.cwd,
							model: modelOverride,
							...(this.serviceTier ? { serviceTier: this.serviceTier } : {}),
							approvalPolicy,
							sandbox: config.sandbox,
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
					...(this.serviceTier ? { serviceTier: this.serviceTier } : {}),
					approvalPolicy,
					sandbox: config.sandbox,
				}),
			);
			const threadObj = asRecord(started?.thread);
			const newId = typeof threadObj?.id === "string" ? threadObj.id : "";
			if (!newId) throw new Error("Codex App Server did not return a thread id");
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

		for (const attachment of attachments) {
			const absPath = resolve(this.options.cwd, attachment.path);
			if (isVisionImage(attachment.mimeType) && existsSync(absPath)) {
				input.push({ type: "localImage", path: absPath });
			} else {
				extraRefs.push(absPath);
			}
		}

		const root = this.cwdRealPath ?? (await realpath(this.options.cwd).catch(() => resolve(this.options.cwd)));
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

	private resolveTurnHandoff(suppressUserEntry?: boolean): string | undefined {
		const goalSection = extractActiveGoalSection(this.options.getRuntimeSections?.());
		if (this.pendingHandoff) {
			this.lastRuntimeGoalSection = goalSection;
			return this.pendingHandoff;
		}
		if (!suppressUserEntry && goalSection && goalSection !== this.lastRuntimeGoalSection) {
			this.lastRuntimeGoalSection = goalSection;
			return `<session_runtime_context>\n${goalSection}\n</session_runtime_context>`;
		}
		if (!goalSection) {
			this.lastRuntimeGoalSection = undefined;
		}
		return undefined;
	}

	private async startSingleTurn(rawText: string, options?: { suppressUserEntry?: boolean }): Promise<void> {
		if (!this.transport || !this.threadId) throw new Error("Codex App Server session is not connected");
		this.lastTurnError = undefined;
		this.sawAgentMessageInTurn = false;
		this.commandOutputBuffers.clear();
		this.fileChangeOutputBuffers.clear();
		this.mcpProgressBuffers.clear();

		const { text: strippedText } = parseAttachmentPrompt(rawText);
		const reviewTarget = !options?.suppressUserEntry ? parseCodexReviewCommand(strippedText) : undefined;
		const planCommand =
			!options?.suppressUserEntry && !reviewTarget ? parseCodexPlanCommand(strippedText) : undefined;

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
		this.activeTurn = new ExternalTurnSession({
			emit: (event) => this.emit(event),
			manager: this.options.manager,
			provider: CODEX_APP_SERVER_PROVIDER,
			modelId: this.modelId,
			api: "codex-app-server",
		});
		this.idlePromise = new Promise<void>((resolvePromise) => {
			this.resolveIdle = resolvePromise;
		});
		if (!options?.suppressUserEntry) {
			this.activeTurn.beginUserPrompt(rawText, images);
		} else {
			this.activeTurn.beginSyntheticTurn();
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
							...(this.modelId !== "default" ? { model: this.modelId } : {}),
							...(effort ? { effort } : {}),
							...(this.serviceTier
								? { serviceTier: this.serviceTier }
								: this.serviceTierExplicitlyCleared
									? { serviceTier: null }
									: {}),
							approvalPolicy,
							sandboxPolicy: planCommand
								? { type: "readOnly" }
								: sandboxPolicyFor(this.options.config.sandbox, this.options.cwd),
						}),
					);
			const turnRec = asRecord(response?.turn);
			if (typeof turnRec?.id === "string" && turnRec.id) {
				this.activeTurnId = turnRec.id;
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
			const { input } = await this.buildUserInput(text);
			await this.transport.request("turn/steer", {
				threadId: this.threadId,
				expectedTurnId: this.activeTurnId,
				input,
			});
			return;
		}
		this.followUpQueue.push({ inputId, text });
		this.emit({
			type: "queue_update",
			steering: [],
			followUp: this.followUpQueue.map((entry) => entry.text),
		});
	}

	async injectContext(injection: ContextInjection, activeOnly = false): Promise<boolean> {
		if (activeOnly && (!this.activeTurn || !this.activeTurnId || !this.threadId || !this.transport)) {
			return false;
		}
		this.options.manager.appendCustomMessageEntry(CONTEXT_INJECTION_CUSTOM_TYPE, injection.content, true, injection);
		if (this.activeTurn && this.activeTurnId && this.threadId && this.transport) {
			await this.transport.request("turn/steer", {
				threadId: this.threadId,
				expectedTurnId: this.activeTurnId,
				input: [{ type: "text", text: injection.content }],
			});
			return true;
		}
		this.pendingContextInjections.push(injection.content);
		return true;
	}

	async resumeContext(): Promise<void> {
		const runtimeSections = this.options.getRuntimeSections?.() ?? [];
		const parts = [...this.pendingContextInjections.splice(0)];
		const promptText = buildExternalResumePrompt(parts, runtimeSections);
		if (!promptText) return;
		this.lastRuntimeGoalSection = extractActiveGoalSection(runtimeSections);
		this.abortRequested = false;
		await this.ensureReady();
		await this.startSingleTurn(promptText, { suppressUserEntry: true });
	}

	hasQueuedInput(inputId: string): boolean {
		return this.followUpQueue.some((entry) => entry.inputId === inputId);
	}

	mutateQueuedInput(inputId: string, action: PendingInputAction): boolean {
		const index = this.followUpQueue.findIndex((entry) => entry.inputId === inputId);
		if (index === -1) return false;
		if (action.type === "delete") {
			this.followUpQueue.splice(index, 1);
		} else if (action.type === "edit") {
			this.followUpQueue[index] = { inputId, text: action.text };
		} else if (action.type === "sendNow") {
			const [entry] = this.followUpQueue.splice(index, 1);
			if (entry && this.activeTurn && this.activeTurnId && this.threadId && this.transport) {
				void this.deliverInput(entry.text, "steer", entry.inputId).catch(() => undefined);
			}
		}
		this.emit({
			type: "queue_update",
			steering: [],
			followUp: this.followUpQueue.map((entry) => entry.text),
		});
		return true;
	}

	async abort(): Promise<void> {
		this.abortRequested = true;
		this.followUpQueue.length = 0;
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
			}
		}
		if (this.pendingCompaction) {
			this.failCompaction("コンテキスト圧縮が中断されました。", true);
		}
	}

	async waitForIdle(): Promise<void> {
		for (;;) {
			await this.idlePromise;
			if (this.abortRequested || this.followUpQueue.length === 0 || this.disposed) break;
			const next = this.followUpQueue.shift();
			this.emit({
				type: "queue_update",
				steering: [],
				followUp: this.followUpQueue.map((entry) => entry.text),
			});
			if (!next) break;
			await this.startSingleTurn(next.text);
		}
	}

	clearQueue(): unknown {
		const cleared = [...this.followUpQueue];
		this.followUpQueue.length = 0;
		this.emit({ type: "queue_update", steering: [], followUp: [] });
		return cleared;
	}

	getActiveToolNames(): string[] {
		return ["bash", "edit", "read", "write", "web_search"];
	}

	getCompactionLimits(): { reserveTokens: number; maxContextTokens?: number } {
		const window = this.contextUsage?.contextWindow ?? this.modelContextWindow;
		return {
			reserveTokens: Math.max(16_384, Math.round(window * 0.05)),
		};
	}

	getContextUsage(): ContextUsageSnapshot | undefined {
		return this.contextUsage;
	}

	async compact(_customInstructions?: string): Promise<CompactionSummaryResponse> {
		if (this.disposed) throw new Error("Codex App Server セッションは終了しています。");
		if (this.activeTurn) throw new Error("実行中の会話は圧縮できません。完了または停止してから実行してください。");
		if (this.pendingCompaction) throw new Error("コンテキスト圧縮を実行中です。");
		if (!this.threadId) {
			throw new Error("Codex スレッドがまだ開始されていません。メッセージを1回送信してから圧縮してください。");
		}
		this.abortRequested = false;
		await this.ensureReady();
		if (!this.transport || this.transport.isClosed || !this.threadId) {
			throw new Error("Codex App Server に接続できませんでした。");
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

	getServiceTier(): string | undefined {
		return this.serviceTier;
	}

	setServiceTier(tier: string | undefined): void {
		const next = tier?.trim() || undefined;
		this.serviceTierExplicitlyCleared = next === undefined && this.serviceTier !== undefined;
		this.serviceTier = next;
	}

	getAvailableCommands(): readonly ExternalSlashCommand[] {
		return [...CODEX_BUILTIN_COMMANDS, ...this.discoveredSkills];
	}

	async setModel(selection: ModelSelection): Promise<void> {
		this.modelId = selection.id;
		const nextWindow = this.options.getModelWindow?.(selection.id);
		if (nextWindow && nextWindow > 0) this.modelContextWindow = nextWindow;
	}

	dispose(): void {
		this.disposed = true;
		this.abortRequested = true;
		this.followUpQueue.length = 0;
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
		this.resolveIdle?.();
		this.resolveIdle = undefined;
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
			if (this.pendingCompaction && typeof turnObj?.id === "string" && turnObj.id) {
				this.pendingCompaction.turnId = turnObj.id;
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
			const next = (this.commandOutputBuffers.get(itemId) ?? "") + delta;
			this.commandOutputBuffers.set(itemId, next);
			turn.updateTool(itemId, "bash", { text: next });
			return;
		}

		if (method === "item/fileChange/outputDelta") {
			const itemId = typeof rec?.itemId === "string" ? rec.itemId : "";
			const delta = typeof rec?.delta === "string" ? rec.delta : "";
			if (!itemId || !delta) return;
			const next = (this.fileChangeOutputBuffers.get(itemId) ?? "") + delta;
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
			this.mcpProgressBuffers.set(itemId, lines);
			turn.updateTool(itemId, undefined, { text: lines.join("\n") });
			return;
		}

		if (method === "turn/plan/updated") {
			const text = summarizePlanSteps(rec?.plan, typeof rec?.explanation === "string" ? rec.explanation : undefined);
			if (text) turn.setFinalThinking(`plan:${typeof rec?.turnId === "string" ? rec.turnId : "current"}`, text);
			return;
		}

		if (method === "item/started") {
			const item = asRecord(rec?.item);
			if (!item || typeof item.id !== "string") return;
			switch (item.type) {
				case "commandExecution":
					turn.startTool(item.id, "bash", {
						command: typeof item.command === "string" ? item.command : "",
						...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
					});
					return;
				case "fileChange":
					turn.startTool(item.id, "edit", { changes: item.changes });
					return;
				case "mcpToolCall":
					turn.startTool(
						item.id,
						typeof item.tool === "string"
							? item.tool
							: typeof item.server === "string"
								? item.server
								: "mcp_tool",
						item.arguments,
					);
					return;
				case "dynamicToolCall":
					turn.startTool(item.id, typeof item.tool === "string" ? item.tool : "dynamic_tool", item.arguments);
					return;
				case "webSearch":
					turn.startTool(item.id, "web_search", { query: item.query });
					return;
				case "collabAgentToolCall":
					turn.startTool(item.id, typeof item.tool === "string" ? item.tool : "collab", {
						prompt: item.prompt,
						model: item.model,
					});
					return;
				case "subAgentActivity":
					turn.startTool(item.id, "subagent", {
						kind: item.kind,
						agentPath: item.agentPath,
						...(typeof item.model === "string" ? { model: item.model } : {}),
					});
					return;
				case "imageView":
					turn.startTool(item.id, "read", { path: item.path });
					return;
				case "imageGeneration":
					turn.startTool(item.id, "image_generation", {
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
					turn.endTool(
						item.id,
						typeof item.tool === "string" ? item.tool : "mcp_tool",
						item.error ?? item.result ?? {},
						isError,
					);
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
				case "collabAgentToolCall":
					turn.endTool(
						item.id,
						typeof item.tool === "string" ? item.tool : "collab",
						{
							status: item.status,
							receiverThreadIds: item.receiverThreadIds,
							agentsStates: item.agentsStates,
						},
						item.status === "failed",
					);
					return;
				case "subAgentActivity":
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
			const status = typeof turnObj?.status === "string" ? turnObj.status : "completed";
			const errorMsg = asRecord(turnObj?.error)?.message;
			if (status === "interrupted" || this.abortRequested) {
				this.finishTurn({ aborted: true });
			} else if (status === "failed") {
				this.finishTurn({
					aborted: false,
					errorMessage: typeof errorMsg === "string" ? errorMsg : (this.lastTurnError ?? "Codex turn failed"),
				});
			} else {
				this.finishTurn({ aborted: false });
			}
		}
	}

	private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
		const rec = asRecord(params);
		const signal = this.activeTurnAbort?.signal;

		if (method === "item/commandExecution/requestApproval") {
			if (this.approvalMode === "auto") return { decision: "accept" };
			const command = typeof rec?.command === "string" ? rec.command : undefined;
			const cwd = typeof rec?.cwd === "string" ? rec.cwd : undefined;
			const reason = typeof rec?.reason === "string" ? rec.reason : undefined;
			const choices: ExternalApprovalChoice[] = [
				{ id: "accept", label: "1回許可", kind: "allow_once" },
				{ id: "acceptForSession", label: "セッション中許可", kind: "allow_always" },
				{ id: "decline", label: "拒否して続行", kind: "reject_once" },
				{ id: "cancel", label: "中断", kind: "reject_always" },
			];
			const outcome = await this.options.surfaces.requestExternalDecision(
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
			if (this.approvalMode === "auto" || this.approvalMode === "auto-edits") return { decision: "accept" };
			const grantRoot = typeof rec?.grantRoot === "string" ? rec.grantRoot : undefined;
			const reason = typeof rec?.reason === "string" ? rec.reason : undefined;
			const choices: ExternalApprovalChoice[] = [
				{ id: "accept", label: "1回許可", kind: "allow_once" },
				{ id: "acceptForSession", label: "セッション中許可", kind: "allow_always" },
				{ id: "decline", label: "拒否して続行", kind: "reject_once" },
				{ id: "cancel", label: "中断", kind: "reject_always" },
			];
			const outcome = await this.options.surfaces.requestExternalDecision(
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "file_change",
					title: "ファイル変更の承認",
					...(reason ? { reason } : {}),
					...(grantRoot ? { paths: [grantRoot] } : {}),
					choices,
				},
				signal,
			);
			return { decision: outcome.status === "choice" ? outcome.choiceId : "cancel" };
		}

		if (method === "item/permissions/requestApproval") {
			if (this.approvalMode === "auto") {
				return { permissions: rec?.permissions ?? {}, scope: "turn" };
			}
			const reason = typeof rec?.reason === "string" ? rec.reason : undefined;
			const outcome = await this.options.surfaces.requestExternalDecision(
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
			const outcome = await this.options.surfaces.requestExternalDecision(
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
			const serverName = typeof rec?.serverName === "string" && rec.serverName ? rec.serverName : "MCP Server";
			const message = typeof rec?.message === "string" && rec.message ? rec.message : `${serverName} からの入力要求`;
			const mode = typeof rec?.mode === "string" ? rec.mode : "";
			if (mode === "url") {
				const url = typeof rec?.url === "string" ? rec.url : undefined;
				const outcome = await this.options.surfaces.requestExternalDecision(
					this.options.sessionId,
					{
						runtime: "codex-app-server",
						requestKind: "permission",
						title: `${serverName}: 外部認証の確認`,
						reason: url ? `${message}\n${url}` : message,
						choices: [
							{ id: "accept", label: "承認", kind: "allow_once" },
							{ id: "decline", label: "拒否", kind: "reject_once" },
							{ id: "cancel", label: "中断", kind: "reject_always" },
						],
					},
					signal,
				);
				const action =
					outcome.status === "choice" &&
					(outcome.choiceId === "accept" || outcome.choiceId === "decline" || outcome.choiceId === "cancel")
						? outcome.choiceId
						: "cancel";
				return { action, content: null, _meta: null };
			}
			const fields = buildElicitationQuestions(rec?.requestedSchema);
			if (fields.length > 0) {
				const outcome = await this.options.surfaces.requestExternalDecision(
					this.options.sessionId,
					{
						runtime: "codex-app-server",
						requestKind: "user_input",
						title: `${serverName}: 追加入力`,
						reason: message,
						questions: fields.map((f) => f.question),
					},
					signal,
				);
				if (outcome.status !== "answers") {
					return { action: "decline", content: null, _meta: null };
				}
				const content: Record<string, unknown> = {};
				for (const field of fields) {
					const raw = outcome.answers[field.question.id]?.[0];
					if (raw !== undefined && raw !== "") {
						content[field.question.id] = coerceElicitationValue(raw, field.schemaType);
					}
				}
				return { action: "accept", content, _meta: null };
			}
			const outcome = await this.options.surfaces.requestExternalDecision(
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: "permission",
					title: `${serverName}: 確認`,
					reason: message,
					choices: [
						{ id: "accept", label: "承認", kind: "allow_once" },
						{ id: "decline", label: "拒否", kind: "reject_once" },
						{ id: "cancel", label: "中断", kind: "reject_always" },
					],
				},
				signal,
			);
			const action =
				outcome.status === "choice" &&
				(outcome.choiceId === "accept" || outcome.choiceId === "decline" || outcome.choiceId === "cancel")
					? outcome.choiceId
					: "cancel";
			return { action, content: action === "accept" ? {} : null, _meta: null };
		}

		if (method === "execCommandApproval" || method === "applyPatchApproval") {
			const isPatch = method === "applyPatchApproval";
			if (this.approvalMode === "auto" || (this.approvalMode === "auto-edits" && isPatch)) {
				return { decision: "approved" };
			}
			const outcome = await this.options.surfaces.requestExternalDecision(
				this.options.sessionId,
				{
					runtime: "codex-app-server",
					requestKind: isPatch ? "file_change" : "command",
					title: isPatch ? "パッチ適用の承認" : "コマンド実行の承認",
					...(typeof rec?.reason === "string" ? { reason: rec.reason } : {}),
					...(typeof rec?.cwd === "string" ? { cwd: rec.cwd } : {}),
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
