import { randomUUID } from "node:crypto";

export interface AcpLiveConfigurationSnapshot {
	readonly revision: number;
	readonly updatedAt: number;
	readonly models?: readonly unknown[];
	readonly configOptions?: readonly unknown[];
	readonly slashCommands?: readonly string[];
}

export interface PendingUrlAuthAction {
	readonly id: string;
	readonly agentId: string;
	readonly url: string;
	readonly createdAt: number;
	readonly expiresAt: number;
}

const DEFAULT_URL_AUTH_TTL_MS = 10 * 60 * 1000;

/**
 * Coordinates foreground ACP session startups vs. background probes, tracks revision-tagged
 * live configuration snapshots so stale probes never overwrite live session state, and
 * manages TTL-bounded URL auth consent actions.
 */
export class AcpRuntimeCoordinator {
	private readonly foregroundQueues = new Map<string, Promise<unknown>>();
	private readonly foregroundActiveCount = new Map<string, number>();
	private readonly backgroundProbes = new Map<string, Promise<unknown>>();
	private readonly liveConfigs = new Map<string, AcpLiveConfigurationSnapshot>();
	private readonly urlAuthActions = new Map<string, PendingUrlAuthAction>();
	private nextRevision = 1;

	/** Runs a foreground session startup serialized per agentId, taking priority over background probes. */
	async withForegroundStartup<T>(agentId: string, task: () => Promise<T>): Promise<T> {
		this.foregroundActiveCount.set(agentId, (this.foregroundActiveCount.get(agentId) ?? 0) + 1);
		const previous = this.foregroundQueues.get(agentId) ?? Promise.resolve();
		const run = previous.then(
			() => task(),
			() => task(),
		);
		const tail = run.finally(() => {
			const nextCount = Math.max(0, (this.foregroundActiveCount.get(agentId) ?? 1) - 1);
			if (nextCount === 0) this.foregroundActiveCount.delete(agentId);
			else this.foregroundActiveCount.set(agentId, nextCount);
			if (this.foregroundQueues.get(agentId) === tail) {
				this.foregroundQueues.delete(agentId);
			}
		});
		this.foregroundQueues.set(agentId, tail);
		return run;
	}

	/**
	 * Runs a deduplicated background probe for `agentId`. If a foreground startup is active,
	 * waits for it to finish before launching the probe so they don't fight over auth/locks.
	 */
	async runBackgroundProbe<T>(agentId: string, probeFn: () => Promise<T>): Promise<T> {
		const existing = this.backgroundProbes.get(agentId);
		if (existing) return existing as Promise<T>;
		const promise = (async () => {
			const fg = this.foregroundQueues.get(agentId);
			if (fg) {
				try {
					await fg;
				} catch {
					// Foreground failure should not prevent background probe.
				}
			}
			return probeFn();
		})().finally(() => {
			if (this.backgroundProbes.get(agentId) === promise) {
				this.backgroundProbes.delete(agentId);
			}
		});
		this.backgroundProbes.set(agentId, promise);
		return promise;
	}

	isForegroundStarting(agentId: string): boolean {
		return (this.foregroundActiveCount.get(agentId) ?? 0) > 0;
	}

	setLiveConfiguration(
		agentId: string,
		snapshot: Omit<AcpLiveConfigurationSnapshot, "revision" | "updatedAt">,
	): number {
		const revision = this.nextRevision++;
		this.liveConfigs.set(agentId, {
			...snapshot,
			revision,
			updatedAt: Date.now(),
		});
		return revision;
	}

	getLiveConfiguration(agentId: string): AcpLiveConfigurationSnapshot | undefined {
		return this.liveConfigs.get(agentId);
	}

	/** Clears the live configuration only if its revision still matches, preventing race clobbers. */
	clearLiveConfigurationIfRevision(agentId: string, revision: number): boolean {
		const current = this.liveConfigs.get(agentId);
		if (!current || current.revision !== revision) return false;
		this.liveConfigs.delete(agentId);
		return true;
	}

	registerUrlAuthAction(agentId: string, url: string, ttlMs = DEFAULT_URL_AUTH_TTL_MS): PendingUrlAuthAction {
		this.pruneExpiredUrlAuthActions();
		const now = Date.now();
		const action: PendingUrlAuthAction = {
			id: randomUUID(),
			agentId,
			url,
			createdAt: now,
			expiresAt: now + Math.max(1_000, ttlMs),
		};
		this.urlAuthActions.set(action.id, action);
		return action;
	}

	consumeUrlAuthAction(id: string): PendingUrlAuthAction | undefined {
		this.pruneExpiredUrlAuthActions();
		const action = this.urlAuthActions.get(id);
		if (!action) return undefined;
		this.urlAuthActions.delete(id);
		return action;
	}

	listPendingUrlAuthActions(agentId?: string): PendingUrlAuthAction[] {
		this.pruneExpiredUrlAuthActions();
		const all = [...this.urlAuthActions.values()];
		return agentId ? all.filter((item) => item.agentId === agentId) : all;
	}

	private pruneExpiredUrlAuthActions(): void {
		const now = Date.now();
		for (const [id, action] of this.urlAuthActions) {
			if (action.expiresAt <= now) {
				this.urlAuthActions.delete(id);
			}
		}
	}
}
