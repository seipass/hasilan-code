import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";
import type { PluginProfile } from "../../shared/plugin-profile.ts";
import { api, errorMessage, websocketUrl } from "../api.ts";
import { nextClientId } from "../ids.ts";

const ProfileContext = createContext<PluginProfile | undefined>(undefined);
const RefreshProfileContext = createContext<() => void>(() => {});

export function PluginProfileProvider({ children }: { children: ReactNode }) {
	const [profile, setProfile] = useState<PluginProfile>();
	const [error, setError] = useState<string>();
	const [attempt, setAttempt] = useState(0);
	const refresh = useCallback(() => {
		setAttempt((value) => value + 1);
	}, []);
	useEffect(() => {
		const controller = new AbortController();
		void api<PluginProfile>("/api/plugin-profile", { signal: controller.signal })
			.then((value) => {
				if (!controller.signal.aborted) setProfile(value);
			})
			.catch((reason: unknown) => {
				if (!controller.signal.aborted) setError(errorMessage(reason));
			});
		return () => controller.abort();
	}, [attempt]);
	// Live multi-tab sync via the EventHub "plugin-profile" channel.
	useEffect(() => {
		if (typeof WebSocket === "undefined") return;
		let disposed = false;
		let socket: WebSocket | undefined;
		let reconnectTimer: number | undefined;
		let delay = 1000;
		const subscriptionId = nextClientId();
		const connect = () => {
			if (disposed) return;
			try {
				socket = new WebSocket(websocketUrl("/api/events"));
			} catch {
				return;
			}
			socket.onopen = () => {
				delay = 1000;
				socket?.send(JSON.stringify({ type: "subscribe", subscriptionId, channel: "plugin-profile", id: "global" }));
			};
			socket.onmessage = (event) => {
				if (disposed || typeof event.data !== "string") return;
				try {
					const message = JSON.parse(event.data) as {
						type?: string;
						channel?: string;
						subscriptionId?: string;
						data?: PluginProfile;
						event?: { type?: string; data?: PluginProfile };
					};
					if (message.channel !== "plugin-profile" || message.subscriptionId !== subscriptionId) return;
					if (message.type === "snapshot" && message.data) {
						setProfile(message.data);
					} else if (message.type === "event" && message.event?.type === "projection" && message.event.data) {
						setProfile(message.event.data);
					}
				} catch {
					// Ignore malformed frames.
				}
			};
			socket.onclose = () => {
				if (disposed) return;
				reconnectTimer = window.setTimeout(connect, delay);
				delay = Math.min(delay * 2, 15_000);
			};
		};
		connect();
		return () => {
			disposed = true;
			window.clearTimeout(reconnectTimer);
			if (socket?.readyState === WebSocket.OPEN) {
				socket.send(JSON.stringify({ type: "unsubscribe", subscriptionId }));
			}
			socket?.close();
		};
	}, []);
	if (error)
		return (
			<div className="global-error" role="alert">
				<span>プラグイン設定を読み込めませんでした。{error}</span>
				<button
					type="button"
					onClick={() => {
						setError(undefined);
						setAttempt((value) => value + 1);
					}}
				>
					再試行
				</button>
				<button
					type="button"
					onClick={() => {
						window.location.assign("/?recovery=1");
					}}
				>
					リカバリーモードを開く
				</button>
			</div>
		);
	return (
		<RefreshProfileContext.Provider value={refresh}>
			<ProfileContext.Provider value={profile}>{children}</ProfileContext.Provider>
		</RefreshProfileContext.Provider>
	);
}

export function usePluginProfile() {
	return useContext(ProfileContext);
}

export function useRefreshPluginProfile() {
	return useContext(RefreshProfileContext);
}
