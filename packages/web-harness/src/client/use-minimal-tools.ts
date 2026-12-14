import { useCallback, useEffect, useState } from "react";
import { DEFAULT_MINIMAL_TOOLS, type MinimalModeSettings, normalizeMinimalTools } from "../shared/harness-mode.ts";
import { NATIVE_PI_RUNTIME_ID } from "../shared/plugin-profile.ts";
import { api, command, errorMessage } from "./api.ts";

export function useMinimalTools({
	workspaceId,
	catalogVersion,
	onError,
}: {
	workspaceId?: string;
	catalogVersion: number;
	onError: (message: string) => void;
}) {
	const [minimalTools, setMinimalTools] = useState<string[]>(() => [...DEFAULT_MINIMAL_TOOLS]);
	const [savingMinimalTools, setSavingMinimalTools] = useState(false);

	useEffect(() => {
		void catalogVersion;
		if (!workspaceId) return;
		const controller = new AbortController();
		void api<Partial<MinimalModeSettings>>(`/api/plugin-config/${NATIVE_PI_RUNTIME_ID}`, {
			signal: controller.signal,
		})
			.then((loaded) => {
				if (!controller.signal.aborted && loaded.tools) setMinimalTools(normalizeMinimalTools(loaded.tools));
			})
			.catch(() => undefined);
		return () => controller.abort();
	}, [workspaceId, catalogVersion]);

	const changeMinimalTools = useCallback(
		async (nextTools: string[]) => {
			const normalized = normalizeMinimalTools(nextTools);
			const previous = minimalTools;
			setMinimalTools(normalized);
			setSavingMinimalTools(true);
			try {
				const saved = await command<MinimalModeSettings>(
					`/api/plugin-config/${NATIVE_PI_RUNTIME_ID}`,
					{ tools: normalized },
					"PATCH",
				);
				if (saved.tools) setMinimalTools(normalizeMinimalTools(saved.tools));
			} catch (reason) {
				setMinimalTools(previous);
				onError(errorMessage(reason));
			} finally {
				setSavingMinimalTools(false);
			}
		},
		[minimalTools, onError],
	);

	return { minimalTools, savingMinimalTools, changeMinimalTools };
}
