import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import {
	type HistoryBaseline,
	historyBaseline,
	historyPage,
	historyPatch,
	isHistorySource,
} from "../shared/session-history.ts";

export type Channel = string;
interface Subscription {
	subscriptionId: string;
	channel: Channel;
	id: string;
}

export interface ChannelProvider {
	readonly snapshot: (id: string) => unknown;
	readonly retain?: (id: string) => () => void;
}

export type ProjectionExtender = (id: string, base: Record<string, unknown>) => Record<string, unknown>;

export const SOCKET_HEARTBEAT_INTERVAL_MS = 20_000;
export const LIVE_STREAM_MAX_ITEMS = 1_000;
export const LIVE_STREAM_MAX_SERIALIZED_BYTES = 8 * 1024 * 1024;

const serializedSizeCache = new WeakMap<object, number>();

export function measureSerializedBytes(value: unknown): number {
	if (typeof value === "object" && value !== null) {
		const cached = serializedSizeCache.get(value);
		if (cached !== undefined) return cached;
		const bytes = Buffer.byteLength(JSON.stringify(value));
		serializedSizeCache.set(value, bytes);
		return bytes;
	}
	return Buffer.byteLength(JSON.stringify(value) ?? "");
}

export class LiveStreamBudget {
	private items = 0;
	private bytes = 0;
	private readonly maxItems: number;
	private readonly maxBytes: number;

	constructor(limits?: { maxItems?: number; maxBytes?: number }) {
		this.maxItems = limits?.maxItems ?? LIVE_STREAM_MAX_ITEMS;
		this.maxBytes = limits?.maxBytes ?? LIVE_STREAM_MAX_SERIALIZED_BYTES;
	}

	tryAcquire(bytes: number): boolean {
		if (this.items + 1 > this.maxItems || this.bytes + bytes > this.maxBytes) {
			return false;
		}
		this.items += 1;
		this.bytes += bytes;
		return true;
	}

	release(bytes: number): void {
		this.items = Math.max(0, this.items - 1);
		this.bytes = Math.max(0, this.bytes - bytes);
	}

	reset(): void {
		this.items = 0;
		this.bytes = 0;
	}
}

export interface CoalescibleEvent {
	readonly type: string;
	readonly id?: string;
	readonly streaming?: boolean;
	readonly [key: string]: unknown;
}

/**
 * Coalesces consecutive streaming updates for the same entity within a flush batch
 * while preserving original insertion order and watermark boundaries.
 */
export function coalesceLiveEvents<T extends CoalescibleEvent>(events: readonly T[]): T[] {
	const latestByKey = new Map<string, number>();
	const superseded = new Set<number>();
	let activeType: string | undefined;
	let activeKey: string | undefined;

	for (let i = 0; i < events.length; i++) {
		const event = events[i]!;
		const key =
			event.streaming === true && typeof event.id === "string" && event.id.length > 0
				? `${event.type}\0${event.id}`
				: null;
		if (key === null) {
			latestByKey.clear();
			activeType = undefined;
			activeKey = undefined;
			continue;
		}
		if (activeType === event.type && activeKey !== undefined && activeKey !== key) {
			latestByKey.clear();
		}
		activeType = event.type;
		activeKey = key;
		const previous = latestByKey.get(key);
		if (previous !== undefined) superseded.add(previous);
		latestByKey.set(key, i);
	}
	return events.filter((_, index) => !superseded.has(index));
}

const PROJECTION_COALESCE_MS = 50;
const WORKSPACE_COALESCE_MS = 250;
const MAX_SUBSCRIPTIONS = 64;

export class EventHub {
	readonly epoch = randomUUID();
	private sequences = new Map<string, number>();
	private clients = new Map<WebSocket, Map<string, Subscription>>();
	private budgets = new WeakMap<WebSocket, LiveStreamBudget>();
	private lastWriteAt = new WeakMap<WebSocket, number>();
	private heartbeats = new Map<WebSocket, NodeJS.Timeout>();
	private pending = new Map<string, NodeJS.Timeout>();
	private histories = new WeakMap<Subscription, HistoryBaseline>();
	private releases = new WeakMap<Subscription, () => void>();
	private readonly customChannels = new Map<string, ChannelProvider>();
	private readonly extenders = new Map<string, ProjectionExtender[]>();
	private snapshot: (channel: "workspace" | "session", id: string) => unknown;
	private retain?: (channel: "workspace" | "session", id: string) => () => void;

	constructor(
		snapshot: (channel: "workspace" | "session", id: string) => unknown,
		retain?: (channel: "workspace" | "session", id: string) => () => void,
	) {
		this.snapshot = snapshot;
		this.retain = retain;
	}

	registerChannel(name: string, provider: ChannelProvider): () => void {
		if (!name || name === "workspace" || name === "session" || name.length > 128) {
			throw new Error(`Invalid custom EventHub channel: ${name}`);
		}
		this.customChannels.set(name, provider);
		return () => {
			if (this.customChannels.get(name) === provider) {
				this.customChannels.delete(name);
			}
		};
	}

	registerProjectionExtender(channel: "workspace" | "session", extender: ProjectionExtender): () => void {
		let list = this.extenders.get(channel);
		if (!list) {
			list = [];
			this.extenders.set(channel, list);
		}
		list.push(extender);
		return () => {
			const index = list?.indexOf(extender) ?? -1;
			if (index !== -1) list?.splice(index, 1);
		};
	}

	private isChannelSupported(channel: unknown): channel is string {
		return (
			typeof channel === "string" &&
			(channel === "workspace" || channel === "session" || this.customChannels.has(channel))
		);
	}

	private resolveSnapshot(channel: string, id: string): unknown {
		let raw: unknown;
		if (channel === "workspace" || channel === "session") {
			raw = this.snapshot(channel, id);
		} else {
			raw = this.customChannels.get(channel)?.snapshot(id);
		}
		if (raw === undefined || !raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
		const channelExtenders = this.extenders.get(channel);
		if (!channelExtenders?.length) return raw;
		let extended = raw as Record<string, unknown>;
		for (const extender of channelExtenders) {
			extended = extender(id, extended);
		}
		return extended;
	}

	private resolveRetain(channel: string, id: string): (() => void) | undefined {
		if (channel === "workspace" || channel === "session") {
			return this.retain?.(channel, id);
		}
		return this.customChannels.get(channel)?.retain?.(id);
	}

	private release(subscription: Subscription): void {
		this.releases.get(subscription)?.();
		this.releases.delete(subscription);
		this.histories.delete(subscription);
	}

	private send(socket: WebSocket, value: unknown): boolean {
		if (socket.readyState !== 1) return false;
		const serialized = JSON.stringify(value);
		const bytes = Buffer.byteLength(serialized);
		const budget = this.budgets.get(socket);
		if (socket.bufferedAmount > 2 * 1024 * 1024 || (budget && !budget.tryAcquire(bytes))) {
			socket.close(1013, "Live event buffer full; reconnect for a fresh snapshot");
			return false;
		}
		this.lastWriteAt.set(socket, Date.now());
		socket.send(serialized, () => {
			budget?.release(bytes);
			this.lastWriteAt.set(socket, Date.now());
		});
		return true;
	}

	attach(socket: WebSocket) {
		const subscriptions = new Map<string, Subscription>();
		this.clients.set(socket, subscriptions);
		const budget = new LiveStreamBudget();
		this.budgets.set(socket, budget);
		this.lastWriteAt.set(socket, Date.now());
		// Send periodic idle heartbeat frames so reverse proxies (60s read timeout) keep the socket alive.
		const heartbeat = setInterval(() => {
			if (socket.readyState !== 1) return;
			const idleMs = Date.now() - (this.lastWriteAt.get(socket) ?? 0);
			if (idleMs < SOCKET_HEARTBEAT_INTERVAL_MS) return;
			this.lastWriteAt.set(socket, Date.now());
			try {
				socket.ping();
			} catch {
				// Ignore ping error on closing socket.
			}
		}, SOCKET_HEARTBEAT_INTERVAL_MS);
		heartbeat.unref();
		this.heartbeats.set(socket, heartbeat);
		const disconnect = () => {
			const timer = this.heartbeats.get(socket);
			if (timer) {
				clearInterval(timer);
				this.heartbeats.delete(socket);
			}
			budget.reset();
			for (const subscription of subscriptions.values()) this.release(subscription);
			subscriptions.clear();
			this.clients.delete(socket);
		};
		socket.on("close", disconnect);
		socket.on("error", disconnect);
		socket.on("message", (raw, binary) => {
			let command: Record<string, unknown> | undefined;
			let message = "Invalid or unavailable subscription";
			try {
				if (!this.clients.has(socket)) return;
				if (binary) throw new Error("Invalid subscription");
				const text = raw.toString();
				if (Buffer.byteLength(text) > 16 * 1024) throw new Error("Invalid subscription");
				const parsed: unknown = JSON.parse(text);
				if (!parsed || typeof parsed !== "object") throw new Error("Invalid subscription");
				command = parsed as Record<string, unknown>;
				if (typeof command.subscriptionId !== "string" || command.subscriptionId.length > 128)
					throw new Error("Invalid subscription ID");
				if (command.type === "unsubscribe") {
					const previous = subscriptions.get(command.subscriptionId);
					if (previous) this.release(previous);
					subscriptions.delete(command.subscriptionId);
					return;
				}
				if (
					command.type !== "subscribe" ||
					!this.isChannelSupported(command.channel) ||
					typeof command.id !== "string"
				)
					throw new Error("Invalid subscription");
				const subscription: Subscription = {
					subscriptionId: command.subscriptionId,
					channel: command.channel,
					id: command.id,
				};
				const previous = subscriptions.get(subscription.subscriptionId);
				for (const active of subscriptions.values()) {
					if (active.channel !== subscription.channel || active.id !== subscription.id) continue;
					if (active === previous) return;
					message = "Channel already subscribed";
					throw new Error(message);
				}
				if (!previous && subscriptions.size >= MAX_SUBSCRIPTIONS) {
					message = "Subscription limit reached";
					throw new Error(message);
				}
				const release = this.resolveRetain(subscription.channel, subscription.id);
				try {
					const source = this.resolveSnapshot(subscription.channel, subscription.id);
					if (source === undefined) throw new Error("Unavailable subscription");
					let data = source;
					if (subscription.channel === "session" && isHistorySource(source)) {
						data = historyPage(source);
						this.histories.set(subscription, historyBaseline(source));
					}
					const seq = this.sequences.get(`${subscription.channel}:${subscription.id}`) ?? 0;
					if (!this.send(socket, { type: "snapshot", ...subscription, epoch: this.epoch, seq, data })) {
						release?.();
						return;
					}
				} catch (error) {
					release?.();
					throw error;
				}
				if (previous) this.release(previous);
				if (release) this.releases.set(subscription, release);
				subscriptions.set(subscription.subscriptionId, subscription);
			} catch {
				this.send(socket, {
					type: "error",
					subscriptionId: typeof command?.subscriptionId === "string" ? command.subscriptionId : undefined,
					channel: this.isChannelSupported(command?.channel) ? command.channel : undefined,
					id: typeof command?.id === "string" ? command.id : undefined,
					error: message,
					message,
				});
			}
		});
	}

	publish(channel: Channel, id: string, event?: unknown) {
		const key = `${channel}:${id}`;
		if (event !== undefined && event !== null) {
			this.broadcast(channel, id, event);
			return;
		}
		if (this.pending.has(key)) return;
		const delayMs = channel === "workspace" ? WORKSPACE_COALESCE_MS : PROJECTION_COALESCE_MS;
		this.pending.set(
			key,
			setTimeout(() => {
				this.pending.delete(key);
				this.broadcast(channel, id);
			}, delayMs),
		);
	}

	private broadcast(channel: Channel, id: string, event?: unknown) {
		const key = `${channel}:${id}`;
		const seq = (this.sequences.get(key) ?? 0) + 1;
		this.sequences.set(key, seq);
		const interested = [...this.clients].flatMap(([socket, subscriptions]) =>
			[...subscriptions.values()]
				.filter((subscription) => subscription.channel === channel && subscription.id === id)
				.map((subscription) => ({ socket, subscription })),
		);
		if (!interested.length) return;
		const source = event == null ? this.resolveSnapshot(channel, id) : undefined;
		const paged = channel === "session" && isHistorySource(source);
		const nextBaseline = paged ? historyBaseline(source) : undefined;
		for (const { socket, subscription } of interested) {
			let payload = event ?? { type: "projection", data: source };
			if (paged && nextBaseline) {
				const previous = this.histories.get(subscription);
				const patch = previous && historyPatch(previous, source, nextBaseline);
				payload = patch ? { type: "session_patch", patch } : { type: "projection", data: historyPage(source) };
				this.histories.set(subscription, nextBaseline);
			}
			this.send(socket, { type: "event", ...subscription, epoch: this.epoch, seq, event: payload });
		}
	}

	removeSession(id: string): void {
		const key = `session:${id}`;
		clearTimeout(this.pending.get(key));
		this.pending.delete(key);
		this.broadcast("session", id, { type: "session_deleted" });
		for (const subscriptions of this.clients.values())
			for (const [subscriptionId, subscription] of subscriptions)
				if (subscription.channel === "session" && subscription.id === id) {
					this.release(subscription);
					subscriptions.delete(subscriptionId);
				}
	}

	close() {
		for (const timer of this.pending.values()) clearTimeout(timer);
		this.pending.clear();
		for (const timer of this.heartbeats.values()) clearInterval(timer);
		this.heartbeats.clear();
		for (const [socket, subscriptions] of this.clients) {
			for (const subscription of subscriptions.values()) this.release(subscription);
			subscriptions.clear();
			socket.close(1001, "Host shutting down");
		}
		this.clients.clear();
	}
}
