import { STORAGE_USAGE_ID } from "../../../shared/plugin-profile.ts";
import { AccountUsagePanel } from "../../AccountUsagePanel.tsx";
import { StoragePanel } from "../../StoragePanel.tsx";
import type { PluginSettingsTabContext } from "../registry.tsx";

export function UsageSettingsTab({ context }: { context: PluginSettingsTabContext }) {
	const storageUsageEnabled = context.hasExplicitPlugin?.(STORAGE_USAGE_ID) ?? false;
	return (
		<>
			<AccountUsagePanel />
			{storageUsageEnabled && <StoragePanel />}
		</>
	);
}
