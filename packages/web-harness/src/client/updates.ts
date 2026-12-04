import { useCallback, useEffect, useState } from "react";
import { parseUpdateState, type UpdateAction, type UpdateState } from "../shared/updates.ts";
import { api, command } from "./api.ts";
import { usePreferenceState } from "./preferences.ts";

const WEB_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;

export interface UpdateController {
	state?: UpdateState;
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

export function useUpdateState(): UpdateController {
	const [desktop] = useState(isDesktopRuntime);
	const [state, setState] = useState<UpdateState>();
	const [webAutoCheck, setWebAutoCheck] = usePreferenceState("pi-web-auto-update-check", true);

	useEffect(() => {
		if (!desktop) return;
		const onMessage = (event: MessageEvent<unknown>) => {
			if (event.source !== window || event.origin !== window.location.origin) return;
			if (!event.data || typeof event.data !== "object") return;
			const payload = event.data as { type?: unknown; state?: unknown };
			if (payload.type !== "hasilan:update-state") return;
			const parsed = parseUpdateState(payload.state);
			if (parsed) setState(parsed);
		};
		window.addEventListener("message", onMessage);
		postDesktopAction({ type: "hasilan:update-action", action: "sync" });
		return () => window.removeEventListener("message", onMessage);
	}, [desktop]);

	useEffect(() => {
		if (desktop) return;
		const controller = new AbortController();
		const load = async () => {
			try {
				const initial = parseUpdateState(await api<unknown>("/api/updates", { signal: controller.signal }));
				if (!initial || controller.signal.aborted) return;
				setState({ ...initial, autoUpdate: webAutoCheck });
				if (webAutoCheck && initial.status === "idle") {
					const checked = parseUpdateState(await command<unknown>("/api/updates/check", {}, "POST"));
					if (checked && !controller.signal.aborted) setState({ ...checked, autoUpdate: webAutoCheck });
				}
			} catch {
				/* Update checks are best-effort and never block the workspace. */
			}
		};
		void load();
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
	}, [desktop, webAutoCheck]);

	const check = useCallback(async () => {
		if (desktop) {
			postDesktopAction({ type: "hasilan:update-action", action: "check" });
			return;
		}
		setState((previous) => (previous ? { ...previous, status: "checking", error: undefined } : previous));
		try {
			const checked = parseUpdateState(await command<unknown>("/api/updates/check?force=1", {}, "POST"));
			if (checked) setState({ ...checked, autoUpdate: webAutoCheck });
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
	}, [desktop, webAutoCheck]);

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

	return { state, check, download, install, setAutoUpdate };
}
