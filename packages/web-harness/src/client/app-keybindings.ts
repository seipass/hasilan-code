import { preferences } from "./preferences.ts";

export const DEFAULT_APP_KEYBINDINGS = {
	"composer.send": ["enter"],
	"composer.followUp": ["ctrl+enter", "meta+enter"],
	"composer.routeWorkspace": ["ctrl+shift+enter", "meta+shift+enter"],
	"layout.switcher": ["ctrl+alt+l", "meta+alt+l"],
	"session.search": ["ctrl+k", "meta+k"],
	"files.quickOpen": ["ctrl+p", "meta+p"],
} as const;

export type BuiltinAppKeybinding = keyof typeof DEFAULT_APP_KEYBINDINGS;
export type AppKeybinding = BuiltinAppKeybinding | (string & {});

export interface AppKeybindingDescriptor {
	readonly id: string;
	readonly label: string;
	readonly description: string;
	readonly defaultKeys: readonly string[];
}

type KeyEvent = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">;

const dynamicDefaults = new Map<string, readonly string[]>();

export function registerAppKeybindingDefaults(action: string, defaultKeys: readonly string[]): () => void {
	dynamicDefaults.set(action, [...defaultKeys]);
	return () => {
		dynamicDefaults.delete(action);
	};
}

export function getDefaultKeysForAction(action: string, fallbackDefaults?: readonly string[]): readonly string[] {
	if (action in DEFAULT_APP_KEYBINDINGS) {
		return DEFAULT_APP_KEYBINDINGS[action as BuiltinAppKeybinding];
	}
	return dynamicDefaults.get(action) ?? fallbackDefaults ?? [];
}

/** Overrides are shared with the desktop through the agent profile. */
export function matchesAppKeybinding(
	event: KeyEvent,
	action: AppKeybinding,
	fallbackDefaults?: readonly string[],
): boolean {
	let keys: readonly string[] = getDefaultKeysForAction(action, fallbackDefaults);
	try {
		const config: unknown = JSON.parse(preferences.getItem("pi-web-keybindings") ?? "{}");
		if (config && typeof config === "object" && action in config) {
			const configured = Reflect.get(config, action) as unknown;
			if (Array.isArray(configured) && configured.every((value: unknown) => typeof value === "string")) {
				keys = configured;
			}
		}
	} catch {
		/* Defaults remain usable without browser storage. */
	}
	return keys.some((binding) => {
		const parts = binding.toLowerCase().split("+");
		return (
			parts.at(-1) === event.key.toLowerCase() &&
			parts.includes("ctrl") === event.ctrlKey &&
			parts.includes("meta") === event.metaKey &&
			parts.includes("shift") === event.shiftKey &&
			parts.includes("alt") === event.altKey
		);
	});
}
