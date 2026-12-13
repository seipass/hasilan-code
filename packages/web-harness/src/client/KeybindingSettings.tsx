import { useEffect, useMemo, useState } from "react";
import { stringArraysEqual } from "../shared/object-utils.ts";
import { WORKSPACE_ROUTER_ID } from "../shared/plugin-profile.ts";
import { errorMessage } from "./api.ts";
import { type AppKeybindingDescriptor, DEFAULT_APP_KEYBINDINGS } from "./app-keybindings.ts";
import { usePluginProfile } from "./plugins/profile.tsx";
import { resolveActiveKeybindingDescriptors, useRegisteredClientPlugins } from "./plugins/registry.tsx";
import { preferences, usePreferenceState } from "./preferences.ts";

type Bindings = Record<string, string[]>;

const CORE_ACTIONS: readonly AppKeybindingDescriptor[] = [
	{
		id: "composer.send",
		label: "送信",
		description: "通常の送信。実行中は実行中の指示になります。",
		defaultKeys: DEFAULT_APP_KEYBINDINGS["composer.send"],
	},
	{
		id: "composer.followUp",
		label: "完了後に指示",
		description: "実行中の応答が終わってから届く指示を送ります。",
		defaultKeys: DEFAULT_APP_KEYBINDINGS["composer.followUp"],
	},
];

const WORKSPACE_ROUTER_ACTION: AppKeybindingDescriptor = {
	id: "composer.routeWorkspace",
	label: "送信先を選ぶ",
	description: "判断モデルにワークスペースと会話を選ばせます。",
	defaultKeys: DEFAULT_APP_KEYBINDINGS["composer.routeWorkspace"],
};

function normalize(value: string): string | undefined {
	const parts = value
		.toLowerCase()
		.split("+")
		.map((part) => part.trim())
		.filter(Boolean);
	const key = parts.at(-1);
	if (!key) return undefined;
	const modifiers = ["ctrl", "meta", "shift", "alt"].filter((modifier) => parts.includes(modifier));
	return [...modifiers, key].join("+");
}

/** Key bindings live in shared preferences, so one editor covers web and desktop. */
export function KeybindingSettings() {
	const profile = usePluginProfile();
	const registeredPlugins = useRegisteredClientPlugins();
	const workspaceRouterEnabled = profile ? profile.activeIds.includes(WORKSPACE_ROUTER_ID) : true;
	const actions = useMemo<readonly AppKeybindingDescriptor[]>(() => {
		const pluginActions = resolveActiveKeybindingDescriptors(profile?.activeIds, registeredPlugins);
		const seen = new Set<string>();
		const list: AppKeybindingDescriptor[] = [];
		for (const item of [...CORE_ACTIONS, ...(workspaceRouterEnabled ? [WORKSPACE_ROUTER_ACTION] : []), ...pluginActions]) {
			if (seen.has(item.id)) continue;
			seen.add(item.id);
			list.push(item);
		}
		return list;
	}, [profile?.activeIds, registeredPlugins, workspaceRouterEnabled]);

	const fallback = (): Bindings =>
		Object.fromEntries(actions.map((action) => [action.id, [...action.defaultKeys]]));
	const [bindings, setBindings] = usePreferenceState<Bindings>("pi-web-keybindings", fallback);
	const [editing, setEditing] = useState<string>();
	const [capture, setCapture] = useState("");
	const [error, setError] = useState<string>();

	useEffect(() => {
		if (!editing) return;
		const handler = (event: KeyboardEvent) => {
			event.preventDefault();
			event.stopPropagation();
			if (event.key === "Escape") {
				setEditing(undefined);
				setCapture("");
				setError(undefined);
				return;
			}
			const key = event.key.toLowerCase();
			if (["control", "meta", "shift", "alt"].includes(key)) return;
			const parts = [
				event.ctrlKey ? "ctrl" : "",
				event.metaKey ? "meta" : "",
				event.shiftKey ? "shift" : "",
				event.altKey ? "alt" : "",
				key,
			].filter(Boolean);
			setCapture(parts.join("+"));
		};
		window.addEventListener("keydown", handler, true);
		return () => window.removeEventListener("keydown", handler, true);
	}, [editing]);

	function save(action: string): void {
		const binding = normalize(capture);
		if (!binding) {
			setError("修飾キーとキーを1つ以上入力してください。");
			return;
		}
		const next: Bindings = { ...bindings, [action]: [binding] };
		try {
			setBindings(next);
			void preferences.flush().catch((reason: unknown) => setError(errorMessage(reason)));
			setEditing(undefined);
			setCapture("");
			setError(undefined);
		} catch (reason) {
			setError(errorMessage(reason));
		}
	}

	return (
		<section id="appearance-keys" className="appearance-card">
			<div className="appearance-card-header">
				<div>
					<h3>キー割り当て</h3>
					<p className="appearance-card-desc">
						入力欄やプラグイン機能で使うショートカットキーを変更できます（Web・デスクトップ共有）。
					</p>
				</div>
			</div>
			<ul className="keybinding-list">
				{actions.map((action) => {
					const current = bindings[action.id] ?? action.defaultKeys;
					return (
						<li key={action.id} className="keybinding-row">
							<div>
								<strong>{action.label}</strong>
								<span>{action.description}</span>
							</div>
							<div className="keybinding-controls">
								{editing === action.id ? (
									<>
										<kbd aria-live="polite">{capture || "キーを押してください"}</kbd>
										<span className="keybinding-actions">
											<button
												type="button"
												className="appearance-primary-btn"
												onClick={() => save(action.id)}
												disabled={!capture}
											>
												保存
											</button>
											<button
												type="button"
												className="appearance-ghost-btn"
												onClick={() => {
													setEditing(undefined);
													setCapture("");
												}}
											>
												取消
											</button>
										</span>
									</>
								) : (
									<>
										<kbd>{current.join(" / ")}</kbd>
										<span className="keybinding-actions">
											<button
												type="button"
												className="appearance-ghost-btn"
												onClick={() => {
													setEditing(action.id);
													setCapture("");
													setError(undefined);
												}}
											>
												変更
											</button>
											<button
												type="button"
												className="appearance-ghost-btn"
												disabled={stringArraysEqual(current, action.defaultKeys)}
												onClick={() => setBindings({ ...bindings, [action.id]: [...action.defaultKeys] })}
											>
												既定に戻す
											</button>
										</span>
									</>
								)}
							</div>
						</li>
					);
				})}
			</ul>
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			<p className="fine-print">Enter だけを割り当てると、改行は Shift + Enter になります。</p>
		</section>
	);
}
