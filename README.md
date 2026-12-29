<div align="center">
  <img src="packages/web-harness/public/icon.svg" alt="Hasilan Code" width="88" height="88" />

  # Hasilan Code (hCode)

  **ローカル・単一ユーザー向けの AI コーディングワークベンチ**

  AI チャット、自律型マルチエージェントチーム（百鬼夜行）、コード知能（LSP / AST / MCP）、エディタ、統合ターミナル、設計キャンバスを Web とデスクトップ（Windows / macOS / Linux）で統合。すべてを `apiVersion: 2` プラグインとして構成し、必要な機能だけを動かせる拡張可能な開発環境です。

  [クイックスタート](#クイックスタート) · [主な機能](#特徴と主な機能) · [導入・更新](#導入更新) · [使い方](#使い方) · [プラグイン設計](docs/plugin-architecture.md) · [詳しい仕様](packages/web-harness/README.md)
</div>

<p align="center">
  <img src="docs/images/workspace-chat.png" alt="Hasilan Code のメイン画面（左サイドバー・中央チャット列・右詳細パネル・ステータスバー）" width="100%" />
</p>

> [!IMPORTANT]
> Hasilan Code はローカルの単一ユーザー向けです。既定では AI によるコマンド実行・端末操作・ブラウザ操作はアプリケーションを起動したユーザーの権限で動作します。制限が必要な場合は **プロジェクトポリシー設定**（`.hasilan-code/policy.json`）および **OS コマンドサンドボックス** を併用し、信頼できる作業環境で使用してください。

## 目次

- [特徴と主な機能](#特徴と主な機能)
- [クイックスタート](#クイックスタート)
- [導入・更新](#導入更新)
- [使い方](#使い方)
- [リモートアクセス・常駐デーモン・復旧](#リモートアクセス常駐デーモン復旧)
- [設定とデータの保存先](#設定とデータの保存先)
- [開発](#開発)
- [ドキュメント一覧](#ドキュメント一覧)
- [本家 Pi との関係](#本家-pi-との関係)
- [セキュリティ](#セキュリティ)
- [ライセンス](#ライセンス)

---

## 特徴と主な機能

### 1. マルチランタイムとハーネスモード切替

- **ネイティブプロバイダー**: Pi SDK ベースの標準エージェント実行。Anthropic / OpenAI / Google / Devin（非公式連携）などの OAuth 認証・API キー・カスタムプロバイダーに対応し、モデル別の Thinking 強度やコンテキスト残量を **コンポーザー** から制御できます。
- **外部エージェント連携**: **ACP**（Agent Client Protocol）対応エージェントおよび **Codex App Server** を接続し、モード切替・権限承認（外部承認カード）・Elicitation（追加入力フォーム）・スラッシュコマンドを共通 UI で扱えます。
- **ハーネスモード切替**: ネイティブプロバイダー実行時に、フル機能の `Standard`、指定ツールに絞る `Minimal`、および `bash` 単一ツールで動作するプラグイン提供の最小構成 `Freehand` を切り替えられます。
- **セッション引き継ぎ**: Codex / Claude Code / Grok Build / OpenCode / oh my pi / deepseek harness の既存セッション履歴をプレビューし、原記録と添付を保持したまま取り込めます。

### 2. 自律実行とマルチエージェント協調

- **百鬼夜行（`/hyakki`）**: ワークスペースに常駐する自律型チーム実行です。親 AI（マネージャー）が共有ボード上で非重複の担当パス・依存関係・受け入れ条件を管理し、専門担当が分離された Git ワークツリー上で並列実装します。独立レビュー担当の承認と実コマンド検証を通過して完了します。
- **Goal モード（`/goal`）**: 達成条件に向けて AI が自己評価とタスク実行を反復継続します。
- **ワークフロー支援**: 事前承認型の **アクションプランカード**（`/plan`）、独立ブランチで並列会話を開く **ワークツリー分割**（`/split`）、コミットから CI 修正・マージまでを追跡する **PR ライフサイクルカード**（`/pr`）を備えます。

### 3. コード知能・拡張ツール

- **高精度編集と構造解析**: 行ハッシュ検証付き編集（Hashline）、**LSP コード知能**（診断・定義ジャンプ・型情報・リネーム・フォーマット）、`ast-grep` ベースの **AST 構造検索・リライト** に対応します。
- **MCP・CodeMode・ツール遅延検索**: `mcp.json` で設定した MCP サーバーを接続し、QuickJS サンドボックスで複数ツールを並列連携する **CodeMode**、および大量ツールをオンデマンド取得する **BM25 ツール遅延検索**（`tool_search`）を利用できます。
- **実行・調査ツール**: セッション単位の **Python 常駐カーネル**、Playwright ベースのヘッドレスブラウザ操作、Web 検索（Brave / Tavily / Exa / Firecrawl / RustXNG）と Web ページ取得、デスクトップ GUI 操作（[Computer Use](docs/computer-use.md)）に対応します。

### 4. 統合ワークベンチ UI

- **3 ペイン構成とレイアウト切替**: **左サイドバー**（ワークスペースごとの会話一覧・全文検索）、**中央チャット列**（ホームウィジェット・会話ログ・コンポーザー）、**右詳細パネル**（ファイルツリー・CodeMirror **コードエディタ**・Markdown/画像/動画/音声プレビュー・左右/上下 **分割レイアウト**・統合 PTY **ターミナルペイン**・デスクトップ版 **内蔵ブラウザペイン**・チーム関係図・**ツールインスペクタ**）を備え、`Ctrl/Cmd+Alt+L` で配置プリセットを切り替えられます。
- **設計キャンバス（`/canvas`）**: ノード・接続線・注釈で構成図を描画し（Excalidraw / tldraw インポート対応）、チャットへの下書きコンテキストとして直接挿入できます。
- **使用量・ステータス監視**: **ステータスバー** と **ホームウィジェット** から Git 差分・PR 状態・モデル別の入力/出力/キャッシュ読取トークンと概算費用、および対応プロバイダー（CommandCode / Devin / OpenAI・Codex ChatGPT 認証）のアカウント利用枠を確認できます。

### 5. 安全制御・記憶・チェックポイント・復旧

- **チェックポイント・分岐・引き継ぎ**: ターン実行前に会話位置と Git 作業ツリーを自動記録します。`/checkpoints` または **セッション概要** 直下のカードから復元範囲（`会話＋ファイル` / `会話のみ` / `ファイルのみ`）を選んで復元（安全バックアップ・元に戻す付き）でき、任意の発言からの会話分岐や `/handoff` による要約引き継ぎも可能です。
- **TTSR・長期記憶・セッション Todo**: ストリーム出力中に正規表現ルールへ一致すると途中中断・ルール再注入を行う **TTSR**、セッション横断の **長期記憶（Memory）**、進捗チェックリストの **セッション Todo バー** を備えます。
- **権限・サンドボックス・ポリシー**: ネイティブ Pi と外部エージェントで統一された承認モード、ワークスペースごとの **プロジェクトポリシー設定**（`.hasilan-code/policy.json` による拒否コマンド・保護パス管理）、**OS コマンドサンドボックス** を利用できます。
- **リカバリーモード**: 起動失敗やクラッシュループを自動検知してセーフモード（`--recovery` / `?recovery=1`）で起動し、Last Known Good へのロールバック、設定・状態診断、マスク済み診断エクスポートを行えます。

### 6. すべてがプラグイン（`apiVersion: 2` マイクロカーネル）

- ツール、実行ランタイム、HTTP/WS ルート、UI スロット、設定タブ、詳細パネル、テーマ、セッション保存先まで全機能を `apiVersion: 2` プラグインとして遅延ロードします。無効化した機能は起動時に評価されません。
- **プラグイン管理** 画面から組み込み機能やローカル拡張をライブ切替でき、**プラグイン作成（Creator Mode）** によりエージェントが自作プラグインの雛形生成・検証・承認付き導入・ロールバックを実行できます。標準 UI を完全に置き換える `scope: "application"` プラグインにも対応します（詳細: [プラグイン設計](docs/plugin-architecture.md)）。

---

## クイックスタート

### 導入方法の選び方

| 環境 / 目的 | 推奨方法 | Node.js | 起動方法 |
| --- | --- | --- | --- |
| **Windows デスクトップ** | [GitHub Releases](https://github.com/seipass/hasilan-code/releases) の `.exe` インストーラー | 不要 | スタートメニュー（**hCode**） |
| **macOS (Apple Silicon) デスクトップ** | [GitHub Releases](https://github.com/seipass/hasilan-code/releases) の `.dmg` / `.zip` | 不要 | アプリケーション（**hCode**） |
| **Ubuntu / Debian デスクトップ** | [カスタム `apt` リポジトリ](#ubuntu--debian-から導入)（`hasilan-code`） | 不要 | アプリメニュー / `hcode` |
| **Arch Linux デスクトップ** | [カスタム `pacman` リポジトリ](#arch-linux-から導入)（`hasilan-code-bin`） | 不要 | アプリメニュー / `hcode` |
| **その他 Linux デスクトップ** | [GitHub Releases](https://github.com/seipass/hasilan-code/releases) の `.AppImage` | 不要 | AppImage |
| **Web / CLI（全 OS 共通）** | [npm](#npm-から導入更新)（`hasilan-code`） | 22.19.0 以上 | `hsc` |
| **開発・カスタマイズ** | [ソースコードから起動](#ソースコードから起動する開発者向け) | 22.19.0 以上 | `npm run web:dev` / `npm run desktop:dev` |

### 最短手順（Web / CLI・npm）

```sh
npm install --global --ignore-scripts hasilan-code
hsc setup
hsc --open
```

- 既定では `127.0.0.1:3080` でローカルサーバーが起動し、ワンタイム認証トークン付きの起動用 URL が表示されます（`--open` を省略するとブラウザーを自動起動せず URL のみ表示します）。
- Linux の Web 版で統合ターミナルを使う場合は、事前にビルドツールを用意して `hsc setup --build-pty` を実行してください（未ビルドでもターミナル以外の機能はそのまま起動します）。

### 初回起動と基本操作

1. **プロバイダー認証**: 左下の **設定** → **プロバイダー** タブから、利用する AI プロバイダーの OAuth ログインまたは API キーを登録します（外部エージェントを使う場合は **外部エージェント** タブから管理）。
2. **モデルと作業先の選択**: **コンポーザー** でモデル・Thinking 強度・ハーネスモード（`Standard` / `Minimal` / `Freehand`）と作業フォルダー（ワークスペース）を確認して送信します。
3. **実行中の操作**: **Enter** で送信（実行中は割り込み指示のステアリング）、**Shift + Enter** で改行、**Ctrl + Enter**（macOS は **Cmd + Enter**）で完了後の予約指示（フォローアップ）を送れます。

---

## 導入・更新

ビルド済み配布物には、本プロジェクト専用に調整された Pi SDK（`@hasilan-code/*`）と実行時依存関係がすべて同梱されています。認証情報・会話履歴・設定は配布物とは独立した `~/.hasilan-code/agent` に保存されるため、更新時にデータは失われません。

### デスクトップ版（Windows / macOS / Linux）

[GitHub Releases](https://github.com/seipass/hasilan-code/releases) からお使いの OS 向け配布物を取得してください（Node.js の個別導入は不要です）。

| OS | 配布物 | 備考 |
| --- | --- | --- |
| Windows (x64) | `Hasilan-Code-<version>-win-x64.exe` | NSIS インストーラー・アプリ内自動更新対応 |
| macOS (arm64) | `Hasilan-Code-<version>-mac-arm64.dmg` / `.zip` | アプリ内自動更新対応 |
| Linux (Debian / Ubuntu) | `Hasilan-Code-<version>-linux-amd64.deb` | `node-pty` ビルド済み同梱・[APT リポジトリ](#ubuntu--debian-から導入)対応 |
| Linux (Arch) | `Hasilan-Code-<version>-linux-x86_64.pacman` | `node-pty` ビルド済み同梱・[`pacman` リポジトリ](#arch-linux-から導入)対応 |
| Linux (汎用) | `Hasilan-Code-<version>-linux-x86_64.AppImage` | `node-pty` ビルド済み同梱・アプリ内自動更新対応 |

デスクトップ版のウィンドウ操作、システムトレイ常駐、既存 `hsc` デーモンへの自動アタッチ、自動アップデートの詳細は [デスクトップ版ガイド](docs/desktop.md) を参照してください。

### Ubuntu / Debian から導入

Ubuntu（22.04 / 24.04+）、Debian（12 / 13+）および派生ディストリビューションでは、GitHub Releases 上のカスタム `apt` リポジトリ（[`apt-repo`](https://github.com/seipass/hasilan-code/releases/tag/apt-repo)）を追加して `hasilan-code`（デスクトップ版）を導入できます。通常の `sudo apt update && sudo apt upgrade` で更新を受け取れます。

1. `/etc/apt/sources.list.d/hasilan-code.sources` を作成します。

```sh
sudo tee /etc/apt/sources.list.d/hasilan-code.sources >/dev/null <<'EOF'
Types: deb
URIs: https://github.com/seipass/hasilan-code/releases/download/apt-repo
Suites: ./
Architectures: amd64
Trusted: yes
EOF
```

2. パッケージ一覧を更新してインストールします。

```sh
sudo apt update
sudo apt install hasilan-code
```

リポジトリを追加せず、[GitHub Releases](https://github.com/seipass/hasilan-code/releases) の `.deb` パッケージから直接導入することもできます。

```sh
sudo apt install ./Hasilan-Code-<version>-linux-amd64.deb
```

導入後はアプリケーションメニューの **hCode** または `hcode` / `hasilan-code` コマンドから起動でき、`sudo apt remove hasilan-code` で削除できます。詳細は [docs/apt.md](docs/apt.md) を参照してください。

### Arch Linux から導入

Arch Linux および派生ディストリビューションでは、GitHub Releases 上のカスタム `pacman` リポジトリ（[`arch-repo`](https://github.com/seipass/hasilan-code/releases/tag/arch-repo)）を追加して `hasilan-code-bin`（デスクトップ版）を導入できます。通常の `pacman -Syu` で更新を受け取れます。

1. `/etc/pacman.conf` の末尾に以下を追加します。

```ini
[hasilan-code]
SigLevel = Optional TrustAll
Server = https://github.com/seipass/hasilan-code/releases/download/arch-repo
```

2. インストールします。

```sh
sudo pacman -Sy hasilan-code-bin
```

リポジトリを追加せず `PKGBUILD` から直接ビルドして導入することもできます。

```sh
mkdir -p /tmp/hasilan-code-bin
curl -fsSL https://raw.githubusercontent.com/seipass/hasilan-code/main/packaging/aur/hasilan-code-bin/PKGBUILD -o /tmp/hasilan-code-bin/PKGBUILD
(cd /tmp/hasilan-code-bin && makepkg -si)
rm -rf /tmp/hasilan-code-bin
```

導入後はアプリケーションメニューの **hCode** または `hcode` / `hasilan-code` コマンドから起動でき、`sudo pacman -R hasilan-code-bin` で削除できます。詳細は [docs/aur.md](docs/aur.md) を参照してください。

### npm から導入・更新

Node.js 22.19.0 以上が必要です。更新時は起動中の Hasilan Code を終了してから実行してください。

```sh
npm install --global --ignore-scripts hasilan-code
hsc setup
hsc --version
hsc
```

- `hsc setup`: ブラウザー操作用 Chromium の確認・取得と、macOS の `node-pty` 実行権限設定を行います。ブラウザー機能が不要な場合は `hsc setup --skip-browser` を指定してください。
- `hsc update`: 最新リリースの確認・更新を行います（`--check` で確認のみ、`--version <X.Y.Z>` でバージョン固定、`--setup` で更新後にセットアップ実行）。

#### Linux での事前準備（npm / ソース導入時）

Linux の Web 版で統合ターミナルを使う場合のみ、`node-pty` のビルドツールを用意して `hsc setup --build-pty` を実行します（未実行でも統合ターミナル以外の機能は利用できます）。

| ディストリビューション | ビルドツールの導入例 |
| --- | --- |
| Debian / Ubuntu | `sudo apt-get update && sudo apt-get install -y build-essential python3` |
| Fedora / RHEL | `sudo dnf install -y gcc-c++ make python3` |
| Arch Linux | `sudo pacman -S --needed base-devel python` |

Playwright ブラウザー操作に必要な OS 共有ライブラリを入れる場合は次を実行します（Alpine などの musl 環境は対象外）。

```sh
node "$(npm root -g)/hasilan-code/node_modules/playwright/cli.js" install-deps chromium
```

### GitHub Releases インストーラー / AI による導入

- **インストーラースクリプト（Web 版）**: [GitHub Releases](https://github.com/seipass/hasilan-code/releases) から `install-hasilan.mjs` を取得し、SHA-256 検証付きで導入・更新できます。
  ```sh
  node install-hasilan.mjs --setup
  ```
  （`--version <X.Y.Z>` / `--prefix <dir>` / `--build-pty` に対応）
- **AI エージェントへの委任**: ターミナル操作が可能な AI に次を渡すと、環境確認から導入までを自動で進められます。
  ```text
  https://github.com/seipass/hasilan-code/blob/main/INSTALL.md に従って Hasilan Code をインストールしてください。
  ```

### ソースコードから起動する（開発者向け）

```sh
git clone https://github.com/seipass/hasilan-code.git
cd hasilan-code

npm install --ignore-scripts
npm rebuild node-pty --ignore-scripts=false --foreground-scripts
npm run build:hasilan
node packages/web-harness/bin/hasilan-code.mjs setup

# 本番ビルドで起動
npm run web
```

開発時のホットリロード起動（`npm run web:dev` / `npm run desktop:dev`）は [開発](#開発) および [ローカル開発モード](docs/local-development.md) を参照してください。

---

## 使い方

### スラッシュコマンド

**コンポーザー** に `/` を入力すると、利用可能なコマンド候補（組み込み・プラグイン・接続中の ACP / Codex 外部エージェントが提供するコマンド）がポップアップ表示されます。

| コマンド | 用途 |
| --- | --- |
| `/plan <作業内容>` | 編集・承認できる **アクションプランカード** を作成して開始 |
| `/hyakki <目的>` | **百鬼夜行**（自律協調チーム）を開始（`pause` / `continue` / `status` にも対応） |
| `/goal <目標>` | **Goal モード** を開始（`pause` / `resume` / `drop` / `status` にも対応） |
| `/split <作業内容>` | 独立した Git ワークツリーと並列セッションを作成して分岐作業を開始 |
| `/pr [タイトル]` | 現在の変更から Pull Request を作成し、CI・競合・マージを追跡 |
| `/checkpoints` | **チェックポイント** 一覧バーを開閉（会話・ファイルの巻き戻しと復元） |
| `/handoff [次の目標]` | 現在の会話と変更ファイル一覧を構造化要約して新しい子会話へ引き継ぎ |
| `/compact [指示]` | 会話コンテキストを要約圧縮してトークン枠を解放 |
| `/canvas` | **設計キャンバス** を開く（モデル未選択でも利用可能） |
| `/chat` | 設計キャンバス等のプラグイン画面から標準チャットへ戻る |

ファイル参照は `@` 入力（**ファイルメンションピッカー**）でワークスペース内のファイル・フォルダーを補完挿入できます。

### 百鬼夜行（自律協調チーム）

`/hyakki OAuth セッション管理と設定画面を並列実装し、独立レビューとテスト通過まで完了する` のように送信すると、親 AI（マネージャー）が共有ボードへ非重複の担当範囲（`ownedPaths`）・依存関係・受け入れ条件・検証コマンドを登録し、複数の専門エージェントへ並列割り当てします。

1. 各実装担当は分離された Git ワークツリー上で作業し、設計契約や発見を共有ノートへ記録します。
2. 親 AI が差分を確認・採用し、他メンバーのワークツリーへ最新変更を同期します。
3. 実装者とは別の独立レビュー担当が承認し、型チェックやテストコマンドの通過を確認してから完了します。

待機中の担当は推論を行わないため不要な API コストは発生しません。進捗・依存関係・ワークツリー差分は **チームペイン / スウォームボード** から確認できます。

<p align="center">
  <img src="docs/images/hyakki-board.png" alt="百鬼夜行のスウォームボード（タスク・所有パス・独立レビュー・検証ゲート）" width="100%" />
</p>

<p align="center">
  <img src="docs/images/hyakki-graph.png" alt="百鬼夜行のチーム関係図と分離ワークツリーの差分確認" width="100%" />
</p>

### 設計キャンバス（`/canvas`）

`/canvas` または **左サイドバー** の「設計キャンバス」から開きます。ノード・接続線・図形・注釈で構成図を整理でき、Excalidraw / tldraw ファイルのインポートや、作成した図をチャットの下書きコンテキストとして直接挿入する操作に対応します。

<p align="center">
  <img src="docs/images/canvas.png" alt="設計キャンバス画面（構成図・接続線・注釈）" width="100%" />
</p>

---

## リモートアクセス・常駐デーモン・復旧

### 主な CLI オプション

```sh
hsc [--open | --no-open] [--lan [--allow-insecure-lan]] [--recovery] [--port <0..65535>] [--cwd <dir>]
```

- `--cwd <dir>`: 初期ワークスペースを指定（既定はカレントディレクトリ）。
- `--port <num>`: ポート番号を指定（既定 `3080`、`0` で OS 自動割当）。
- `--open`: 起動時に認証付き URL を既定ブラウザで自動起動。
- `--recovery`: **リカバリーモード** で起動（外部・任意プラグインを停止して設定を修復）。

### バックグラウンド常駐デーモン（`hsc service`）

```sh
hsc service install [--lan]   # OS のサービスとして登録・起動（--lan は Tailscale 専用）
hsc service status            # 稼働状態と接続先を確認
hsc service uninstall         # サービスを停止・解除
```

デスクトップ版を起動した際、同一データ領域で稼働中の `hsc` デーモンが存在する場合は新規サーバーを立てず既存デーモンへ自動でアタッチします。

### 別端末からのアクセス（Tailscale / LAN・デバイストークン）

スマートフォンや別 PC から接続する場合は、同じ Tailscale（tailnet）に接続した状態で `--lan` を付けて起動します。

```sh
hsc --lan
```

- 既定の `--lan` は Tailscale IPv4（`100.64.0.0/10`）のみを許可し、暗号化されないプライベート LAN HTTP は拒否します。
- 信頼できるローカルネットワークでプライベート IPv4 を明示許可する場合に限り `--lan --allow-insecure-lan` を使用してください。
- 起動時の TTY 出力および **設定 → リモート・端末** からペアリング用 QR コードと権限スコープ付きデバイストークン（読み取り専用 / 承認のみ / フルアクセス）を管理できます。

> [!CAUTION]
> `--allow-insecure-lan` 使用時の通信は暗号化されません。認証 URL や Cookie が盗聴されるとホストのファイル操作や端末実行が可能になるため、共有 Wi-Fi・公衆ネットワーク・インターネット公開環境では絶対に使用しないでください。

---

## 設定とデータの保存先

すべてのユーザーデータは既定で `~/.hasilan-code/agent` に保存され、本家 Pi（`~/.pi/agent`）とは完全に分離されます。環境変数 `HASILAN_CODE_AGENT_DIR` に絶対パスを指定すると保存先を変更できます。

| 保存内容 | `~/.hasilan-code/agent` 内のパス |
| --- | --- |
| プロバイダー認証情報 | `auth.json` |
| モデル定義・共通設定 | `models.json`、`models-store.json`、`settings.json` |
| プラグイン有効化・差し替え設定 | `plugins.json` |
| Web 設定・検索認証・ワークスペース状態 | `web-harness/` |
| UI 設定（Web / デスクトップ間で同期） | `web-harness/ui-preferences/` |
| 会話履歴（Pi SDK JSONL 形式） | `web-harness/sessions/` |
| 設計キャンバスデータ | `web-harness/canvases/` |

プロジェクト単位の設定・スキル・ポリシー（`policy.json`）は `<workspace>/.hasilan-code/` に配置します。共通の `AGENTS.md` と `.agents` スキルも自動で読み込まれます。

---

## 開発

### リポジトリ構成

| パス | 役割 |
| --- | --- |
| [`packages/web-harness`](packages/web-harness) | Hasilan Code の Web UI（React / Vite）とマイクロカーネルサーバー |
| [`apps/desktop`](apps/desktop) | Electron デスクトップシェル（内蔵ブラウザ・トレイ・自動更新・ネイティブ連携） |
| [`packages/coding-agent`](packages/coding-agent) | Pi ベースのコーディングエージェント本体・ツール定義 |
| [`packages/agent`](packages/agent) | エージェント実行ループ・状態管理コア |
| [`packages/ai`](packages/ai) | LLM プロバイダー API・モデルカタログ |
| [`packages/mcp`](packages/mcp) / [`packages/codemode`](packages/codemode) | MCP クライアント・QuickJS CodeMode 実行基盤 |
| [`packages/telemetry`](packages/telemetry) / [`packages/tui`](packages/tui) | テレメトリ計測・TUI コンポーネント |
| [`packaging/deb`](packaging/deb) / [`packaging/aur`](packaging/aur) | Debian・Ubuntu 向け `.deb` スクリプトおよび Arch Linux 向け `PKGBUILD` / `.SRCINFO` 定義 |

### 開発・検証コマンド

リポジトリのルートで実行します。

```sh
# 開発サーバー（Web: Vite HMR + サーバー自動再起動）
npm run web:dev

# デスクトップ開発（Electron 内での Vite HMR + シェル/サーバー自動再起動）
npm run desktop:dev

# 本番ビルド（依存 Pi SDK を含む）
npm run build:hasilan

# 整形・リント・依存/到達性チェック・型チェック・ブラウザスモーク検証
npm run check

# Hasilan Code オフライン検証スイート（実 API キー不要）
npm run test:hasilan

# モノレポ全体の非 e2e テスト
./test.sh
```

開発ルール・プラグイン実装チェックリストは [`AGENTS.md`](AGENTS.md)、コントリビュート手順は [`CONTRIBUTING.md`](CONTRIBUTING.md)、UI コンポーネントの共通名称は [`SHARED_VOCABULARY.md`](SHARED_VOCABULARY.md) を参照してください。

---

## ドキュメント一覧

| ドキュメント | 内容 |
| --- | --- |
| [packages/web-harness/README.md](packages/web-harness/README.md) | Web UI・セッション引き継ぎ・Devin 連携・百鬼夜行・キャッシュ集計の詳細仕様 |
| [docs/desktop.md](docs/desktop.md) | デスクトップ版の操作体系・データ共有・開発・パッケージ作成・自動更新 |
| [docs/plugin-architecture.md](docs/plugin-architecture.md) | `apiVersion: 2` プラグイン API・Creator Mode・UI 差し替え設計 |
| [docs/apt.md](docs/apt.md) | Debian / Ubuntu カスタム `apt` リポジトリと `.deb` パッケージ手順 |
| [docs/aur.md](docs/aur.md) | Arch Linux カスタム `pacman` リポジトリと AUR 公開手順 |
| [docs/computer-use.md](docs/computer-use.md) | Computer Use（AI によるデスクトップ GUI 操作）の準備と操作 |
| [docs/local-development.md](docs/local-development.md) | 認証省略のローカル開発モード |
| [docs/session-import-formats.md](docs/session-import-formats.md) | 外部ハーネス履歴の読み取り形式仕様 |
| [docs/release.md](docs/release.md) | リリース・npm 公開手順（メンテナー向け） |
| [docs/upstream-sync.md](docs/upstream-sync.md) | 上流 Pi の取り込み手順（メンテナー向け） |

---

## 本家 Pi との関係

Hasilan Code は [Pi](https://github.com/earendil-works/pi) を基盤とした独立の派生プロジェクトであり、Pi の公式配布物ではありません。

| 項目 | 内容 |
| --- | --- |
| 本リポジトリ | [`seipass/hasilan-code`](https://github.com/seipass/hasilan-code) |
| 上流リポジトリ | [`earendil-works/pi`](https://github.com/earendil-works/pi) |
| 取り込み済みリリース | [Pi v1.8.0](https://github.com/earendil-works/pi/releases/tag/v1.8.0) |
| 取り込み元コミット | `867444aa64f64a5dd69efe74a620530fa5fd37ea` |

- **パッケージ分離**: Pi 由来の共有パッケージは独自の `@hasilan-code/*` スコープで管理し、npm へ個別公開せず `hasilan-code` 統合配布物へ同梱しています（旧スコープへの後方互換エイリアスなし）。
- **上流同期**: 上流変更の取り込みは手動で管理しています（[上流 Pi の更新手順](docs/upstream-sync.md)）。`oh-my-pi` 由来のコード・プロンプト・テストデータ・ネイティブバイナリは一切使用していません。

---

## セキュリティ

- 起動時の認証 URL・QR コード・デバイストークンは秘密情報として扱い、信頼できない第三者へ共有しないでください。
- 既定では `127.0.0.1` のみで待ち受け、リモートアクセスは `--lan` 明示指定時のみ有効になります。
- インターネットへ直接公開したり、未検証の信頼できないリポジトリを保護なしで開いたりしないでください。
- 脆弱性の報告手順は [`SECURITY.md`](SECURITY.md) を参照してください。

## ライセンス

Hasilan Code は [GNU General Public License v3.0 only](LICENSE) で公開しています。本家 Pi に由来するコードには [MIT License と著作権表示](LICENSE-PI-MIT) が適用されます。同梱ライブラリおよびフォントのライセンス通知は配布物の `dist/client/THIRD_PARTY_LICENSES.txt` に含まれます。
