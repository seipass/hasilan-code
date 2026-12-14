import { useCallback, useEffect, useRef, useState } from "react";
import { UPDATES_ID } from "../shared/plugin-profile.ts";
import { parseUpdateState, type UpdateAction, type UpdateState } from "../shared/updates.ts";
import { api, command, errorMessage } from "./api.ts";
import { usePluginProfile } from "./plugins/profile.tsx";
import { usePreferenceState } from "./preferences.ts";

const WEB_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;

export interface UpdateController {
	state?: UpdateState;
	loading: boolean;
	loadError?: string;
	check: () => Promise<void>;
	download: () => void;
	install: () => void;
	setAutoUpdate: (enabled: boolean) => void;
}

function isDesktopRuntime(): boolean {
	return typeof document !== "undefined" && Boolean(document.documentElement.dataset.desktopPlatform);
}

function postDesktopAction(action: UpdateAction): void {
	if (typeof window === "undefined") return;
	window.postMessage(action, window.location.origin);
}

export function useUpdateState(enabledOverride?: boolean): UpdateController {
	const profile = usePluginProfile();
	const enabled = enabledOverride ?? (profile ? profile.activeIds.includes(UPDATES_ID) : false);
	const [desktop] = useState(isDesktopRuntime);
	const [state, setState] = useState<UpdateState>();
	const [loading, setLoading] = useState(enabled);
	const [loadError, setLoadError] = useState<string>();
	const webLoad = useRef<AbortController | undefined>(undefined);
	const desktopDeadline = useRef<number | undefined>(undefined);
	const syncDesktop = useCallback(() => {
		if (!enabled) return;
		setLoading(true);
		setLoadError(undefined);
		window.clearTimeout(desktopDeadline.current);
		desktopDeadline.current = window.setTimeout(() => {
			setLoading(false);
			setLoadError("デスクトップアプリから応答がありませんでした。");
		}, 15000);
		postDesktopAction({ type: "hasilan:update-action", action: "sync" });
	}, [enabled]);
	const [webAutoCheck, setWebAutoCheck] = usePreferenceState("pi-web-auto-update-check", true);

	useEffect(() => {
		if (!enabled) {
			setState(undefined);
			setLoading(false);
			setLoadError(undefined);
			return;
		}
		if (!desktop) return;
		const onMessage = (event: MessageEvent<unknown>) => {
			if (event.source !== window || event.origin !== window.location.origin) return;
			if (!event.data || typeof event.data !== "object") return;
			const payload = event.data as { type?: unknown; state?: unknown };
			if (payload.type !== "hasilan:update-state") return;
			const parsed = parseUpdateState(payload.state);
			window.clearTimeout(desktopDeadline.current);
			setLoading(false);
			if (parsed) {
				setState(parsed);
				setLoadError(undefined);
			} else {
				setLoadError("更新情報の形式が正しくありません。");
			}
		};
		window.addEventListener("message", onMessage);
		syncDesktop();
		return () => {
			window.removeEventListener("message", onMessage);
			window.clearTimeout(desktopDeadline.current);
		};
	}, [enabled, desktop, syncDesktop]);

	const loadInitial = useCallback(
		async (signal: AbortSignal) => {
			if (!enabled) return;
			setLoading(true);
			setLoadError(undefined);
			let initial: UpdateState;
			try {
				const parsed = parseUpdateState(await api<unknown>("/api/updates", { signal }));
				if (signal.aborted) return;
				if (!parsed) throw new Error("更新情報の形式が正しくありません。");
				initial = parsed;
				setState({ ...initial, autoUpdate: webAutoCheck });
			} catch (reason) {
				if (!signal.aborted) setLoadError(errorMessage(reason));
				return;
			} finally {
				if (!signal.aborted) setLoading(false);
			}
			if (webAutoCheck && initial.status === "idle") {
				try {
					const checked = parseUpdateState(await command<unknown>("/api/updates/check", {}, "POST"));
					if (checked && !signal.aborted) setState({ ...checked, autoUpdate: webAutoCheck });
				} catch {
					/* Keep the loaded update information if the automatic check fails. */
				}
			}
		},
		[enabled, webAutoCheck],
	);

	useEffect(() => {
		if (!enabled || desktop) return;
		const controller = new AbortController();
		webLoad.current = controller;
		void loadInitial(controller.signal);
		if (!webAutoCheck) return () => controller.abort();
		const interval = window.setInterval(() => {
			void command<unknown>("/api/updates/check", {}, "POST")
				.then((raw) => {
					const checked = parseUpdateState(raw);
					if (checked && !controller.signal.aborted) setState({ ...checked, autoUpdate: webAutoCheck });
				})
				.catch(() => undefined);
		}, WEB_POLL_INTERVAL_MS);
		return () => {
			controller.abort();
			window.clearInterval(interval);
		};
	}, [enabled, desktop, webAutoCheck, loadInitial]);

	const check = useCallback(async () => {
		if (!enabled) return;
		if (desktop) {
			if (state) postDesktopAction({ type: "hasilan:update-action", action: "check" });
			else syncDesktop();
			return;
		}
		if (!state) {
			if (!loading && webLoad.current) await loadInitial(webLoad.current.signal);
			return;
		}
		setState((previous) => (previous ? { ...previous, status: "checking", error: undefined } : previous));
		try {
			const checked = parseUpdateState(await command<unknown>("/api/updates/check?force=1", {}, "POST"));
			if (!checked) throw new Error("更新情報の形式が正しくありません。");
			setState({ ...checked, autoUpdate: webAutoCheck });
		} catch (error) {
			setState((previous) =>
				previous
					? {
							...previous,
							status: "error",
							error: error instanceof Error ? error.message : "更新を確認できませんでした。",
						}
					: previous,
			);
		}
	}, [enabled, desktop, webAutoCheck, state, syncDesktop, loading, loadInitial]);

	const download = useCallback(() => {
		if (desktop) postDesktopAction({ type: "hasilan:update-action", action: "download" });
	}, [desktop]);

	const install = useCallback(() => {
		if (desktop) postDesktopAction({ type: "hasilan:update-action", action: "install" });
	}, [desktop]);

	const setAutoUpdate = useCallback(
		(enabled: boolean) => {
			if (desktop) {
				postDesktopAction({ type: "hasilan:update-action", action: "set-auto-update", enabled });
				setState((previous) => (previous ? { ...previous, autoUpdate: enabled } : previous));
				return;
			}
			setWebAutoCheck(enabled);
			setState((previous) => (previous ? { ...previous, autoUpdate: enabled } : previous));
		},
		[desktop, setWebAutoCheck],
	);

	return { state, loading, loadError, check, download, install, setAutoUpdate };
}
