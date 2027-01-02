import {
	ACCOUNT_USAGE_ID,
	ACTION_PLAN_ID,
	AST_TOOLS_ID,
	ATTACHMENTS_ID,
	AUTH_PROVIDERS_ID,
	BROWSER_ADJUSTMENTS_ID,
	BROWSER_TOOLS_ID,
	CANVAS_ID,
	CODEMODE_TOOLS_ID,
	COMPACTION_ID,
	COMPUTER_TOOLS_ID,
	DEFAULT_THEME_ID,
	EXTERNAL_AGENTS_ID,
	FREEHAND_ID,
	GIT_REVIEW_ID,
	GITHUB_DASHBOARD_ID,
	GOAL_ID,
	HASHLINE_ID,
	HYAKKI_ID,
	JEV_COMPUTER_ID,
	LAYOUT_SWITCHER_ID,
	LSP_TOOLS_ID,
	MCP_SERVER_ID,
	MCP_TOOLS_ID,
	MEMORY_ID,
	MODEL_PROVIDERS_ID,
	MULTI_SESSION_TRAY_ID,
	NATIVE_PI_RUNTIME_ID,
	PLAN_EXECUTION_ID,
	PLUGIN_CREATOR_ID,
	PLUGIN_MANAGER_ID,
	type PluginManifestMeta,
	PR_LIFECYCLE_ID,
	PYTHON_KERNEL_ID,
	RECOVERY_MODE_ID,
	REMOTE_ACCESS_UI_ID,
	RUNTIME_CONTEXT_ID,
	SANDBOX_ID,
	SESSION_ARCHIVE_ID,
	SESSION_CHECKPOINTS_ID,
	SESSION_IMPORT_ID,
	SESSION_SEARCH_ID,
	SESSION_SPLIT_ID,
	SESSION_STORAGE_ID,
	SESSION_TODO_ID,
	SHELL_PROCESS_ID,
	STORAGE_USAGE_ID,
	SUDO_ASKPASS_ID,
	standardTheme,
	TEAM_TOOLS_ID,
	TELEMETRY_ID,
	TERMINAL_ID,
	TEXT_TRANSFORM_ID,
	TOOL_SEARCH_ID,
	TTSR_ID,
	UPDATES_ID,
	USAGE_ANALYTICS_ID,
	WEB_SEARCH_ID,
	WORK_OVERVIEW_ID,
	WORKSPACE_FILES_ID,
	WORKSPACE_POLICY_ID,
	WORKSPACE_ROUTER_ID,
	WORKSPACE_UI_ID,
} from "../../shared/plugin-profile.ts";
import {
	type BuiltinPluginSpec,
	defineBuiltinPlugin,
	defineServerPlugin,
	importBuiltinPluginModule,
	type loadServerProfile,
	type ServerPlugin,
} from "./server-profile.ts";
import type { SessionStorage } from "./session-storage.ts";

type ServerProfileRuntime = Awaited<ReturnType<typeof loadServerProfile>>;

function lazyFactory(stem: string, exportName: string): () => Promise<ServerPlugin> {
	return async () => {
		const mod = await importBuiltinPluginModule<Record<string, () => ServerPlugin | Promise<ServerPlugin>>>(stem);
		return mod[exportName]();
	};
}

function clientFeatureSpec(id: string, meta: PluginManifestMeta): BuiltinPluginSpec {
	return defineBuiltinPlugin({
		id,
		meta,
		requires: [WORKSPACE_UI_ID],
		clientFeature: true,
		load: () =>
			defineServerPlugin({
				apiVersion: 2,
				meta,
				requires: [WORKSPACE_UI_ID],
				clientFeature: true,
				activate() {},
			}),
	});
}

/**
 * Builds the declarative catalog of all built-in plugins with lazy module evaluation.
 * Disabled plugins are never imported or evaluated during startup.
 */
export function createBuiltinPluginCatalog(
	agentDir: string,
	getRuntime: () => ServerProfileRuntime,
): Map<string, BuiltinPluginSpec> {
	const specs: BuiltinPluginSpec[] = [
		defineBuiltinPlugin({
			id: NATIVE_PI_RUNTIME_ID,
			meta: {
				label: "標準 Pi 実行ランタイム",
				description: "ネイティブモデル実行および Minimal モードの許可ツールを管理します。",
				category: "core",
			},
			load: lazyFactory("native-pi-runtime", "nativePiRuntimePlugin"),
		}),
		defineBuiltinPlugin({
			id: HASHLINE_ID,
			meta: {
				label: "ファイル操作（Hashline）",
				description: "行ハッシュ検証付きでワークスペース内のファイルを閲覧・検索・編集します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("workspace-tools", "hashlinePlugin"),
		}),
		defineBuiltinPlugin({
			id: SHELL_PROCESS_ID,
			meta: {
				label: "シェルコマンド実行",
				description: "ワークスペース内でコマンドやスクリプトを実行・監視します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("workspace-tools", "shellProcessPlugin"),
		}),
		defineBuiltinPlugin({
			id: BROWSER_TOOLS_ID,
			meta: {
				label: "ブラウザ操作",
				description: "ヘッドレスブラウザでWebページの閲覧・操作・撮影を行います。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("browser-tools", "browserToolsPlugin"),
		}),
		defineBuiltinPlugin({
			id: COMPUTER_TOOLS_ID,
			meta: {
				label: "デスクトップ操作",
				description: "画面キャプチャとマウス・キーボード入力によるPC操作を行います。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("computer-tools", "computerToolsPlugin"),
		}),
		defineBuiltinPlugin({
			id: JEV_COMPUTER_ID,
			meta: {
				label: "デスクトップ操作（JEV）",
				description: "JEVバックエンド経由でデスクトップ環境を操作します。",
				category: "tools",
			},
			requires: [COMPUTER_TOOLS_ID],
			hotReloadable: true,
			load: lazyFactory("jev-computer", "jevComputerPlugin"),
		}),
		defineBuiltinPlugin({
			id: WEB_SEARCH_ID,
			meta: {
				label: "Web検索",
				description: "検索エンジン経由で最新のWeb情報を取得します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("web-search", "webSearchPlugin"),
		}),
		defineBuiltinPlugin({
			id: MCP_TOOLS_ID,
			meta: {
				label: "MCP サーバー連携",
				description: "mcp.json で設定された MCP サーバーへ接続し、ツール・リソースをエージェントへ提供します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("mcp-tools", "mcpToolsPlugin"),
		}),
		defineBuiltinPlugin({
			id: MCP_SERVER_ID,
			meta: {
				label: "MCP サーバー公開",
				description:
					"外部の AI クライアントから hCode を MCP 経由で操作できるようにします（stdio / Streamable HTTP / Tailscale）。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("mcp-server", "mcpServerPlugin"),
		}),
		defineBuiltinPlugin({
			id: CODEMODE_TOOLS_ID,
			meta: {
				label: "CodeMode（JS サンドボックス）",
				description: "QuickJS サンドボックス内で複数ツールを連携・並列実行できる codemode ツールを提供します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("codemode-tools", "codemodeToolsPlugin"),
		}),
		defineBuiltinPlugin({
			id: TOOL_SEARCH_ID,
			meta: {
				label: "ツール遅延検索（BM25）",
				description:
					"大量のツールや MCP ツールを必要に応じて BM25 で検索・有効化する tool_search ツールを提供します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("codemode-tools", "toolSearchPlugin"),
		}),
		defineBuiltinPlugin({
			id: LSP_TOOLS_ID,
			meta: {
				label: "LSP コード知能",
				description:
					"Language Server Protocol 経由で診断・定義ジャンプ・型情報・リネーム・フォーマットを提供します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("lsp", "lspPlugin"),
		}),
		defineBuiltinPlugin({
			id: AST_TOOLS_ID,
			meta: {
				label: "AST 構造検索・リライト",
				description: "ast-grep ベースの構文木検索・構造置換ツールと多言語ブロック解決を提供します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("ast-tools", "astToolsPlugin"),
		}),
		defineBuiltinPlugin({
			id: TEAM_TOOLS_ID,
			meta: {
				label: "チーム・サブエージェント",
				description: "複数のサブエージェントを立ち上げて並行作業を管理します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("team-tools", "teamToolsPlugin"),
		}),
		defineBuiltinPlugin({
			id: ACTION_PLAN_ID,
			meta: {
				label: "実行プランカード",
				description: "複数ステップの変更を事前に編集・承認し、進捗やテスト結果を記録します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("action-plan", "actionPlanPlugin"),
		}),
		defineBuiltinPlugin({
			id: PR_LIFECYCLE_ID,
			meta: {
				label: "PR ライフサイクル",
				description: "Git 状態の監視・PR 作成・CI 修正・マージを会話内カードから操作します。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("pr-lifecycle", "prLifecyclePlugin"),
		}),
		defineBuiltinPlugin({
			id: SESSION_SPLIT_ID,
			meta: {
				label: "ワークツリー分割",
				description: "作業途中の別件を独立したワークツリー会話へ自動提案・分割します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("session-split", "sessionSplitPlugin"),
		}),
		defineBuiltinPlugin({
			id: USAGE_ANALYTICS_ID,
			meta: {
				label: "使用量分析",
				description: "日別トークン集計とセッション単位の使用量内訳 API を提供します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("usage-analytics", "usageAnalyticsPlugin"),
		}),
		defineBuiltinPlugin({
			id: COMPACTION_ID,
			meta: {
				label: "コンテキスト圧縮",
				description: "会話履歴の要約圧縮 API と差し替え可能な圧縮戦略を提供します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("compaction", "compactionPlugin"),
		}),
		defineBuiltinPlugin({
			id: AUTH_PROVIDERS_ID,
			meta: {
				label: "プロバイダー認証・カスタム追加",
				description: "OAuth ログイン・API キー保存・カスタムプロバイダー登録 API を提供します。",
				category: "core",
			},
			hotReloadable: true,
			load: lazyFactory("auth-providers", "authProvidersPlugin"),
		}),
		defineBuiltinPlugin({
			id: ATTACHMENTS_ID,
			meta: {
				label: "添付ファイル配信",
				description: "チャットへアップロードされた画像添付ファイルを配信します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("attachments", "attachmentsPlugin"),
		}),
		defineBuiltinPlugin({
			id: MODEL_PROVIDERS_ID,
			meta: {
				label: "標準モデルプロバイダー",
				description: "組み込みAIプロバイダーと標準モデル定義を読み込みます。",
				category: "core",
			},
			bundledModelProviders: true,
			load: () =>
				defineServerPlugin({
					apiVersion: 2,
					meta: {
						label: "標準モデルプロバイダー",
						description: "組み込みAIプロバイダーと標準モデル定義を読み込みます。",
						category: "core",
					},
					bundledModelProviders: true,
					activate() {},
				}),
		}),
		defineBuiltinPlugin({
			id: DEFAULT_THEME_ID,
			meta: {
				label: "標準テーマ",
				description: "カスタマイズ可能な標準ダーク・ライト配色を提供します。",
				category: "core",
			},
			hotReloadable: true,
			load: () =>
				defineServerPlugin({
					apiVersion: 2,
					meta: {
						label: "標準テーマ",
						description: "カスタマイズ可能な標準ダーク・ライト配色を提供します。",
						category: "core",
					},
					hotReloadable: true,
					activate(ctx) {
						ctx.registerTheme(standardTheme);
					},
				}),
		}),
		defineBuiltinPlugin({
			id: HYAKKI_ID,
			meta: {
				label: "百鬼夜行（スウォーム）",
				description: "/hyakki コマンドで自律エージェント群による大規模作業を実行します。",
				category: "workspace",
			},
			requires: [TEAM_TOOLS_ID],
			hotReloadable: true,
			load: lazyFactory("hyakki", "hyakkiPlugin"),
		}),
		defineBuiltinPlugin({
			id: GOAL_ID,
			meta: {
				label: "目標管理（Goal）",
				description: "/goal コマンドで会話ごとの達成目標と進捗を管理します。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("goal", "goalPlugin"),
		}),
		defineBuiltinPlugin({
			id: PLUGIN_MANAGER_ID,
			meta: {
				label: "プラグイン管理",
				description: "この画面からプラグインの有効化・無効化とローカル登録を行います。",
				category: "core",
			},
			load: async () => {
				const mod = await importBuiltinPluginModule<{
					pluginManager: (dir: string, runtime: () => ServerProfileRuntime) => ServerPlugin;
				}>("manager");
				return mod.pluginManager(agentDir, getRuntime);
			},
		}),
		defineBuiltinPlugin({
			id: RECOVERY_MODE_ID,
			meta: {
				label: "リカバリーモード",
				description: "プラグイン設定の破損や不具合からハーネスを復旧するための常時有効なセーフモード機能です。",
				category: "core",
			},
			locked: true,
			load: async () => {
				const mod = await importBuiltinPluginModule<{
					recoveryModePlugin: (dir: string, runtime: () => ServerProfileRuntime) => ServerPlugin;
				}>("recovery-mode");
				return mod.recoveryModePlugin(agentDir, getRuntime);
			},
		}),
		defineBuiltinPlugin({
			id: PLUGIN_CREATOR_ID,
			meta: {
				label: "プラグイン作成（Creator Mode）",
				description: "エージェントが自作プラグインの雛形生成・検証・承認付きライブ導入・ロールバックを行えます。",
				category: "tools",
			},
			hotReloadable: true,
			load: async () => {
				const mod = await importBuiltinPluginModule<{
					pluginCreatorPlugin: (dir: string, runtime: () => ServerProfileRuntime) => ServerPlugin;
				}>("plugin-creator");
				return mod.pluginCreatorPlugin(agentDir, getRuntime);
			},
		}),
		defineBuiltinPlugin({
			id: WORKSPACE_UI_ID,
			meta: {
				label: "ワークスペースUI",
				description: "hCode の標準Webインターフェースを提供します。",
				category: "core",
			},
			bundledApplication: true,
			load: () =>
				defineServerPlugin({
					apiVersion: 2,
					meta: {
						label: "ワークスペースUI",
						description: "hCode の標準Webインターフェースを提供します。",
						category: "core",
					},
					bundledApplication: true,
					activate() {},
				}),
		}),
		defineBuiltinPlugin({
			id: RUNTIME_CONTEXT_ID,
			meta: {
				label: "実行時コンテキスト",
				description: "プラグインが提供する実行時コンテキストの合成を有効にします。",
				category: "core",
			},
			hotReloadable: true,
			load: lazyFactory("runtime-context", "runtimeContextPlugin"),
		}),
		defineBuiltinPlugin({
			id: SESSION_STORAGE_ID,
			meta: {
				label: "会話データの永続化",
				description: "会話履歴とワークスペース状態をディスクに保存・復元します。",
				category: "sessions",
			},
			load: async () => {
				const mod = await importBuiltinPluginModule<{
					fileSessionStorage: (dir: string) => SessionStorage;
				}>("session-storage");
				return defineServerPlugin({
					apiVersion: 2,
					meta: {
						label: "会話データの永続化",
						description: "会話履歴とワークスペース状態をディスクに保存・復元します。",
						category: "sessions",
					},
					async activate(ctx) {
						await ctx.registerSessionStorage(mod.fileSessionStorage(ctx.agentDir));
					},
				});
			},
		}),
		defineBuiltinPlugin({
			id: SESSION_SEARCH_ID,
			meta: {
				label: "会話の全文検索",
				description: "サイドバーから会話タイトルとメッセージ本文を横断検索します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("session-history", "sessionSearchPlugin"),
		}),
		defineBuiltinPlugin({
			id: SESSION_IMPORT_ID,
			meta: {
				label: "セッション引き継ぎ",
				description: "外部や既存環境から会話履歴をインポートします。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("session-history", "sessionImportPlugin"),
		}),
		defineBuiltinPlugin({
			id: SESSION_ARCHIVE_ID,
			meta: {
				label: "会話アーカイブ",
				description: "古い会話を設定画面からアーカイブ・復元します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("session-history", "sessionArchivePlugin"),
		}),
		defineBuiltinPlugin({
			id: STORAGE_USAGE_ID,
			meta: {
				label: "ストレージ使用量",
				description: "設定画面で会話や添付データの容量確認と整理を行います。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("session-history", "storageUsagePlugin"),
		}),
		defineBuiltinPlugin({
			id: WORKSPACE_FILES_ID,
			meta: {
				label: "ファイルビューア・エディタ",
				description: "右パネルのファイルツリー・プレビュー・編集とクイックオープンを提供します。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("workspace-files", "workspaceFilesPlugin"),
		}),
		defineBuiltinPlugin({
			id: TERMINAL_ID,
			meta: {
				label: "統合ターミナル",
				description: "右パネル内にインタラクティブなシェル端末を開きます。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("terminal", "terminalPlugin"),
		}),
		defineBuiltinPlugin({
			id: GIT_REVIEW_ID,
			meta: {
				label: "Git差分レビュー",
				description: "変更差分の閲覧とレビューコメントの作成を行います。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("product-features", "gitReviewPlugin"),
		}),
		defineBuiltinPlugin({
			id: TEXT_TRANSFORM_ID,
			meta: {
				label: "テキスト翻訳・要約",
				description: "ファイルタブや文章の翻訳・要約アクションを追加します。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("product-features", "textTransformPlugin"),
		}),
		defineBuiltinPlugin({
			id: BROWSER_ADJUSTMENTS_ID,
			meta: {
				label: "内蔵ブラウザ連携",
				description: "内蔵ブラウザからの注釈添付とAI支援を有効にします。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("product-features", "browserAdjustmentsPlugin"),
		}),
		defineBuiltinPlugin({
			id: WORKSPACE_ROUTER_ID,
			meta: {
				label: "送信先の自動ルーティング",
				description: "ホーム画面の入力内容から最適なワークスペースや会話を判定します。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("product-features", "workspaceRouterPlugin"),
		}),
		defineBuiltinPlugin({
			id: GITHUB_DASHBOARD_ID,
			meta: {
				label: "GitHubダッシュボード",
				description: "ホーム画面にPull Requestやコントリビューション状況を表示します。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("integrations", "githubDashboardPlugin"),
		}),
		defineBuiltinPlugin({
			id: ACCOUNT_USAGE_ID,
			meta: {
				label: "アカウント利用量",
				description: "プロバイダーごとの使用量・クォータを設定画面に表示します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("integrations", "accountUsagePlugin"),
		}),
		defineBuiltinPlugin({
			id: CANVAS_ID,
			meta: {
				label: "設計キャンバス",
				description: "構成図やメモをノードで整理できるビジュアルキャンバスを提供します。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("canvas", "canvasPlugin"),
		}),
		defineBuiltinPlugin({
			id: EXTERNAL_AGENTS_ID,
			meta: {
				label: "外部エージェント連携",
				description: "Codex や ACP 対応の外部AIエージェントを接続・管理します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("external-agents", "externalAgentsPlugin"),
		}),
		defineBuiltinPlugin({
			id: WORK_OVERVIEW_ID,
			meta: {
				label: "作業一覧オーバーレイ",
				description: "全ワークスペースの進行中・最近の作業を一覧表示して素早く切り替えます。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("work-overview", "workOverviewPlugin"),
		}),
		clientFeatureSpec(PLAN_EXECUTION_ID, {
			label: "プラン実装バー",
			description: "Planモード完了後に入力欄の上からワンクリックで実装モードへ切り替えます。",
			category: "workspace",
		}),
		clientFeatureSpec(LAYOUT_SWITCHER_ID, {
			label: "レイアウト切替",
			description: "フォーカス・標準・エディタ・チーム・キャンバスなどの画面配置を切り替えます。",
			category: "workspace",
		}),
		clientFeatureSpec(MULTI_SESSION_TRAY_ID, {
			label: "並列会話トレイ",
			description: "同じワークスペース内の関連・実行中スレッドを入力欄の上から切り替えます。",
			category: "sessions",
		}),
		defineBuiltinPlugin({
			id: UPDATES_ID,
			meta: {
				label: "自動アップデート",
				description: "新バージョンの確認とアップデート通知を提供します。",
				category: "core",
			},
			hotReloadable: true,
			load: lazyFactory("updates", "updatesPlugin"),
		}),
		defineBuiltinPlugin({
			id: TTSR_ID,
			meta: {
				label: "TTSR（ストリーム途中ルール介入）",
				description: "ストリーミング出力中に正規表現ルールへ一致した際、途中中断とルール再注入を行います。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("ttsr", "ttsrPlugin"),
		}),
		defineBuiltinPlugin({
			id: SESSION_CHECKPOINTS_ID,
			meta: {
				label: "チェックポイント・分岐・引き継ぎ",
				description: "会話状態のチェックポイント保存・巻き戻し・分岐・引き継ぎを提供します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("session-checkpoints", "sessionCheckpointsPlugin"),
		}),
		defineBuiltinPlugin({
			id: PYTHON_KERNEL_ID,
			meta: {
				label: "Python 常駐カーネル",
				description: "セッションごとに独立した常駐 Python 3 実行環境とツールコールバック橋渡しを提供します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("python-kernel", "pythonKernelPlugin"),
		}),
		defineBuiltinPlugin({
			id: MEMORY_ID,
			meta: {
				label: "長期記憶（Memory）",
				description: "ワークスペース・ユーザー横断の永続メモリを保存・検索・注入します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("memory", "memoryPlugin"),
		}),
		defineBuiltinPlugin({
			id: SESSION_TODO_ID,
			meta: {
				label: "セッション Todo",
				description: "セッションごとのタスク一覧を管理し、進捗を追跡します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("session-todo", "sessionTodoPlugin"),
		}),
		defineBuiltinPlugin({
			id: SANDBOX_ID,
			meta: {
				label: "OS コマンドサンドボックス",
				description: "シェルコマンド実行を OS レベルのサンドボックスで制限します。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("sandbox", "sandboxPlugin"),
		}),
		defineBuiltinPlugin({
			id: TELEMETRY_ID,
			meta: {
				label: "テレメトリ・性能計測",
				description: "ツール実行時間・エラー率・LSP 診断回数・ターン所要時間を SQLite に記録・集計します。",
				category: "sessions",
			},
			hotReloadable: true,
			load: lazyFactory("telemetry", "telemetryPlugin"),
		}),
		defineBuiltinPlugin({
			id: WORKSPACE_POLICY_ID,
			meta: {
				label: "プロジェクトポリシー設定",
				description: "ワークスペースごとの許可・確認・拒否ポリシーを閲覧・更新します。",
				category: "workspace",
			},
			hotReloadable: true,
			load: lazyFactory("workspace-policy", "workspacePolicyPlugin"),
		}),
		clientFeatureSpec(REMOTE_ACCESS_UI_ID, {
			label: "リモート・端末管理",
			description: "設定画面から LAN ペアリング QR とデバイストークンを管理します。",
			category: "workspace",
		}),
		defineBuiltinPlugin({
			id: FREEHAND_ID,
			meta: {
				label: "Freehand 最小ハーネス",
				description:
					"bash 単一ツールで自己コンテキスト管理・Goal・サブエージェント実行を行う最小ハーネスモードを追加します。",
				category: "workspace",
			},
			requires: [NATIVE_PI_RUNTIME_ID],
			hotReloadable: true,
			load: lazyFactory("freehand", "freehandPlugin"),
		}),
		defineBuiltinPlugin({
			id: SUDO_ASKPASS_ID,
			meta: {
				label: "sudo パスワード入力連携",
				description: "AI が sudo を実行した際に会話ログ上で安全なパスワード入力を求めます（Linux / macOS）。",
				category: "tools",
			},
			hotReloadable: true,
			load: lazyFactory("sudo-askpass", "sudoAskpassPlugin"),
		}),
	];

	return new Map(specs.map((spec) => [spec.id, spec]));
}
