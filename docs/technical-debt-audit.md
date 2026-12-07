# Hasilan Code 設計・技術的負債の調査報告

調査基準は `126b64a8dfb7618ce904932de8a188ca438512ca`。追跡対象 4,335 ファイルから、13 パッケージと Desktop、ルート設定、CI、配布経路を棚卸しした。直近 7 コミットの変更が集中する Web Harness では、実行受付・永続化・外部ランタイム・イベント配信を重点的に追跡した。各指摘に再現結果またはコード上の根拠を付けた。全ファイルの逐行確認、実サービスへの接続、負荷計測、全テストの実行は未実施。

| 優先度 | 件数 | 判断基準 |
| --- | ---: | --- |
| P1 | 3 | 通常操作の継続、会話の復旧、ホスト全体の安定性に影響する |
| P2 | 7 | 規模の増加、環境差、構成変更で障害や検証漏れにつながる |
| P3 | 4 | 変更コストと診断コストを継続的に増やす |

## P1

### 1. 保存エラーのあと、同じ会話で再送できない

**再現済み。** 既存の `SessionStorage` を使い、初回プロンプト受付時の書き込みだけを失敗させた。初回は `Injected write failure`、直後の再送は `Session is busy; use steer or followUp`。ディスクの実行一覧は空で、メモリには `r1:queued` が残った。

`newRun()` は実行レコードと制御用の状態を即座に登録する。続く `persist()` が失敗するとキュー登録に進まず、後続の `current()` は残った実行を拾う。受付の保存成功後に実行を公開するか、失敗時に実行レコード・実行制御・関連状態を一括で戻す。会話削除には保存失敗時に状態を戻す先例がある。初回失敗の直後に再送できることを回帰テストの完了条件とする。 [実行生成](../packages/web-harness/src/server/team-manager.ts#L534) [受付](../packages/web-harness/src/server/team-manager.ts#L1847) [会話削除](../packages/web-harness/src/server/session-registry.ts#L1427)

### 2. 外部スレッド ID の保存失敗が利用者に伝わらない

**静的確認。** ACP と Codex で新規スレッドを作ると、コールバックがメモリ上の ID を更新し、保存失敗を握りつぶす。書き込みが回復する前にホストが停止すると、再起動に使う ID がローカルの記録に残らず、外部会話の再開が失敗し得る。外部 ID の初回取得を保存結果が追跡できる遷移にし、失敗時は未保存状態を表示して再試行する。モデル表示などの再取得可能な情報と、再開に必要な ID で失敗時の契約を明示する。 [保存コールバック](../packages/web-harness/src/server/session-registry.ts#L1837) [ACP](../packages/web-harness/src/server/external-agents/acp-adapter.ts#L520) [Codex](../packages/web-harness/src/server/external-agents/codex-adapter.ts#L358)

### 3. 外部エージェントの標準入出力にバイト上限がない

**静的確認。** ACP・Codex 共通のトランスポートは stdout と stderr を改行まで文字列に蓄積する。stderr の 64 行制限は行が完成したあとに適用され、各行のサイズにも上限がない。外部プロセスのログ出力異常でホストのメモリ消費が増え続け得る。MCP の行リーダーと同様にメッセージサイズと診断出力をバイトで制限し、上限超過時には外部プロセスの接続エラーとして処理する。Codex 独自の JSON-RPC ヘッダー省略は別途維持する。 [外部トランスポート](../packages/web-harness/src/server/external-agents/jsonrpc-stdio.ts#L214) [MCP の行リーダー](../packages/mcp/src/transports/lines.ts#L16)

## P2

### 4. セッション一覧更新と保存が履歴の増加に比例して重くなる

**静的確認、負荷未計測。** セッション一覧では会話ごとに実行・保留入力の配列を走査するため、会話数と全体の実行数がともに増えると処理量が掛け算で増える。保存側も実行の状態遷移ごとに状態全体を整形付き JSON にして単一ファイルへ書き直す。まず履歴件数を振って一覧生成時間と書き込み待ちを測る。次に一覧用の索引を追加し、全量書き直しが支配的なら更新単位を小さくする。 [一覧生成](../packages/web-harness/src/server/session-registry.ts#L1715) [保存キュー](../packages/web-harness/src/server/session-registry.ts#L1803) [ファイル保存](../packages/web-harness/src/server/plugins/session-storage.ts#L32)

### 5. セッション削除でイベント配信状態が回収されない

**静的確認。** `broadcast()` は購読者がいない場合もチャンネルの連番を保存する。 `removeSession()` はタイマーと購読を消すが、削除通知で増えた連番は残る。長時間動くホストで削除済み会話の件数に応じて連番が蓄積する。また配信先の検索では接続と購読の全件を毎回走査する。削除通知後に連番を回収する。配信先の逆引き索引は複数接続時に計測して判断する。 [配信と削除](../packages/web-harness/src/server/events.ts#L150)

### 6. 外部ランタイム設定の破損でホスト起動が止まる

**静的確認。** `external-agents.json` が存在しない場合だけ既定値を使う。構文が壊れている場合は例外がホスト起動へ伝播し、外部エージェントを使わない会話にも影響する。Canvas は保存済み設計の破損をアクセス時のエラーとして報告する。外部設定も原本を保持し、該当機能を停止した状態でホストを起動して修復先を表示する。セッション索引の読み込みエラーについては、全データとの整合が必要なため復旧手順を別に用意する。 [設定読み込み](../packages/web-harness/src/server/external-agents/store.ts#L89) [ホスト初期化](../packages/web-harness/src/server/main.ts#L259) [Canvas](../packages/web-harness/src/server/canvas-store.ts#L75) [セッション初期化](../packages/web-harness/src/server/session-registry.ts#L723)

### 7. プロファイル間で起動ロック用ポートが競合する

**静的確認。** Windows 以外では正規化したディレクトリ名を 20,000 個のポートに写像する。異なるプロファイル同士、または別アプリが同じポートを使用すると、ディスク上のプロファイルが別でも片方の起動が止まる。Unix 系ではプロファイル ID を持つローカルソケット等を検討し、強制終了からの復旧、旧版との排他、ソケットパスの長さを同時に検証する。 [プロセスロック](../packages/web-harness/src/server/profile-lock.ts#L8) [復旧テスト](../packages/web-harness/test/profile-lock.test.ts#L35)

### 8. SDK の import が別の Agent の既定動作を変える

**静的確認。** Agent の既定ストリームはモジュール内の可変変数にあり、Coding Agent SDK は import 時に書き換える。同じプロセスに別のホストを埋め込むと、後から生成される Agent や、ストリームを省略した低レベルループがホストの構成順に依存する。エントリーポイントでストリームを明示注入し、用途ごとの既定値が別の利用者へ波及しないことを確認する。 [既定値](../packages/agent/src/stream-fn.ts#L3) [SDK の import 時設定](../packages/coding-agent/src/core/sdk.ts#L46) [Agent の初期化](../packages/agent/src/agent.ts#L259)

### 9. Desktop の更新テストが CI の実行対象から外れている

**静的確認、ローカルで更新テスト 6 件が成功。** Desktop workspace のテスト設定には更新テストが含まれるが、ルートのテストは `packages` を対象とする。手動 Desktop Preview はホストと起動テストの二ファイルを直接指定し、Hasilan CI の専用テストにも更新テストがない。配布物の smoke とは別に、更新状態・自動ダウンロード設定の単体テストを PR で毎回実行する。 [ルートスクリプト](../package.json) [Desktop スクリプト](../apps/desktop/package.json) [Preview CI](../.github/workflows/hasilan-desktop.yml#L28) [Hasilan 専用テスト](../scripts/test-hasilan.mjs)

### 10. チェックアウトに存在しない製品の配布 workflow が残っている

**静的確認。** p2 cloud bundle は CI の main 成功後に `apps/p2` でビルドする。p2-mac nightly も `apps/p2-mac` を前提とする。両ディレクトリは監査対象コミットに存在せず、Git 上のサブモジュールでもない。対象ジョブの条件を満たすと、ディレクトリが必要な工程を実行できない。私有ツリーと共有する目的がある場合は対象リポジトリを明示してガードする。 [クラウド配布](../.github/workflows/p2-cloud-bundle.yml#L59) [macOS 配布](../.github/workflows/p2-mac-nightly.yml#L108)

## P3

### 11. セッションと実行の所有者が分散している

`TeamManager` は `SessionRegistry.state` を直接更新し、実行キュー・並行数・Goal・Swarm も管理する。 `SessionRegistry` 側にはセッションの保存・履歴生成・アダプタ生成と各種コールバックがある。両方を読まないと「どの変更が保存され、いつ実行されるか」を追えず、指摘 1 の部分失敗を作りやすい。プロンプト受付・状態確定・実行投入の順に境界を定め、遷移操作から直接の配列変更を段階的に引き上げる。 [実行生成](../packages/web-harness/src/server/team-manager.ts#L534) [アダプタ生成](../packages/web-harness/src/server/session-registry.ts#L1815)

### 12. 比較のたびに JSON を生成する箇所が残っている

AI のツール宣言比較は両側のスキーマを整形・文字列化し、追加・削除の判定で同じ組を再比較する。Durable のタスク更新も差分の抑制に文字列化を使う。Chord の失敗詳細と Codex のリクエスト比較にも同型の処理がある。スキーマのキー順を無視しつつ配列順を保持する契約を確認し、宣言の正規化と比較を分ける。レコードは同一参照を先に判定して必要なフィールドを比較する。時間への寄与は未計測。 [AI](../packages/ai/src/utils/transcript.ts#L123) [Durable](../packages/durable/src/harness/task-graph.ts#L275) [Chord](../packages/chord/src/data/failure.ts#L86) [Codex](../packages/ai/src/api/openai-codex-responses.ts#L1458)

### 13. エントリーポイントの依存検査が実際の解決規則を再現しない

手書きのパッケージ名一覧と正規表現で値の import を追跡するため、マッピングに存在しないワークスペースや実際の `exports` と異なるサブパスはグラフから漏れ得る。一方で Durable の保存層は Chord のルートを経由し、依存検査のコメントにもホスト実装が含まれることが記されている。既に esbuild のメタデータで検証するブラウザ smoke があり、その出力を使って公開エントリーポイントの経路を検査できる。 [依存検査](../scripts/check-entry-graphs.mjs) [ブラウザ smoke](../scripts/check-browser-smoke.mjs) [Durable 保存層](../packages/durable/src/storage/store/tables.ts#L6)

### 14. チェックと自動修正が同じ入口になっている

`npm run check` は最初に Biome の `--write` を走らせ、pre-commit は以前から staged だったファイルをすべて再ステージする。部分ステージしたファイルの未ステージ変更も、`git add` でコミットへ入り得る。CI・pre-commit は読み取り専用の検査を使い、自動修正は独立したコマンドにする。pre-commit に残る旧 `packages/web-ui` の条件と、存在しない `packages/agent-old` への型解決も整理対象。 [ルートスクリプト](../package.json) [pre-commit](../.husky/pre-commit) [型解決](../tsconfig.json#L89)

## 残る監査範囲

| 対象 | 今回の確認と追加調査 |
| --- | --- |
| Web Harness・Desktop | 受付と保存、外部アダプタ、配信、プロファイルロック、CI を重点確認。Canvas・ターミナル・ブラウザの長時間動作と実配布物は追加検証が必要。 |
| Coding Agent・TUI | `InteractiveMode` は 7,453 行で入力、認証、復帰、セッション選択を扱う。 `AgentSession` は 4,766 行でプロンプト、モデル、圧縮、拡張、ツリー移動を扱う。行数は調査の目安とし、TUI・RPC・SDK で共有すべき状態遷移を洗い出してから分割の優先度を決める。 [対話モード](../packages/coding-agent/src/modes/interactive/interactive-mode.ts) [AgentSession](../packages/coding-agent/src/core/agent-session.ts) |
| AI・Agent・Durable・Chord | 宣言比較、既定値、エントリーポイントの依存を確認。各プロバイダーの再接続・リトライ、Durable の再起動と保存バックエンド間の整合、Chord のホスト・コミット境界を追加調査する。 |
| Env・MCP・Codemode | リモート監視の再接続と、MCP の stdio 制限、Codemode のランタイム別公開入口を確認。強制終了、切断、タイムアウト時のリソース回収は個別検証が必要。 |
| Schema・Telemetry・Evals | 公開エントリーポイントと検査・出力の構成を確認。スキーマ間の意味の差、長時間の計測データ保持、評価失敗時の集計は追加調査が必要。 |

## 検証結果

- Node.js 24.22.3。Biome 読み取り専用チェック、ルート・Web Harness・Desktop の型検査は通過。
- Web Harness のイベント、履歴、プロファイルロック、セッション管理、ACP、Codex の対象 6 ファイルは、プロセス間通信とループバック待ち受けが可能な環境で 45 件通過。最初の制限付き実行では待ち受けの `EPERM` などで失敗した。
- Desktop のホストと更新の単体テストは 10 件通過。GUI 起動テストはウィンドウ検査前に子プロセスが終了したため、この環境では起動結果を確認できていない。テストは stderr を捕捉するがこの失敗では表示せず、終了理由も報告されない。 [GUI 起動テスト](../apps/desktop/test/launch.test.mjs#L25)
- 一時ディレクトリと既存の保存インターフェースを使った書き込み失敗の注入で、指摘 1 を確認した。
