import type { ExternalRuntimeKind } from "../shared/external-agents.ts";
import type { GoalAction } from "../shared/goals.ts";
import { SWARM_OBJECTIVE_MAX_LENGTH } from "../shared/swarm.ts";

export interface ComposerCommandEntry {
	command: string;
	syntax?: string;
	description: string;
	label?: string;
	badge?: string;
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
	| { kind: "goal"; action: GoalAction };

export const COMPOSER_COMMANDS: readonly ComposerCommandEntry[] = [
	{ command: "/plan", syntax: "/plan 作業内容", description: "編集・承認できる実行プランを作成して開始" },
	{ command: "/compact", syntax: "/compact [指示]", description: "会話のコンテキストを圧縮" },
	{ command: "/split", syntax: "/split 作業内容", description: "独立した Worktree ブランチで並列セッションを開始" },
	{ command: "/pr", syntax: "/pr [タイトル]", description: "現在の変更から Pull Request を作成・監視" },
	{ command: "/hyakki", syntax: "/hyakki 目的", description: "スウォームを開始 · pause / continue / status" },
	{ command: "/canvas", syntax: "/canvas", description: "設計エディターを開く（モデル不要）" },
	{ command: "/chat", syntax: "/chat", description: "会話に戻る" },
	{
		command: "/goal",
		syntax: "/goal 目標",
		description: "目標を開始 · pause / continue / drop / status",
	},
];

/** Only a leading slash is a command. Ordinary messages retain their original whitespace. */
export function parseComposerCommand(
	text: string,
	options?: { externalRuntime?: ExternalRuntimeKind; externalCommands?: readonly string[] },
): ComposerCommand {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) return { kind: "prompt", text };
	const separator = trimmed.search(/\s/);
	const name = separator < 0 ? trimmed : trimmed.slice(0, separator);
	const args = separator < 0 ? "" : trimmed.slice(separator).trim();
	const runtime = options?.externalRuntime;
	if (name === "/split") {
		if (!args) throw new Error("使い方: /split 並列で進める作業内容");
		if (args.length > 1024 * 1024) throw new Error("作業内容は 1,048,576 文字以内にしてください。");
		return { kind: "split", task: args };
	}
	if (name === "/pr") {
		if (args.length > 200) throw new Error("PR タイトルは 200 文字以内にしてください。");
		return args ? { kind: "pr", title: args } : { kind: "pr" };
	}
	if (name === "/canvas" || name === "/chat") {
		if (args) throw new Error(`${name} に引数は指定できません。`);
		return { kind: name === "/canvas" ? "canvas" : "chat" };
	}
	// ACP agents define their own slash commands (including `/plan`, `/init`, `/review`, `/compact`);
	// forward non-workspace slash inputs verbatim to `session/prompt`.
	if (runtime === "acp") {
		return { kind: "prompt", text };
	}
	if (name === "/compact") {
		return args ? { kind: "compact", instructions: args } : { kind: "compact" };
	}
	if (runtime === "codex-app-server") {
		if (name === "/hyakki") {
			throw new Error(
				"現在の外部エージェントでは /hyakki を利用できません。Pi モデルへ切り替えて使用してください。",
			);
		}
		if (name === "/goal") {
			throw new Error("現在の外部エージェントでは /goal を利用できません。Pi モデルへ切り替えて使用してください。");
		}
		const bare = name.slice(1).toLowerCase();
		const knownExternal = options?.externalCommands?.some((entry) => entry.toLowerCase() === bare) ?? false;
		if (bare === "review" || bare === "plan" || knownExternal) {
			return { kind: "prompt", text };
		}
		throw new Error(
			`不明なコマンド: ${name}。/review、/plan、/compact、/split、/pr、/canvas、/chat を使用してください。`,
		);
	}
	if (name === "/plan") {
		if (!args) throw new Error("使い方: /plan 実行したい作業内容");
		if (args.length > 1024 * 1024) throw new Error("作業内容は 1,048,576 文字以内にしてください。");
		return { kind: "plan", task: args };
	}
	if (name === "/hyakki") {
		if (!args) throw new Error("使い方: /hyakki 達成したい目的（または pause / continue / status）");
		if (args === "continue" || args === "resume") return { kind: "hyakki-continue" };
		if (args === "pause" || args === "stop") return { kind: "hyakki-pause" };
		if (args === "status") return { kind: "hyakki-status" };
		if (args.length > SWARM_OBJECTIVE_MAX_LENGTH)
			throw new Error(`目的は ${SWARM_OBJECTIVE_MAX_LENGTH.toLocaleString("ja-JP")} 文字以内にしてください。`);
		return { kind: "hyakki", objective: args };
	}
	if (name !== "/goal") {
		throw new Error(`不明なコマンド: ${name}。/plan、/compact、/hyakki、/canvas、/chat、/goal を使用してください。`);
	}
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args);
	const subcommand = match?.[1] ?? "status";
	let rest = match?.[2]?.trim() ?? "";
	if (["status", "pause", "drop"].includes(subcommand)) {
		if (rest) throw new Error(`使い方: /goal ${subcommand}`);
		return { kind: "goal", action: { op: subcommand === "status" ? "get" : (subcommand as "pause" | "drop") } };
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
}
