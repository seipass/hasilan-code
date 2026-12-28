import type { ClientPlugin } from "../client/plugins/registry.tsx";

export type { ClientEventBus, PluginHostState, PluginOverlayStack } from "../client/plugins/host.ts";
export { clientEventBus, createClientEventBus } from "../client/plugins/host.ts";
export { usePluginProfile, useRefreshPluginProfile } from "../client/plugins/profile.tsx";
export type {
	ClientHostApi,
	ClientPlugin,
	DetailTabCapability,
	PluginDetailTabContribution,
	PluginDetailTabRenderProps,
	PluginDetailViewContext,
	PluginDetailViewContribution,
	PluginHarnessModeContribution,
	PluginHomeWidgetContext,
	PluginHomeWidgetContribution,
	PluginKeybindingRule,
	PluginSettingsTabContext,
	PluginSettingsTabContribution,
	PluginSettingsTabRule,
	PluginSlashCommandContribution,
	PluginSlashCommandExecutionContext,
	PluginSlotContext,
	PluginSlotName,
	PluginSurfaceRendererContribution,
	PluginSurfaceRenderProps,
	PluginToolRendererContribution,
} from "../client/plugins/registry.tsx";
export {
	clientHostApi,
	PluginErrorBoundary,
	PluginSlot,
	registerClientPlugin,
	usePluginSlot,
} from "../client/plugins/registry.tsx";
export type { WorkspacePanel, WorkspacePanelProps } from "../client/plugins/workspace-panels.ts";

/** Type-checked identity helper for authoring client plugins. */
export function defineClientPlugin(plugin: ClientPlugin): ClientPlugin {
	return plugin;
}
