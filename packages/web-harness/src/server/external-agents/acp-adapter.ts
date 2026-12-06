import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@hasilan-code/pi-ai";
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
	type AcpAgentConfig,
	type AcpConfigOption,
	type AcpModeOption,
	acpProviderId,
	type ExternalApprovalMode,
	type ExternalModelConfig,
	type ExternalSlashCommand,
} from "../../shared/external-agents.ts";
import type { ExternalApprovalChoice, ExternalApprovalQuestion } from "../../shared/surfaces.ts";
import type { ContextUsageSnapshot, ExecutionAdapter, ModelSelection } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import { JsonRpcResponseError, JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";
import {
	asRecord,
	buildExternalContextHandoff,
	buildExternalResumePrompt,
	ExternalTurnSession,
	extractActiveGoalSection,
	loadAcpMcpServers,
	parseAcpAvailableCommands,
	parseAcpPromptUsage,
	parseAcpSessionDiscovery,
} from "./message-builder.ts";

interface QueuedFollowUp {
	inputId: string;
	text: string;
	suppressUserEntry?: boolean;
}

interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

interface ManagedTerminal {
	child: ChildProcessWithoutNullStreams;
	output: string;
	truncated: boolean;
	byteLimit: number;
	exitStatus: { exitCode: number | null; signal: string | null } | null;
	waiters: Array<(status: { exitCode: number | null; signal: string | null }) => void>;
}

const DEFAULT_TERMINAL_OUTPUT_BYTES = 256 * 1024;
const MAX_EMBEDDED_MENTION_BYTES = 128 * 1024;
const MAX_MENTION_RESOURCES = 10;

const MENTION_MIME_BY_EXT: Record<string, string> = {
	".ts": "text/typescript",
	".tsx": "text/typescript",
	".mts": "text/typescript",
	".js": "text/javascript",
	".jsx": "text/javascript",
	".mjs": "text/javascript",
	".cjs": "text/javascript",
	".json": "application/json",
	".md": "text/markdown",
	".css": "text/css",
	".html": "text/html",
	".xml": "application/xml",
	".yaml": "text/yaml",
	".yml": "text/yaml",
	".toml": "text/plain",
	".py": "text/x-python",
	".rs": "text/x-rust",
	".go": "text/x-go",
	".sh": "text/x-shellscript",
	".sql": "text/x-sql",
};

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

export interface AcpAdapterOptions {
	sessionId: string;
	agentDir?: string;
	cwd: string;
	agent: AcpAgentConfig;
	modelId: string;
	contextWindow?: number;
	thinkingLevel?: ThinkingLevel;
	externalMode?: string;
	approvalMode: ExternalApprovalMode;
	externalThreadId?: string;
	role?: string;
	systemPrompt?: string;
	manager: SessionManager;
	surfaces: SurfaceManager;
	readAttachments?: (attachments: PromptAttachment[]) => Promise<ImageContent[]>;
	getRuntimeSections?: () => readonly string[];
	onThreadId?: (sessionId: string) => void;
	onModelResolved?: (modelId: string) => void;
	onModeChanged?: (modeId: string) => void;
	onConfigOptionsUpdated?: (options: readonly AcpConfigOption[]) => void;
	onTitleUpdated?: (title: string) => void;
	onDiscovery?: (discovery: {
		models: ExternalModelConfig[];
		modelConfigId?: string;
		thoughtConfigId?: string;
		modeConfigId?: string;
		modes?: AcpModeOption[];
		defaultModeId?: string;
		configOptions?: AcpConfigOption[];
		commands?: ExternalSlashCommand[];
	}) => void;
	onCommandsUpdated?: (commands: readonly ExternalSlashCommand[]) => void;
}

function isInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
	const rel = relative(rootRealPath, candidateRealPath);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveConfinedPath(rootRealPath: string, rawPath: string): Promise<string> {
	if (!rawPath || typeof rawPath !== "string") {
		throw new JsonRpcResponseError(-32602, "Path is required");
	}
	const resolved = resolve(rootRealPath, rawPath);
	// Walk up to deepest existing ancestor to safely catch symlinks pointing outside workspace root.
	let probe = resolved;
	const missingSegments: string[] = [];
	for (;;) {
		try {
			const real = await realpath(probe);
			const candidate = missingSegments.reduceRight((acc, segment) => resolve(acc, segment), real);
			if (!isInsideRoot(rootRealPath, candidate)) {
				throw new JsonRpcResponseError(-32001, `Path escapes workspace root: ${rawPath}`);
			}
			return candidate;
		} catch (error) {
			if (error instanceof JsonRpcResponseError) throw error;
			const parent = dirname(probe);
			if (parent === probe) {
				throw new JsonRpcResponseError(-32001, `Invalid path: ${rawPath}`);
			}
			missingSegments.push(probe.slice(parent.length + 1).replace(/^[\\/]+/, ""));
			probe = parent;
		}
	}
}

function normalizeAcpToolName(kind: unknown, title: unknown, name: unknown): string {
	if (typeof name === "string" && name.trim()) return name.trim();
	if (typeof kind === "string") {
		if (kind === "execute") return "bash";
		if (kind === "read") return "read";
		if (kind === "edit" || kind === "delete" || kind === "move") return "edit";
		if (kind === "search") return "grep";
		if (kind === "fetch") return "web_search";
	}
	if (typeof title === "string" && title.trim()) return title.trim().slice(0, 60);
	return "tool";
}

function extractAcpToolArgs(
	update: Record<string, unknown>,
	fallbackPaths?: readonly string[],
): Record<string, unknown> | undefined {
	const rawInput = asRecord(update.rawInput);
	const args: Record<string, unknown> = rawInput ? { ...rawInput } : {};

	if (typeof args.path !== "string" || !args.path.trim()) {
		const candidate =
			(typeof args.filePath === "string" && args.filePath.trim() ? args.filePath.trim() : undefined) ??
			(typeof args.file_path === "string" && args.file_path.trim() ? args.file_path.trim() : undefined);
		if (candidate) args.path = candidate;
	}
	if (typeof args.command !== "string" || !args.command.trim()) {
		if (typeof args.cmd === "string" && args.cmd.trim()) args.command = args.cmd.trim();
	}
	if (Array.isArray(update.locations) && update.locations.length > 0) {
		if (args.locations === undefined) args.locations = update.locations;
		if (typeof args.path !== "string" || !args.path.trim()) {
			const firstLoc = update.locations
				.map((loc) => asRecord(loc)?.path)
				.find((path): path is string => typeof path === "string" && path.trim().length > 0);
			if (firstLoc) args.path = firstLoc.trim();
		}
	}
	if ((typeof args.path !== "string" || !args.path.trim()) && fallbackPaths?.length) {
		const firstPath = fallbackPaths.find((path) => path.trim().length > 0);
		if (firstPath) args.path = firstPath.trim();
	}
	if (typeof update.title === "string" && update.title.trim() && args.title === undefined) {
		args.title = update.title.trim();
	}
	if (typeof update.kind === "string" && update.kind.trim() && args.kind === undefined) {
		args.kind = update.kind.trim();
	}

	return Object.keys(args).length > 0 ? args : undefined;
}

function extractAcpToolDetails(
	update: Record<string, unknown>,
	terminals: Map<string, ManagedTerminal>,
): {
	text: string;
	paths: string[];
	diff: string;
	content?: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>;
} {
	const texts: string[] = [];
	const diffs: string[] = [];
	const paths: string[] = [];
	const images: Array<{ type: "image"; mimeType: string; data: string }> = [];

	if (Array.isArray(update.locations)) {
		for (const loc of update.locations) {
			const rec = asRecord(loc);
			if (typeof rec?.path === "string" && rec.path) paths.push(rec.path);
		}
	}

	if (Array.isArray(update.content)) {
		for (const entry of update.content) {
			const item = asRecord(entry);
			if (!item) continue;
			if (item.type === "content") {
				const inner = asRecord(item.content);
				if (inner?.type === "text" && typeof inner.text === "string" && inner.text) {
					texts.push(inner.text);
				} else if (
					inner?.type === "image" &&
					typeof inner.data === "string" &&
					typeof inner.mimeType === "string" &&
					/^image\/(png|jpeg|webp|gif)$/.test(inner.mimeType)
				) {
					images.push({ type: "image", mimeType: inner.mimeType, data: inner.data });
				} else if (inner?.type === "resource_link" && typeof inner.uri === "string") {
					const name = typeof inner.name === "string" && inner.name ? inner.name : inner.uri;
					texts.push(`[${name}](${inner.uri})`);
				} else if (inner?.type === "resource") {
					const res = asRecord(inner.resource);
					if (typeof res?.text === "string" && res.text) texts.push(res.text);
					else if (typeof res?.uri === "string") texts.push(res.uri);
				}
			} else if (item.type === "diff") {
				const filePath = typeof item.path === "string" ? item.path : "";
				if (filePath && !paths.includes(filePath)) paths.push(filePath);
				const oldText = typeof item.oldText === "string" ? item.oldText : "";
				const newText = typeof item.newText === "string" ? item.newText : "";
				diffs.push(
					[
						filePath ? `--- ${filePath}` : "---",
						filePath ? `+++ ${filePath}` : "+++",
						...(oldText ? oldText.split("\n").map((l) => `-${l}`) : []),
						...(newText ? newText.split("\n").map((l) => `+${l}`) : []),
					].join("\n"),
				);
			} else if (item.type === "terminal" && typeof item.terminalId === "string") {
				const term = terminals.get(item.terminalId);
				if (term?.output) texts.push(term.output);
			}
		}
	}

	if (texts.length === 0 && update.rawOutput !== undefined) {
		texts.push(typeof update.rawOutput === "string" ? update.rawOutput : JSON.stringify(update.rawOutput, null, 2));
	}
	const joinedText = texts.join("\n");
	const content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }> = [
		...(joinedText ? [{ type: "text" as const, text: joinedText }] : []),
		...images,
	];
	return {
		text: joinedText,
		paths,
		diff: diffs.join("\n").slice(0, 12_000),
		...(images.length > 0 ? { content } : {}),
	};
}

function truncateToUtf8ByteLimit(text: string, limit: number): { output: string; truncated: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= limit) return { output: text, truncated: false };
	// Keep tail within byte limit and slice cleanly on valid UTF-8 boundary.
	let start = buf.length - limit;
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
	return { output: buf.subarray(start).toString("utf8"), truncated: true };
}

export class AcpAgentAdapter implements ExecutionAdapter {
	private readonly options: AcpAdapterOptions;
	private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
	private readonly followUpQueue: QueuedFollowUp[] = [];
	private readonly pendingContextInjections: string[] = [];
	private readonly rememberedChoices = new Map<string, string>();
	private readonly terminals = new Map<string, ManagedTerminal>();
	private readonly toolNamesById = new Map<string, string>();
	private readonly pendingConfigOverrides = new Map<string, string | boolean>();
	private transport?: JsonRpcStdioTransport;
	private initPromise?: Promise<void>;
	private cwdRealPath?: string;
	private acpSessionId?: string;
	private modelId: string;
	private currentServerModelId?: string;
	private modelConfigId?: string;
	private thoughtConfigId?: string;
	private thoughtValueMap: Partial<Record<ThinkingLevel, string>> = {};
	private thinkingLevel: ThinkingLevel;
	private currentServerThoughtLevel?: ThinkingLevel;
	private modeConfigId?: string;
	private availableModes: AcpModeOption[];
	private externalMode?: string;
	private currentServerModeId?: string;
	private extraConfigOptions: AcpConfigOption[];
	private availableCommands: ExternalSlashCommand[];
	private readonly modelContextWindow: number;
	private approvalMode: ExternalApprovalMode;
	private canLoadSession = false;
	private canResumeSession = false;
	private canForkSession = false;
	private canCloseSession = false;
	private canDeleteSession = false;
	private supportsImages = false;
	private supportsAudio = false;
	private supportsEmbeddedContext = false;
	private supportsMcpHttp = false;
	private supportsMcpSse = false;
	private supportsSteering = false;
	private suppressReplayUpdates = false;
	private pendingHandoff?: string;
	private lastRuntimeGoalSection?: string;
	private activeTurn?: ExternalTurnSession;
	private activeTurnAbort?: AbortController;
	private runningTurn = false;
	private compacting = false;
	private idlePromise: Promise<void> = Promise.resolve();
	private resolveIdle?: () => void;
	private abortRequested = false;
	private lastTurnError?: string;
	private contextUsage?: ContextUsageSnapshot;
	private disposed = false;

	constructor(options: AcpAdapterOptions) {
		this.options = options;
		this.acpSessionId = options.externalThreadId;
		this.modelId = options.modelId;
		this.modelConfigId = options.agent.modelConfigId;
		this.thoughtConfigId = options.agent.thoughtConfigId;
		this.thinkingLevel = options.thinkingLevel ?? "off";
		this.modeConfigId = options.agent.modeConfigId;
		this.availableModes = options.agent.modes ? structuredClone(options.agent.modes) : [];
		this.externalMode = options.externalMode ?? options.agent.defaultModeId;
		this.extraConfigOptions = options.agent.configOptions ? structuredClone(options.agent.configOptions) : [];
		this.availableCommands = options.agent.commands ? [...options.agent.commands] : [];
		this.modelContextWindow = options.contextWindow ?? 200_000;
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
				// Isolate listener failures.
			}
		}
	}

	setApprovalMode(mode: ExternalApprovalMode): void {
		this.approvalMode = mode;
	}

	private async ensureSession(): Promise<void> {
		if (this.disposed) throw new Error("ACP adapter is disposed");
		if (this.transport && !this.transport.isClosed && this.acpSessionId) return;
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
		this.cwdRealPath = await realpath(this.options.cwd).catch(() => resolve(this.options.cwd));
		const transport = new JsonRpcStdioTransport({
			command: this.options.agent.command,
			args: this.options.agent.args,
			cwd: this.cwdRealPath,
			env: this.options.agent.env,
			omitJsonrpcHeader: false,
			defaultTimeoutMs: 60_000,
		});
		this.transport = transport;
		transport.onNotification((method, params) => this.handleNotification(method, params));
		transport.onRequest((method, params) => this.handleAgentRequest(method, params));
		transport.onClose(({ code, signal, error }) => {
			if (this.transport !== transport) return;
			this.transport = undefined;
			if (this.runningTurn && this.activeTurn) {
				const errMsg = this.abortRequested
					? undefined
					: (error?.message ??
						(signal
							? `ACP agent terminated (${signal})`
							: code && code !== 0
								? `ACP agent exited with code ${code}`
								: undefined));
				this.finishTurn({ aborted: this.abortRequested, errorMessage: errMsg });
			}
		});

		try {
			const init = asRecord(
				await transport.request("initialize", {
					protocolVersion: 1,
					clientCapabilities: {
						fs: { readTextFile: true, writeTextFile: true },
						terminal: true,
						elicitation: { form: {}, url: {} },
						auth: { terminal: true },
						_meta: { "terminal-auth": true },
					},
					clientInfo: { name: "hasilan-code", title: "Hasilan Code", version: "0.1.0" },
				}),
			);
			const caps = asRecord(init?.agentCapabilities);
			this.canLoadSession = caps?.loadSession === true;
			const sessionCaps = asRecord(caps?.sessionCapabilities ?? caps?.session_capabilities);
			this.canResumeSession = Boolean(sessionCaps?.resume);
			this.canForkSession = Boolean(sessionCaps?.fork);
			this.canCloseSession = Boolean(sessionCaps?.close);
			this.canDeleteSession = Boolean(sessionCaps?.delete);
			const promptCaps = asRecord(caps?.promptCapabilities);
			this.supportsImages = promptCaps?.image === true;
			this.supportsAudio = promptCaps?.audio === true;
			this.supportsEmbeddedContext = promptCaps?.embeddedContext === true;
			const mcpCaps = asRecord(caps?.mcpCapabilities);
			this.supportsMcpHttp = mcpCaps?.http === true;
			this.supportsMcpSse = mcpCaps?.sse === true;
			this.supportsSteering =
				asRecord(asRecord(caps?._meta)?.steering)?.supported === true ||
				asRecord(asRecord(init?._meta)?.steering)?.supported === true;

			const mcpServers = await loadAcpMcpServers(this.options.agentDir, this.cwdRealPath, {
				http: this.supportsMcpHttp,
				sse: this.supportsMcpSse,
			});

			const storedSessionId = this.acpSessionId;
			if (storedSessionId && this.canLoadSession) {
				this.suppressReplayUpdates = true;
				try {
					const loaded = asRecord(
						await transport.request("session/load", {
							sessionId: storedSessionId,
							cwd: this.cwdRealPath,
							mcpServers,
						}),
					);
					this.pendingHandoff = undefined;
					if (loaded) this.applyDiscoveryPayload(loaded);
					await this.applyPendingSelections(transport, storedSessionId);
					this.options.onThreadId?.(storedSessionId);
					return;
				} catch {
					// Fall through to session/resume or fresh session below.
				} finally {
					this.suppressReplayUpdates = false;
				}
			}

			if (storedSessionId && this.canResumeSession) {
				this.suppressReplayUpdates = true;
				try {
					const resumed = asRecord(
						await transport.request("session/resume", {
							sessionId: storedSessionId,
							cwd: this.cwdRealPath,
							mcpServers,
						}),
					);
					this.pendingHandoff = undefined;
					if (resumed) this.applyDiscoveryPayload(resumed);
					await this.applyPendingSelections(transport, storedSessionId);
					this.options.onThreadId?.(storedSessionId);
					return;
				} catch {
					// Fall through to fresh session with handoff below.
				} finally {
					this.suppressReplayUpdates = false;
				}
			}

			this.acpSessionId = undefined;
			this.pendingHandoff = buildExternalContextHandoff(this.options.manager, {
				role: this.options.role,
				systemPrompt: this.options.systemPrompt,
				runtimeSections: this.options.getRuntimeSections?.(),
			});

			const created = asRecord(
				await transport.request("session/new", {
					cwd: this.cwdRealPath,
					mcpServers,
				}),
			);
			const newSessionId = typeof created?.sessionId === "string" ? created.sessionId : "";
			if (!newSessionId) throw new Error("ACP agent did not return a sessionId");
			this.acpSessionId = newSessionId;
			if (created) this.applyDiscoveryPayload(created);
			this.options.onThreadId?.(newSessionId);
			await this.applyPendingSelections(transport, newSessionId);
		} catch (error) {
			if (this.transport === transport) {
				this.transport = undefined;
			}
			transport.dispose();
			throw error;
		}
	}

	private async applyPendingSelections(transport: JsonRpcStdioTransport, sessionId: string): Promise<void> {
		if (this.modelId && this.modelId !== "default" && this.modelId !== this.currentServerModelId) {
			await this.applyModelSelection(transport, sessionId, this.modelId);
		}
		if (this.externalMode && this.externalMode !== this.currentServerModeId) {
			await this.applyModeSelection(transport, sessionId, this.externalMode, false);
		}
		if (
			this.thoughtConfigId &&
			this.thinkingLevel !== this.currentServerThoughtLevel &&
			(this.thinkingLevel !== "off" || this.currentServerThoughtLevel !== undefined)
		) {
			await this.applyThinkingSelection(transport, sessionId, this.thinkingLevel);
		}
		if (this.pendingConfigOverrides.size > 0) {
			const overrides = [...this.pendingConfigOverrides.entries()];
			this.pendingConfigOverrides.clear();
			for (const [configId, value] of overrides) {
				const existing = this.extraConfigOptions.find((opt) => opt.id === configId);
				if (existing && existing.currentValue === value) continue;
				await this.applyConfigOptionSelection(transport, sessionId, configId, value, false);
			}
		}
	}

	private applyDiscoveryPayload(payload: unknown, options?: { isConfigUpdate?: boolean }): void {
		const rec = asRecord(payload);
		const discovery = parseAcpSessionDiscovery(payload, {
			supportsImages: this.supportsImages,
			contextWindow: this.contextUsage?.contextWindow,
		});
		if (discovery.modelConfigId) this.modelConfigId = discovery.modelConfigId;
		if (discovery.modeConfigId) this.modeConfigId = discovery.modeConfigId;
		if (options?.isConfigUpdate) {
			this.thoughtConfigId = discovery.thoughtConfigId;
			this.thoughtValueMap = discovery.thoughtValueMap ?? {};
		} else {
			if (discovery.thoughtConfigId) this.thoughtConfigId = discovery.thoughtConfigId;
			if (discovery.thoughtValueMap) this.thoughtValueMap = discovery.thoughtValueMap;
		}
		if (discovery.currentModelId) this.currentServerModelId = discovery.currentModelId;
		if (discovery.currentThinkingLevel) this.currentServerThoughtLevel = discovery.currentThinkingLevel;
		if (discovery.modes && discovery.modes.length > 0) {
			this.availableModes = discovery.modes;
		}
		if (discovery.currentModeId) {
			this.currentServerModeId = discovery.currentModeId;
			if (!this.externalMode || options?.isConfigUpdate) {
				const changed = this.externalMode !== discovery.currentModeId;
				this.externalMode = discovery.currentModeId;
				if (changed) this.options.onModeChanged?.(discovery.currentModeId);
			}
		}
		const hasRawConfigOptions = Array.isArray(rec?.configOptions);
		if (discovery.configOptions || (options?.isConfigUpdate && hasRawConfigOptions)) {
			this.extraConfigOptions = discovery.configOptions ? [...discovery.configOptions] : [];
			this.options.onConfigOptionsUpdated?.(this.extraConfigOptions);
		}
		if ((this.modelId === "default" || !this.modelId) && (discovery.currentModelId || discovery.models[0]?.id)) {
			const resolved = discovery.currentModelId ?? discovery.models[0]!.id;
			this.modelId = resolved;
			this.options.onModelResolved?.(resolved);
		}
		if (
			!options?.isConfigUpdate &&
			(discovery.models.length > 0 ||
				discovery.modelConfigId ||
				discovery.thoughtConfigId ||
				discovery.modeConfigId ||
				(discovery.modes && discovery.modes.length > 0) ||
				(discovery.configOptions && discovery.configOptions.length > 0))
		) {
			this.options.onDiscovery?.({
				models: discovery.models,
				modelConfigId: this.modelConfigId,
				thoughtConfigId: this.thoughtConfigId,
				modeConfigId: this.modeConfigId,
				...(this.availableModes.length > 0 ? { modes: this.availableModes } : {}),
				...(discovery.currentModeId ? { defaultModeId: discovery.currentModeId } : {}),
				...(this.extraConfigOptions.length > 0 ? { configOptions: this.extraConfigOptions } : {}),
			});
		}
	}

	private async applyModelSelection(
		transport: JsonRpcStdioTransport,
		sessionId: string,
		modelId: string,
	): Promise<void> {
		if (!modelId || modelId === "default") return;
		if (this.modelConfigId) {
			try {
				const res = asRecord(
					await transport.request("session/set_config_option", {
						sessionId,
						configId: this.modelConfigId,
						value: modelId,
					}),
				);
				this.currentServerModelId = modelId;
				if (res) this.applyDiscoveryPayload(res, { isConfigUpdate: true });
				return;
			} catch {
				// Fall through to legacy session/set_model for servers with read-only configOptions.
			}
		}
		await transport
			.request("session/set_model", { sessionId, modelId })
			.then(() => {
				this.currentServerModelId = modelId;
			})
			.catch(() => undefined);
	}

	private async applyModeSelection(
		transport: JsonRpcStdioTransport,
		sessionId: string,
		modeId: string,
		strict: boolean,
	): Promise<void> {
		if (!modeId) return;
		if (this.modeConfigId) {
			try {
				const res = asRecord(
					await transport.request("session/set_config_option", {
						sessionId,
						configId: this.modeConfigId,
						value: modeId,
					}),
				);
				this.currentServerModeId = modeId;
				if (res) this.applyDiscoveryPayload(res, { isConfigUpdate: true });
				return;
			} catch {
				// Fall through to legacy session/set_mode.
			}
		}
		try {
			await transport.request("session/set_mode", { sessionId, modeId });
			this.currentServerModeId = modeId;
		} catch (error) {
			if (strict) throw error;
		}
	}

	private async applyConfigOptionSelection(
		transport: JsonRpcStdioTransport,
		sessionId: string,
		configId: string,
		value: string | boolean,
		strict: boolean,
	): Promise<void> {
		let res: Record<string, unknown> | undefined;
		try {
			res = asRecord(
				await transport.request("session/set_config_option", {
					sessionId,
					configId,
					value,
				}),
			);
		} catch (error) {
			if (typeof value === "boolean") {
				try {
					res = asRecord(
						await transport.request("session/set_config_option", {
							sessionId,
							configId,
							type: "boolean",
							value,
						}),
					);
				} catch (retryError) {
					if (strict) throw retryError;
					return;
				}
			} else {
				if (strict) throw error;
				return;
			}
		}
		if (res && Array.isArray(res.configOptions)) {
			this.applyDiscoveryPayload(res, { isConfigUpdate: true });
			return;
		}
		this.extraConfigOptions = this.extraConfigOptions.map((opt) =>
			opt.id === configId ? { ...opt, currentValue: value } : opt,
		);
		this.options.onConfigOptionsUpdated?.(this.extraConfigOptions);
	}

	private async applyThinkingSelection(
		transport: JsonRpcStdioTransport,
		sessionId: string,
		level: ThinkingLevel,
	): Promise<void> {
		if (!this.thoughtConfigId) return;
		const wireValue = this.thoughtValueMap[level] ?? level;
		await transport
			.request("session/set_config_option", {
				sessionId,
				configId: this.thoughtConfigId,
				value: wireValue,
			})
			.then((res) => {
				this.currentServerThoughtLevel = level;
				const rec = asRecord(res);
				if (rec) this.applyDiscoveryPayload(rec, { isConfigUpdate: true });
			})
			.catch(() => undefined);
	}

	private async buildPromptBlocks(
		rawText: string,
		handoffPrefix?: string,
	): Promise<{ blocks: unknown[]; images: ImageContent[] }> {
		const { text, attachments } = parseAttachmentPrompt(rawText);
		const images =
			attachments.length && this.options.readAttachments ? await this.options.readAttachments(attachments) : [];
		const promptText = handoffPrefix
			? `${handoffPrefix}\n\n<current_user_message>\n${text || " "}\n</current_user_message>`
			: text || " ";
		const blocks: unknown[] = [{ type: "text", text: promptText }];
		const seenUris = new Set<string>();
		let imageCursor = 0;

		for (const attachment of attachments) {
			const absPath = resolve(this.options.cwd, attachment.path);
			if (isVisionImage(attachment.mimeType)) {
				const img = images[imageCursor++];
				if (img && this.supportsImages) {
					blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
					continue;
				}
			}
			if (this.supportsAudio && attachment.mimeType.startsWith("audio/") && existsSync(absPath)) {
				const info = await stat(absPath).catch(() => undefined);
				if (info?.isFile() && info.size <= 20 * 1024 * 1024) {
					const bytes = await readFile(absPath).catch(() => undefined);
					if (bytes) {
						blocks.push({ type: "audio", mimeType: attachment.mimeType, data: bytes.toString("base64") });
						continue;
					}
				}
			}
			if (existsSync(absPath)) {
				const uri = pathToFileURL(absPath).href;
				seenUris.add(uri);
				blocks.push({
					type: "resource_link",
					uri,
					name: attachment.name,
					mimeType: attachment.mimeType,
				});
			}
		}

		const root = this.cwdRealPath ?? (await realpath(this.options.cwd).catch(() => resolve(this.options.cwd)));
		let mentionCount = 0;
		for (const rawCandidate of extractMentionCandidates(text)) {
			if (mentionCount >= MAX_MENTION_RESOURCES) break;
			const stripped = rawCandidate.replace(/[.,;:!?)\]}>、。]+$/, "");
			const variants = stripped && stripped !== rawCandidate ? [rawCandidate, stripped] : [rawCandidate];
			for (const variant of variants) {
				let confined: string;
				try {
					confined = await resolveConfinedPath(root, variant);
				} catch {
					continue;
				}
				const info = await stat(confined).catch(() => undefined);
				if (!info || (!info.isFile() && !info.isDirectory())) continue;
				const uri = pathToFileURL(confined).href;
				if (seenUris.has(uri)) break;
				seenUris.add(uri);
				mentionCount += 1;
				if (info.isFile() && this.supportsEmbeddedContext && info.size <= MAX_EMBEDDED_MENTION_BYTES) {
					const bytes = await readFile(confined).catch(() => undefined);
					if (bytes && !bytes.includes(0)) {
						blocks.push({
							type: "resource",
							resource: {
								uri,
								mimeType: MENTION_MIME_BY_EXT[extname(confined).toLowerCase()] ?? "text/plain",
								text: bytes.toString("utf8"),
							},
						});
						break;
					}
				}
				blocks.push({
					type: "resource_link",
					uri,
					name: basename(confined),
				});
				break;
			}
		}
		return { blocks, images };
	}

	async prompt(text: string): Promise<void> {
		this.abortRequested = false;
		await this.ensureSession();
		await this.runSingleTurn(text);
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

	private async runSingleTurn(rawText: string, options?: { suppressUserEntry?: boolean }): Promise<void> {
		if (!this.transport || !this.acpSessionId) throw new Error("ACP agent session is not connected");
		this.lastTurnError = undefined;
		const handoffToSend = this.resolveTurnHandoff(options?.suppressUserEntry);
		const { blocks, images } = await this.buildPromptBlocks(rawText, handoffToSend);
		this.pendingHandoff = undefined;
		this.activeTurnAbort = new AbortController();
		this.runningTurn = true;
		this.activeTurn = new ExternalTurnSession({
			emit: (event) => this.emit(event),
			manager: this.options.manager,
			provider: acpProviderId(this.options.agent.id),
			modelId: this.modelId,
			api: "acp",
		});
		this.idlePromise = new Promise<void>((resolve) => {
			this.resolveIdle = resolve;
		});
		if (!options?.suppressUserEntry) {
			this.activeTurn.beginUserPrompt(rawText, images);
		} else {
			this.activeTurn.beginSyntheticTurn();
		}

		// ACP `session/prompt` runs asynchronously for the lifetime of the turn and resolves on completion.
		const transport = this.transport;
		const acpSessionId = this.acpSessionId;
		void transport
			.request("session/prompt", { sessionId: acpSessionId, prompt: blocks }, { timeoutMs: 0 })
			.then((res) => {
				const rec = asRecord(res);
				const promptUsage = parseAcpPromptUsage(rec?.usage);
				if (promptUsage) {
					this.activeTurn?.updateUsage(promptUsage);
				}
				const stopReason = typeof rec?.stopReason === "string" ? rec.stopReason : "end_turn";
				if (stopReason === "cancelled" || this.abortRequested) {
					this.finishTurn({ aborted: true });
				} else if (stopReason === "refusal") {
					this.finishTurn({ aborted: false, errorMessage: "ACP agent refused the request" });
				} else if (stopReason === "max_tokens" || stopReason === "max_turn_requests") {
					this.finishTurn({ aborted: false, stopReason: "length" });
				} else {
					this.finishTurn({ aborted: false });
				}
			})
			.catch((error: unknown) => {
				const msg = error instanceof Error ? error.message : String(error);
				this.finishTurn({ aborted: this.abortRequested, errorMessage: this.abortRequested ? undefined : msg });
			});
	}

	async deliverInput(text: string, mode: "steer" | "followUp", inputId: string): Promise<void> {
		if (
			mode === "steer" &&
			this.runningTurn &&
			this.supportsSteering &&
			this.transport &&
			!this.transport.isClosed &&
			this.acpSessionId
		) {
			try {
				const { blocks } = await this.buildPromptBlocks(text);
				const res = asRecord(
					await this.transport.request(
						"session/steer",
						{ sessionId: this.acpSessionId, prompt: blocks },
						{ timeoutMs: 10_000 },
					),
				);
				if (res?.outcome !== "promptRequired") {
					return;
				}
			} catch {
				// Fall back to sequential followUp queue if steering is rejected.
			}
		}
		this.followUpQueue.push({ inputId, text });
		this.emit({
			type: "queue_update",
			steering: [],
			followUp: this.followUpQueue.map((entry) => entry.text),
		});
	}

	async injectContext(injection: ContextInjection, activeOnly = false): Promise<boolean> {
		if (activeOnly && !this.runningTurn) return false;
		this.options.manager.appendCustomMessageEntry(CONTEXT_INJECTION_CUSTOM_TYPE, injection.content, true, injection);
		if (this.runningTurn) {
			this.followUpQueue.push({ inputId: randomUUID(), text: injection.content, suppressUserEntry: true });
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
		await this.ensureSession();
		await this.runSingleTurn(promptText, { suppressUserEntry: true });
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
		if (this.transport && !this.transport.isClosed && this.acpSessionId) {
			this.transport.notify("session/cancel", { sessionId: this.acpSessionId });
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
				followUp: this.followUpQueue.filter((entry) => !entry.suppressUserEntry).map((entry) => entry.text),
			});
			if (!next) break;
			await this.runSingleTurn(next.text, { suppressUserEntry: next.suppressUserEntry });
		}
	}

	clearQueue(): unknown {
		const cleared = [...this.followUpQueue];
		this.followUpQueue.length = 0;
		this.emit({ type: "queue_update", steering: [], followUp: [] });
		return cleared;
	}

	getActiveToolNames(): string[] {
		return ["bash", "edit", "read", "write", "grep", "web_search"];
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

	getThinkingLevel(): ThinkingLevel {
		return this.thinkingLevel;
	}

	setThinkingLevel(level: ThinkingLevel): void {
		this.thinkingLevel = level;
		if (
			this.transport &&
			!this.transport.isClosed &&
			this.acpSessionId &&
			this.thoughtConfigId &&
			level !== this.currentServerThoughtLevel
		) {
			void this.applyThinkingSelection(this.transport, this.acpSessionId, level);
		}
	}

	getExternalMode(): string | undefined {
		return this.externalMode;
	}

	getAvailableModes(): readonly AcpModeOption[] {
		return this.availableModes;
	}

	async setExternalMode(modeId: string): Promise<void> {
		this.externalMode = modeId;
		if (
			this.transport &&
			!this.transport.isClosed &&
			this.acpSessionId &&
			modeId &&
			modeId !== this.currentServerModeId
		) {
			await this.applyModeSelection(this.transport, this.acpSessionId, modeId, true);
		}
	}

	getConfigOptions(): readonly AcpConfigOption[] {
		return this.extraConfigOptions;
	}

	async setConfigOption(configId: string, value: string | boolean): Promise<readonly AcpConfigOption[]> {
		const existing = this.extraConfigOptions.find((opt) => opt.id === configId);
		if (this.transport && !this.transport.isClosed && this.acpSessionId) {
			if (existing && existing.currentValue === value) {
				return this.extraConfigOptions;
			}
			await this.applyConfigOptionSelection(this.transport, this.acpSessionId, configId, value, true);
			return this.extraConfigOptions;
		}
		this.pendingConfigOverrides.set(configId, value);
		this.extraConfigOptions = this.extraConfigOptions.map((opt) =>
			opt.id === configId ? { ...opt, currentValue: value } : opt,
		);
		this.options.onConfigOptionsUpdated?.(this.extraConfigOptions);
		return this.extraConfigOptions;
	}

	getAvailableCommands(): readonly ExternalSlashCommand[] {
		return this.availableCommands;
	}

	async setModel(selection: ModelSelection): Promise<void> {
		this.modelId = selection.id;
		if (
			this.transport &&
			!this.transport.isClosed &&
			this.acpSessionId &&
			selection.id !== "default" &&
			selection.id !== this.currentServerModelId
		) {
			await this.applyModelSelection(this.transport, this.acpSessionId, selection.id);
		}
	}

	async compact(customInstructions?: string): Promise<CompactionSummaryResponse> {
		if (this.disposed) throw new Error("ACP セッションは終了しています。");
		if (this.runningTurn) throw new Error("実行中の会話は圧縮できません。完了または停止してから実行してください。");
		if (this.compacting) throw new Error("コンテキスト圧縮を実行中です。");
		this.abortRequested = false;
		await this.ensureSession();
		if (this.availableCommands.length === 0) {
			await new Promise((resolveTimer) => setTimeout(resolveTimer, 200));
		}
		const compactCmd = this.availableCommands.find((cmd) => cmd.name.toLowerCase() === "compact");
		if (!compactCmd) {
			throw new Error(
				"この ACP エージェントは /compact コマンドを公開していないため、コンテキスト圧縮を実行できません。",
			);
		}
		const estimatedBefore = estimateProjectedContextTokens(
			this.options.manager.buildSessionProjection(),
			this.options.manager.getBranch(),
		).tokens;
		const tokensBefore = this.contextUsage?.tokens ?? estimatedBefore ?? 0;

		this.compacting = true;
		this.emit({ type: "compaction_start", reason: "manual" });
		try {
			const promptText = customInstructions?.trim()
				? `/${compactCmd.name} ${customInstructions.trim()}`
				: `/${compactCmd.name}`;
			await this.runSingleTurn(promptText, { suppressUserEntry: true });
			await this.idlePromise;
			if (!this.abortRequested && this.lastTurnError) {
				throw new Error(this.lastTurnError);
			}
			const tokensAfter = this.contextUsage?.tokens ?? tokensBefore;
			const freedTokens = Math.max(0, tokensBefore - tokensAfter);
			this.emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted: this.abortRequested,
				willRetry: false,
			});
			if (this.abortRequested) {
				throw new Error("コンテキスト圧縮が中断されました。");
			}
			return {
				tokensBefore,
				tokensAfter,
				freedTokens,
				summary: "",
			};
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (!this.abortRequested) {
				this.emit({
					type: "compaction_end",
					reason: "manual",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage: msg,
				});
			}
			throw error;
		} finally {
			this.compacting = false;
		}
	}

	async forkExternalThread(): Promise<string | undefined> {
		if (!this.canForkSession || !this.acpSessionId || !this.transport || this.transport.isClosed) {
			return undefined;
		}
		const cwd = this.cwdRealPath ?? resolve(this.options.cwd);
		const mcpServers = await loadAcpMcpServers(this.options.agentDir, cwd, {
			http: this.supportsMcpHttp,
			sse: this.supportsMcpSse,
		});
		const forked = asRecord(
			await this.transport
				.request("session/fork", { sessionId: this.acpSessionId, cwd, mcpServers }, { timeoutMs: 15_000 })
				.catch(() => undefined),
		);
		return typeof forked?.sessionId === "string" && forked.sessionId.trim() ? forked.sessionId.trim() : undefined;
	}

	async deleteExternalThread(): Promise<void> {
		if (!this.canDeleteSession || !this.acpSessionId || !this.transport || this.transport.isClosed) {
			return;
		}
		await this.transport
			.request("session/delete", { sessionId: this.acpSessionId }, { timeoutMs: 5_000 })
			.catch(() => undefined);
	}

	dispose(): void {
		this.disposed = true;
		this.abortRequested = true;
		this.followUpQueue.length = 0;
		this.activeTurnAbort?.abort();
		for (const term of this.terminals.values()) {
			try {
				term.child.kill("SIGTERM");
			} catch {
				// Ignore terminal kill failure.
			}
		}
		this.terminals.clear();
		this.finishTurn({ aborted: true });
		const transport = this.transport;
		this.transport = undefined;
		if (transport && !transport.isClosed && this.canCloseSession && this.acpSessionId) {
			const sid = this.acpSessionId;
			void transport
				.request("session/close", { sessionId: sid }, { timeoutMs: 2_000 })
				.catch(() => undefined)
				.finally(() => transport.dispose());
			return;
		}
		transport?.dispose();
	}

	private finishTurn(options: {
		aborted: boolean;
		errorMessage?: string;
		stopReason?: AssistantMessage["stopReason"];
	}): void {
		const turn = this.activeTurn;
		this.activeTurn = undefined;
		this.runningTurn = false;
		this.activeTurnAbort = undefined;
		if (options.errorMessage) this.lastTurnError = options.errorMessage;
		if (turn) turn.settle(options);
		this.resolveIdle?.();
		this.resolveIdle = undefined;
	}

	private handleNotification(method: string, params: unknown): void {
		if (method !== "session/update") return;
		const rec = asRecord(params);
		const update = asRecord(rec?.update);
		if (!update) return;

		const kind = update.sessionUpdate;
		if (kind === "available_commands_update") {
			const commands = parseAcpAvailableCommands(update);
			this.availableCommands = commands;
			this.options.onCommandsUpdated?.(commands);
			this.options.onDiscovery?.({
				models: [],
				modelConfigId: this.modelConfigId,
				thoughtConfigId: this.thoughtConfigId,
				commands,
			});
			return;
		}

		if (kind === "config_option_update") {
			this.applyDiscoveryPayload({ configOptions: update.configOptions }, { isConfigUpdate: true });
			return;
		}

		if (kind === "current_mode_update") {
			const modeId =
				typeof update.currentModeId === "string" && update.currentModeId.trim()
					? update.currentModeId.trim()
					: typeof update.modeId === "string" && update.modeId.trim()
						? update.modeId.trim()
						: undefined;
			if (modeId) {
				this.currentServerModeId = modeId;
				const changed = this.externalMode !== modeId;
				this.externalMode = modeId;
				if (changed) this.options.onModeChanged?.(modeId);
			}
			return;
		}

		if (kind === "session_info_update") {
			const title = typeof update.title === "string" && update.title.trim() ? update.title.trim() : undefined;
			if (title) {
				this.options.onTitleUpdated?.(title);
			}
			return;
		}

		if (this.suppressReplayUpdates) return;
		const turn = this.activeTurn;

		if (kind === "usage_update") {
			const used = typeof update.used === "number" ? update.used : undefined;
			const size = typeof update.size === "number" ? update.size : undefined;
			const costRec = asRecord(update.cost);
			const costAmount =
				typeof costRec?.amount === "number" && Number.isFinite(costRec.amount) ? costRec.amount : undefined;
			if (used !== undefined) {
				turn?.updateUsage({
					input: used,
					totalTokens: used,
					...(costAmount !== undefined
						? { cost: { input: costAmount, output: 0, cacheRead: 0, cacheWrite: 0, total: costAmount } }
						: {}),
				});
			}
			if (used !== undefined && size && size > 0) {
				this.contextUsage = { tokens: used, contextWindow: size, percent: (used / size) * 100 };
			}
			return;
		}

		if (!turn) return;
		if (kind === "agent_message_chunk") {
			const content = asRecord(update.content);
			const msgId = typeof update.messageId === "string" ? update.messageId : "main";
			if (content?.type === "text" && typeof content.text === "string") {
				turn.appendTextDelta(`text:${msgId}`, content.text);
			} else if (
				content?.type === "image" &&
				typeof content.data === "string" &&
				typeof content.mimeType === "string" &&
				/^image\/(png|jpeg|webp|gif)$/.test(content.mimeType)
			) {
				turn.appendImageBlock(content.mimeType, content.data);
			} else if (content?.type === "resource_link" && typeof content.uri === "string") {
				const label = typeof content.name === "string" && content.name.trim() ? content.name.trim() : content.uri;
				turn.appendTextDelta(`text:${msgId}`, `\n[${label}](${content.uri})\n`);
			} else if (content?.type === "resource") {
				const res = asRecord(content.resource);
				if (typeof res?.text === "string" && res.text) {
					turn.appendTextDelta(`text:${msgId}`, `\n${res.text}\n`);
				} else if (typeof res?.uri === "string") {
					turn.appendTextDelta(`text:${msgId}`, `\n${res.uri}\n`);
				}
			}
			return;
		}

		if (kind === "agent_thought_chunk") {
			const content = asRecord(update.content);
			if (content?.type === "text" && typeof content.text === "string") {
				const msgId = typeof update.messageId === "string" ? update.messageId : "main";
				turn.appendThinkingDelta(`thinking:${msgId}`, content.text);
			}
			return;
		}

		if (kind === "tool_call" && typeof update.toolCallId === "string") {
			const callId = update.toolCallId;
			const toolName = normalizeAcpToolName(update.kind, update.title, update.name);
			this.toolNamesById.set(callId, toolName);
			const args = extractAcpToolArgs(update);
			turn.startTool(callId, toolName, args ?? {});
			if (update.status === "completed" || update.status === "failed") {
				const details = extractAcpToolDetails(update, this.terminals);
				turn.endTool(
					callId,
					toolName,
					details,
					update.status === "failed",
					extractAcpToolArgs(update, details.paths),
				);
			}
			return;
		}

		if (kind === "tool_call_update" && typeof update.toolCallId === "string") {
			const callId = update.toolCallId;
			const toolName =
				typeof update.name === "string" && update.name.trim()
					? update.name.trim()
					: (this.toolNamesById.get(callId) ?? normalizeAcpToolName(update.kind, update.title, update.name));
			this.toolNamesById.set(callId, toolName);
			const details = extractAcpToolDetails(update, this.terminals);
			const args = extractAcpToolArgs(update, details.paths);
			if (update.status === "completed" || update.status === "failed") {
				turn.endTool(callId, toolName, details, update.status === "failed", args);
			} else {
				turn.updateTool(callId, toolName, details, args);
			}
			return;
		}

		if ((kind === "plan" || kind === "plan_update") && Array.isArray(update.entries)) {
			const entries = update.entries
				.map((entry) => {
					const item = asRecord(entry);
					if (!item || typeof item.content !== "string" || !item.content.trim()) return undefined;
					return {
						content: item.content.trim(),
						...(typeof item.status === "string" ? { status: item.status } : {}),
						...(typeof item.priority === "string" ? { priority: item.priority } : {}),
					};
				})
				.filter((entry): entry is { content: string; status?: string; priority?: string } => Boolean(entry));
			if (entries.length > 0) {
				this.options.surfaces.upsertExternalPlan(this.options.sessionId, { entries });
			}
		}
	}

	private async handleAgentRequest(method: string, params: unknown): Promise<unknown> {
		const rec = asRecord(params);
		if (method === "session/request_permission") {
			return this.handlePermissionRequest(rec);
		}
		if (method === "elicitation/create") {
			return this.handleElicitationRequest(rec);
		}
		if (method === "fs/read_text_file") {
			return this.handleReadTextFile(rec);
		}
		if (method === "fs/write_text_file") {
			return this.handleWriteTextFile(rec);
		}
		if (method === "terminal/create") {
			return this.handleTerminalCreate(rec);
		}
		if (method === "terminal/output") {
			return this.handleTerminalOutput(rec);
		}
		if (method === "terminal/wait_for_exit") {
			return this.handleTerminalWaitForExit(rec);
		}
		if (method === "terminal/kill") {
			return this.handleTerminalKill(rec);
		}
		if (method === "terminal/release") {
			return this.handleTerminalRelease(rec);
		}
		throw new JsonRpcResponseError(-32601, `Method not implemented: ${method}`);
	}

	private async handlePermissionRequest(rec: Record<string, unknown> | undefined): Promise<unknown> {
		const toolCall = asRecord(rec?.toolCall);
		const rawOptions = Array.isArray(rec?.options) ? rec.options : [];
		const options: AcpPermissionOption[] = rawOptions
			.map((entry): AcpPermissionOption | undefined => {
				const o = asRecord(entry);
				if (!o || typeof o.optionId !== "string" || typeof o.name !== "string") return undefined;
				const kind =
					o.kind === "allow_once" ||
					o.kind === "allow_always" ||
					o.kind === "reject_once" ||
					o.kind === "reject_always"
						? o.kind
						: "allow_once";
				return { optionId: o.optionId, name: o.name, kind };
			})
			.filter((o): o is AcpPermissionOption => o !== undefined);

		const title = typeof toolCall?.title === "string" && toolCall.title ? toolCall.title : "操作の許可";
		const toolKind = typeof toolCall?.kind === "string" ? toolCall.kind : "other";
		const rememberKey = `${toolKind}:${title}`;
		const isEditTool = toolKind === "edit" || toolKind === "write" || toolKind === "delete" || toolKind === "move";

		if (this.approvalMode === "auto" || (this.approvalMode === "auto-edits" && isEditTool)) {
			const preferred =
				options.find((opt) => opt.kind === "allow_once") ?? options.find((opt) => opt.kind === "allow_always");
			if (preferred) return { outcome: { outcome: "selected", optionId: preferred.optionId } };
		}

		const remembered = this.rememberedChoices.get(rememberKey);
		if (remembered && options.some((opt) => opt.optionId === remembered)) {
			return { outcome: { outcome: "selected", optionId: remembered } };
		}

		const details = toolCall ? extractAcpToolDetails(toolCall, this.terminals) : { text: "", paths: [], diff: "" };
		const rawInput = asRecord(toolCall?.rawInput);
		const command = typeof rawInput?.command === "string" ? rawInput.command : undefined;
		const choices: ExternalApprovalChoice[] = options.map((opt) => ({
			id: opt.optionId,
			label: opt.name,
			kind: opt.kind,
		}));
		if (choices.length === 0) {
			choices.push({ id: "__allow__", label: "許可", kind: "allow_once" });
		}
		choices.push({ id: "__cancel__", label: "中断", kind: "reject_always" });

		const requestKind =
			toolCall?.kind === "execute"
				? "command"
				: toolCall?.kind === "edit" || toolCall?.kind === "delete" || toolCall?.kind === "move"
					? "file_change"
					: "permission";

		const outcome = await this.options.surfaces.requestExternalDecision(
			this.options.sessionId,
			{
				runtime: "acp",
				requestKind,
				title,
				...(command ? { command } : {}),
				...(details.paths.length > 0 ? { paths: details.paths } : {}),
				...(details.diff ? { diffPreview: details.diff } : {}),
				choices,
			},
			this.activeTurnAbort?.signal,
		);

		if (outcome.status !== "choice" || outcome.choiceId === "__cancel__") {
			return { outcome: { outcome: "cancelled" } };
		}
		const chosen = options.find((opt) => opt.optionId === outcome.choiceId);
		if (chosen?.kind === "allow_always" || chosen?.kind === "reject_always") {
			this.rememberedChoices.set(rememberKey, chosen.optionId);
		}
		return { outcome: { outcome: "selected", optionId: outcome.choiceId } };
	}

	private async handleElicitationRequest(rec: Record<string, unknown> | undefined): Promise<unknown> {
		const mode = rec?.mode === "url" ? "url" : "form";
		const message = typeof rec?.message === "string" && rec.message.trim() ? rec.message.trim() : undefined;

		if (mode === "url") {
			const url = typeof rec?.url === "string" && rec.url.trim() ? rec.url.trim() : undefined;
			const outcome = await this.options.surfaces.requestExternalDecision(
				this.options.sessionId,
				{
					runtime: "acp",
					requestKind: "permission",
					title: message ?? "外部 URL での操作が必要です",
					...(url ? { reason: url } : {}),
					choices: [
						{ id: "accept", label: "完了して続行", kind: "allow_once" },
						{ id: "decline", label: "拒否", kind: "reject_once" },
						{ id: "cancel", label: "中断", kind: "reject_always" },
					],
				},
				this.activeTurnAbort?.signal,
			);
			if (outcome.status === "choice" && outcome.choiceId === "accept") {
				return { action: "accept" };
			}
			if (outcome.status === "choice" && outcome.choiceId === "decline") {
				return { action: "decline" };
			}
			return { action: "cancel" };
		}

		const schema = asRecord(rec?.requestedSchema);
		const properties = asRecord(schema?.properties);
		const requiredSet = new Set(
			Array.isArray(schema?.required)
				? schema.required.filter((item): item is string => typeof item === "string")
				: [],
		);
		const entries = properties ? Object.entries(properties) : [];

		if (entries.length === 0) {
			const outcome = await this.options.surfaces.requestExternalDecision(
				this.options.sessionId,
				{
					runtime: "acp",
					requestKind: "permission",
					title: message ?? "確認",
					choices: [
						{ id: "accept", label: "許可", kind: "allow_once" },
						{ id: "decline", label: "拒否", kind: "reject_once" },
						{ id: "cancel", label: "中断", kind: "reject_always" },
					],
				},
				this.activeTurnAbort?.signal,
			);
			if (outcome.status === "choice" && outcome.choiceId === "accept") {
				return { action: "accept", content: {} };
			}
			if (outcome.status === "choice" && outcome.choiceId === "decline") {
				return { action: "decline" };
			}
			return { action: "cancel" };
		}

		const questions: ExternalApprovalQuestion[] = [];
		const propSchemas = new Map<string, Record<string, unknown>>();
		for (const [key, rawProp] of entries) {
			const prop = asRecord(rawProp) ?? {};
			propSchemas.set(key, prop);
			const title = typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : key;
			const description =
				typeof prop.description === "string" && prop.description.trim() ? prop.description.trim() : undefined;
			const type = typeof prop.type === "string" ? prop.type : "string";
			const options: Array<{ label: string; description?: string }> = [];
			if (type === "boolean") {
				options.push({ label: "true" }, { label: "false" });
			} else if (Array.isArray(prop.enum)) {
				for (const item of prop.enum) {
					if (typeof item === "string" || typeof item === "number") {
						options.push({ label: String(item) });
					}
				}
			} else if (Array.isArray(prop.oneOf)) {
				for (const item of prop.oneOf) {
					const opt = asRecord(item);
					if (opt && (typeof opt.const === "string" || typeof opt.const === "number")) {
						options.push({
							label: String(opt.const),
							...(typeof opt.title === "string" && opt.title.trim() ? { description: opt.title.trim() } : {}),
						});
					}
				}
			} else if (type === "array") {
				const items = asRecord(prop.items);
				if (Array.isArray(items?.enum)) {
					for (const item of items.enum) {
						if (typeof item === "string" || typeof item === "number") {
							options.push({ label: String(item) });
						}
					}
				}
			}

			questions.push({
				id: key,
				header: title,
				question: description ?? title,
				...(prop.format === "password" || /secret|password|token|api[_-]?key/i.test(key) ? { isSecret: true } : {}),
				...(options.length > 0 ? { options } : { isOther: true }),
			});
		}

		const outcome = await this.options.surfaces.requestExternalDecision(
			this.options.sessionId,
			{
				runtime: "acp",
				requestKind: "user_input",
				title: message ?? "追加の入力が必要です",
				questions,
			},
			this.activeTurnAbort?.signal,
		);

		if (outcome.status !== "answers") {
			return { action: "cancel" };
		}

		const content: Record<string, string | number | boolean | string[]> = {};
		for (const [key, prop] of propSchemas.entries()) {
			const rawValues = outcome.answers[key] ?? [];
			const first = rawValues[0];
			if (first === undefined || (first === "" && !requiredSet.has(key))) {
				if (
					typeof prop.default === "string" ||
					typeof prop.default === "number" ||
					typeof prop.default === "boolean"
				) {
					content[key] = prop.default;
				}
				continue;
			}
			const type = typeof prop.type === "string" ? prop.type : "string";
			if (type === "boolean") {
				const normalized = first.trim().toLowerCase();
				content[key] = normalized === "true" || normalized === "1" || normalized === "yes";
			} else if (type === "integer") {
				const parsed = Number.parseInt(first, 10);
				if (Number.isFinite(parsed)) content[key] = parsed;
			} else if (type === "number") {
				const parsed = Number(first);
				if (Number.isFinite(parsed)) content[key] = parsed;
			} else if (type === "array") {
				content[key] =
					rawValues.length > 1
						? rawValues
						: first
								.split(",")
								.map((part) => part.trim())
								.filter(Boolean);
			} else {
				content[key] = first;
			}
		}

		return { action: "accept", content };
	}

	private async handleReadTextFile(rec: Record<string, unknown> | undefined): Promise<{ content: string }> {
		const root = this.cwdRealPath ?? resolve(this.options.cwd);
		const target = await resolveConfinedPath(root, typeof rec?.path === "string" ? rec.path : "");
		const text = await readFile(target, "utf8");
		const startLine = typeof rec?.line === "number" && rec.line >= 1 ? Math.floor(rec.line) : undefined;
		const limit = typeof rec?.limit === "number" && rec.limit >= 0 ? Math.floor(rec.limit) : undefined;
		if (startLine === undefined && limit === undefined) {
			return { content: text };
		}
		const lines = text.split("\n");
		const offset = startLine ? startLine - 1 : 0;
		const end = limit !== undefined ? offset + limit : lines.length;
		return { content: lines.slice(offset, end).join("\n") };
	}

	private async handleWriteTextFile(rec: Record<string, unknown> | undefined): Promise<Record<string, never>> {
		const root = this.cwdRealPath ?? resolve(this.options.cwd);
		const target = await resolveConfinedPath(root, typeof rec?.path === "string" ? rec.path : "");
		if (typeof rec?.content !== "string") {
			throw new JsonRpcResponseError(-32602, "content must be a string");
		}
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, rec.content, "utf8");
		return {};
	}

	private async handleTerminalCreate(rec: Record<string, unknown> | undefined): Promise<{ terminalId: string }> {
		const root = this.cwdRealPath ?? resolve(this.options.cwd);
		const command = typeof rec?.command === "string" ? rec.command.trim() : "";
		if (!command) throw new JsonRpcResponseError(-32602, "command is required");
		const args = Array.isArray(rec?.args) ? rec.args.filter((item): item is string => typeof item === "string") : [];
		const cwd = typeof rec?.cwd === "string" && rec.cwd.trim() ? await resolveConfinedPath(root, rec.cwd) : root;
		const env: NodeJS.ProcessEnv = { ...process.env };
		if (Array.isArray(rec?.env)) {
			for (const pair of rec.env) {
				const entry = asRecord(pair);
				if (typeof entry?.name === "string" && typeof entry?.value === "string") {
					env[entry.name] = entry.value;
				}
			}
		}
		const byteLimit =
			typeof rec?.outputByteLimit === "number" && rec.outputByteLimit > 0
				? Math.min(Math.floor(rec.outputByteLimit), 4 * 1024 * 1024)
				: DEFAULT_TERMINAL_OUTPUT_BYTES;

		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const terminalId = `term-${randomUUID()}`;
		const managed: ManagedTerminal = {
			child,
			output: "",
			truncated: false,
			byteLimit,
			exitStatus: null,
			waiters: [],
		};
		this.terminals.set(terminalId, managed);

		const append = (chunk: string | Buffer) => {
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			const bounded = truncateToUtf8ByteLimit(managed.output + text, managed.byteLimit);
			managed.output = bounded.output;
			managed.truncated = managed.truncated || bounded.truncated;
		};
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		const resolveWaiters = (status: { exitCode: number | null; signal: string | null }) => {
			if (managed.exitStatus) return;
			managed.exitStatus = status;
			for (const waiter of managed.waiters.splice(0)) waiter(status);
		};
		child.on("close", (code, signal) => resolveWaiters({ exitCode: code, signal }));
		child.on("error", () => resolveWaiters({ exitCode: 1, signal: null }));
		return { terminalId };
	}

	private handleTerminalOutput(rec: Record<string, unknown> | undefined): {
		output: string;
		truncated: boolean;
		exitStatus: { exitCode: number | null; signal: string | null } | null;
	} {
		const id = typeof rec?.terminalId === "string" ? rec.terminalId : "";
		const term = this.terminals.get(id);
		if (!term) throw new JsonRpcResponseError(-32004, `Unknown terminalId: ${id}`);
		return {
			output: term.output,
			truncated: term.truncated,
			exitStatus: term.exitStatus,
		};
	}

	private async handleTerminalWaitForExit(
		rec: Record<string, unknown> | undefined,
	): Promise<{ exitCode: number | null; signal: string | null }> {
		const id = typeof rec?.terminalId === "string" ? rec.terminalId : "";
		const term = this.terminals.get(id);
		if (!term) throw new JsonRpcResponseError(-32004, `Unknown terminalId: ${id}`);
		if (term.exitStatus) return term.exitStatus;
		return new Promise((resolve) => {
			term.waiters.push(resolve);
		});
	}

	private handleTerminalKill(rec: Record<string, unknown> | undefined): Record<string, never> {
		const id = typeof rec?.terminalId === "string" ? rec.terminalId : "";
		const term = this.terminals.get(id);
		if (!term) throw new JsonRpcResponseError(-32004, `Unknown terminalId: ${id}`);
		try {
			term.child.kill("SIGTERM");
		} catch {
			// Ignore kill error on already exited process.
		}
		return {};
	}

	private handleTerminalRelease(rec: Record<string, unknown> | undefined): Record<string, never> {
		const id = typeof rec?.terminalId === "string" ? rec.terminalId : "";
		const term = this.terminals.get(id);
		if (term) {
			try {
				if (!term.exitStatus) term.child.kill("SIGTERM");
			} catch {
				// Ignore kill failure.
			}
			this.terminals.delete(id);
		}
		return {};
	}
}
