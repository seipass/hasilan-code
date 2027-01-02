import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@hasilan-code/pi-ai";
import type { SessionManager } from "@hasilan-code/pi-coding-agent";
import { isVisionImage, type PromptAttachment, parseAttachmentPrompt } from "../../shared/attachments.ts";
import {
	type AcpAgentConfig,
	type AcpConfigOption,
	type AcpModeOption,
	acpProviderId,
	type ExternalApprovalMode,
	type ExternalModelConfig,
	type ExternalSlashCommand,
	type ExternalSubagentSummary,
	isPlaceholderExternalModelId,
} from "../../shared/external-agents.ts";
import type { ExternalApprovalChoice } from "../../shared/surfaces.ts";
import { upsertExternalPlan } from "../plugins/action-plan.ts";
import type { SudoAskpassService } from "../plugins/core-services.ts";
import { evaluateProjectPolicy, extractToolTargetPaths, loadProjectPolicy } from "../project-policy.ts";
import type { ExecutionAdapter, ModelSelection } from "../session-registry.ts";
import type { SurfaceManager } from "../surface-manager.ts";
import { acpPermissionDisposition, isAcpReadKind } from "./acp-client-policy.ts";
import {
	filterAutoAnswerablePermissionOptions,
	isCopilotLostSessionError,
	prepareKimiPromptOutcomeWatch,
	resolveAcpMessageId,
	resolveAcpToolTitle,
} from "./acp-compat.ts";
import type { AcpRuntimeCoordinator } from "./acp-coordinator.ts";
import { parseAcpElicitationForm } from "./acp-elicitation.ts";
import { type AcpSubagentSessionEvent, extractAcpSubagentSessionEvent } from "./acp-subagents.ts";
import {
	AntigravityUpdateStepsTracker,
	annotateAntigravityPermissionChoices,
	buildAcpClientCapabilities,
	buildAntigravitySessionNewMeta,
	extractAntigravityElicitationForm,
	extractAntigravityToolFields,
	extractAntigravityUserInputPrompt,
	isAntigravityAgent,
	isAntigravitySessionModeSupported,
	isAntigravityToolCallError,
	makeAntigravityUserInputResponse,
	resolveLegacyAntigravityModelFamily,
} from "./antigravity-acp.ts";
import { type AntigravityChildSessionNode, AntigravityChildWorkTracker } from "./antigravity-child-work.ts";
import {
	ANTIGRAVITY_EDIT_DIFF_OMITTED,
	buildAntigravityEditPatch,
	readAntigravityPreEditFile,
} from "./antigravity-edit-location.ts";
import { requestExternalDecision } from "./approval-surface.ts";
import { BaseExternalAdapter, extractMentionCandidates, isInsideRoot, type QueuedFollowUp } from "./base-adapter.ts";
import { JsonRpcResponseError, JsonRpcStdioTransport, spawnExternalCommand } from "./jsonrpc-stdio.ts";
import { type HostMcpServerEndpoint, McpOverAcpBridge } from "./mcp-over-acp-bridge.ts";
import {
	asRecord,
	buildElicitationResponseContent,
	buildExternalContextHandoff,
	ExternalTurnSession,
	loadAcpMcpServers,
	loadHostMcpHttpEndpoints,
	parseAcpAvailableCommands,
	parseAcpPromptUsage,
	parseAcpSessionDiscovery,
	parseElicitationSchema,
} from "./message-builder.ts";
import { terminateProcessTree } from "./process-tree.ts";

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
	onThinkingLevelChanged?: (level: ThinkingLevel) => void;
	onModeChanged?: (modeId: string) => void;
	onConfigOptionsUpdated?: (options: readonly AcpConfigOption[]) => void;
	onTitleUpdated?: (title: string) => void;
	onDiscovery?: (discovery: {
		models: ExternalModelConfig[];
		modelThinkingUpdate?: {
			modelId: string;
			thinkingLevels: ThinkingLevel[];
			defaultThinkingLevel?: ThinkingLevel;
		};
		modelConfigId?: string;
		thoughtConfigId?: string;
		modeConfigId?: string;
		modes?: AcpModeOption[];
		defaultModeId?: string;
		configOptions?: AcpConfigOption[];
		commands?: ExternalSlashCommand[];
	}) => void;
	onCommandsUpdated?: (commands: readonly ExternalSlashCommand[]) => void;
	onSubagentsUpdated?: (subagents: readonly ExternalSubagentSummary[]) => void;
	coordinator?: AcpRuntimeCoordinator;
	getSudoAskpass?: () => SudoAskpassService | undefined;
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
				if (Array.isArray(item.changes)) {
					for (const rawChange of item.changes) {
						const change = asRecord(rawChange);
						if (typeof change?.path === "string" && change.path) paths.push(change.path);
						if (typeof change?.oldPath === "string" && change.oldPath) paths.push(change.oldPath);
					}
				}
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

const MAX_READ_TEXT_FILE_BYTES = 5 * 1024 * 1024;

export class AcpAgentAdapter extends BaseExternalAdapter implements ExecutionAdapter {
	private readonly options: AcpAdapterOptions;
	private readonly disposeAbort = new AbortController();
	private readonly rememberedChoices = new Map<string, { optionId: string; kind: AcpPermissionOption["kind"] }>();
	private readonly terminals = new Map<string, ManagedTerminal>();
	private readonly toolNamesById = new Map<string, string>();
	private readonly pendingConfigOverrides = new Map<string, string | boolean>();
	private transport?: JsonRpcStdioTransport;
	private initPromise?: Promise<void>;
	private cwdRealPath?: string;

	private async resolveRootRealPath(): Promise<string> {
		if (!this.cwdRealPath) {
			this.cwdRealPath = await realpath(this.options.cwd).catch(() => resolve(this.options.cwd));
		}
		return this.cwdRealPath;
	}
	private acpSessionId?: string;
	private modelId: string;
	private currentServerModelId?: string;
	private modelConfigId?: string;
	private thoughtConfigId?: string;
	private thoughtValueMap: Partial<Record<ThinkingLevel, string>> = {};
	private availableThinkingLevels: ThinkingLevel[];
	private thinkingLevel: ThinkingLevel;
	private thinkingLevelExplicit: boolean;
	private currentServerThoughtLevel?: ThinkingLevel;
	private modeConfigId?: string;
	private availableModes: AcpModeOption[];
	private externalMode?: string;
	private currentServerModeId?: string;
	private extraConfigOptions: AcpConfigOption[];
	private availableCommands: ExternalSlashCommand[];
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
	private onReplayActivity?: () => void;
	private readonly mcpBridge = new McpOverAcpBridge();
	private readonly subagentEvents: AcpSubagentSessionEvent[] = [];
	private readonly subagentsById = new Map<string, ExternalSubagentSummary>();
	private readonly updateStepsTracker = new AntigravityUpdateStepsTracker();
	private readonly childWorkTracker = new AntigravityChildWorkTracker();
	private liveConfigRevision?: number;
	private isAntigravity: boolean;
	private listedModelIds: string[];
	private runningTurn = false;

	constructor(options: AcpAdapterOptions) {
		super({
			manager: options.manager,
			getRuntimeSections: options.getRuntimeSections,
			modelContextWindow: options.contextWindow ?? 200_000,
		});
		this.options = options;
		this.acpSessionId = options.externalThreadId;
		this.modelId = options.modelId;
		this.modelConfigId = options.agent.modelConfigId;
		this.thoughtConfigId = options.agent.thoughtConfigId;
		const initialModel = options.agent.models.find((entry) => entry.id === options.modelId);
		this.availableThinkingLevels = initialModel?.thinkingLevels?.length ? [...initialModel.thinkingLevels] : [];
		this.thinkingLevel = options.thinkingLevel ?? "off";
		this.thinkingLevelExplicit = options.thinkingLevel !== undefined;
		this.modeConfigId = options.agent.modeConfigId;
		this.availableModes = options.agent.modes ? structuredClone(options.agent.modes) : [];
		this.externalMode = options.externalMode ?? options.agent.defaultModeId;
		this.extraConfigOptions = options.agent.configOptions ? structuredClone(options.agent.configOptions) : [];
		this.availableCommands = options.agent.commands ? [...options.agent.commands] : [];
		this.approvalMode = options.approvalMode;
		this.isAntigravity = isAntigravityAgent(options.agent.id, options.agent.name);
		this.listedModelIds = options.agent.models.map((entry) => entry.id);
	}

	private serverRequestSignal(): AbortSignal {
		return this.activeTurnAbort
			? AbortSignal.any([this.disposeAbort.signal, this.activeTurnAbort.signal])
			: this.disposeAbort.signal;
	}

	private terminateManagedTerminal(term: ManagedTerminal): void {
		if (!term.exitStatus) {
			terminateProcessTree(term.child, { graceMs: 1_500 });
			const status = { exitCode: null, signal: "SIGTERM" };
			term.exitStatus = status;
			for (const waiter of term.waiters.splice(0)) waiter(status);
		}
	}

	registerHostMcpEndpoint(endpoint: HostMcpServerEndpoint): void {
		this.mcpBridge.registerEndpoint(endpoint);
	}

	getSubagentEvents(): readonly AcpSubagentSessionEvent[] {
		return this.subagentEvents;
	}

	getAntigravityChildWorkSnapshot(): readonly AntigravityChildSessionNode[] {
		return this.childWorkTracker.getSnapshot();
	}

	getExternalSubagents(): readonly ExternalSubagentSummary[] {
		return [...this.subagentsById.values()];
	}

	private recordSubagentEvent(subEvent: AcpSubagentSessionEvent): void {
		this.subagentEvents.push(subEvent);
		if (this.subagentEvents.length > 200) this.subagentEvents.shift();
		const now = new Date().toISOString();
		const existing = this.subagentsById.get(subEvent.childSessionId);
		if (subEvent.type === "delegation") {
			this.subagentsById.set(subEvent.childSessionId, {
				id: subEvent.childSessionId,
				...(subEvent.parentSessionId ? { parentSessionId: subEvent.parentSessionId } : {}),
				title: existing?.title ?? "Subagent",
				status: existing?.status ?? "running",
				runtime: "acp",
				...(existing?.model ? { model: existing.model } : {}),
				...(subEvent.prompt ? { prompt: subEvent.prompt } : existing?.prompt ? { prompt: existing.prompt } : {}),
				...(existing?.result ? { result: existing.result } : {}),
				...(existing?.toolName ? { toolName: existing.toolName } : {}),
				startedAt: existing?.startedAt ?? now,
				updatedAt: now,
			});
		} else {
			this.subagentsById.set(subEvent.childSessionId, {
				id: subEvent.childSessionId,
				parentSessionId: subEvent.parentSessionId,
				title: subEvent.title ?? existing?.title ?? "Subagent",
				status: subEvent.status ?? existing?.status ?? "running",
				runtime: "acp",
				...(existing?.model ? { model: existing.model } : {}),
				...(existing?.prompt ? { prompt: existing.prompt } : {}),
				...(subEvent.result ? { result: subEvent.result } : existing?.result ? { result: existing.result } : {}),
				...(existing?.toolName ? { toolName: existing.toolName } : {}),
				startedAt: existing?.startedAt ?? now,
				updatedAt: now,
			});
		}
		if (this.subagentsById.size > 64) {
			const oldestKey = this.subagentsById.keys().next().value;
			if (oldestKey) this.subagentsById.delete(oldestKey);
		}
		this.options.onSubagentsUpdated?.(this.getExternalSubagents());
	}

	private syncChildWorkSnapshot(): void {
		let changed = false;
		for (const node of this.childWorkTracker.getSnapshot()) {
			this.subagentsById.set(node.childSessionId, {
				id: node.childSessionId,
				parentSessionId: node.parentSessionId,
				title: node.title,
				status: node.status,
				runtime: "acp",
				...(node.model ? { model: node.model } : {}),
				...(node.prompt ? { prompt: node.prompt } : {}),
				...(node.result ? { result: node.result } : {}),
				toolName: node.toolName,
				startedAt: node.startedAt,
				updatedAt: node.updatedAt,
			});
			changed = true;
		}
		if (changed) {
			this.options.onSubagentsUpdated?.(this.getExternalSubagents());
		}
	}

	private cleanupTerminals(): void {
		for (const term of this.terminals.values()) {
			this.terminateManagedTerminal(term);
		}
		this.terminals.clear();
	}

	protected isTurnRunning(): boolean {
		return this.runningTurn;
	}

	protected ensureConnected(): Promise<void> {
		return this.ensureSession();
	}

	protected runTurn(rawText: string, options?: { suppressUserEntry?: boolean }): Promise<void> {
		return this.runSingleTurn(rawText, options);
	}

	private async steerActiveTurn(text: string): Promise<{ steered: boolean; images: ImageContent[] }> {
		if (
			!this.runningTurn ||
			!this.supportsSteering ||
			!this.transport ||
			this.transport.isClosed ||
			!this.acpSessionId
		) {
			return { steered: false, images: [] };
		}
		const { blocks, images } = await this.buildPromptBlocks(text);
		const res = asRecord(
			await this.transport.request(
				"session/steer",
				{ sessionId: this.acpSessionId, prompt: blocks },
				{ timeoutMs: 10_000 },
			),
		);
		return { steered: res?.outcome !== "promptRequired", images };
	}

	protected async trySteerActiveTurn(text: string): Promise<boolean> {
		const { steered } = await this.steerActiveTurn(text);
		return steered;
	}

	protected async trySteerQueuedEntry(entry: QueuedFollowUp): Promise<boolean> {
		const { steered, images } = await this.steerActiveTurn(entry.text);
		if (steered && !entry.suppressUserEntry) {
			this.activeTurn?.emitSteeredUserMessage(entry.text, images);
		}
		return steered;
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
		this.initPromise = (
			this.options.coordinator
				? this.options.coordinator.withForegroundStartup(this.options.agent.id, () => this.bootAndConnect())
				: this.bootAndConnect()
		).finally(() => {
			this.initPromise = undefined;
		});
		await this.initPromise;
	}

	private async bootAndConnect(): Promise<void> {
		this.cwdRealPath = await realpath(this.options.cwd).catch(() => resolve(this.options.cwd));
		if (this.disposed) throw new Error("ACP adapter is disposed");
		const baseEnv = this.options.agent.env ? { ...this.options.agent.env } : undefined;
		const sudoService = this.options.getSudoAskpass?.();
		const sudoEnv = sudoService
			? await sudoService
					.prepareSessionEnv(this.options.sessionId, this.cwdRealPath, { ...process.env, ...baseEnv })
					.catch(() => undefined)
			: undefined;
		const mergedEnv = sudoEnv ? { ...baseEnv, ...sudoEnv } : baseEnv;
		const transport = new JsonRpcStdioTransport({
			command: this.options.agent.command,
			args: this.options.agent.args,
			cwd: this.cwdRealPath,
			env: mergedEnv,
			omitJsonrpcHeader: false,
			defaultTimeoutMs: 60_000,
		});
		this.transport = transport;
		transport.onNotification((method, params) => this.handleNotification(method, params));
		transport.onRequest((method, params) => this.handleAgentRequest(method, params));
		transport.onClose(({ code, signal, error }) => {
			if (this.transport !== transport) return;
			this.transport = undefined;
			this.cleanupTerminals();
			if (this.runningTurn && this.activeTurn) {
				const stderrTail = transport.getStderrTail();
				const suffix = stderrTail ? ` (${stderrTail.slice(0, 400)})` : "";
				const errMsg = this.abortRequested
					? undefined
					: (error?.message ??
						(signal
							? `ACP agent terminated (${signal})${suffix}`
							: code && code !== 0
								? `ACP agent exited with code ${code}${suffix}`
								: `ACP エージェントが応答完了前に予期せず終了しました。${suffix}`));
				this.finishTurn({ aborted: this.abortRequested, errorMessage: errMsg });
			}
		});

		try {
			const init = asRecord(
				await transport.request("initialize", {
					protocolVersion: 1,
					clientCapabilities: buildAcpClientCapabilities(this.isAntigravity),
					clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
				}),
			);
			const agentInfo = asRecord(init?.agentInfo);
			this.isAntigravity =
				this.isAntigravity ||
				isAntigravityAgent(this.options.agent.id, typeof agentInfo?.name === "string" ? agentInfo.name : undefined);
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
			const hostHttpMcpEndpoints = await loadHostMcpHttpEndpoints(this.options.agentDir, this.cwdRealPath);
			for (const endpoint of hostHttpMcpEndpoints) {
				this.mcpBridge.registerEndpoint(endpoint);
			}

			const storedSessionId = this.acpSessionId;
			if (storedSessionId && this.isAntigravity && this.canResumeSession) {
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
					// Fall through to session/load or fresh session below.
				} finally {
					this.suppressReplayUpdates = false;
				}
			}

			if (storedSessionId && this.canLoadSession) {
				this.suppressReplayUpdates = true;
				let replayIdleTimer: ReturnType<typeof setTimeout> | undefined;
				let sawReplayActivity = false;
				try {
					const loadRequest = transport.request("session/load", {
						sessionId: storedSessionId,
						cwd: this.cwdRealPath,
						mcpServers,
					});
					const replayIdlePromise = new Promise<"replay_idle">((resolveIdle) => {
						const armIdle = () => {
							sawReplayActivity = true;
							if (replayIdleTimer) clearTimeout(replayIdleTimer);
							replayIdleTimer = setTimeout(() => resolveIdle("replay_idle"), 2_000);
							replayIdleTimer.unref();
						};
						this.onReplayActivity = armIdle;
					});
					const raceResult = await Promise.race([
						loadRequest.then((value) => ({ kind: "response" as const, value })),
						replayIdlePromise.then(() => ({ kind: "replay_idle" as const, value: undefined })),
					]);
					if (raceResult.kind === "replay_idle" && sawReplayActivity) {
						void loadRequest
							.then((late) => {
								const rec = asRecord(late);
								if (rec && !this.disposed) this.applyDiscoveryPayload(rec);
							})
							.catch(() => {});
					}
					const loaded = raceResult.kind === "response" ? asRecord(raceResult.value) : undefined;
					this.pendingHandoff = undefined;
					if (loaded) this.applyDiscoveryPayload(loaded);
					await this.applyPendingSelections(transport, storedSessionId);
					this.options.onThreadId?.(storedSessionId);
					return;
				} catch {
					// Fall through to session/resume or fresh session below.
				} finally {
					if (replayIdleTimer) clearTimeout(replayIdleTimer);
					this.onReplayActivity = undefined;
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

			const sessionNewMeta = this.isAntigravity
				? buildAntigravitySessionNewMeta(init, this.options.systemPrompt)
				: undefined;
			const created = asRecord(
				await transport.request("session/new", {
					cwd: this.cwdRealPath,
					mcpServers,
					...(sessionNewMeta ? { _meta: sessionNewMeta } : {}),
				}),
			);
			const newSessionId = typeof created?.sessionId === "string" ? created.sessionId : "";
			if (!newSessionId) throw new Error("ACP agent did not return a sessionId");
			this.acpSessionId = newSessionId;
			if (created) this.applyDiscoveryPayload(created);
			if (this.disposed) throw new Error("ACP adapter is disposed");
			this.options.onThreadId?.(newSessionId);
			await this.applyPendingSelections(transport, newSessionId);
			if (this.disposed) throw new Error("ACP adapter is disposed");
		} catch (error) {
			if (this.transport === transport) {
				this.transport = undefined;
			}
			transport.dispose();
			throw error;
		}
	}

	private async applyPendingSelections(transport: JsonRpcStdioTransport, sessionId: string): Promise<void> {
		if (!isPlaceholderExternalModelId(this.modelId) && this.modelId !== this.currentServerModelId) {
			await this.applyModelSelection(transport, sessionId, this.modelId);
		}
		if (this.externalMode && this.externalMode !== this.currentServerModeId) {
			await this.applyModeSelection(transport, sessionId, this.externalMode, false);
		}
		const thinkingSupported =
			this.availableThinkingLevels.length === 0 ||
			this.availableThinkingLevels.includes(this.thinkingLevel) ||
			this.thoughtValueMap[this.thinkingLevel] !== undefined;
		if (
			this.thoughtConfigId &&
			this.thinkingLevel !== this.currentServerThoughtLevel &&
			thinkingSupported &&
			(this.thinkingLevelExplicit || this.thinkingLevel !== "off")
		) {
			await this.applyThinkingSelection(transport, sessionId, this.thinkingLevel, false);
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
		const hasRawConfigOptions = Array.isArray(rec?.configOptions);
		if (options?.isConfigUpdate) {
			if (hasRawConfigOptions) {
				this.thoughtConfigId = discovery.thoughtConfigId;
				this.thoughtValueMap = discovery.thoughtValueMap ?? {};
				this.currentServerThoughtLevel = discovery.currentThinkingLevel;
				this.availableThinkingLevels =
					discovery.thinkingLevels && discovery.thinkingLevels.length > 0
						? [...discovery.thinkingLevels]
						: ["off"];
				if (!discovery.thoughtConfigId) {
					if (this.thinkingLevel !== "off") {
						this.thinkingLevel = "off";
						this.options.onThinkingLevelChanged?.("off");
					}
				} else if (
					discovery.currentThinkingLevel &&
					(!this.thinkingLevelExplicit || !this.availableThinkingLevels.includes(this.thinkingLevel))
				) {
					const changed = this.thinkingLevel !== discovery.currentThinkingLevel;
					this.thinkingLevel = discovery.currentThinkingLevel;
					if (changed) this.options.onThinkingLevelChanged?.(discovery.currentThinkingLevel);
				}
			}
		} else {
			if (discovery.thoughtConfigId) this.thoughtConfigId = discovery.thoughtConfigId;
			if (discovery.thoughtValueMap) this.thoughtValueMap = discovery.thoughtValueMap;
			if (discovery.thinkingLevels && discovery.thinkingLevels.length > 0) {
				this.availableThinkingLevels = [...discovery.thinkingLevels];
			}
			if (discovery.currentThinkingLevel) {
				this.currentServerThoughtLevel = discovery.currentThinkingLevel;
				if (!this.thinkingLevelExplicit) {
					const changed = this.thinkingLevel !== discovery.currentThinkingLevel;
					this.thinkingLevel = discovery.currentThinkingLevel;
					if (changed) this.options.onThinkingLevelChanged?.(discovery.currentThinkingLevel);
				}
			}
		}
		if (discovery.models.length > 0) {
			this.listedModelIds = discovery.models.map((entry) => entry.id);
		}
		if (discovery.currentModelId) this.currentServerModelId = discovery.currentModelId;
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
		if (discovery.configOptions || (options?.isConfigUpdate && hasRawConfigOptions)) {
			this.extraConfigOptions = discovery.configOptions ? [...discovery.configOptions] : [];
			this.options.onConfigOptionsUpdated?.(this.extraConfigOptions);
		}
		if (isPlaceholderExternalModelId(this.modelId) && (discovery.currentModelId || discovery.models[0]?.id)) {
			const resolved = discovery.currentModelId ?? discovery.models[0]!.id;
			this.modelId = resolved;
			this.options.onModelResolved?.(resolved);
		}
		if (options?.isConfigUpdate && discovery.thinkingLevels && discovery.thinkingLevels.length > 0) {
			const activeModelId = discovery.currentModelId ?? this.currentServerModelId ?? this.modelId;
			if (activeModelId && !isPlaceholderExternalModelId(activeModelId)) {
				this.options.onDiscovery?.({
					models: [],
					thoughtConfigId: this.thoughtConfigId,
					modelThinkingUpdate: {
						modelId: activeModelId,
						thinkingLevels: [...discovery.thinkingLevels],
						...(discovery.currentThinkingLevel ? { defaultThinkingLevel: discovery.currentThinkingLevel } : {}),
					},
				});
			}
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
			if (this.options.coordinator) {
				this.liveConfigRevision = this.options.coordinator.setLiveConfiguration(this.options.agent.id, {
					models: discovery.models,
					configOptions: this.extraConfigOptions,
					slashCommands: this.availableCommands.map((cmd) => cmd.name),
				});
			}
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
		if (isPlaceholderExternalModelId(modelId)) return;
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
				const legacyFamily = this.isAntigravity
					? resolveLegacyAntigravityModelFamily(this.listedModelIds, modelId)
					: undefined;
				if (legacyFamily) {
					try {
						const fallbackRes = asRecord(
							await transport.request("session/set_config_option", {
								sessionId,
								configId: this.modelConfigId,
								value: legacyFamily,
							}),
						);
						this.currentServerModelId = legacyFamily;
						if (fallbackRes) this.applyDiscoveryPayload(fallbackRes, { isConfigUpdate: true });
						return;
					} catch {
						// Fall through to legacy session/set_model.
					}
				}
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
		if (this.isAntigravity && !isAntigravitySessionModeSupported(modeId, this.availableModes)) {
			return;
		}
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
		strict: boolean,
	): Promise<void> {
		if (!this.thoughtConfigId) return;
		const wireValue = this.thoughtValueMap[level] ?? level;
		try {
			const res = await transport.request("session/set_config_option", {
				sessionId,
				configId: this.thoughtConfigId,
				value: wireValue,
			});
			this.currentServerThoughtLevel = level;
			const rec = asRecord(res);
			if (rec) this.applyDiscoveryPayload(rec, { isConfigUpdate: true });
		} catch (error) {
			if (strict) throw error;
		}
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
		const root = await this.resolveRootRealPath();

		for (const attachment of attachments) {
			let confinedPath: string | undefined;
			try {
				confinedPath = await resolveConfinedPath(root, attachment.path);
			} catch {
				confinedPath = undefined;
			}
			if (isVisionImage(attachment.mimeType)) {
				const img = images[imageCursor++];
				if (img && this.supportsImages && confinedPath) {
					blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
					continue;
				}
			}
			if (!confinedPath) continue;
			if (this.supportsAudio && attachment.mimeType.startsWith("audio/") && existsSync(confinedPath)) {
				const info = await stat(confinedPath).catch(() => undefined);
				if (info?.isFile() && info.size <= 20 * 1024 * 1024) {
					const bytes = await readFile(confinedPath).catch(() => undefined);
					if (bytes) {
						blocks.push({ type: "audio", mimeType: attachment.mimeType, data: bytes.toString("base64") });
						continue;
					}
				}
			}
			if (existsSync(confinedPath)) {
				const uri = pathToFileURL(confinedPath).href;
				seenUris.add(uri);
				blocks.push({
					type: "resource_link",
					uri,
					name: attachment.name,
					mimeType: attachment.mimeType,
				});
			}
		}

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

	private async runSingleTurn(rawText: string, options?: { suppressUserEntry?: boolean }): Promise<void> {
		if (!this.transport || !this.acpSessionId) throw new Error("ACP agent session is not connected");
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
		this.beginIdleWait();
		if (!options?.suppressUserEntry) {
			this.activeTurn.beginUserPrompt(rawText, images);
		} else {
			this.activeTurn.beginSyntheticTurn();
		}

		// ACP `session/prompt` runs asynchronously for the lifetime of the turn and resolves on completion.
		const transport = this.transport;
		const acpSessionId = this.acpSessionId;
		const kimiOutcomeWatchPromise = prepareKimiPromptOutcomeWatch(
			this.options.agent.id,
			acpSessionId,
			this.options.agent.env?.KIMI_HOME,
		);
		void transport
			.request("session/prompt", { sessionId: acpSessionId, prompt: blocks }, { timeoutMs: 0 })
			.then(async (res) => {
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
					const checkKimi = await kimiOutcomeWatchPromise.catch(() => async () => undefined);
					const kimiFailure = await checkKimi().catch(() => undefined);
					if (kimiFailure) {
						this.finishTurn({ aborted: false, errorMessage: kimiFailure });
					} else {
						this.finishTurn({ aborted: false });
					}
				}
			})
			.catch((error: unknown) => {
				if (handoffToSend && !this.pendingHandoff && !this.abortRequested) {
					this.pendingHandoff = handoffToSend;
				}
				if (isCopilotLostSessionError(error)) {
					this.acpSessionId = undefined;
					const stale = this.transport;
					this.transport = undefined;
					stale?.dispose();
				}
				const msg = error instanceof Error ? error.message : String(error);
				this.finishTurn({ aborted: this.abortRequested, errorMessage: this.abortRequested ? undefined : msg });
			});
	}

	async deliverInput(text: string, mode: "steer" | "followUp", inputId: string): Promise<void> {
		if (mode === "steer") {
			try {
				const { steered, images } = await this.steerActiveTurn(text);
				if (steered) {
					this.activeTurn?.emitSteeredUserMessage(text, images);
					return;
				}
			} catch {
				// Fall back to sequential followUp queue if steering is rejected.
			}
		}
		this.enqueueFollowUp({ inputId, text });
	}

	async abort(): Promise<void> {
		this.abortRequested = true;
		this.mcpBridge.stopCalls();
		if (this.followUpQueue.length > 0) {
			this.followUpQueue.length = 0;
			this.emitQueueUpdate();
		}
		this.activeTurnAbort?.abort();
		const transport = this.transport;
		if (transport && !transport.isClosed && this.acpSessionId) {
			transport.notify("session/cancel", { sessionId: this.acpSessionId });
		} else if (this.runningTurn && this.activeTurn) {
			this.finishTurn({ aborted: true });
			return;
		}
		if (this.runningTurn && this.activeTurn) {
			const turnRef = this.activeTurn;
			const fallbackTimer = setTimeout(() => {
				if (this.activeTurn === turnRef) {
					this.finishTurn({ aborted: true });
					if (this.transport === transport) {
						this.transport = undefined;
						transport?.dispose();
					}
				}
			}, 5_000);
			fallbackTimer.unref();
		}
	}

	getThinkingLevel(): ThinkingLevel {
		return this.thinkingLevel;
	}

	async setThinkingLevel(level: ThinkingLevel): Promise<void> {
		const previousLevel = this.thinkingLevel;
		const previousExplicit = this.thinkingLevelExplicit;
		this.thinkingLevel = level;
		this.thinkingLevelExplicit = true;
		if (
			this.transport &&
			!this.transport.isClosed &&
			this.acpSessionId &&
			this.thoughtConfigId &&
			level !== this.currentServerThoughtLevel
		) {
			try {
				await this.applyThinkingSelection(this.transport, this.acpSessionId, level, true);
			} catch (error) {
				this.thinkingLevel = previousLevel;
				this.thinkingLevelExplicit = previousExplicit;
				throw error;
			}
		}
	}

	getExternalMode(): string | undefined {
		return this.externalMode;
	}

	getAvailableModes(): readonly AcpModeOption[] {
		return this.availableModes;
	}

	getAvailableThinkingLevels(): readonly ThinkingLevel[] {
		return this.availableThinkingLevels;
	}

	async setExternalMode(modeId: string): Promise<void> {
		const previousMode = this.externalMode;
		this.externalMode = modeId;
		if (
			this.transport &&
			!this.transport.isClosed &&
			this.acpSessionId &&
			modeId &&
			modeId !== this.currentServerModeId
		) {
			try {
				await this.applyModeSelection(this.transport, this.acpSessionId, modeId, true);
			} catch (error) {
				this.externalMode = previousMode;
				throw error;
			}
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
			!isPlaceholderExternalModelId(selection.id) &&
			selection.id !== this.currentServerModelId
		) {
			await this.applyModelSelection(this.transport, this.acpSessionId, selection.id);
		}
	}

	async forkExternalThread(targetCwd?: string): Promise<string | undefined> {
		if (!this.canForkSession || !this.acpSessionId || !this.transport || this.transport.isClosed) {
			return undefined;
		}
		const cwd = targetCwd
			? await realpath(targetCwd).catch(() => resolve(targetCwd))
			: (this.cwdRealPath ?? resolve(this.options.cwd));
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
		this.disposeAbort.abort();
		this.activeTurnAbort?.abort();
		this.cleanupTerminals();
		void this.mcpBridge.dispose();
		if (this.options.coordinator && this.liveConfigRevision !== undefined) {
			this.options.coordinator.clearLiveConfigurationIfRevision(this.options.agent.id, this.liveConfigRevision);
			this.liveConfigRevision = undefined;
		}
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
		if (turn) turn.settle(options);
		this.settleIdleWait();
	}

	private handleNotification(method: string, params: unknown): void {
		if (method !== "session/update") return;
		const rec = asRecord(params);
		const update = asRecord(rec?.update);
		if (!update) return;
		if (this.suppressReplayUpdates) {
			this.onReplayActivity?.();
		}

		const kind = update.sessionUpdate;
		if (kind === "subagent_update" || kind === "session_message") {
			const sid = typeof rec?.sessionId === "string" ? rec.sessionId : (this.acpSessionId ?? "");
			const subEvent = extractAcpSubagentSessionEvent(sid, update);
			if (subEvent) {
				this.recordSubagentEvent(subEvent);
			}
			return;
		}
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
		if (kind === "agent_message_chunk" || kind === "compaction_summary_chunk") {
			const content = asRecord(update.content);
			const msgId = resolveAcpMessageId(update);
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
				const msgId = resolveAcpMessageId(update);
				turn.appendThinkingDelta(`thinking:${msgId}`, content.text);
			}
			return;
		}

		if (kind === "agent_message" && Array.isArray(update.content)) {
			const msgId = resolveAcpMessageId(update);
			for (const item of update.content) {
				const content = asRecord(item);
				if (content?.type === "text" && typeof content.text === "string") {
					turn.appendTextDelta(`text:${msgId}`, content.text);
				} else if (
					content?.type === "image" &&
					typeof content.data === "string" &&
					typeof content.mimeType === "string" &&
					/^image\/(png|jpeg|webp|gif)$/.test(content.mimeType)
				) {
					turn.appendImageBlock(content.mimeType, content.data);
				}
			}
			return;
		}

		if (kind === "agent_thought" && Array.isArray(update.content)) {
			const msgId = resolveAcpMessageId(update);
			for (const item of update.content) {
				const content = asRecord(item);
				if (content?.type === "text" && typeof content.text === "string") {
					turn.appendThinkingDelta(`thinking:${msgId}`, content.text);
				}
			}
			return;
		}

		if (kind === "notice") {
			const noticeTitle = typeof update.title === "string" ? update.title.trim() : "";
			const noticeDesc = typeof update.description === "string" ? update.description.trim() : "";
			const combined = [noticeTitle, noticeDesc].filter(Boolean).join(": ");
			if (combined) {
				turn.appendThinkingDelta("thinking:notice", `\n${combined}\n`);
			}
			return;
		}

		if (kind === "tool_call_content_chunk" && typeof update.toolCallId === "string") {
			const callId = update.toolCallId;
			const toolName = this.toolNamesById.get(callId) ?? "tool";
			const details = extractAcpToolDetails({ content: [update.content] }, this.terminals);
			turn.updateTool(callId, toolName, details);
			return;
		}

		if (this.isAntigravity && (kind === "tool_call" || kind === "tool_call_update")) {
			const tracked = this.updateStepsTracker.process(update);
			if (tracked.handled) {
				if (tracked.planEntries && tracked.planEntries.length > 0) {
					upsertExternalPlan(this.options.surfaces, this.options.sessionId, { entries: tracked.planEntries });
				}
				return;
			}
		}

		if (kind === "tool_call" && typeof update.toolCallId === "string") {
			const callId = update.toolCallId;
			const agyFields = this.isAntigravity ? extractAntigravityToolFields(update) : undefined;
			const toolName =
				agyFields?.normalizedToolName ??
				normalizeAcpToolName(update.kind, resolveAcpToolTitle(update), update.name);
			this.toolNamesById.set(callId, toolName);
			this.observedToolNames.add(toolName);
			const baseArgs = extractAcpToolArgs(update) ?? {};
			if (agyFields?.command && !baseArgs.command) baseArgs.command = agyFields.command;
			if (agyFields?.cwd && !baseArgs.cwd) baseArgs.cwd = agyFields.cwd;
			if (agyFields?.path && !baseArgs.path) baseArgs.path = agyFields.path;
			if (this.isAntigravity && this.acpSessionId) {
				const childEvents = this.childWorkTracker.observeToolCall({
					parentSessionId: this.acpSessionId,
					toolCallId: callId,
					toolName,
					update,
				});
				if (childEvents.length > 0) {
					for (const subEv of childEvents) {
						this.subagentEvents.push(subEv);
						if (this.subagentEvents.length > 200) this.subagentEvents.shift();
					}
					this.syncChildWorkSnapshot();
				}
			}
			turn.startTool(callId, toolName, baseArgs);
			if (update.status === "completed" || update.status === "failed") {
				const details = extractAcpToolDetails(update, this.terminals);
				if (agyFields?.combinedOutput && !details.text) {
					details.text = agyFields.combinedOutput;
					details.content = [{ type: "text", text: agyFields.combinedOutput }, ...(details.content ?? [])];
				}
				const endArgs = extractAcpToolArgs(update, details.paths) ?? {};
				if (agyFields?.command && !endArgs.command) endArgs.command = agyFields.command;
				if (agyFields?.cwd && !endArgs.cwd) endArgs.cwd = agyFields.cwd;
				if (agyFields?.path && !endArgs.path) endArgs.path = agyFields.path;
				const isError = this.isAntigravity
					? isAntigravityToolCallError(update.status, update.kind, agyFields?.exitCode)
					: update.status === "failed";
				turn.endTool(callId, toolName, details, isError, endArgs);
			}
			return;
		}

		if (kind === "tool_call_update" && typeof update.toolCallId === "string") {
			const callId = update.toolCallId;
			const agyFields = this.isAntigravity ? extractAntigravityToolFields(update) : undefined;
			const toolName =
				agyFields?.normalizedToolName ??
				(typeof update.name === "string" && update.name.trim()
					? update.name.trim()
					: (this.toolNamesById.get(callId) ??
						normalizeAcpToolName(update.kind, resolveAcpToolTitle(update), update.name)));
			this.toolNamesById.set(callId, toolName);
			this.observedToolNames.add(toolName);
			if (this.isAntigravity && this.acpSessionId) {
				const childEvents = this.childWorkTracker.observeToolCall({
					parentSessionId: this.acpSessionId,
					toolCallId: callId,
					toolName,
					update,
				});
				if (childEvents.length > 0) {
					for (const subEv of childEvents) {
						this.subagentEvents.push(subEv);
						if (this.subagentEvents.length > 200) this.subagentEvents.shift();
					}
					this.syncChildWorkSnapshot();
				}
			}
			const details = extractAcpToolDetails(update, this.terminals);
			if (agyFields?.combinedOutput && !details.text) {
				details.text = agyFields.combinedOutput;
				details.content = [{ type: "text", text: agyFields.combinedOutput }, ...(details.content ?? [])];
			}
			if (
				this.isAntigravity &&
				update.kind === "edit" &&
				update.status !== "completed" &&
				update.status !== "failed"
			) {
				const editPath = details.paths[0] ?? agyFields?.path;
				if (editPath) {
					const patch = buildAntigravityEditPatch({
						path: editPath,
						rawInput: update.rawInput,
						locations: update.locations,
						readPreEditFile: readAntigravityPreEditFile,
					});
					if (typeof patch === "string") {
						details.diff = patch.slice(0, 12_000);
					}
				}
			}
			const args = extractAcpToolArgs(update, details.paths) ?? {};
			if (agyFields?.command && !args.command) args.command = agyFields.command;
			if (agyFields?.cwd && !args.cwd) args.cwd = agyFields.cwd;
			if (agyFields?.path && !args.path) args.path = agyFields.path;
			if (update.status === "completed" || update.status === "failed" || update.status === "cancelled") {
				const isError = this.isAntigravity
					? isAntigravityToolCallError(update.status, update.kind, agyFields?.exitCode)
					: update.status === "failed" || update.status === "cancelled";
				turn.endTool(callId, toolName, details, isError, args);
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
				upsertExternalPlan(this.options.surfaces, this.options.sessionId, { entries });
			}
		} else if (kind === "plan_removed") {
			upsertExternalPlan(this.options.surfaces, this.options.sessionId, { entries: [] });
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
		if (this.mcpBridge.isMcpBridgeMethod(method)) {
			return this.mcpBridge.handleRequest(method, params);
		}
		throw new JsonRpcResponseError(-32601, `Method not implemented: ${method}`);
	}

	private async handlePermissionRequest(rec: Record<string, unknown> | undefined): Promise<unknown> {
		const agyUserInput = extractAntigravityUserInputPrompt(rec);
		if (agyUserInput) {
			const outcome = await requestExternalDecision(
				this.options.surfaces,
				this.options.sessionId,
				{
					runtime: "acp",
					requestKind: "user_input",
					title: agyUserInput.title,
					questions: [agyUserInput.question],
				},
				this.serverRequestSignal(),
			);
			if (outcome.status !== "answers") {
				return { outcome: { outcome: "cancelled" } };
			}
			return makeAntigravityUserInputResponse(agyUserInput, outcome.answers);
		}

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

		const title = (toolCall ? resolveAcpToolTitle(toolCall) : undefined) ?? "操作の許可";
		const subject = asRecord(rec?.subject);
		const subjectType = typeof subject?.type === "string" ? subject.type : undefined;
		const toolKind =
			subjectType === "command" ? "execute" : typeof toolCall?.kind === "string" ? toolCall.kind : "other";
		const rememberKey = `${toolKind}:${title}`;

		const details = toolCall ? extractAcpToolDetails(toolCall, this.terminals) : { text: "", paths: [], diff: "" };
		const rawInput = asRecord(toolCall?.rawInput);
		const agyFields = toolCall && this.isAntigravity ? extractAntigravityToolFields(toolCall) : undefined;
		const command = agyFields?.command ?? (typeof rawInput?.command === "string" ? rawInput.command : undefined);
		const extractedPaths = new Set<string>(details.paths);
		if (agyFields?.path) extractedPaths.add(agyFields.path);
		for (const extracted of extractToolTargetPaths(toolKind, rawInput)) {
			extractedPaths.add(extracted);
		}
		const paths = [...extractedPaths];

		const policyRoot = await this.resolveRootRealPath();
		const policy = await loadProjectPolicy(policyRoot);
		if (policy) {
			const policyKind =
				toolKind === "execute" || command !== undefined
					? "command"
					: toolKind === "edit" || toolKind === "delete" || toolKind === "move"
						? "file_change"
						: toolKind === "read"
							? "read"
							: "permission";
			const policyResult = evaluateProjectPolicy(policy, {
				toolName: toolKind,
				kind: policyKind,
				cwd: agyFields?.cwd ?? policyRoot,
				...(command ? { command } : {}),
				...(paths.length > 0 ? { paths } : {}),
			});
			if (policyResult.decision === "deny") {
				const rejectOpt =
					options.find((opt) => opt.kind === "reject_once") ?? options.find((opt) => opt.kind === "reject_always");
				if (rejectOpt) {
					return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
				}
				return { outcome: { outcome: "cancelled" } };
			}
			if (policyResult.decision === "allow" && this.approvalMode !== "read-only") {
				const safeOptions = filterAutoAnswerablePermissionOptions(options);
				const preferred =
					safeOptions.find((opt) => opt.kind === "allow_once") ??
					safeOptions.find((opt) => opt.kind === "allow_always");
				if (preferred) return { outcome: { outcome: "selected", optionId: preferred.optionId } };
			}
		}

		if (this.approvalMode === "read-only" && !isAcpReadKind(toolKind)) {
			const rejectOpt =
				options.find((opt) => opt.kind === "reject_once") ?? options.find((opt) => opt.kind === "reject_always");
			if (rejectOpt) {
				return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
			}
			return { outcome: { outcome: "cancelled" } };
		}

		const disposition = acpPermissionDisposition({
			approvalMode: this.approvalMode,
			cwd: policyRoot,
			toolCall,
			subjectType,
		});
		if (disposition === "allow") {
			const safeOptions = filterAutoAnswerablePermissionOptions(options);
			const preferred =
				safeOptions.find((opt) => opt.kind === "allow_once") ??
				safeOptions.find((opt) => opt.kind === "allow_always");
			if (preferred) return { outcome: { outcome: "selected", optionId: preferred.optionId } };
		}

		const remembered = this.rememberedChoices.get(rememberKey);
		if (remembered) {
			const exact = options.find((opt) => opt.optionId === remembered.optionId);
			const byKind =
				exact ??
				options.find((opt) => opt.kind === remembered.kind) ??
				(remembered.kind === "allow_always"
					? options.find((opt) => opt.kind === "allow_once")
					: remembered.kind === "reject_always"
						? options.find((opt) => opt.kind === "reject_once")
						: undefined);
			if (byKind) {
				return { outcome: { outcome: "selected", optionId: byKind.optionId } };
			}
		}

		if (options.length === 0) {
			return { outcome: { outcome: "cancelled" } };
		}

		let diffPreview = details.diff;
		if (
			this.isAntigravity &&
			toolCall &&
			(toolCall.kind === "edit" || toolCall.kind === "delete" || toolCall.kind === "move") &&
			paths[0]
		) {
			const patch = buildAntigravityEditPatch({
				path: paths[0],
				rawInput: toolCall.rawInput,
				locations: toolCall.locations,
				readPreEditFile: readAntigravityPreEditFile,
			});
			if (typeof patch === "string") {
				diffPreview = patch.slice(0, 12_000);
			} else if (patch === ANTIGRAVITY_EDIT_DIFF_OMITTED) {
				diffPreview = "";
			}
		}
		const baseChoices: ExternalApprovalChoice[] = options.map((opt) => ({
			id: opt.optionId,
			label: opt.name,
			kind: opt.kind,
		}));
		const { choices: annotatedChoices, warnings } = annotateAntigravityPermissionChoices(rawOptions, baseChoices);
		const choices: ExternalApprovalChoice[] = [
			...annotatedChoices,
			{ id: "__cancel__", label: "中断", kind: "reject_always" },
		];

		const requestKind =
			toolCall?.kind === "execute" || command !== undefined
				? "command"
				: toolCall?.kind === "edit" || toolCall?.kind === "delete" || toolCall?.kind === "move"
					? "file_change"
					: "permission";

		const outcome = await requestExternalDecision(
			this.options.surfaces,
			this.options.sessionId,
			{
				runtime: "acp",
				requestKind,
				title,
				...(warnings.length > 0 ? { reason: warnings.join("\n") } : {}),
				...(command ? { command } : {}),
				...(agyFields?.cwd ? { cwd: agyFields.cwd } : {}),
				...(paths.length > 0 ? { paths } : {}),
				...(diffPreview ? { diffPreview } : {}),
				choices,
			},
			this.serverRequestSignal(),
		);

		if (outcome.status !== "choice" || outcome.choiceId === "__cancel__") {
			return { outcome: { outcome: "cancelled" } };
		}
		const chosen = options.find((opt) => opt.optionId === outcome.choiceId);
		if (!chosen) {
			return { outcome: { outcome: "cancelled" } };
		}
		if (chosen.kind === "allow_always" || chosen.kind === "reject_always") {
			this.rememberedChoices.set(rememberKey, { optionId: chosen.optionId, kind: chosen.kind });
		}
		return { outcome: { outcome: "selected", optionId: chosen.optionId } };
	}

	private async handleElicitationRequest(rec: Record<string, unknown> | undefined): Promise<unknown> {
		const mode = rec?.mode === "url" ? "url" : "form";
		const message = typeof rec?.message === "string" && rec.message.trim() ? rec.message.trim() : undefined;

		if (mode === "url") {
			const url = typeof rec?.url === "string" && rec.url.trim() ? rec.url.trim() : undefined;
			const pendingAuthAction =
				url && this.options.coordinator
					? this.options.coordinator.registerUrlAuthAction(this.options.agent.id, url)
					: undefined;
			try {
				const outcome = await requestExternalDecision(
					this.options.surfaces,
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
					this.serverRequestSignal(),
				);
				if (outcome.status === "choice" && outcome.choiceId === "accept") {
					return { action: "accept" };
				}
				if (outcome.status === "choice" && outcome.choiceId === "decline") {
					return { action: "decline" };
				}
				return { action: "cancel" };
			} finally {
				if (pendingAuthAction && this.options.coordinator) {
					this.options.coordinator.consumeUrlAuthAction(pendingAuthAction.id);
				}
			}
		}

		const parsedForm =
			extractAntigravityElicitationForm(rec?.requestedSchema, message ?? "追加の入力が必要です") ??
			parseAcpElicitationForm(rec?.requestedSchema, message ?? "追加の入力が必要です");
		if (parsedForm && parsedForm.questions.length > 0) {
			const outcome = await requestExternalDecision(
				this.options.surfaces,
				this.options.sessionId,
				{
					runtime: "acp",
					requestKind: "user_input",
					title: message ?? "追加の入力が必要です",
					questions: parsedForm.questions,
				},
				this.serverRequestSignal(),
			);
			if (outcome.status !== "answers") {
				return { action: "cancel" };
			}
			return parsedForm.respond(outcome.answers);
		}

		const { fields, required } = parseElicitationSchema(rec?.requestedSchema);

		if (fields.length === 0) {
			const outcome = await requestExternalDecision(
				this.options.surfaces,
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
				this.serverRequestSignal(),
			);
			if (outcome.status === "choice" && outcome.choiceId === "accept") {
				return { action: "accept", content: {} };
			}
			if (outcome.status === "choice" && outcome.choiceId === "decline") {
				return { action: "decline" };
			}
			return { action: "cancel" };
		}

		const outcome = await requestExternalDecision(
			this.options.surfaces,
			this.options.sessionId,
			{
				runtime: "acp",
				requestKind: "user_input",
				title: message ?? "追加の入力が必要です",
				questions: fields.map((field) => field.question),
			},
			this.serverRequestSignal(),
		);

		if (outcome.status !== "answers") {
			return { action: "cancel" };
		}

		return { action: "accept", content: buildElicitationResponseContent(fields, required, outcome.answers) };
	}

	private async handleReadTextFile(rec: Record<string, unknown> | undefined): Promise<{ content: string }> {
		const root = await this.resolveRootRealPath();
		const target = await resolveConfinedPath(root, typeof rec?.path === "string" ? rec.path : "");
		const policy = await loadProjectPolicy(root);
		if (policy) {
			const policyResult = evaluateProjectPolicy(policy, {
				toolName: "read",
				kind: "read",
				cwd: root,
				paths: [target],
			});
			if (policyResult.decision === "deny") {
				throw new JsonRpcResponseError(-32001, policyResult.reason);
			}
		}
		const info = await stat(target);
		if (info.size > MAX_READ_TEXT_FILE_BYTES) {
			throw new JsonRpcResponseError(
				-32000,
				`File exceeds read limit (${MAX_READ_TEXT_FILE_BYTES} bytes): ${target}`,
			);
		}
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
		const root = await this.resolveRootRealPath();
		const target = await resolveConfinedPath(root, typeof rec?.path === "string" ? rec.path : "");
		const policy = await loadProjectPolicy(root);
		if (policy) {
			const policyResult = evaluateProjectPolicy(policy, {
				toolName: "write",
				kind: "file_change",
				cwd: root,
				paths: [target],
			});
			if (policyResult.decision === "deny") {
				throw new JsonRpcResponseError(-32001, policyResult.reason);
			}
		}
		if (typeof rec?.content !== "string") {
			throw new JsonRpcResponseError(-32602, "content must be a string");
		}
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, rec.content, "utf8");
		return {};
	}

	private async handleTerminalCreate(rec: Record<string, unknown> | undefined): Promise<{ terminalId: string }> {
		const root = await this.resolveRootRealPath();
		const command = typeof rec?.command === "string" ? rec.command.trim() : "";
		if (!command) throw new JsonRpcResponseError(-32602, "command is required");
		const args = Array.isArray(rec?.args) ? rec.args.filter((item): item is string => typeof item === "string") : [];
		const cwd = typeof rec?.cwd === "string" && rec.cwd.trim() ? await resolveConfinedPath(root, rec.cwd) : root;
		const policy = await loadProjectPolicy(root);
		if (policy) {
			const fullCommand = args.length > 0 ? `${command} ${args.join(" ")}` : command;
			const policyResult = evaluateProjectPolicy(policy, {
				toolName: "bash",
				kind: "command",
				cwd,
				command: fullCommand,
			});
			if (policyResult.decision === "deny") {
				throw new JsonRpcResponseError(-32001, policyResult.reason);
			}
		}
		const env: NodeJS.ProcessEnv = { ...process.env };
		if (Array.isArray(rec?.env)) {
			for (const pair of rec.env) {
				const entry = asRecord(pair);
				if (typeof entry?.name === "string" && typeof entry?.value === "string") {
					env[entry.name] = entry.value;
				}
			}
		}
		const sudoService = this.options.getSudoAskpass?.();
		if (sudoService) {
			const sudoEnv = await sudoService.prepareSessionEnv(this.options.sessionId, cwd, env).catch(() => undefined);
			if (sudoEnv) Object.assign(env, sudoEnv);
		}
		const byteLimit =
			typeof rec?.outputByteLimit === "number" && rec.outputByteLimit > 0
				? Math.min(Math.floor(rec.outputByteLimit), 4 * 1024 * 1024)
				: DEFAULT_TERMINAL_OUTPUT_BYTES;

		const child = spawnExternalCommand(command, args, {
			cwd,
			env,
		});
		child.stdin.on("error", () => {
			// Ignore broken pipe on child stdin.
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
		this.terminateManagedTerminal(term);
		return {};
	}

	private handleTerminalRelease(rec: Record<string, unknown> | undefined): Record<string, never> {
		const id = typeof rec?.terminalId === "string" ? rec.terminalId : "";
		const term = this.terminals.get(id);
		if (term) {
			this.terminateManagedTerminal(term);
			this.terminals.delete(id);
		}
		return {};
	}
}
