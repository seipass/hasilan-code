# Hasilan Code のプラグイン設計

Pi の実行エンジンを固定し、Hasilan Code の製品機能は同じ拡張 API を使う標準プラグインとして提供する。標準構成は現在の機能とデータを引き継ぐ。完成時には標準プラグインをすべて外してもホストが起動し、自作プラグインだけを読み込める。

## 製品としての完了条件

DeepSeek Harness を参考に、次の項目を満たす。モデルの応答品質や推論性能の改善は、この再設計の評価対象から外す。

| 項目 | 確認方法 |
| --- | --- |
| フル機能 | 標準構成を起動し、既存の主要機能と保存データを利用できる。 |
| 操作体験 | 初回起動、ワークスペースを開く、会話を再開する、プラグインやテーマを切り替える、という操作を Web とデスクトップで確認する。依存不足や起動失敗が起きたときも、画面から原因を確認して復旧できる。 |
| ミニマルな構成と画面 | 標準プラグインをすべて外してホストを起動できる。標準画面は日常操作をすぐ使える位置に置き、追加機能は必要に応じて開ける。 |
| 軽量・高速 | 無効な実装は評価せず、任意の機能は初回利用まで起動を遅らせる。移行前と同じ環境で、起動時間、初回操作の待ち時間、メモリを測る。 |
| 豊富なプラグイン | 標準機能をプラグインとして配布し、追加、無効化、交換を管理画面から行える。ツールの追加、画面全体の交換、テーマの切り替えを実際の配布物で検証する。 |
| 自作プラグイン・自作テーマ | 公開 API とサンプルを使い、本体の変更なしに作成・読み込み・配布できる。自作の画面とツールだけで Pi の応答を取得できる。 |

## ホストとプラグインの境界

現在は Web と Electron が同じ `startHarness` を使い、そこで Canvas やチーム管理、HTTP ルート、終了処理を組み立てている。例えば Canvas の差し替えには、保存処理に加えて、サーバーのルートと画面側の入口も差し替える必要がある。プラグインの有効化単位は、これらをまとめて登録・解除できる機能単位とする。

ホストは Pi への接続、起動と終了、プラグインの選択と状態管理、認証済みの通信経路を提供する。ツール、モデル接続、会話の保存・検索、文脈の加工、Goal、百鬼夜行、Canvas、画面、テーマ、外部連携は順次プラグインへ移す。Pi の実行時セッションと、ユーザーが交換できる会話の保存・表示は別の責務として扱う。

## 第1段階の提案

リポジトリ内の Chord を候補とする。Chord にはプラグインの検出と読み込み、およびサーバーとブラウザー向けのビルドがある。まず既存のパッケージ構成で配布できるかを小さな試作で確認する。

- マニフェストに一意の ID、対応するホスト API のバージョン、必要な機能と対象環境を記載する。設定で有効になったプラグインだけを評価する。単一の実装を選ぶ機能では、どの実装を使うか設定で指定する。
- プラグイン間の呼び出しは、ホストが解決する型付きのサービス契約を使う。例えば百鬼夜行は会話プラグインの内部クラスを読む代わりに、会話を作成・取得する契約を要求する。変更通知にはイベントを使い、操作の成功・失敗を呼び出し元に返す処理にはサービス呼び出しを使う。
- 必須依存の不足や循環は起動前に検出する。開始に失敗したプラグインは途中の登録を解除し、依存する機能だけを停止する。停止時は依存順の逆に、新規リクエストの受付、実行中の処理、登録済みのルートや購読を片付ける。無効化やアンインストールでユーザーデータは削除しない。
- 初期のサーバープラグインは信頼済みコードとして扱う。API の利用範囲を宣言しても、同じ Node プロセスで動くコードの OS アクセスは制限できない。未信頼のコードを扱う段階では、隔離された実行環境と、ホストが認可するファイル・ネットワーク操作が必要になる。

最初の試作は、状態を保存しない標準ツールを一つ選び、Pi のツール登録に接続する。同じ契約で自作ツールに置き換えられること、有効化していない実装が評価されないこと、読み込みに失敗してもコアが起動することを確かめる。ここで必要になった API を初版とし、画面や保存用の契約は移行時に定義する。

## 移行と完了条件

### サーバー用プロファイル (`apiVersion: 2`)

Web とデスクトップの共通ホストは、起動時にエージェントディレクトリの `plugins.json` を読み込む。未設定ならすべての組み込みプラグインを有効にする。ID の値を `false` にすると無効になり、モジュールへのパスを指定すると置き換わる。相対パスは `plugins.json` のディレクトリを基準に解決する。新しい ID で追加もできる。`hotReloadable: true` なプラグインおよび外部プラグインの追加・切替・解除はライブで反映され、`EventHub` の `plugin-profile` チャネル経由でクライアントへ即時同期される。

```json
{
  "web-search": false,
  "local-tools": "./plugins/local-tools/plugin.mjs"
}
```

モジュールは ESM（`.mjs` / `.js`）・CJS（`.cjs`）・ディレクトリ（`package.json` の `main` または `index.*`）のいずれでも記述でき、`apiVersion = 2` と `activate(ctx)` をエクスポートする。`ctx` は次の登録 API を提供し、すべての登録はプラグイン固有の `EffectScope` に束縛され、失敗時は自動ロールバック、無効化・解除時は逆順に自動解放される。

- `ctx.registerTools(factory)`: Pi セッション向けツールの登録
- `ctx.registerContext(provider)`: モデルへ渡す動的コンテキストセクションの登録
- `ctx.registerProviders(providers)`: LLM プロバイダーの登録
- `ctx.registerApi(handler)` / `ctx.registerWebSocket(handler)`: 認証済み HTTP / WS ルートの登録
- `ctx.registerPanel(panel)` / `ctx.registerClientModule(script)`: 画面・アプリシェル・クライアント拡張モジュールの登録
- `ctx.registerTheme(theme)`: 配色の登録
- `ctx.registerSessionStorage(storage)`: 会話永続化バックエンドの差し替え
- `ctx.registerHooks(hooks)`: 全ツール横断フック（`beforeToolCall` / `afterToolCall` / `onPermissionRequest` / `beforeTurn` / `afterTurn` / `onSessionCreate` / `onSessionDelete` / `onExecutionEvent` / `systemPromptGuidelines` / `onCompaction`）
- `ctx.registerConfigHandler(handler)` / `ctx.config` / `ctx.secrets`: `/api/plugin-config/:pluginId` とホスト専用シークレットストア
- `ctx.provideService` / `ctx.getService` / `ctx.onServiceAvailable`: 型付き `ServiceKey<T>` ベースの依存注入とカスケード無効化・自動再有効化
- 公開 SDK 型定義: `hasilan-code/plugin-sdk`（サーバー）および `hasilan-code/client-plugin-sdk`（クライアント）

クライアント側は `ClientPlugin` により、スロット（`sidebarActions` / `sidebarSearch` / `cornerActions` / `composerHeader` / `composerDock` / `composerControls` / `conversationHeader` / `messageActions` / `homeWidgets` / `goalControl` / `swarmControl` / `overlays`）、設定タブ（`settingsTabs`）、右詳細パネルタブ・ビュー（`detailTabs` / `detailViews`）、スラッシュコマンド（`slashCommands`）、キーバインド（`keybindings`）、ツール／サーフェス描画（`toolRenderers` / `surfaceRenderers`）、ホームウィジェット（`homeWidgets`）を宣言的に拡張できる。すべての描画領域は `PluginErrorBoundary` で障害隔離される。

### Creator Mode（`plugin-creator`）

組み込みの `plugin-creator` プラグインを有効にすると、エージェントは `plugin_creator` ツール（`scaffold` / `validate` / `install` / `reload` / `rollback` / `list`）を使ってローカルプラグインを生成・検証し、`plugin_custom` 承認サーフェスでユーザー承認を得た上で `plugins.json` への登録とライブ有効化、失敗時の自動ロールバックを実行できる。

ブラウザーは認証済みの `GET /api/plugin-profile` から、有効なプラグインと外部画面・クライアントモジュールの一覧を取得する。画面の名前とアイコンを、サイドバーの「新しい会話」の直下に表示する。ボタンを押すとセッションを保ったまま、登録した画面がメイン領域に表示される。Canvas は従来どおり `/canvas` でも開ける。無効化するとサイドバーのボタン、コマンド候補、画面が消え、保存データは残る。

外部画面を配布するには、プラグインのモジュールと、同じディレクトリ内のブラウザー用 JavaScript を用意する。たとえば `plugins.json` で `"notes": "./plugins/notes/plugin.mjs"` を指定し、次の内容を置く。

```js
// plugins/notes/plugin.mjs
export const apiVersion = 2;
export const hotReloadable = true;
export function activate(ctx) {
  ctx.registerPanel({ title: "Notes", script: "panel.js" });
}
```

```js
// plugins/notes/panel.js
document.currentScript.dispatchEvent(new CustomEvent("hasilan:panel", {
  detail(root, { insertDraft, signal }) {
    const button = document.createElement("button");
    button.textContent = "下書きに追加";
    button.addEventListener("click", () => insertDraft("メモ"), { signal });
    root.append(button);
  },
}));
```

画面コードは最初に開いたときに読み込まれる。登録関数には `workspaceId`、`signal`、`insertDraft(text)`、`setDirty(boolean)` が渡る。画面は同じワークスペース内の移動で保持される。ワークスペースを離れると `signal` が中断され、登録関数が返した後片付け関数が呼ばれる。画面コードはアプリと同じオリジンで実行するため、信頼できるプラグインを使う。

### アプリの画面全体を差し替える

通常は、組み込みの `workspace-ui` がアプリの画面を表示する。自作プラグインで画面全体を差し替えるには、`panel` に `scope: "application"` を加え、`plugins.json` の `workspace-ui` にそのモジュールのパスを指定する。別の ID で登録する場合は、`workspace-ui` を `false` にする。画面全体を提供するプラグインが複数ある場合は、最初に有効になったものを使う。`workspace-ui` として登録した画面は優先される。

ブラウザーは、設定で選ばれた画面のコードを読み込む。自作画面で起動した場合は、標準画面の JavaScript ファイルを取得しない。

画面全体の登録関数には `scope` と `signal` が渡る。ワークスペースの一覧は `GET /api/workspaces` で取得できる。

Chord のローダーは試用時点のパッケージから公開されていない。最初のツール移行は Node のモジュール読み込みで構成し、画面やサービスを移すときにローダー選定を再検討する。

組み込みの配色は `theme-default` として同梱する。独自の配色を配布する場合は、プラグインの `theme` に `title`、`dark`、`light` を指定する。それぞれの配色は `background`、`foreground`、`accent` に6桁の16進色を、`contrast` に0〜100の整数を指定する。

```js
export const apiVersion = 2;
export function activate(ctx) {
  ctx.registerTheme({
    title: "Dusk",
    dark: { background: "#102030", foreground: "#e9eef4", accent: "#aecaff", contrast: 55 },
    light: { background: "#faf0e6", foreground: "#252945", accent: "#3a5199", contrast: 50 },
  });
}
```

たとえば `"dusk": "./plugins/dusk.cjs"` をプロファイルに追加して再起動すると、「設定 → 外観 → 配色」で選択できる。選択は設定に保存され、配色プラグインを外すと標準配色に戻る。標準のカスタム色は保存済みの設定から引き続き使える。

`"goal": false` にすると、Goal のコマンド、入力欄の操作、API、ツール、自動継続を無効にする。会話に保存済みの目標は保持される。

`"hyakki": false` にすると、百鬼夜行の開始・再開、Canvas からの送信先、モデルのスウォーム操作、自動継続を無効にする。既存の目標、チーム、担当エージェント、会話は保持される。通常のチーム操作には `team-tools` を使う。

プラグインは `requires` に必須のプラグイン ID を列挙できる。`hyakki` は `team-tools` を要求する。依存先が無効、読み込み失敗、未登録、または循環している場合は、その機能を有効にしない。認証済みの `GET /api/plugin-profile` で、有効・無効・読み込み失敗・依存不足の状態と理由を確認できる。モジュールの読み込み時点では、ツールや API を提供するための宣言だけを行う。

既存のセッション用ツールは `hashline`、`shell-process`、`browser-tools`、`computer-tools`、`jev-computer`、`web-search`、`team-tools`、`goal` として同梱し、標準で有効にする。`hashline` を無効化したとき、別のプラグインが提供しない `read`、`edit`、`write` は Pi の既定ツールにも戻さない。`shell-process` は長時間実行用の `shell_process` を担当する。

セッションに紐づくリソースを持つプラグインは、停止・削除時の `closeSession(sessionId)` とホスト終了時の `close()` をエクスポートできる。ホストは登録の逆順で呼び出し、各呼び出しの失敗を記録して残りの後片付けを続ける。

モデルへ補足情報を渡すには、`context(session)` から文字列の配列を返す。組み込みの `runtime-context` は Goal、百鬼夜行、チームの現在の状態を渡す。ホストは各プラグインの補足情報を登録順にまとめ、前回から変わったときだけ会話に記録する。自作プラグインで置き換える場合は、`plugins.json` の `runtime-context` にそのモジュールのパスを指定する。

モデル接続を追加するには、Pi の `Provider` を配列にして `providers` としてエクスポートする。組み込みの `model-providers` は標準の接続先をまとめて提供する。別のプラグインで同じプロバイダー ID を登録すると、その実装が標準の接続先に代わる。複数のプラグインから同じ ID を登録した場合は、先に有効になったプラグインを使う。`"model-providers": false` で標準の接続先を外せる。保存済みの認証情報と `models.json` は引き続き Pi が扱う。

GitHub の活動と Pull request は `github-dashboard`、接続中のアカウントの使用量は `account-usage` が提供する。無効にすると、該当する API と画面内の表示が無効になる。既存の画面を使いながら接続先だけ替えるには、同じ ID で登録し、既存の API に応答する `handleApi` を実装する。

会話の保存は `session-storage` が担当する。標準構成では従来どおり `web-harness/state.json`、`web-harness/sessions`、`web-harness/import-assets` を使う。保存プラグインを外すと、会話は起動中だけ保持される。

保存先を差し替えるプラグインは `sessionStorage` をエクスポートする。`sessionsDirectory` と `importAssetsDirectory` には絶対パスを指定する。`writeState(snapshot)` は会話の一覧や実行状態を含む JSON 文字列を保存し、`readState()` は読み込んだ JSON をパースして返す。初回は `undefined` を返す。会話の本文は Pi の JSONL 形式で保存される。状態の読み込みに失敗したプラグインは管理画面に理由が表示され、ホストはその保存先に書き込まずに起動する。

会話の検索は `session-search`、取り込みは `session-import`、アーカイブは `session-archive`、保存容量の表示は `storage-usage` が担当する。それぞれ無効にすると対応する画面の入口と API が閉じる。取り込みとアーカイブには保存プラグインが必要で、検索は起動中だけ会話を保持する構成でも使える。

ファイルツリー、ファイル名検索、プレビュー、エディターは `workspace-files` が提供する。ターミナルは `terminal` が提供する。外部プラグインは `webSocket(url)` で担当する URL を判定し、認証済みの接続を受け取るハンドラーを返せる。ターミナルのネイティブモジュールの読み込みに失敗した場合は、プラグイン管理画面に理由が表示される。

変更の差分レビューは `git-review`、思考やファイルの翻訳・要約は `text-transform`、ブラウザー要素の AI スタイル調整提案は `browser-adjustments`、送信先ワークスペースの自動判定は `workspace-router` が提供する。それぞれ無効にすると対応する API と画面内の操作が閉じる。

自作プラグイン・テーマのひな形は `packages/web-harness/examples/plugins/`（`sample-tool`・`sample-panel`・`sample-theme`・`sample-fullstack`・`sample-application`・`sample-storage`・`sample-runtime`）に同梱している。

サイドバーの「プラグイン」で、現在の状態と次回起動時の設定を確認できる。設定の変更、ローカルモジュールの登録・置き換え、登録解除は次回起動時に反映される。登録解除してもモジュールやデータは削除しない。外部プラグインを無効化するときは、再有効化に必要なモジュールパスを `{ "enabled": false, "module": "./plugins/example.cjs" }` として保持する。

### 段階

1. プラグインの選択・起動・停止と Pi のツール登録をつなぐ。標準と自作を同じ経路で読み込む。
2. 画面全体の提供元、画面内の追加領域、テーマを登録できるようにする。現行の画面を標準プラグインとして提供し、別の画面で起動できることを Web とデスクトップで確認する。
3. Goal・百鬼夜行・Canvas を各機能単位で移し、モデル・会話・文脈管理などにも順次適用する。移行前に作成したデータを標準構成で開き、更新し、再起動後に読み直せることを確認する。保存形式を変更する場合は、旧データからの移行と失敗時の復旧を検証する。
4. 管理画面と自作プラグイン・テーマのサンプルを用意する。依存不足や起動失敗は原因と対象を表示する。
5. 標準構成と最小構成で、起動時間・初回操作の待ち時間・メモリを同条件で測る。標準プラグインなしでホストを起動し、自作の画面とツールだけで Pi の応答を取得できることを確認する。
