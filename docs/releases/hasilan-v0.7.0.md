MCP サーバープラグイン（Tailscale / Funnel・OAuth 2.1 + PKCE・1-click AI 接続・MCP 設定画面刷新）、sudo パスワード対話プラグイン、外部エージェント機能の強化、および Linux デスクトップ配布（APT / Arch pacman / AUR 対応）を行ったリリースです。

## 主な新機能

- **MCP サーバーと 1-click AI 接続（`mcp-server`）**：外部 AI クライアントから hCode を操作できる MCP サーバー（stdio ブリッジ・ローカル HTTP）と、Claude Code・Codex・Antigravity・Cursor・Gemini CLI・Claude Desktop・Windsurf・VS Code の自動検出・ワンクリック登録（GUI / `hsc mcp install`）を追加しました。
- **Tailscale / Tailscale Funnel 公開と OAuth 2.1 + PKCE**：Tailnet 限定公開（`tailscale serve`）および ChatGPT / Gemini Web 向けの堅牢化されたインターネット公開（Tailscale Funnel、既存 `/` との共存、レート制限、CORS・OIDC 対応、DCR ロック、静的クライアント発行）を追加しました。認証承認は **設定ダイアログ > MCP 設定** または `hsc mcp oauth` で実行できます。
- **sudo パスワード対話プラグイン（`sudo-askpass`）**：`sudo` 実行時にパスワードを安全に対話カード（`sudo_auth`）で入力できるブリッジを追加しました。パスワードは永続化せず、一時スクリプトは実行後に削除され、MCP 経由の非対話実行やポリシー拒否コマンドではプロンプトを表示しません。
- **外部エージェントの強化（`external-agents`）**：Codex App Server / ACP アダプターの認証ライフサイクル、使用量表示、ネイティブリバート、サブエージェント投影、承認カード（`diffPreview` / パス表示）、ステータスバナー、`/plan` フロー、および統合テストを拡充しました。
- **Linux デスクトップ配布基盤**：Arch Linux `pacman` パッケージ（`Hasilan-Code-0.7.0-linux-x64.pacman`）、GitHub Releases ホストの `arch-repo` / `apt-repo` 自動公開、および AUR `hasilan-code-bin` 生成・公開ワークフローを追加しました。

## 画面・操作性の改善

- **MCP 設定の整理**：**設定ダイアログ > MCP 設定** を「hCode を公開」と「外部 MCP ツール」の 2 タブに分離し、公開モードを 3 択ラジオカード（オフ / Tailnet 限定 / インターネット公開）、接続情報を OAuth / トークンの 2 タブ、詳細・セキュリティ設定を単一の折りたたみドロワーに整理しました。
- **ドキュメント**：README の構成と `#111` モノクロテーマのスクリーンショットを更新しました。

## 主な修正

- macOS における `sudo-askpass` テストの symlink パス比較、Windows における外部エージェントテストのパス検証、Linux Desktop Preview の `xvfb-run` 適用、および `pacman` パッケージ生成時の `libarchive-tools`（`bsdtar`）不足を修正しました。
- ワークフローリカバリー実行時に `arch-repo-publish` がスキップされないよう条件を修正し、`arch_only` リカバリー入力を追加しました。

## 補足

この版の基盤は Pi v1.8.0（`867444aa64f64a5dd69efe74a620530fa5fd37ea`）です。ライセンスは GPL-3.0-only で、Pi 由来コードの MIT ライセンス表示を同梱しています。

## インストール・更新

Node.js 22.19.0 以上を用意し、以下のコマンドでこのバージョンを指定して導入できます。

```sh
npm install --global --ignore-scripts hasilan-code@0.7.0
hsc setup
hsc
```

デスクトップ版は添付の Windows（`.exe`）、macOS arm64（`.dmg` / `.zip`）、Linux（`.AppImage` / `.deb` / `.pacman`）を利用できます。詳しくは [このバージョンの導入手順](https://github.com/seipass/hasilan-code/blob/hasilan-v0.7.0/README.md) を参照してください。配布物の検証には添付の `SHA256SUMS` を使用してください。

[前のリリースからの変更一覧](https://github.com/seipass/hasilan-code/compare/hasilan-v0.6.0...hasilan-v0.7.0)
