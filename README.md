<div align="center">
  <img src="packages/web-harness/public/icon.svg" alt="Hasilan Code" width="84" height="84" />

  <h1>Hasilan Code</h1>

  <p><strong>AI チャット、自律チーム開発、コード知能、エディタ、統合端末、設計キャンバスをひとつに。</strong><br />
  Web とデスクトップ（Windows / macOS / Linux）で動く、ローカル単一ユーザー向けのプラグイン型 AI コーディングワークベンチ。</p>

  <p>
    <a href="https://github.com/seipass/hasilan-code/releases/latest"><img src="https://img.shields.io/github/v/release/seipass/hasilan-code?style=flat-square&color=3574e2&labelColor=111111&label=Release" alt="Latest Release" /></a>
    <a href="https://www.npmjs.com/package/hasilan-code"><img src="https://img.shields.io/npm/v/hasilan-code?style=flat-square&color=2ea043&labelColor=111111&label=npm" alt="npm version" /></a>
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-30363d?style=flat-square&labelColor=111111" alt="Platforms" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0--only-30363d?style=flat-square&labelColor=111111" alt="License" /></a>
  </p>

  <p>
    <a href="#クイックスタート">クイックスタート</a> ·
    <a href="#画面で見る-hasilan-code">画面ギャラリー</a> ·
    <a href="#導入更新">導入・更新</a> ·
    <a href="#スラッシュコマンド">使い方</a> ·
    <a href="docs/plugin-architecture.md">プラグイン設計</a> ·
    <a href="packages/web-harness/README.md">詳細仕様</a>
  </p>
</div>

<p align="center">
  <img src="docs/images/workspace-chat.png" alt="Hasilan Code のメイン画面（会話ログ・コードエディタ・ファイルツリー・Git 差分・ハーネスモード切替）" width="100%" />
</p>

<p align="center">
  <sub>会話・コードエディタ・ファイルツリー・Git 差分・PR 作成・モデル / 承認 / ハーネスモード切替をひとつの画面で完結。</sub>
</p>

---

## なぜ Hasilan Code か

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>単発チャットから自律チームまで</h3>
      <p>通常の対話開発はもちろん、<code>/hyakki</code> で複数エージェントが分離 Git ワークツリー上で並列実装・独立レビュー・検証コマンド通過まで完走する <strong>百鬼夜行</strong>、目標達成まで反復する <strong>Goal</strong>、事前承認型の <code>/plan</code> をシームレスに切り替えられます。</p>
    </td>
    <td width="50%" valign="top">
      <h3>ネイティブ × 外部エージェントを統合</h3>
      <p>Pi SDK のネイティブプロバイダー（Anthropic / OpenAI / Google / Devin 等）に加え、<strong>ACP</strong> や <strong>Codex App Server</strong> も共通 UI で操作可能。Codex / Claude Code / OpenCode / Grok Build 等の既存セッション履歴もそのまま引き継げます。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>コード知能と安全網を標準装備</h3>
      <p>行ハッシュ検証編集（Hashline）・<strong>LSP</strong>・<strong>AST 構造検索/置換</strong>・<strong>MCP / CodeMode / BM25 ツール検索</strong>・常駐 Python カーネルを搭載。<strong>チェックポイント巻き戻し</strong>、プロジェクトポリシー、OS サンドボックス、<strong>リカバリーモード</strong>で安全に作業できます。</p>
    </td>
    <td width="50%" valign="top">
      <h3>すべてがプラグイン（<code>apiVersion: 2</code>）</h3>
      <p>59 の組み込み機能すべてが遅延ロード対応プラグイン。無効化した機能は起動時に読み込まれず、<strong>プラグイン管理</strong>からライブ切替できます。AI がプラグインを生成・導入する <strong>Creator Mode</strong> や、標準 UI ごとの差し替えにも対応します。</p>
    </td>
  </tr>
</table>

> [!IMPORTANT]
> Hasilan Code はローカルの単一ユーザー向けです。既定では AI によるコマンド実行・端末操作・ブラウザ操作は起動ユーザーの権限で動作します。制限が必要な場合は **プロジェクトポリシー設定**（`.hasilan-code/policy.json`）や **OS コマンドサンドボックス** を併用し、信頼できる環境で使用してください。

---

## 画面で見る Hasilan Code

### ホーム画面・ハーネスモード切替・活動ダッシュボード

新規会話の開始時に、フル機能の **`Standard`**、許可ツールを絞る **`Minimal`**、`bash` 単一ツールで動く最小構成 **`Freehand`** をワンクリックで切り替えられます。GitHub コントリビューション・未完了 PR・キャッシュヒット率・日別トークン使用量もひと目で確認できます。

<p align="center">
  <img src="docs/images/home-dashboard.png" alt="ホーム画面（ハーネスモード切替・GitHub コントリビューション・最近の会話・使用量・PR ウィジェット）" width="100%" />
</p>

### 百鬼夜行（`/hyakki`）— 分離ワークツリー × 独立レビューの自律チーム

`/hyakki` で目的を渡すと、親 AI（マネージャー）が共有ボードへ非重複の担当パス（`ownedPaths`）・受け入れ条件・検証コマンドを登録し、Backend / Frontend / Reviewer などの専門担当へ並列割り当てします。独立レビューの承認とテスト通過を確認してから統合を完了します。

<p align="center">
  <img src="docs/images/hyakki-board.png" alt="百鬼夜行のミッションボード（タスク進捗 3/3・検証ゲート 2/2・独立レビュー承認・エージェント稼働内訳）" width="100%" />
</p>

### 設計キャンバス（`/canvas`）— 構成図を描いてそのまま AI に渡す

ノード・接続線・グループ枠・注釈で構成図を整理し（Excalidraw / tldraw インポート対応）、右上の **「AI に相談する下書きへ」** から設計コンテキストとしてチャットへ直接挿入できます。

<p align="center">
  <img src="docs/images/canvas.png" alt="設計キャンバス画面（構成図・接続線・グループ枠・レビュー確認事項・チャットへの下書き送信）" width="100%" />
</p>

### プラグイン管理 & Creator Mode — 必要な機能だけをライブ構成

ツール・ランタイム・UI スロット・テーマ・保存バックエンドまで全機能をプラグインとして管理します。無効化してもデータは保持され、設定破損時は自動検知して **リカバリーモード** で修復できます。

<p align="center">
  <img src="docs/images/plugins-manager.png" alt="プラグイン管理画面（59 の組み込みプラグインの即時反映トグル・プラグイン作成・リカバリーモード）" width="100%" />
</p>

---

## クイックスタート

### 環境に合わせて導入する

| 環境 | おすすめの導入方法 | Node.js | 起動 |
| --- | --- | --- | --- |
| **Windows** | [GitHub Releases](https://github.com/seipass/hasilan-code/releases/latest) の `.exe` インストーラー | 不要 | スタートメニュー（**hCode**） |
| **macOS (Apple Silicon)** | [GitHub Releases](https://github.com/seipass/hasilan-code/releases/latest) の `.dmg` / `.zip` | 不要 | アプリケーション（**hCode**） |
| **Arch Linux** | [カスタム `pacman` リポジトリ](#arch-linux-から導入)（`hasilan-code-bin`） | 不要 | アプリメニュー / `hcode` |
| **Debian / Ubuntu / 他 Linux** | [GitHub Releases](https://github.com/seipass/hasilan-code/releases/latest) の `.deb` / `.AppImage` | 不要 | アプリメニュー / AppImage |
| **Web / CLI（全 OS）** | [npm](#npm-から導入更新)（`hasilan-code`） | 22.19.0+ | `hsc --open` |

### Web / CLI を 3 コマンドで始める

```sh
npm install --global --ignore-scripts hasilan-code
hsc setup
hsc --open
```

1. 起動したら **設定 → プロバイダー** から利用する AI モデルの OAuth ログインまたは API キーを登録します（外部エージェントは **外部エージェント** タブから接続）。
2. **コンポーザー** でモデル・Thinking 強度・ハーネスモードと作業フォルダーを確認して送信します。
3. **Enter** で送信（実行中は割り込み指示のステアリング）、**Shift + Enter** で改行、**Ctrl/Cmd + Enter** で完了後の予約指示（フォローアップ）を送れます。

---

## 導入・更新

ビルド済み配布物には専用調整済みの Pi SDK（`@hasilan-code/*`）と実行時依存がすべて同梱されています。認証情報・会話履歴・設定は `~/.hasilan-code/agent` に分離保存されるため、更新時にデータは失われません。

### デスクトップ版（Windows / macOS / Linux）

[GitHub Releases](https://github.com/seipass/hasilan-code/releases/latest) から対象 OS のインストーラーをダウンロードしてください。

- **Windows (x64)**: `Hasilan-Code-<version>-win-x64.exe`（自動更新対応）
- **macOS (arm64)**: `Hasilan-Code-<version>-mac-arm64.dmg` / `.zip`（自動更新対応）
- **Linux**: `Hasilan-Code-<version>-linux-amd64.deb` / `Hasilan-Code-<version>-linux-x86_64.AppImage`（`node-pty` ビルド済み同梱、AppImage は自動更新対応）

システムトレイ常駐・内蔵ブラウザ・既存 `hsc` デーモンへの自動アタッチの詳細は [デスクトップ版ガイド](docs/desktop.md) を参照してください。

### Arch Linux から導入

GitHub Releases 上のカスタム `pacman` リポジトリ（[`arch-repo`](https://github.com/seipass/hasilan-code/releases/tag/arch-repo)）を追加すると、`pacman` 管理下で導入でき、通常の `pacman -Syu` で自動追従できます。

```ini
# /etc/pacman.conf の末尾に追加
[hasilan-code]
SigLevel = Optional TrustAll
Server = https://github.com/seipass/hasilan-code/releases/download/arch-repo
```

```sh
sudo pacman -Sy hasilan-code-bin
```

<details>
<summary>リポジトリを追加せず PKGBUILD から直接ビルドして導入する場合</summary>

```sh
mkdir -p /tmp/hasilan-code-bin
curl -fsSL https://raw.githubusercontent.com/seipass/hasilan-code/main/packaging/aur/hasilan-code-bin/PKGBUILD -o /tmp/hasilan-code-bin/PKGBUILD
(cd /tmp/hasilan-code-bin && makepkg -si)
rm -rf /tmp/hasilan-code-bin
```

導入後はアプリメニューの **hCode** または `hcode` / `hasilan-code` で起動でき、`sudo pacman -R hasilan-code-bin` で削除できます。詳細は [docs/aur.md](docs/aur.md) を参照してください。

</details>

### npm から導入・更新

Node.js 22.19.0 以上が必要です。更新時は起動中の Hasilan Code を終了してから実行してください。

```sh
npm install --global --ignore-scripts hasilan-code
hsc setup
hsc --version
hsc --open
```

- `hsc setup`: ブラウザ操作用 Chromium の確認・取得と macOS 向け端末ヘルパー権限設定を行います（不要なら `--skip-browser`）。
- `hsc update`: 最新リリースの確認・更新を行います（`--check` / `--version <X.Y.Z>` / `--setup` に対応）。

<details>
<summary>Linux での事前準備（npm / ソース導入時に統合ターミナル・ブラウザを使う場合）</summary>

統合ターミナル（`node-pty`）を使う場合のみ、ビルドツールを入れて `hsc setup --build-pty` を実行します（未実行でも統合ターミナル以外の機能はそのまま利用できます）。

| ディストリビューション | パッケージ導入コマンド |
| --- | --- |
| Debian / Ubuntu | `sudo apt-get update && sudo apt-get install -y build-essential python3` |
| Fedora / RHEL | `sudo dnf install -y gcc-c++ make python3` |
| Arch Linux | `sudo pacman -S --needed base-devel python` |

Playwright ブラウザ操作の OS 共有ライブラリ導入（musl 環境は対象外）：

```sh
node "$(npm root -g)/hasilan-code/node_modules/playwright/cli.js" install-deps chromium
```

</details>

<details>
<summary>GitHub Releases インストーラー / AI エージェントによる自動導入</summary>

- **インストーラースクリプト**: [GitHub Releases](https://github.com/seipass/hasilan-code/releases/latest) の `install-hasilan.mjs` で SHA-256 検証付き導入・更新ができます。
  ```sh
  node install-hasilan.mjs --setup
  ```
- **AI に導入を任せる**: ターミナル操作可能な AI に次を渡すと環境確認から導入まで自動実行できます。
  ```text
  https://github.com/seipass/hasilan-code/blob/main/INSTALL.md に従って Hasilan Code をインストールしてください。
  ```

</details>

### ソースコードから起動する（開発者向け）

```sh
git clone https://github.com/seipass/hasilan-code.git
cd hasilan-code

npm install --ignore-scripts
npm rebuild node-pty --ignore-scripts=false --foreground-scripts
npm run build:hasilan
node packages/web-harness/bin/hasilan-code.mjs setup
npm run web
```

---

## スラッシュコマンド

**コンポーザー** で `/` を打つと候補一覧が表示されます（接続中の ACP / Codex 外部エージェントが提供するコマンドも統合表示）。`@` 入力でワークスペースのファイル・フォルダーを参照挿入できます。

| コマンド | できること |
| --- | --- |
| `/plan <作業内容>` | ステップを事前編集・承認できる **アクションプランカード** を作成して開始 |
| `/hyakki <目的>` | **百鬼夜行**（自律協調チーム）を開始（`pause` / `continue` / `status`） |
| `/goal <目標>` | 達成条件まで反復継続する **Goal モード** を開始（`pause` / `resume` / `drop` / `status`） |
| `/split <作業内容>` | 独立した Git ワークツリーと並列セッションを切って分岐作業を開始 |
| `/pr [タイトル]` | 現在の変更から Pull Request を作成し、CI・競合・マージを会話内で管理 |
| `/checkpoints` | **チェックポイント** を開き、会話＋ファイル／会話のみ／ファイルのみを安全復元 |
| `/handoff [次の目標]` | 現在の会話と変更ファイル一覧を要約し、新しい子会話へ引き継ぎ |
| `/compact [指示]` | 会話コンテキストを圧縮してトークン枠を解放 |
| `/canvas` / `/chat` | **設計キャンバス** と標準チャット画面を切り替え |

---

## 機能マップ

| 領域 | 主な機能 |
| --- | --- |
| **ランタイム・モード** | ネイティブ Pi SDK モデル（OAuth / API キー / カスタム / Devin）、ACP & Codex App Server 外部エージェント、ハーネスモード切替（`Standard` / `Minimal` / `Freehand`）、6 種の外部ハーネス履歴引き継ぎ |
| **コード知能・ツール** | Hashline 行ハッシュ編集、LSP（診断・定義・型・リネーム・整形）、AST 構造検索・置換（`ast-grep`）、MCP サーバー連携、CodeMode（QuickJS サンドボックス）、BM25 ツール遅延検索、Python 常駐カーネル |
| **調査・ブラウザ・GUI** | Playwright ヘッドレスブラウザ、デスクトップ版 **内蔵ブラウザペイン**（DevTools・ライブインスペクト・CSS 調整）、Web 検索（Brave / Tavily / Exa / Firecrawl / RustXNG）、Web 取得、[Computer Use](docs/computer-use.md) |
| **ワークベンチ UI** | 3 ペイン構成と配置プリセット（`Ctrl/Cmd+Alt+L`）、CodeMirror エディタ、左右/上下分割レイアウト、統合 PTY 端末、Markdown / 画像 / 動画 / 音声プレビュー、設計キャンバス、Git 差分レビュー、使用量・クォータ監視 |
| **安全制御・記憶・復旧** | チェックポイント・分岐・ハンドオフ、TTSR（ストリーム途中ルール介入）、長期記憶（Memory）、セッション Todo、統一承認モード、プロジェクトポリシー（`.hasilan-code/policy.json`）、OS コマンドサンドボックス、**リカバリーモード** |

---

## 常駐デーモン・リモートアクセス・復旧

```sh
# よく使う起動オプション
hsc --open                    # 認証付き URL をブラウザで自動起動
hsc --cwd /path/to/project    # 初期ワークスペースを指定
hsc --port 0                  # 空きポートを OS 自動割当
hsc --recovery                # リカバリーモード（設定・プラグイン修復）で起動

# バックグラウンド常駐デーモン（デスクトップ版は稼働中のデーモンへ自動アタッチ）
hsc service install --lan     # OS サービス登録（--lan は Tailscale 専用）
hsc service status
hsc service uninstall
```

### Tailscale / LAN からのリモートアクセス

```sh
hsc --lan
```

- 既定の `--lan` は **Tailscale IPv4（`100.64.0.0/10`）のみ** を許可し、暗号化されないプライベート LAN HTTP は拒否します（信頼済み LAN で明示許可する場合のみ `--allow-insecure-lan` を併用）。
- 起動時の TTY 出力および **設定 → リモート・端末** からペアリング QR コードと権限スコープ付きデバイストークン（読み取り専用 / 承認のみ / フルアクセス）を発行・管理できます。

> [!CAUTION]
> `--allow-insecure-lan` 使用時は HTTP が暗号化されません。共有 Wi-Fi・公衆ネットワーク・インターネット公開環境では絶対に使用しないでください。

---

## 設定とデータの保存先

ユーザーデータは既定で `~/.hasilan-code/agent` に保存され、本家 Pi（`~/.pi/agent`）と完全に分離されます（`HASILAN_CODE_AGENT_DIR` で変更可能）。UI 設定は Web 版とデスクトップ版でリアルタイムに共有されます。

| 保存内容 | `~/.hasilan-code/agent` 内のパス |
| --- | --- |
| プロバイダー認証・モデル設定 | `auth.json`、`models.json`、`models-store.json`、`settings.json` |
| プラグイン構成 | `plugins.json` |
| Web 設定・検索認証・ワークスペース状態 | `web-harness/` |
| UI 設定（Web / デスクトップ共有） | `web-harness/ui-preferences/` |
| 会話履歴・設計キャンバス | `web-harness/sessions/`、`web-harness/canvases/` |

プロジェクト単位の設定・スキル・ポリシー（`policy.json`）は `<workspace>/.hasilan-code/` に配置します。共通の `AGENTS.md` と `.agents` スキルも自動認識されます。

---

## 開発とドキュメント

```sh
npm run web:dev        # Web 開発（Vite HMR + サーバー自動再起動）
npm run desktop:dev    # デスクトップ開発（Electron 内 HMR + 自動再起動）
npm run build:hasilan  # 本番ビルド（依存 Pi SDK を含む）
npm run check          # 整形・リント・依存/到達性チェック・型チェック・スモーク検証
npm run test:hasilan   # オフライン検証スイート（API キー不要）
./test.sh              # モノレポ全体の非 e2e テスト
```

<details>
<summary>モノレポ構成とドキュメント一覧</summary>

| パス / ドキュメント | 内容 |
| --- | --- |
| [`packages/web-harness`](packages/web-harness) | Web UI（React / Vite）とマイクロカーネルサーバー（[詳細仕様](packages/web-harness/README.md)） |
| [`apps/desktop`](apps/desktop) | Electron デスクトップシェル（[デスクトップ版ガイド](docs/desktop.md)） |
| `packages/coding-agent`, `agent`, `ai`, `mcp`, `codemode`, `telemetry`, `tui` | バンドル版 Pi SDK コア群（`@hasilan-code/*`） |
| [docs/plugin-architecture.md](docs/plugin-architecture.md) | `apiVersion: 2` プラグイン API・Creator Mode・UI 差し替え設計 |
| [docs/aur.md](docs/aur.md) | Arch Linux カスタム `pacman` リポジトリと AUR 公開手順 |
| [docs/computer-use.md](docs/computer-use.md) | Computer Use（AI によるデスクトップ GUI 操作）の準備と操作 |
| [docs/local-development.md](docs/local-development.md) | 認証省略のローカル開発モード |
| [docs/session-import-formats.md](docs/session-import-formats.md) | 外部ハーネス履歴の読み取り形式仕様 |
| [docs/release.md](docs/release.md) / [docs/upstream-sync.md](docs/upstream-sync.md) | リリース・npm 公開および上流 Pi 取り込み手順（メンテナー向け） |
| [`AGENTS.md`](AGENTS.md) / [`SHARED_VOCABULARY.md`](SHARED_VOCABULARY.md) / [`CONTRIBUTING.md`](CONTRIBUTING.md) | 開発規約・UI 共通語彙集・コントリビュート案内 |

</details>

---

## 本家 Pi との関係

Hasilan Code は [Pi](https://github.com/earendil-works/pi) を基盤とした独立の派生プロジェクトであり、Pi の公式配布物ではありません。取り込み済みの上流は **[Pi v1.8.0](https://github.com/earendil-works/pi/releases/tag/v1.8.0)**（コミット `867444aa64f64a5dd69efe74a620530fa5fd37ea`）です。

- Pi 由来の共有パッケージは `@hasilan-code/*` スコープで分離管理し、統合パッケージ `hasilan-code` へ同梱しています。
- 上流同期は手動で行っています（[上流 Pi の更新手順](docs/upstream-sync.md)）。`oh-my-pi` 由来のコード・プロンプト・テストデータ・ネイティブバイナリは一切使用していません。

## セキュリティとライセンス

- 起動時の認証 URL・QR コード・デバイストークンは第三者に共有しないでください。既定では `127.0.0.1` のみで待ち受けます。脆弱性報告は [`SECURITY.md`](SECURITY.md) を参照してください。
- Hasilan Code は [GNU General Public License v3.0 only](LICENSE) で公開しています。本家 Pi 由来コードには [MIT License と著作権表示](LICENSE-PI-MIT) が適用されます。同梱ライブラリの通知は配布物の `dist/client/THIRD_PARTY_LICENSES.txt` に含まれます。
