import { randomUUID } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import type { AgentSessionEvent, SessionManager } from "@hasilan-code/pi-coding-agent";
import { CONTEXT_INJECTION_CUSTOM_TYPE, type ContextInjection } from "../../shared/context-injection.ts";
import type { PendingInputAction } from "../../shared/contracts.ts";
import type { ContextUsageSnapshot } from "../session-registry.ts";
import { buildExternalResumePrompt, type ExternalTurnSession, extractActiveGoalSection } from "./message-builder.ts";

export interface QueuedFollowUp {
	inputId: string;
	text: string;
	suppressUserEntry?: boolean;
}

export function extractMentionCandidates(text: string): string[] {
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

export function isInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
	const rel = relative(rootRealPath, candidateRealPath);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export interface BaseExternalAdapterConfig {
	manager: SessionManager;
	getRuntimeSections?: () => readonly string[];
	modelContextWindow: number;
	initialPendingHandoff?: string;
}

export abstract class BaseExternalAdapter {
	protected readonly manager: SessionManager;
	protected readonly getRuntimeSections?: () => readonly string[];
	protected readonly listeners = new Set<(event: AgentSessionEvent) => void>();
	protected readonly followUpQueue: QueuedFollowUp[] = [];
	protected readonly pendingContextInjections: string[] = [];
	protected readonly observedToolNames = new Set<string>();
	protected pendingHandoff?: string;
	protected lastRuntimeGoalSection?: string;
	protected activeTurn?: ExternalTurnSession;
	protected activeTurnAbort?: AbortController;
	protected idlePromise: Promise<void> = Promise.resolve();
	protected resolveIdle?: () => void;
	protected abortRequested = false;
	protected contextUsage?: ContextUsageSnapshot;
	protected modelContextWindow: number;
	protected disposed = false;

	constructor(config: BaseExternalAdapterConfig) {
		this.manager = config.manager;
		this.getRuntimeSections = config.getRuntimeSections;
		this.modelContextWindow = config.modelContextWindow;
		this.pendingHandoff = config.initialPendingHandoff;
	}

	protected abstract isTurnRunning(): boolean;
	protected abstract ensureConnected(): Promise<void>;
	protected abstract runTurn(rawText: string, options?: { suppressUserEntry?: boolean }): Promise<void>;
	protected abstract trySteerActiveTurn(text: string): Promise<boolean>;
	protected abstract trySteerQueuedEntry(entry: QueuedFollowUp): Promise<boolean>;
	abstract deliverInput(text: string, mode: "steer" | "followUp", inputId: string): Promise<void>;

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	protected emit(event: AgentSessionEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// Keep event dispatch resilient across listeners.
			}
		}
	}

	protected emitQueueUpdate(): void {
		this.emit({
			type: "queue_update",
			steering: [],
			followUp: this.followUpQueue.filter((entry) => !entry.suppressUserEntry).map((entry) => entry.text),
		});
	}

	protected enqueueFollowUp(entry: QueuedFollowUp): void {
		this.followUpQueue.push(entry);
		this.emitQueueUpdate();
	}

	protected beginIdleWait(): void {
		this.idlePromise = new Promise<void>((resolve) => {
			this.resolveIdle = resolve;
		});
	}

	protected settleIdleWait(): void {
		this.resolveIdle?.();
		this.resolveIdle = undefined;
	}

	protected resolveTurnHandoff(suppressUserEntry?: boolean): string | undefined {
		const goalSection = extractActiveGoalSection(this.getRuntimeSections?.());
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

	async injectContext(injection: ContextInjection, activeOnly = false): Promise<boolean> {
		const running = this.isTurnRunning();
		if (activeOnly && !running) return false;
		this.manager.appendCustomMessageEntry(CONTEXT_INJECTION_CUSTOM_TYPE, injection.content, true, injection);
		if (running) {
			const steered = await this.trySteerActiveTurn(injection.content).catch(() => false);
			if (!steered) {
				this.followUpQueue.push({ inputId: randomUUID(), text: injection.content, suppressUserEntry: true });
			}
			return true;
		}
		this.pendingContextInjections.push(injection.content);
		return true;
	}

	async resumeContext(): Promise<void> {
		const runtimeSections = this.getRuntimeSections?.() ?? [];
		const parts = [...this.pendingContextInjections];
		const promptText = buildExternalResumePrompt(parts, runtimeSections);
		if (!promptText) return;
		this.lastRuntimeGoalSection = extractActiveGoalSection(runtimeSections);
		this.abortRequested = false;
		await this.ensureConnected();
		this.pendingContextInjections.splice(0, parts.length);
		try {
			await this.runTurn(promptText, { suppressUserEntry: true });
		} catch (error) {
			if (parts.length > 0) {
				this.pendingContextInjections.unshift(...parts);
			}
			throw error;
		}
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
			const existing = this.followUpQueue[index];
			this.followUpQueue[index] = {
				inputId,
				text: action.text,
				...(existing?.suppressUserEntry ? { suppressUserEntry: true } : {}),
			};
		} else if (action.type === "sendNow") {
			if (!this.isTurnRunning()) return false;
			const [entry] = this.followUpQueue.splice(index, 1);
			if (entry) {
				const restoreEntry = () => {
					if (!this.disposed && !this.abortRequested && !this.hasQueuedInput(entry.inputId)) {
						const insertAt = Math.min(index, this.followUpQueue.length);
						this.followUpQueue.splice(insertAt, 0, entry);
						this.emitQueueUpdate();
					}
				};
				void this.trySteerQueuedEntry(entry)
					.then((steered) => {
						if (!steered) restoreEntry();
					})
					.catch(() => {
						restoreEntry();
					});
			}
		}
		this.emitQueueUpdate();
		return true;
	}

	async waitForIdle(): Promise<void> {
		for (;;) {
			await this.idlePromise;
			if (this.abortRequested || this.followUpQueue.length === 0 || this.disposed) break;
			const next = this.followUpQueue.shift();
			this.emitQueueUpdate();
			if (!next) break;
			await this.ensureConnected();
			await this.runTurn(next.text, { suppressUserEntry: next.suppressUserEntry });
		}
	}

	clearQueue(): unknown {
		const cleared = [...this.followUpQueue];
		this.followUpQueue.length = 0;
		this.emit({ type: "queue_update", steering: [], followUp: [] });
		return cleared;
	}

	getActiveToolNames(): string[] {
		return [...this.observedToolNames].sort();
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
}
