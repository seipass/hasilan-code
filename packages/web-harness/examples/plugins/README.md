# Hasilan Code 外部プラグインのサンプル (`apiVersion: 2`)

エージェントディレクトリの `plugins.json` に登録するか、サイドバーの **プラグイン管理** 画面または `plugin_creator` ツール（Creator Mode）から追加・有効化・無効化・削除できます。`hotReloadable: true` なプラグインは再起動なしで即時反映されます。

## 同梱サンプル一覧

- `sample-tool/plugin.cjs`: Pi セッションへカスタムツール (`workspace_info`) を追加する最小サンプル
- `sample-panel/plugin.cjs` + `panel.js`: サイドバーに独自画面を追加し、下書きへテキストを送るサンプル
- `sample-theme/plugin.cjs`: 独自の配色テーマ (`Dusk (Sample)`) を追加するサンプル
- `sample-fullstack/plugin.mjs` + `client.mjs`: API ルート・設定ストア・`beforeToolCall` フック・Pi ツール・クライアント側スラッシュコマンドをまとめたフルスタック ESM サンプル
- `sample-application/plugin.mjs` + `app.js`: `scope: "application"` で標準 UI (`workspace-ui`) を使わずに Pi セッションを実行するスタンドアロンアプリサンプル
- `sample-storage/plugin.mjs`: `ctx.registerSessionStorage(...)` で会話保存先を差し替えるサンプル
- `sample-runtime/plugin.mjs`: `ExecutionRuntimePlugin` を登録して独自実行ランタイムを追加するサンプル

## `plugins.json` の設定例

```json
{
  "sample-tool": "/path/to/examples/plugins/sample-tool/plugin.cjs",
  "sample-panel": "/path/to/examples/plugins/sample-panel/plugin.cjs",
  "sample-dusk": "/path/to/examples/plugins/sample-theme/plugin.cjs",
  "sample-fullstack": "/path/to/examples/plugins/sample-fullstack/plugin.mjs"
}
```

## 公開 SDK の型参照

- サーバープラグイン SDK: `hasilan-code/plugin-sdk` (`packages/web-harness/src/sdk/server.ts`)
- クライアントプラグイン SDK: `hasilan-code/client-plugin-sdk` (`packages/web-harness/src/sdk/client.ts`)
