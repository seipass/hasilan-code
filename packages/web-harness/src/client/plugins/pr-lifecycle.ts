import { useEffect, useState } from "react";
import { PR_LIFECYCLE_ID } from "../../shared/plugin-profile.ts";
import type { WorkspaceGitSummary } from "../../shared/pr-lifecycle.ts";
import { api } from "../api.ts";
import type { SessionDetail } from "../types.ts";
import { usePluginProfile } from "./profile.tsx";

export function usePrGitSummary({
	mode,
	session,
	workspaceId,
	filesVersion,
}: {
	mode: string;
	session?: SessionDetail;
	workspaceId?: string;
	filesVersion: number;
}): WorkspaceGitSummary | undefined {
	const profile = usePluginProfile();
	const enabled = profile?.activeIds.includes(PR_LIFECYCLE_ID) ?? true;
	const [summary, setSummary] = useState<WorkspaceGitSummary>();
	const gitSessionId = session?.sessionId;
	const gitSessionAvailability = session?.availability;
	const gitLatestSettledAt = session?.latestRun?.settledAt;
	const gitCurrentRunId = session?.currentRun?.runId;

	useEffect(() => {
		void gitLatestSettledAt;
		void gitCurrentRunId;
		void filesVersion;
		if (mode !== "chat" || !enabled) {
			if (!enabled) setSummary(undefined);
			return;
		}
		const endpoint =
			gitSessionId && gitSessionAvailability === "ready"
				? `/api/sessions/${encodeURIComponent(gitSessionId)}/git-status`
				: workspaceId
					? `/api/workspaces/${encodeURIComponent(workspaceId)}/git-status`
					: undefined;
		if (!endpoint) {
			setSummary(undefined);
			return;
		}
		const controller = new AbortController();
		void api<WorkspaceGitSummary>(endpoint, { signal: controller.signal })
			.then((next) => {
				if (!controller.signal.aborted) setSummary(next);
			})
			.catch(() => {
				if (!controller.signal.aborted) setSummary(undefined);
			});
		return () => controller.abort();
	}, [
		mode,
		enabled,
		gitSessionId,
		gitSessionAvailability,
		gitLatestSettledAt,
		gitCurrentRunId,
		workspaceId,
		filesVersion,
	]);

	return summary;
}
