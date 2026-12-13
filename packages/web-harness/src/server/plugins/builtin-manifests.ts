import type { PluginManifestMeta } from "../../shared/plugin-profile.ts";

export const BUILTIN_PLUGIN_MANIFESTS: Readonly<Record<string, PluginManifestMeta>> = {
	hashline: {
		label: "ファイル操作（Hashline）",
		description: "行ハッシュ検証付きでワークスペース内のファイルを閲覧・検索・編集します。",
		category: "tools",
	},
	"shell-process": {
		label: "シェルコマンド実行",
		description: "ワークスペース内でコマンドやスクリプトを実行・監視します。",
		category: "tools",
	},
	"web-search": {
		label: "Web検索",
		description: "検索エンジン経由で最新のWeb情報を取得します。",
		category: "tools",
	},
	"browser-tools": {
		label: "ブラウザ操作",
		description: "ヘッドレスブラウザでWebページの閲覧・操作・撮影を行います。",
		category: "tools",
	},
	"computer-tools": {
		label: "デスクトップ操作",
		description: "画面キャプチャとマウス・キーボード入力によるPC操作を行います。",
		category: "tools",
	},
	"jev-computer": {
		label: "デスクトップ操作（JEV）",
		description: "JEVバックエンド経由でデスクトップ環境を操作します。",
		category: "tools",
	},
	"team-tools": {
		label: "チーム・サブエージェント",
		description: "複数のサブエージェントを立ち上げて並行作業を管理します。",
		category: "tools",
	},
	"external-agents": {
		label: "外部エージェント連携",
		description: "Codex や ACP 対応の外部AIエージェントを接続・管理します。",
		category: "tools",
	},
	"workspace-files": {
		label: "ファイルビューア・エディタ",
		description: "右パネルのファイルツリー・プレビュー・編集とクイックオープンを提供します。",
		category: "workspace",
	},
	terminal: {
		label: "統合ターミナル",
		description: "右パネル内にインタラクティブなシェル端末を開きます。",
		category: "workspace",
	},
	"git-review": {
		label: "Git差分レビュー",
		description: "変更差分の閲覧とレビューコメントの作成を行います。",
		category: "workspace",
	},
	canvas: {
		label: "設計キャンバス",
		description: "構成図やメモをノードで整理できるビジュアルキャンバスを提供します。",
		category: "workspace",
	},
	hyakki: {
		label: "百鬼夜行（スウォーム）",
		description: "/hyakki コマンドで自律エージェント群による大規模作業を実行します。",
		category: "workspace",
	},
	goal: {
		label: "目標管理（Goal）",
		description: "/goal コマンドで会話ごとの達成目標と進捗を管理します。",
		category: "workspace",
	},
	"text-transform": {
		label: "テキスト翻訳・要約",
		description: "ファイルタブや文章の翻訳・要約アクションを追加します。",
		category: "workspace",
	},
	"browser-adjustments": {
		label: "内蔵ブラウザ連携",
		description: "内蔵ブラウザからの注釈添付とAI支援を有効にします。",
		category: "workspace",
	},
	"workspace-router": {
		label: "送信先の自動ルーティング",
		description: "ホーム画面の入力内容から最適なワークスペースや会話を判定します。",
		category: "workspace",
	},
	"github-dashboard": {
		label: "GitHubダッシュボード",
		description: "ホーム画面にPull Requestやコントリビューション状況を表示します。",
		category: "workspace",
	},
	"plan-execution": {
		label: "プラン実装バー",
		description: "Planモード完了後に入力欄の上からワンクリックで実装モードへ切り替えます。",
		category: "workspace",
	},
	"work-overview": {
		label: "作業一覧オーバーレイ",
		description: "全ワークスペースの進行中・最近の作業を一覧表示して素早く切り替えます。",
		category: "workspace",
	},
	"layout-switcher": {
		label: "レイアウト切替",
		description: "フォーカス・標準・エディタ・チーム・キャンバスなどの画面配置を切り替えます。",
		category: "workspace",
	},
	"multi-session-tray": {
		label: "並列会話トレイ",
		description: "同じワークスペース内の関連・実行中スレッドを入力欄の上から切り替えます。",
		category: "sessions",
	},
	"session-storage": {
		label: "会話データの永続化",
		description: "会話履歴とワークスペース状態をディスクに保存・復元します。",
		category: "sessions",
	},
	"session-search": {
		label: "会話の全文検索",
		description: "サイドバーから会話タイトルとメッセージ本文を横断検索します。",
		category: "sessions",
	},
	"session-import": {
		label: "セッション引き継ぎ",
		description: "外部や既存環境から会話履歴をインポートします。",
		category: "sessions",
	},
	"session-archive": {
		label: "会話アーカイブ",
		description: "古い会話を設定画面からアーカイブ・復元します。",
		category: "sessions",
	},
	"storage-usage": {
		label: "ストレージ使用量",
		description: "設定画面で会話や添付データの容量確認と整理を行います。",
		category: "sessions",
	},
	"account-usage": {
		label: "アカウント利用量",
		description: "プロバイダーごとの使用量・クォータを設定画面に表示します。",
		category: "sessions",
	},
	"workspace-ui": {
		label: "ワークスペースUI",
		description: "hCode の標準Webインターフェースを提供します。",
		category: "core",
	},
	"model-providers": {
		label: "標準モデルプロバイダー",
		description: "組み込みAIプロバイダーと標準モデル定義を読み込みます。",
		category: "core",
	},
	"theme-default": {
		label: "標準テーマ",
		description: "カスタマイズ可能な標準ダーク・ライト配色を提供します。",
		category: "core",
	},
	"runtime-context": {
		label: "実行時コンテキスト",
		description: "進行中の目標や作業状態をエージェントの文脈に補完します。",
		category: "core",
	},
	"plugin-manager": {
		label: "プラグイン管理",
		description: "この画面からプラグインの有効化・無効化とローカル登録を行います。",
		category: "core",
	},
	updates: {
		label: "自動アップデート",
		description: "新バージョンの確認とアップデート通知を提供します。",
		category: "core",
	},
};
