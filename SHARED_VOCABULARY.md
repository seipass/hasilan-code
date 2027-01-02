# Shared Vocabulary（共通語彙集）

人間と AI が同じコンポーネント・画面・機能を迷わず指すための共通語彙集。
会話で「あの辺のあれ」になりやすい箇所は、ここにある **呼び方（共通語）** を使う。新しい画面や機能を追加したときもここに追記する。

---

## 画面の全体マップ

```text
+-----------------------------------------------------------------------+
| トップバー (Topbar)                                                    |
| [< 履歴開閉]    [ワークスペース / ページタイトル]   [検索][一覧][配置][詳細] |
+-----------------+------------------------------+----------------------+
| 左サイドバー     | 中央チャット列                | 右詳細パネル          |
| (Sidebar)       | (Chat Column)                | (Detail Panel)       |
|                 |                              |                      |
| + 新しい会話 [↓] |  (空のとき: ホーム画面)       | [タブバー][v][+][分割]|
| プラグイン       |  - ワークスペース/ブランチ    | [チーム][ツール]      |
| 設計キャンバス   |  - 入力欄 (コンポーザー)      |                      |
| [会話を検索]     |  - ホームウィジェット群       | ファイルツリー        |
|                 |                              | コードエディタ / 端末 |
| ワークスペース   |  (会話中: 会話ログ + 入力欄)  | ブラウザ / チーム図   |
|  └ 会話一覧     |                              |                      |
|                 |  [コンポーザードック]         |                      |
| [設定]          |  [入力欄 (コンポーザー)]      |                      |
+-----------------+------------------------------+----------------------+
| ステータスバー (Status Bar): [ブランチ][差分][PR][GitHub]   [使用量][枠] |
+-----------------------------------------------------------------------+
```

---

## 1. 全体レイアウト・バー・オーバーレイ

| 呼び方（共通語） | 画面上の表示・言い換え | 役割 | 主なコード |
| --- | --- | --- | --- |
| **アプリシェル** | 画面全体 | トップバー・本体・ステータスバーを束ねる最外殻 | `packages/web-harness/src/client/App.tsx` |
| **トップバー** | 上のバー、ヘッダー | サイドバー開閉、パンくず、検索・作業一覧・レイアウト切替・詳細パネル開閉ボタン | `App.tsx`, `WorkbenchAppearance.css` |
| **パンくず（トップバー中央）** | `hasilan-code / 新しい会話` | 現在のワークスペース名と会話・画面タイトルの表示 | `App.tsx` (`.topbar-command-pill`) |
| **ステータスバー** | 下の細いバー、フッター | ブランチ、Git 差分、PR 状態、GitHub ポップオーバー、実行時間、トークン使用量、枠（クォータ） | `ChatStatusBar.tsx`, `ChatStatusBar.css` |
| **GitHub ポップオーバー** | ステータスバーの `@ユーザー · PR N` を押すと出る小窓 | 年間コントリビューション数と未完了 PR 一覧 | `ChatStatusBar.tsx` (`.chat-status-popover`) |
| **レイアウト切替オーバーレイ** | `Ctrl/Cmd+Alt+L`、トップバーの配置アイコン | 集中・標準・エディタ・チーム・設計キャンバスの構成プリセット切替 | `LayoutSwitcherOverlay.tsx` |
| **作業一覧（ワークオーバービュー）** | トップバーのリストアイコン、ステータスバーの実行中表示クリック | 全ワークスペース横断の実行中・待機中セッション一覧 | `WorkOverview.tsx` |
| **モバイルシート** | スマホで横・下から出るドロワー / シート | モバイルのファイルツリーや補助 UI を包む `<dialog>` シート | `MobileSheet.tsx` |
| **パネルリサイズハンドル** | チャット列と右パネルの境界線 | ドラッグや矢印キーで右詳細パネル幅を変更 | `PanelResize.tsx` |

---

## 2. 左サイドバー

| 呼び方（共通語） | 画面上の表示・言い換え | 役割 | 主なコード |
| --- | --- | --- | --- |
| **左サイドバー** | 履歴ドロワー、左メニュー | 会話履歴・ワークスペース・プラグイン画面・設定への入口 | `App.tsx` (`.sidebar`) |
| **サイドバー開閉ボタン** | 左上の `<` / `≡` | 左サイドバーの表示・非表示切替 | `App.tsx` (`.sidebar-toggle`) |
| **新しい会話ボタン** | `+ 新しい会話` | 現在のワークスペースで新規会話（ホーム）を開く | `App.tsx` (`.new-conversation`) |
| **セッション引き継ぎ** | 新しい会話の右の取り込みアイコン | Codex / Claude Code 等の外部セッション履歴をプレビューして取り込むダイアログ | `SessionImportDialog.tsx` |
| **会話検索** | `会話を検索` (`Ctrl/Cmd+K`) | タイトル・ワークスペース名・本文スニペットで会話を絞り込む | `App.tsx` (`.history-search`) |
| **ワークスペースアコーディオン** | フォルダー名ごとの折りたたみ | ワークスペース単位の会話一覧、新規会話 `+`、一覧から外す `-` | `App.tsx` (`.workspace-accordion`) |
| **会話メニュー** | 会話行の `…` / 右クリック | 会話の名前変更・並べ替え・削除メニュー | `SessionActions.tsx` |

---

## 3. 中央チャット列・ホーム画面

| 呼び方（共通語） | 画面上の表示・言い換え | 役割 | 主なコード |
| --- | --- | --- | --- |
| **中央チャット列** | メイン画面、チャットペイン | ホーム画面または会話ログ＋コンポーザーを表示する主領域 | `ChatPane.tsx` |
| **ホーム画面** | 新しい会話の初期画面 | コンポーザー＋ホームウィジェット＋任意背景画像 | `HomeDashboard.tsx`, `HomeAppearance.tsx` |
| **ホームウィジェット** | ホーム下のカード群 | GitHub コントリビューション、最近の会話、使用量、Pull Request、トークン使用量（日別グラフ） | `HomeDashboard.tsx`, `TokenUsageChart.tsx` |
| **会話内検索バー** | トップバーの虫眼鏡アイコン | 開いている会話メッセージ内のキーワード検索・前後ジャンプ | `ConversationFindBar.tsx` |
| **Git レビュー** | 変更レビュー、差分モーダル | ワークスペースの未コミット差分一覧とハンク確認・コメント | `GitReview.tsx` |
| **セッション概要** | 会話右上の折りたたみカード | ワークスペース・ブランチ・変更ファイル・サブエージェント・ソースの要約（直下に **チェックポイント** カードを配置） | `SessionOverview.tsx`, `SessionOverview.css`, `FileChanges.tsx` |
| **使用量ポップオーバー** | `モデル別の内訳`、ステータスバーのトークン表示クリック | モデル別の入力・出力・キャッシュ読取・概算費用を表示 | `UsagePanel.tsx` |

---

## 4. 入力欄（コンポーザー）と周辺 UI

| 呼び方（共通語） | 画面上の表示・言い換え | 役割 | 主なコード |
| --- | --- | --- | --- |
| **コンポーザー** | 入力欄、チャット入力ボックス | テキスト入力、添付、モデル選択、送信・停止を行う下部フォーム | `ChatPane.tsx`, `ComposerLayout.css` |
| **ワークスペース選択** | 入力欄上のフォルダー名プルダウン | 送信先の作業フォルダーを切り替え | `App.tsx` (`.composer-workspace`) |
| **ハーネスモード切替** | ホーム画面の `Standard / Minimal`（およびプラグイン追加の `Freehand` 等）セグメント、会話中は入力欄フッターの承認設定ボタン直右のコンパクト切替チップ（AI 待機中のみ変更可） | ネイティブプロバイダーの通常ハーネス（Standard）、軽量・指定ツール限定（Minimal、既定 `bash` のみ）、プラグイン提供の拡張モード（Freehand 等）を切り替え | `HarnessModeControl.tsx`, `HarnessModeControl.css`, `shared/harness-mode.ts`, `server/plugins/harness-mode.ts` |
| **ファイル添付** | 入力欄左下の `+`、ドラッグ＆ドロップ、画像貼付 | 画像・ファイル添付とプレビューチップ | `ComposerAttachments.tsx`, `ComposerAttachmentImage.tsx` |
| **モデル選択チップ** | `モデルを選択` / 現在のモデル名＋推論強度 | モデル・Thinking 強度・外部エージェントモード/承認設定を開くトリガー | `ComposerModelControl.tsx` |
| **モデルメニュー** | モデル選択チップを押すと出るポップオーバー | プロバイダー/モデル検索、Thinking 強度、Service Tier、ACP Config Option 設定 | `ModelMenu.tsx`, `ModelPicker.tsx` |
| **コンテキスト残量リング** | 入力欄下の丸いゲージ | コンテキストウィンドウ使用率の視覚表示と圧縮トリガー | `ContextWindowPopover.tsx` |
| **スラッシュコマンドピッカー** | `/` を打つと出る候補一覧 | 組み込み・プラグイン・外部エージェント（ACP/Codex）の `/` コマンド補完 | `CommandPicker.tsx`, `slash-command.ts` |
| **ファイルメンションピッカー** | `@` を打つと出るファイル一覧 | ワークスペース内のファイル・フォルダーを `@path` として参照挿入 | `MentionPicker.tsx`, `mention.ts` |
| **送信先ルーター（候補ピッカー）** | `Ctrl/Cmd+Shift+Enter` | 判断モデル（JEV）が選んだワークスペース/既存会話候補の表示 | `ChatPane.tsx`, `workspace-send.ts` |
| **コンポーザードック** | 入力欄のすぐ上に載るトレイ領域 | マルチセッショントレイ、セッション Todo バー、PR ドックトレイ、質問ツールバー、外部エージェント状態バナー、外部サブエージェントバーの差し込み枠 | `ComposerDock.tsx` |
| **外部エージェント状態バナー** | 外部エージェント選択時にコンポーザー上に出る警告バー | 外部エージェント（Codex / ACP）の未認証・CLI バージョン互換性警告と設定画面へのショートカット | `ExternalStatusBanner.tsx`, `ExternalStatusBanner.module.css` |
| **外部サブエージェントバー** | 外部エージェント配下のサブエージェント進捗バー | Codex / ACP / Antigravity が起動した子エージェントの実行状態・結果一覧の折りたたみ表示 | `ExternalSubagentsBar.tsx`, `ExternalSubagentsBar.module.css` |
| **マルチセッショントレイ** | 分割会話の切替タブ帯 | `/split` で分岐した同一ファミリーの会話・実行中会話の切替 | `MultiSessionTray.tsx` |
| **セッション Todo バー** | 入力欄上の折りたたみ進捗バー | `todo_write` で更新された会話単位の作業チェックリスト進捗表示 | `SessionTodoBar.tsx`, `SessionTodoBar.module.css` |
| **PR ドックトレイ** | 入力欄上の PR 進行バー | PR の CI・競合・マージ操作のコンパクト操作バー | `PrDockTray.tsx` |
| **質問ツールバー** | AI が番号付き選択肢を聞いたとき入力欄上に出るバー | 1 クリックで選択肢を選んで返信できるツールバー | `QuestionnaireToolbar.tsx`, `questionnaire.ts` |

---

## 5. 会話ログ内の表示・カード

| 呼び方（共通語） | 画面上の表示・言い換え | 役割 | 主なコード |
| --- | --- | --- | --- |
| **会話ログ** | メッセージ一覧、チャット履歴 | ユーザー・AI・システム・ツール実行の時系列表示 | `Conversation.tsx`, `Content.tsx` |
| **メッセージアクション** | メッセージ下のコピー・再送等 | コピー、リトライ、翻訳・要約などの操作 | `MessageActions.tsx` |
| **思考タイムライン** | AI の作業状況・思考の折りたたみ | 思考テキストとツール呼び出しをターン単位でまとめて表示 | `ThinkingTimeline.tsx`, `TurnTimingsBar.tsx` |
| **ツールカード** | ファイル読取・編集・コマンド実行の折りたたみカード | read / edit / write / shell / search / browser / computer / team 各ツールの結果表示 | `ToolInspector.tsx`, `tools/*.tsx` |
| **アクションプランカード** | `/plan` で出る実行計画カード | ステップ一覧の確認・編集・承認・却下 | `ActionPlanCard.tsx` |
| **外部承認カード** | 外部エージェントの権限確認・追加入力カード | ACP / Codex のコマンド承認・elicitation（質問入力）への応答 | `ExternalApprovalCard.tsx` |
| **sudo パスワード入力カード** | 会話ログ内の `sudo 認証` カード | AI の `sudo` 実行時にパスワードをマスク入力（任意で会話内 5 分間メモリ保持）し、LLM・履歴へ渡さず `SUDO_ASKPASS` 経由で直接渡すカード | `SudoAskpassCard.tsx`, `server/plugins/sudo-askpass.ts` |
| **分割提案カード** | ワークツリー分割の提案カード | 作業を別ブランチ・別セッションへ分岐する提案と実行 | `SplitProposalCard.tsx` |
| **PR ライフサイクルカード** | 会話内の PR 状態カード | コミット・プッシュ・PR 作成・CI・競合解消・マージの一連の状態表示 | `PrLifecycleCard.tsx` |
| **Goal パネル** | `/goal` 実行中の目標バー | 目標・進捗・一時停止・再開・完了コントロール | `GoalPanel.tsx`, `plugins/goal.tsx` |
| **百鬼夜行パネル（Hyakki）** | `/hyakki` スウォーム実行中の制御バー | マネージャー＋ワーカー群の一時停止・再開・ボードを開くボタン | `HyakkiPanel.tsx`, `plugins/hyakki.tsx` |
| **デスクトップ操作ビュー** | Computer Use の操作ログ | スクリーンショット・クリック座標・キー操作の可視化 | `ComputerActivity.tsx` |

---

## 6. 右詳細パネル

| 呼び方（共通語） | 画面上の表示・言い換え | 役割 | 主なコード |
| --- | --- | --- | --- |
| **右詳細パネル** | 詳細パネル、右パネル、インスペクタ | ファイル・エディタ・端末・ブラウザ・チーム・ツールをまとめる作業領域 | `DetailPane.tsx`, `DetailPane.css` |
| **詳細タブバー** | 右パネル上部のタブ帯 | 開いているファイル・端末・ブラウザ・新規タブの切替・ドラッグ並べ替え・タブ一覧 `v`・`+` ジェスチャー | `DetailPane.tsx`, `TabGestureHints.tsx` |
| **分割レイアウト** | タブバー右の左右/上下分割ボタン | 右詳細パネル内を 1 ペイン / 左右 2 ペイン / 上下 2 ペインに分割 | `SplitLayout.tsx` |
| **ファイルツリー** | 右パネル右端のフォルダー一覧（モバイルは「ファイル一覧を開く」シート） | ワークスペースのファイル閲覧・絞り込み・更新・クイックオープン | `files/FilePane.tsx` |
| **クイックオープン** | `Ctrl/Cmd+P`、ファイルツリーの虫眼鏡 | ファイル名インクリメンタル検索で即座に開くモーダル | `files/QuickOpen.tsx` |
| **ファイルプレビュー** | Markdown プレビュー・画像・動画・音声・大容量テキスト表示 | ファイル種別ごとの閲覧ビュー（Markdown 目次・翻訳/要約含む） | `files/FilePreview.tsx`, `files/MarkdownToc.tsx`, `files/ImagePreview.tsx`, `files/AudioPreview.tsx` |
| **コードエディタ** | CodeMirror エディタ | 構文ハイライト・保存・変更破棄・`折り返し` トグル付きファイル編集 | `files/FileEditor.tsx`, `files/file-drafts.ts` |
| **ターミナルペイン** | `端末 N` タブ | xterm.js ベースの PTY ターミナル | `terminal/TerminalPane.tsx` |
| **内蔵ブラウザペイン** | `ブラウザ` タブ（デスクトップ版） | ページ閲覧・CSS 調整・画面注釈のチャット送信 | `BrowserPane.tsx`, `BrowserAdjustmentControls.tsx`, `BrowserCssEditor.tsx` |
| **チームペイン / スウォームボード** | タブバー右の人型アイコン | エージェントチームの依存グラフ・カード一覧・百鬼夜行ボード | `TeamPane.tsx`, `SwarmBoard.tsx` |
| **ツールインスペクタ** | タブバー右のスパナアイコン | 現在の会話で実行された全ツール呼び出しの詳細一覧 | `ToolInspector.tsx` |

---

## 7. フルページ画面（プラグインモード）

| 呼び方（共通語） | 画面上の表示・言い換え | 役割 | 主なコード |
| --- | --- | --- | --- |
| **設計キャンバス** | `/canvas`、左サイドバーの「設計キャンバス」 | Excalidraw 風の自由描画＋ノード接続ボード、Excalidraw/tldraw インポート、AI 下書き送信 | `CanvasPane.tsx`, `plugins/canvas.tsx` |
| **プラグイン管理** | 左サイドバーの「プラグイン」 | 組み込み機能・ローカル拡張モジュールの有効/無効切替、依存・エラー監視、ローカル登録 | `plugins/manager.tsx` |
| **リカバリーモード** | `?recovery=1`、`--recovery`、設定破損時の自動フォールバック | プラグイン設定ミスや破損から復旧するための常時有効（固定）セーフモード画面 | `server/plugins/recovery-mode.ts`, `plugins/recovery-ui.tsx` |
| **プラグイン作成（Creator Mode）** | `plugin_creator` ツール、プラグイン管理の「プラグインを作成」 | エージェントによる `apiVersion: 2` プラグインの雛形生成・検証・承認付きライブ導入・ロールバック | `server/plugins/plugin-creator.ts`, `plugins/manager.tsx` |

---

## 8. 設定ダイアログ

| 呼び方（共通語） | 画面上の表示・言い換え | 役割 | 主なコード |
| --- | --- | --- | --- |
| **設定ダイアログ** | 左下の `設定` | 11 カテゴリの設定をまとめたモーダル | `SettingsDialog.tsx`, `SettingsDialog.css` |
| **プロバイダー設定** | 設定 > `プロバイダー` | ネイティブ LLM プロバイダーの OAuth 接続・API キー設定・カスタムプロバイダー追加 | `SettingsDialog.tsx`, `OAuthLogin.tsx`, `CustomProviderForm.tsx` |
| **外部エージェント設定** | 設定 > `外部エージェント` | ACP ストア（導入/一覧）・インストール済み ACP（プリセット・互換性・Antigravity 更新/利用上限・リモートセッション再開）・Codex App Server（ChatGPT/API キー認証・CODEX_HOME・利用上限・既存スレッド再開）の管理 | `ExternalAgentSettings.tsx` |
| **MCP 設定** | 設定 > `MCP` | 外部 AI から hCode を操作する **MCP サーバー公開**（AI クライアント自動検出・1 クリック登録/解除・汎用コピー・接続テスト・Tailscale 公開（Tailnet 限定 HTTP / `tailscale serve` HTTPS / インターネット公開 `tailscale funnel`）・OAuth 2.1 + PKCE 接続承認・ChatGPT/Gemini 用 OAuth クライアント発行・リモートトークン発行）および `mcp.json`（グローバル / プロジェクト）の外部 MCP サーバー管理 | `McpSettings.tsx`, `McpServerSection.tsx`, `server/plugins/mcp-server.ts`, `server/mcp-server/tailscale.ts`, `server/mcp-server/oauth.ts`, `server/plugins/mcp-tools.ts` |
| **使用量・ストレージ設定** | 設定 > `使用量` | アカウント枠（レート制限）確認とローカル保存容量の確認 | `AccountUsagePanel.tsx`, `StoragePanel.tsx` |
| **アーカイブ設定** | 設定 > `アーカイブ` | アーカイブ済みセッションの復元 | `SessionArchivePanel.tsx` |
| **Web 検索設定** | 設定 > `検索` | 既定の検索サービス（Brave / Tavily / Exa / Firecrawl / RustXNG）と API キー | `SettingsDialog.tsx` |
| **メモリ設定** | 設定 > `メモリ` | セッション横断の長期メモリ（好み・設計方針・落とし穴・手順）の一覧・検索・追加・削除、`autoRecall` 切替 | `MemorySettings.tsx`, `MemorySettings.module.css` |
| **エージェント設定** | 設定 > `エージェント` | サブエージェント役割別モデル、判断モデル（JEV）、Computer Use 文章生成モデル、同時実行数・深さ上限 | `AgentModelSettings.tsx`, `SettingsDialog.tsx` |
| **翻訳・要約設定** | 設定 > `翻訳・要約` | テキスト選択・タブ右クリックの翻訳/要約で使う母国語とモデル | `SettingsDialog.tsx` |
| **外観設定** | 設定 > `外観` | テーマ配色、フォント・文字サイズ、ホーム画面（ウィジェット・背景画像）、完了通知、キー割り当て | `ThemeAppearance.tsx`, `FontAppearance.tsx`, `HomeAppearance.tsx`, `NotificationPreference.tsx`, `KeybindingSettings.tsx` |
| **実行環境設定** | 設定 > `環境` | Playwright（ブラウザ操作）と Computer Use（デスクトップ操作）の準備状態確認 | `SettingsDialog.tsx` |
| **プロジェクトポリシー設定** | 設定 > `ポリシー` | ワークスペースごとの `.hasilan-code/policy.json`（拒否コマンド・拒否パス・読み取り専用パス・許可コマンド）の閲覧・編集 | `ProjectPolicySettings.tsx`, `ProjectPolicySettings.module.css`, `server/plugins/workspace-policy.ts` |
| **リモート・端末設定** | 設定 > `リモート・端末` | LAN ペアリング用 QR コードとデバイストークン（読み取り専用 / 承認のみ / フルアクセス）の発行・一覧・無効化 | `DeviceTokensSettings.tsx`, `DeviceTokensSettings.module.css`, `server/device-tokens.ts` |
| **アップデート設定** | 設定 > `アップデート` | アプリ更新チェック・ダウンロード・再起動適用 | `UpdateSettings.tsx` |
| **ベータ設定** | 設定 > `ベータ` | 実験的表示機能（作業状況の折りたたみ表示など）の ON/OFF | `SettingsDialog.tsx` |

---

## 9. エージェント実行・ドメイン用語

| 呼び方（共通語） | 言い換え・補足 | 意味 | 主なコード |
| --- | --- | --- | --- |
| **ネイティブプロバイダー** | Pi 標準モデル | Hasilan Code 自身のエージェントループ（`pi-coding-agent`）で直接動かす LLM（Anthropic / OpenAI / Google 等） | `packages/ai/`, `packages/coding-agent/` |
| **外部エージェント** | External Agent | 外部 CLI / サーバーにエージェント実行そのものを委譲する仕組み（ACP / Codex App Server） | `packages/web-harness/src/server/external-agents/` |
| **ACP** | Agent Client Protocol | 外部コーディングエージェントと JSON-RPC で通信する標準プロトコル（モード切替、Config Option、MCP 転送、Elicitation、スラッシュコマンド等） | `packages/web-harness/src/server/external-agents/acp-adapter.ts` |
| **Codex App Server** | Codex 外部アダプタ | OpenAI Codex の `app-server` と通信してスレッド・承認・Service Tier 等を扱うアダプタ | `packages/web-harness/src/server/external-agents/codex-adapter.ts` |
| **ステアリング（実行中の指示）** | `steer` | AI が応答を実行している最中に割り込んで方針修正を送ること | `ChatPane.tsx`, `App.tsx` |
| **フォローアップ（完了後に指示）** | `followUp` | 実行中の応答が終わってから自動で届ける予約メッセージ | `ChatPane.tsx`, `App.tsx` |
| **コンテキスト圧縮** | `/compact` | 長くなった会話履歴を要約してトークン枠を空ける処理 | `App.tsx`, `routes/sessions.ts` |
| **チェックポイント・分岐** | 右上の **セッション概要** カード直下の **チェックポイント** カード、`/checkpoints`、メッセージの「ここから分岐」 | ターン実行前に会話位置と Git 作業ツリーを保存し、折りたたみカードから復元範囲（`会話＋ファイル` / `会話のみ` / `ファイルのみ`）を選んで復元（復元前の安全バックアップ・`元に戻す`付き）・別会話への分岐を行う仕組み。狭幅画面では `/checkpoints` 実行時または復元通知表示時のみフローティング表示 | `CheckpointControls.tsx`, `CheckpointControls.module.css`, `server/plugins/session-checkpoints.ts` |
| **セッション引き継ぎ（ハンドオフ）** | `/handoff` | 現在の会話タイトル・変更ファイル一覧・直近の決定事項を構造化して新しい子会話へ引き継ぐ操作 | `CheckpointControls.tsx`, `server/plugins/session-checkpoints.ts` |
| **ワークツリー分割** | `/split` | Git worktree を切って別ブランチ・別会話として並列作業を開始すること | `agent-worktrees.ts`, `SplitProposalCard.tsx` |
| **Goal モード** | `/goal` | 目標達成まで自律的に反復実行するモード | `shared/goals.ts`, `GoalPanel.tsx` |
| **百鬼夜行（スウォーム）** | `/hyakki`、Hyakki-Yako | マネージャー＋複数ワーカーが掲示板で協調して並列作業するモード | `shared/swarm.ts`, `HyakkiPanel.tsx`, `SwarmBoard.tsx` |
| **判断モデル（JEV）** | ワークスペース自動選択、Computer Use 判断 | メッセージ内容から最適なワークスペース・会話を選ぶ軽量分類モデル、および Computer Use 操作判断 | `workspace-routing.ts`, `jev-computer` |
| **Elicitation（追加入力要求）** | 外部エージェントからのフォーム質問 | 実行中に外部エージェントがユーザーへ構造化入力（フォーム/URL 認証等）を求める仕組み | `ExternalApprovalCard.tsx`, `acp-adapter.ts` |

---

## 10. モノレポのパッケージ構成

| 呼び方（共通語） | パス | 役割 |
| --- | --- | --- |
| **Web ハーネス** | `packages/web-harness` | Hasilan Code の Web UI（React）とローカル HTTP/WS サーバー本体 |
| **デスクトップ版** | `apps/desktop` | Electron ラッパー（内蔵ブラウザ・自動アップデート・ネイティブ連携） |
| **コーディングエージェント** | `packages/coding-agent` | Pi のコーディングエージェント本体・CLI・ツール定義 |
| **エージェントコア** | `packages/agent` | エージェントループ・状態管理・ツール実行の基盤 |
| **AI パッケージ** | `packages/ai` | 各 LLM プロバイダー API 実装とモデルカタログ |
| **TUI パッケージ** | `packages/tui` | ターミナル UI コンポーネントとキー割り当て基盤 |
