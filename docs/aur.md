# Arch Linux / AUR パッケージ (`hasilan-code-bin`)

Hasilan Code デスクトップ版（Linux x86_64）の Arch Linux 向けパッケージ定義（カスタム `pacman` リポジトリおよび AUR）と自動公開手順です。

## カスタム `pacman` リポジトリ（GitHub Releases）

`.github/workflows/hasilan-release.yml` の `arch-repo-publish` ジョブは、GitHub Release 作成後に `archlinux:latest` コンテナで `hasilan-code-bin-<version>-1-x86_64.pkg.tar.zst` と `hasilan-code.db` を生成し、ローリングリリース [`arch-repo`](https://github.com/seipass/hasilan-code/releases/tag/arch-repo) を自動更新します（外部アカウントや追加 Secret は不要）。

利用者は `/etc/pacman.conf` に以下を追加するだけで `sudo pacman -Sy hasilan-code-bin` および `pacman -Syu` による更新が行えます。

```ini
[hasilan-code]
SigLevel = Optional TrustAll
Server = https://github.com/seipass/hasilan-code/releases/download/arch-repo
```

## 構成

- `packaging/aur/hasilan-code-bin/PKGBUILD`: GitHub Releases の `Hasilan-Code-<version>-linux-amd64.deb` を `/opt/hCode`、`/usr/bin/hcode`、`/usr/bin/hasilan-code`、デスクトップエントリおよびアイコンとして配置します。
- `packaging/aur/hasilan-code-bin/.SRCINFO`: `PKGBUILD` と同期された AUR メタデータ。
- `scripts/generate-aur-pkgbuild.mjs`: `PKGBUILD` と `.SRCINFO` を決定的に生成・検証するスクリプト。

## ローカル検証（Arch Linux）

```sh
cd packaging/aur/hasilan-code-bin
makepkg -si
```

`.SRCINFO` の整合確認:

```sh
diff -u .SRCINFO <(makepkg --printsrcinfo)
```

手動でバージョンを更新する場合:

```sh
node scripts/generate-aur-pkgbuild.mjs \
  --version 0.6.0 \
  --sha256sums /path/to/SHA256SUMS
```

## リリース時の自動公開（GitHub Actions）

`.github/workflows/hasilan-release.yml` の `aur-publish` ジョブは、GitHub Release 作成後に `SHA256SUMS` から `PKGBUILD` / `.SRCINFO` を生成し、`ssh://aur@aur.archlinux.org/hasilan-code-bin.git` へ自動プッシュします。

有効化するには GitHub リポジトリ設定で以下を構成してください。

1. **AUR アカウントで SSH 公開鍵を登録**:
   - 専用鍵を作成: `ssh-keygen -t ed25519 -C "aur-hasilan-code" -f aur_ed25519 -N ""`
   - `aur_ed25519.pub` を https://aur.archlinux.org/account/ の SSH Public Key に登録
2. **GitHub Environment (`aur-publish`) / Repository 設定**:
   - Secret: `AUR_SSH_PRIVATE_KEY`（`aur_ed25519` の内容）
   - Variable: `HASILAN_AUR_PUBLISH` = `true`
   - Variable（任意）: `AUR_USERNAME`（AUR ユーザー名）、`AUR_EMAIL`（コミット用メールアドレス）
3. **既存リリースを AUR のみ後から公開する場合**:
   ```sh
   gh workflow run hasilan-release.yml \
     --ref main \
     -f release_tag=hasilan-v0.6.0 \
     -f verified_run_id=<verifyが全パスしたrun_id> \
     -f aur_only=true
   ```
