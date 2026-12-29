# Debian / Ubuntu パッケージ・APT リポジトリ (`hasilan-code`)

Hasilan Code デスクトップ版（Linux amd64）の Debian / Ubuntu 系（Ubuntu 22.04 / 24.04+、Debian 12 / 13+、Linux Mint、Pop!_OS 等）向け `.deb` パッケージ定義とカスタム APT リポジトリの自動公開手順です。

## カスタム `apt` リポジトリ（GitHub Releases）

`.github/workflows/hasilan-release.yml` の `apt-repo-publish` ジョブは、GitHub Release 作成後に検証済みの `Hasilan-Code-<version>-linux-amd64.deb` から APT flat repository メタデータ（`Packages`、`Packages.gz`、`Release`）を生成し、`apt-get` / `apt-cache` での読み込み検証を通過したうえでローリングリリース [`apt-repo`](https://github.com/seipass/hasilan-code/releases/tag/apt-repo) を自動更新します（外部アカウントや追加 Secret は不要）。

### 導入・更新手順

1. APT ソース定義ファイル `/etc/apt/sources.list.d/hasilan-code.sources` を作成します。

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

以降は通常の `sudo apt update && sudo apt upgrade` で更新を受け取れます。導入後はアプリケーションメニューの **hCode** または `hcode` / `hasilan-code` コマンドから起動でき、`sudo apt remove hasilan-code` で削除できます。

### `.deb` ファイルから直接導入する場合

APT リポジトリを追加せず、[GitHub Releases](https://github.com/seipass/hasilan-code/releases) から `Hasilan-Code-<version>-linux-amd64.deb` を取得して直接導入することもできます。

```sh
sudo apt install ./Hasilan-Code-<version>-linux-amd64.deb
```

## 構成

- `apps/desktop/scripts/package.mjs`: `electron-builder` の `deb` ターゲット設定。
  - パッケージ名: `hasilan-code`（旧 `hcode` パッケージからの移行向けに `Provides` / `Replaces` / `Conflicts: hcode` を付与）
  - 依存関係: Ubuntu 24.04+ / Debian 13 の 64-bit `time_t` (`t64`) 移行と Ubuntu 22.04 / Debian 12 の両方に対応する代替依存（`libgtk-3-0t64 | libgtk-3-0`、`libatspi2.0-0t64 | libatspi2.0-0`、推奨 `libayatana-appindicator3-1 | libappindicator3-1`）
- `packaging/deb/after-install.sh` / `packaging/deb/after-remove.sh`: `/usr/bin/hCode`、`/usr/bin/hcode`、`/usr/bin/hasilan-code` の `update-alternatives` 登録・解除、ユーザー名前空間未対応環境での `chrome-sandbox` 権限設定、Ubuntu 24+ 向け AppArmor プロファイル登録・解除を行います。
- `scripts/generate-apt-repo.mjs`: `.deb` アーカイブと `SHA256SUMS` を検証し、APT flat repository 用の `Packages`、`Packages.gz`、`Release` を決定的に生成するスクリプト。

## ローカル検証

単体テストの実行:

```sh
node --test scripts/generate-apt-repo.test.mjs
```

ローカルでビルド済みの `.deb` から APT リポジトリ一式を生成する場合:

```sh
node scripts/generate-apt-repo.mjs \
  --deb .artifacts/desktop/Hasilan-Code-0.6.1-linux-amd64.deb \
  --sha256sums .artifacts/hasilan-code/SHA256SUMS \
  --out /tmp/hasilan-apt-repo
```

## リリース時の自動公開と任意 GPG 署名（GitHub Actions）

- **既定（Secret 不要）**: `hasilan-v*` タグのリリース時に `apt-repo-publish` ジョブが自動実行され、[`apt-repo`](https://github.com/seipass/hasilan-code/releases/tag/apt-repo) リリースを更新します。
- **GPG 署名を有効化する場合（任意）**:
  - GitHub Repository Secret に `APT_GPG_PRIVATE_KEY`（ASCII-armored 秘密鍵）を設定すると（パスフレーズ付きの場合は `APT_GPG_PASSPHRASE` も設定）、`Release.gpg`、`InRelease`、公開鍵 `hasilan-code.asc` が自動で生成・公開されます。
  - GPG 署名有効時は利用側で公開鍵を取得し、`Trusted: yes` の代わりに `Signed-By: /etc/apt/keyrings/hasilan-code.asc` を指定できます。
- **既存リリースから `apt-repo` のみを後から公開・再構築する場合**:
  ```sh
  gh workflow run hasilan-release.yml \
    --ref main \
    -f release_tag=hasilan-v0.6.1 \
    -f verified_run_id=<verifyが全パスしたrun_id> \
    -f apt_only=true
  ```
