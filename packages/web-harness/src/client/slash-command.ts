import {
	CODEX_BUILTIN_COMMANDS,
	type ExternalRuntimeKind,
	type ExternalSlashCommand,
	getExternalRuntimeLabel,
} from "../shared/external-agents.ts";
import type { GoalAction } from "../shared/goals.ts";
import { SWARM_OBJECTIVE_MAX_LENGTH } from "../shared/swarm.ts";
import type { IconName } from "./Icon.tsx";

export type ComposerRuntime = "pi" | ExternalRuntimeKind;
export type ComposerCommandPlugin = "goal" | "swarm" | "canvas" | "plan" | "compact" | "split" | "pr";

export interface ComposerCommandEntry {
	command: string;
	syntax?: string;
	description: string;
	label?: string;
	badge?: string;
	icon?: IconName;
	requiresArg?: boolean;
}

export interface PluginSlashCommandSpec extends ComposerCommandEntry {
	readonly pluginId: string;
	readonly runtimes?: readonly ComposerRuntime[];
}

export type ComposerCommand =
	| { kind: "prompt"; text: string }
	| { kind: "plan"; task: string }
	| { kind: "compact"; instructions?: string }
	| { kind: "split"; task: string }
	| { kind: "pr"; title?: string }
	| { kind: "chat" }
	| { kind: "canvas" }
	| { kind: "hyakki"; objective: string }
	| { kind: "hyakki-continue" }
	| { kind: "hyakki-pause" }
	| { kind: "hyakki-status" }
	| { kind: "goal"; action: GoalAction }
	| { kind: "plugin"; pluginId: string; command: string; args: string };

export interface ComposerCommandPlugins {
	goal?: boolean;
	swarm?: boolean;
	canvas?: boolean;
	plan?: boolean;
	compact?: boolean;
	split?: boolean;
	pr?: boolean;
}

export interface ComposerCommandContext {
	externalRuntime?: ExternalRuntimeKind;
	externalCommands?: readonly (ExternalSlashCommand | string)[];
	plugins?: ComposerCommandPlugins;
	extraCommands?: readonly PluginSlashCommandSpec[];
}

interface BuiltinCommandSpec extends ComposerCommandEntry {
	runtimes: readonly ComposerRuntime[];
	plugin?: ComposerCommandPlugin;
	disabledMessage?: string;
	parse: (args: string) => ComposerCommand;
}

const ALL_RUNTIMES: readonly ComposerRuntime[] = ["pi", "codex-app-server", "acp"];

const BUILTIN_COMMAND_SPECS: readonly BuiltinCommandSpec[] = [
	{
		command: "/plan",
		syntax: "/plan 作業内容",
		description: "編集・承認できる実行プランを作成して開始",
		icon: "list",
		requiresArg: true,
		runtimes: ["pi"],
		plugin: "plan",
		disabledMessage: "アクションプランが無効です。",
		parse(args) {
			if (!args) throw new Error("使い方: /plan 実行したい作業内容");
			if (args.length > 1024 * 1024) throw new Error("作業内容は 1,048,576 文字以内にしてください。");
			return { kind: "plan", task: args };
		},
	},
	{
		command: "/compact",
		syntax: "/compact [指示]",
		description: "会話のコンテキストを圧縮",
		icon: "sparkles",
		requiresArg: false,
		runtimes: ["pi", "codex-app-server"],
		plugin: "compact",
		disabledMessage: "コンテキスト圧縮が無効です。",
		parse(args) {
			return args ? { kind: "compact", instructions: args } : { kind: "compact" };
		},
	},
	{
		command: "/split",
		syntax: "/split 作業内容",
		description: "独立した Worktree ブランチで並列セッションを開始",
		icon: "split",
		requiresArg: true,
		runtimes: ALL_RUNTIMES,
		plugin: "split",
		disabledMessage: "ワークツリー分割が無効です。",
		parse(args) {
			if (!args) throw new Error("使い方: /split 並列で進める作業内容");
			if (args.length > 1024 * 1024) throw new Error("作業内容は 1,048,576 文字以内にしてください。");
			return { kind: "split", task: args };
		},
	},
	{
		command: "/pr",
		syntax: "/pr [タイトル]",
		description: "現在の変更から Pull Request を作成・監視",
		icon: "gitPr",
		requiresArg: true,
		runtimes: ALL_RUNTIMES,
		plugin: "pr",
		disabledMessage: "PR ライフサイクルが無効です。",
		parse(args) {
			if (args.length > 200) throw new Error("PR タイトルは 200 文字以内にしてください。");
			return args ? { kind: "pr", title: args } : { kind: "pr" };
		},
	},
	{
		command: "/hyakki",
		syntax: "/hyakki 目的",
		description: "スウォームを開始 · pause / continue / status",
		icon: "graph",
		requiresArg: true,
		runtimes: ["pi"],
		plugin: "swarm",
		disabledMessage: "Hyakki-Yako が無効です。",
		parse(args) {
			if (!args) throw new Error("使い方: /hyakki 達成したい目的（または pause / continue / status）");
			if (args === "continue" || args === "resume") return { kind: "hyakki-continue" };
			if (args === "pause" || args === "stop") return { kind: "hyakki-pause" };
			if (args === "status") return { kind: "hyakki-status" };
			if (args.length > SWARM_OBJECTIVE_MAX_LENGTH) {
				throw new Error(`目的は ${SWARM_OBJECTIVE_MAX_LENGTH.toLocaleString("ja-JP")} 文字以内にしてください。`);
			}
			return { kind: "hyakki", objective: args };
		},
	},
	{
		command: "/canvas",
		syntax: "/canvas",
		description: "設計エディターを開く（モデル不要）",
		icon: "dock",
		requiresArg: false,
		runtimes: ALL_RUNTIMES,
		plugin: "canvas",
		disabledMessage: "設計キャンバスが無効です。",
		parse(args) {
			if (args) throw new Error("/canvas に引数は指定できません。");
			return { kind: "canvas" };
		},
	},
	{
		command: "/chat",
		syntax: "/chat",
		description: "会話に戻る",
		icon: "chat",
		requiresArg: false,
		runtimes: ALL_RUNTIMES,
		parse(args) {
			if (args) throw new Error("/chat に引数は指定できません。");
			return { kind: "chat" };
		},
	},
	{
		command: "/goal",
		syntax: "/goal 目標",
		description: "目標を開始 · pause / continue / drop / status",
		icon: "gauge",
		requiresArg: true,
		runtimes: ALL_RUNTIMES,
		plugin: "goal",
		disabledMessage: "Goal が無効です。",
		parse(args) {
			const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args);
			const subcommand = match?.[1] ?? "status";
			let rest = match?.[2]?.trim() ?? "";
			if (subcommand === "status" || subcommand === "pause" || subcommand === "drop") {
				if (rest) throw new Error(`使い方: /goal ${subcommand}`);
				return { kind: "goal", action: { op: subcommand === "status" ? "get" : subcommand } };
			}
			const resume = subcommand === "resume" || subcommand === "continue";
			if (!resume && subcommand !== "create") rest = args;
			if (rest.startsWith("--")) throw new Error("使い方: /goal [create] 達成したい目標");
			if (resume) {
				if (rest) throw new Error("使い方: /goal resume");
				return { kind: "goal", action: { op: "resume" } };
			}
			if (!rest) throw new Error("使い方: /goal [create] 達成したい目標");
			if (rest.length > 1024 * 1024) throw new Error("目標は 1,048,576 文字以内にしてください。");
			return { kind: "goal", action: { op: "create", objective: rest } };
		},
	},
];

const BUILTIN_COMMAND_BY_NAME = new Map<string, BuiltinCommandSpec>(
	BUILTIN_COMMAND_SPECS.map((spec) => [spec.command, spec]),
);

export const COMPOSER_COMMANDS: readonly ComposerCommandEntry[] = BUILTIN_COMMAND_SPECS.map(
	({ runtimes: _runtimes, plugin: _plugin, parse: _parse, ...entry }) => entry,
);

function isPluginEnabled(
	plugin: ComposerCommandPlugin | undefined,
	plugins: ComposerCommandPlugins | undefined,
): boolean {
	if (!plugin) return true;
	return plugins?.[plugin] !== false;
}

function isSpecActive(
	spec: BuiltinCommandSpec,
	runtime: ComposerRuntime,
	plugins: ComposerCommandPlugins | undefined,
): boolean {
	return spec.runtimes.includes(runtime) && isPluginEnabled(spec.plugin, plugins);
}

function toCommandEntry(spec: BuiltinCommandSpec): ComposerCommandEntry {
	return {
		command: spec.command,
		syntax: spec.syntax,
		description: spec.description,
		icon: spec.icon,
		requiresArg: spec.requiresArg,
	};
}

function normalizeExternalCommand(
	entry: ExternalSlashCommand | string,
	runtime: ExternalRuntimeKind,
): ComposerCommandEntry {
	const defaultBadge = getExternalRuntimeLabel(runtime);
	if (typeof entry === "string") {
		const cmd = entry.startsWith("/") ? entry : `/${entry}`;
		return {
			command: cmd,
			description: "",
			icon: "sparkles",
			badge: defaultBadge,
		};
	}
	const cmd = entry.name.startsWith("/") ? entry.name : `/${entry.name}`;
	const badge = entry.source === "codex-skill" ? "Skill" : defaultBadge;
	return {
		command: cmd,
		...(entry.inputHint ? { syntax: `${cmd} ${entry.inputHint}`, requiresArg: true } : {}),
		description: entry.description,
		icon: "sparkles",
		badge,
	};
}

function effectiveExternalCommands(
	runtime: ExternalRuntimeKind,
	provided: readonly (ExternalSlashCommand | string)[] | undefined,
): readonly (ExternalSlashCommand | string)[] {
	if (runtime === "codex-app-server") {
		return [...CODEX_BUILTIN_COMMANDS, ...(provided ?? [])];
	}
	return provided ?? [];
}

function hasExternalCommand(
	runtime: ExternalRuntimeKind,
	provided: readonly (ExternalSlashCommand | string)[] | undefined,
	name: string,
): boolean {
	const lower = name.toLowerCase();
	return effectiveExternalCommands(runtime, provided).some((entry) => {
		const raw = typeof entry === "string" ? entry : entry.name;
		const cmd = raw.startsWith("/") ? raw.toLowerCase() : `/${raw.toLowerCase()}`;
		return cmd === lower;
	});
}

/**
 * Single source of truth for the command picker and slash command parser.
 * On external runtimes (ACP and Codex), agent-advertised slash commands take precedence
 * on name collision; non-colliding Hasilan built-ins remain available so picker and execution stay aligned.
 */
export function resolveComposerCommands(context?: ComposerCommandContext): ComposerCommandEntry[] {
	const runtime: ComposerRuntime = context?.externalRuntime ?? "pi";
	const activeBuiltins = BUILTIN_COMMAND_SPECS.filter((spec) => isSpecActive(spec, runtime, context?.plugins)).map(
		toCommandEntry,
	);
	const activeExtras: ComposerCommandEntry[] = [];
	const builtinNames = new Set(activeBuiltins.map((entry) => entry.command.toLowerCase()));
	for (const extra of context?.extraCommands ?? []) {
		const cmd = extra.command.startsWith("/") ? extra.command : `/${extra.command}`;
		if (extra.runtimes && !extra.runtimes.includes(runtime)) continue;
		if (builtinNames.has(cmd.toLowerCase())) continue;
		builtinNames.add(cmd.toLowerCase());
		activeExtras.push({
			command: cmd,
			syntax: extra.syntax,
			description: extra.description,
			label: extra.label,
			badge: extra.badge,
			icon: extra.icon ?? "sparkles",
			requiresArg: extra.requiresArg,
		});
	}
	const combinedBuiltins = [...activeBuiltins, ...activeExtras];
	if (runtime === "pi") {
		return combinedBuiltins;
	}
	const externalEntries: ComposerCommandEntry[] = [];
	const seen = new Set<string>();
	for (const raw of effectiveExternalCommands(runtime, context?.externalCommands)) {
		const normalized = normalizeExternalCommand(raw, runtime);
		const key = normalized.command.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		externalEntries.push(normalized);
	}
	return [...externalEntries, ...combinedBuiltins.filter((entry) => !seen.has(entry.command.toLowerCase()))];
}

/** Only a leading slash is a command. Ordinary messages retain their original whitespace. */
export function parseComposerCommand(text: string, options?: ComposerCommandContext): ComposerCommand {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) return { kind: "prompt", text };
	const separator = trimmed.search(/\s/);
	const name = separator < 0 ? trimmed : trimmed.slice(0, separator);
	const args = separator < 0 ? "" : trimmed.slice(separator).trim();
	const runtime: ComposerRuntime = options?.externalRuntime ?? "pi";

	if (runtime !== "pi" && hasExternalCommand(runtime, options?.externalCommands, name)) {
		return { kind: "prompt", text };
	}

	const spec = BUILTIN_COMMAND_BY_NAME.get(name);
	if (spec && isSpecActive(spec, runtime, options?.plugins)) {
		return spec.parse(args);
	}

	const matchedExtra = (options?.extraCommands ?? []).find((entry) => {
		const cmd = entry.command.startsWith("/") ? entry.command : `/${entry.command}`;
		return cmd === name && (!entry.runtimes || entry.runtimes.includes(runtime));
	});
	if (matchedExtra) {
		if (matchedExtra.requiresArg && !args) {
			throw new Error(`使い方: ${matchedExtra.syntax ?? `${matchedExtra.command} 引数`}`);
		}
		return {
			kind: "plugin",
			pluginId: matchedExtra.pluginId,
			command: matchedExtra.command.startsWith("/") ? matchedExtra.command : `/${matchedExtra.command}`,
			args,
		};
	}

	// ACP agents define their own slash commands; any unreserved slash command forwards verbatim.
	if (runtime === "acp") {
		return { kind: "prompt", text };
	}

	if (spec && !isPluginEnabled(spec.plugin, options?.plugins)) {
		throw new Error(spec.disabledMessage ?? `${name} のプラグインが無効です。`);
	}

	if (runtime !== "pi" && spec && !spec.runtimes.includes(runtime)) {
		throw new Error(`現在の外部エージェントでは ${name} を利用できません。Pi モデルへ切り替えて使用してください。`);
	}

	const available = resolveComposerCommands(options)
		.map((entry) => entry.command)
		.join("、");
	throw new Error(`不明なコマンド: ${name}。${available} を使用してください。`);
}
