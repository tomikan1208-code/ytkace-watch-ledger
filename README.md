# Private Watch Ledger：YTKACE用の視聴ログ試作

[変更履歴](CHANGELOG.md) • [Cloudflareの設定・PCバックアップ](cloudflare/README.md) • [端末保存ポリシー](docs/retention.md)

再生画面を開いたことと、実際に再生したことを区別する。動画IDごとに、再生した動画内の範囲・倍速・再生実時間・前後へのシークを記録する。再生中の動画から取得できたタイトルとチャンネル名も保存する。受信サーバーは専用アカウントで閲覧でき、JSONで全件を書き出せる。YouTubeアカウントとは別で、Googleのパスワード・Cookie・動画データは取り扱わない。

**現在の状態：サーバー／判定ロジックはクラウドLinux上でテスト済み。AppleのiPhoneOS SDKで追加済みYTKACE v1.1.9のarm64ビルド、合成ログのiPhone Simulator再起動テストを確認済み。本番ダッシュボードへのログイン、およびSideloadlyで入れたiPhone実機からの送信・統計表示を確認済み。今回追加した動画名・チャンネル名の取得と設定の新しい入口は、実機で未確認。**

## 見つかった既存ツール

- [FlowTube](https://github.com/Precontation/Flowtube/blob/main/tweak/Sources/FTPlayerHooks.m)：YTKACEと併用できるおすすめ生成用追加機能。再生位置の進み具合から視聴量を計測するが、詳細イベントのクラウド保存用ではない。
- [Segmented and Live Stream History](https://chromewebstore.google.com/detail/segmented-and-live-stream/kldacmccldahbjkgchdhkcmgeccjhcde)：実再生区間をChromeのシークバー上に表示。ローカル保存。
- [MovieTrack](https://github.com/tianiste/movie-track#features)：ブラウザの視聴時間・再生位置をSupabaseへ同期。YTKACEには未対応で、倍速区間やシーク単位の履歴は仕様にない。
- [Watchtime Tracker](https://github.com/jwsoat/watchtime)：自分で立てるサーバーとブラウザ記録。YouTubeの受信スキーマにはシーク前後の再生位置や倍速がない。
- [Unwatched](https://apps.apple.com/jp/app/unwatched-for-youtube/id6477287463)：iPhone向けの別プレイヤー。iCloud同期があり、Premiumの視聴統計は日・チャンネル単位。YTKACE内での視聴は記録しない。

## 構成

```
iPhoneで再生 → YTKACEの追加モジュール → iPhoneに保存 → HTTPS → Cloudflare D1（またはSQLite試作）
                                                               ↓
                                              自分専用の閲覧画面 / JSON
```

- 既定は記録なし。アプリ内の「YouTubeの設定 → YTKACE」の上部、またはYTKACEタブの歯車から設定最下部にある「視聴ログ」→ 右上の「…」→「同期とバックアップ設定」で、保存先URLと書き込み専用トークンを登録した端末だけ記録する。トークンはKeychainに保存。
- 送信先は自分で指定するHTTPSホストのみ。リダイレクトやYouTubeへの認証連携は行わない。
- アプリがアンインストールされても同期済みデータはサーバーに残る。再設定に備えて、閲覧パスワードと端末トークンはアプリ外のパスワードマネージャーに保存する。未送信データはアプリ削除で失われることがある。
- 0.25秒を目安に再生位置を取得し、連続する同じ倍速の区間をまとめる。再生状態・倍速が不明な区間は視聴時間から除外し、画面を開いたイベントだけでも残す。
- 動画詳細では、対応版のiPhoneが区別できた再生画面（ショート画面・通常プレイヤー）をセッションごとに表示する。既存ログと判定できない画面は「不明」とし、動画の長さでは推定しない。新しいiPhone版を使う前にサーバーとPCバックアップを更新する。
- シークは位置の大きな飛びから推定する。短いシーク、切り替え付近、強制終了直前の最大約15秒、広告・Shorts・PiP・HLS・ライブ・ループは実機検証前で、完全な記録は保証しない。視聴時間は映像や音声の再生を指し、注視時間ではない。
- タイトルとチャンネル名はiPhone上で同じ動画IDと確認できたものだけ保存する。過去ログを書き換えたり、YouTubeにまとめて照会したりしない。情報のない動画はID表示のまま。
- 同期後もiPhoneに保持。端末内の保存量、空き容量、24時間以上未同期の記録をアプリ内で警告し、上限では新規記録を一時停止する。ログは設定から書き出せる。
- 空きが少ない場合、対応するCloudflare上で同じか新しい版が見つかった古い記録だけ端末から整理する。未送信・再生中・確認できない記録は自動削除しない。設定と検証範囲は [端末保存ポリシー](docs/retention.md) を参照。
- 送信ペイロードは全イベントのセッションスナップショット。再送や順不同で同じセッションが増えない。最初は個人一人用とし、公開登録は用意しない。

## YouTubeアプリ内で見る（0.4.7-dev）

YouTubeの設定 → YTKACE → 視聴ログ。YTKACEタブは非表示でも利用できます。日付、タイトル・チャンネル検索、通常動画・ショートの絞り込みに対応。再生画面の情報がない旧ログは「すべて」に表示します。「動画別」で同じ動画を1行にまとめます。行を開くと累計、今回の実再生時間、再生区間の速度とスキップ／巻き戻しを確認できます。速度別の段に重なる記録を残し、独立した再生・巻き戻しをまたいで2回以上見た区間を別表示します。

動画の詳細にある「累計／1回ごと」で、表示中の同じ動画の合計と一つの視聴回を切り替えます。「視聴した回を選ぶ」では日時から選択でき、0秒の回も区別します。

画面に表示する動画のサムネイルは、動画IDのみをYouTubeの画像配信先へ送って取得します。ログや認証情報は送らず、画像はメモリ内だけに一時保持します。「…」から非表示にできます。

端末の履歴はオフラインでも閲覧できます。右上の「…」→「クラウドの履歴も表示」で、Web版の閲覧用ユーザー名とパスワードを入力してください。設定済みHTTPSホストの既存バックアップAPIを読み取り専用で使い、リダイレクト先には認証情報を渡しません。端末とクラウドの同じセッションは最新revisionを優先して表示するだけで、上書き・復元はしません。取得分は画面を閉じるまでの一時表示です。大きい履歴はクラウドの古い方から最大500件で打ち切り、Web版やPCバックアップへ案内します。

## ブラウザで統計を見る

スマホは画面下の「概要・動画・再生データ」で移動できる。動画詳細のタイムラインでは動画内位置ごとに倍速と推定の繰り返し回数を確認できる。横軸の終点は記録上の位置で、動画全体の尺ではない。

自分のブラウザでは、ログイン時に「このブラウザを30日間覚える」を選べる。解除するときは画面の「ログアウト」。iPhone側の設定変更は不要。

対応Cloudflare Workerのトップを閲覧アカウントで開く。実再生と0秒のセッションを分け、日別・倍速別、動画ごとの視聴日時と2回以上の再生区間、次に見た動画の推定を表示する。表示上限は新しい方から1,000セッション、または読み込むJSONの合計約1 MB。超過時は画面に警告し、全期間の集計はPCのバックアップから行える。

動画詳細の「YouTubeのサムネイルを表示」を押したときだけ、サーバーがYouTubeの画像配信先からその画像だけを取得する。サーバーは画像を保存せず、閲覧端末のCookie・統計ページのURL・認証情報は画像配信先に送らない。

## PC上で統計を見る（オフライン）

Cloudflareからのバックアップ、またはiPhoneから書き出したJSONを使う。ネット送信せず、Python標準ライブラリだけで実行する。

```sh
python3 analysis/summary.py watch-backup.json
python3 analysis/summary.py watch-backup.json --video VIDEO_ID
```

- 実再生時間、動画内で進んだ尺、重複なしの視聴範囲は別々に表示。動画指定時は日時ごとの再生時間と、何回再生した区間かを出す。取得済みの動画タイトルとチャンネル名はPC集計にも含まれる。0秒は開いただけとして別に数える。日別はセッション開始日（既定は日本時間）に割り当てる。日またぎの秒数を日別には分割しない。
- 遷移は開始時刻差30分以内の隣り合う実再生から推定。回数・対象数・割合を併記し、同時開始や、実再生時間だけでも重なる組は除外。端末や自動再生の区別、実際の終了時刻、動画の内容はまだ分からない。
- 合成1,000セッションで実測：1件3再生区間でJSON約0.24 MB／索引込みSQLite約0.52 MB、30再生区間で約1.10 MB／約1.57 MB。クラウド本番や実機の使用量ではない。

## MacでのiOSモジュール確認

XcodeがあるMacでは `sh tests/check-ios.sh` で、追加モジュールだけをAppleのiPhoneOS SDKでコンパイルできる。署名、YouTubeアプリ、実機は不要。この確認はアプリ全体が起動することや記録されることの保証ではない。GitHub Actionsでは追加済みの上流 v1.1.9 のリンク、および合成ログを使ったiPhone Simulatorの保存・再起動を確認している。実行結果は [Verify source](https://github.com/tomikan1208-code/ytkace-watch-ledger/actions/runs/47003729265) を参照。

## 手元で検証

Python 3とC++コンパイラのあるLinux/macOSで `./tests/run.sh`。サーバーテストがローカルHTTPで合成ログを送信し、ブラウザ向け詳細画面・認証・再送・再起動・JSON書き出しを確認する。実際の視聴履歴は使用しない。

ローカルの空の閲覧画面だけ起動する場合：

```sh
export LEDGER_USER=owner
export LEDGER_PASSWORD=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
export LEDGER_TOKEN=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
# 閲覧パスワードは自分だけの端末上で確認。共有ログに貼らない。
python3 server/app.py
```

ローカル版は `127.0.0.1:8765` 専用で、iPhoneの送信先にはできない。

## いつでも動く自分用サーバーに置く

固定ホスト名と永続ディスクを使えるLinux上で、`.env.example` を `.env` にコピーする。自分のDNSで `LEDGER_HOST` をそのサーバーに向け、別々のランダムな秘密を `LEDGER_PASSWORD` と `LEDGER_TOKEN` に設定する。閲覧のパスワードと端末のトークンは兼用しない。

```sh
chmod 600 .env
docker compose up -d --build
```

この例ではCaddyがHTTPSを担当する。存在するHTTPSリバースプロキシを使う場合はバックエンドに直接インターネットから接続させない。SQLiteデータのボリュームを削除しない。継続利用なら `/export.json` または稼働中のSQLiteバックアップAPIでバックアップする。取り扱う視聴履歴は私的なデータなので、信頼できる自分のサーバーだけを使う。端末キーを漏らした場合はサーバーのキーを変更する。この試作に端末内でのキー変更画面はまだない。iPhone側で再設定が必要な場合、先に端末から書き出して、別の場所で読み込めると確認するまでアプリを削除しない。

## Sideloadlyで実機テスト（Windows）

1. [GitHub Actions](https://github.com/tomikan1208-code/ytkace-watch-ledger/actions/workflows/verify.yml) で main の成功した実行から `YTKACE-1.1.9-Watch-Ledger-sideloadly` をダウンロードして展開する（GitHubへのログインが必要、保存期間30日）。
2. 手元にある、利用する権限のある [YTKACE v1.1.9](https://github.com/itzzace/ytkace/releases/tag/v1.1.9) のIPAを使う。対応するYouTubeベースは21.47.6（iOS 17以上）と21.33.6（iOS 16以上）。WindowsではPython 3で別名のIPAを作る。元のIPAは上書きされない。
   ```powershell
   py -3 .\replace-ytkace-dylib.py ".\元のYTKACE.ipa" ".\YTKACE.dylib" ".\YTKACE-Ledger-Test.ipa"
   ```
3. iPhoneをUSBでつなぎ、新しいIPAをSideloadlyに入れる。Advanced Optionsでアプリ名を `YTKACE Ledger Test` にし、Bundle IDは現在のYTKACEとは別（例：`org.watchledger.ytkace.test`）にして、Apple ID Sideloadで署名・インストールする。Tweak Injectionは使わない。空きのアプリ枠がなければ中断し、元のアプリを削除しない。 [Sideloadly公式ガイド](https://sideloadly.io/)
4. テスト版で「YouTubeの設定 → YTKACE → 視聴ログの同期」を開く。YTKACEタブを表示する必要はない。自分のWorker URLと書き込み専用 `LEDGER_TOKEN` を登録する。閲覧パスワードは入れない。Wi-Fiで短い動画を1本再生し、動画を閉じてからダッシュボードを更新する。元アプリの設定やダウンロードはテスト版に引き継がれない。

すでにテスト版で記録している場合は、更新前に同期と端末ログの書き出しを行う。iPhone側でアプリは削除せず、使っているApple IDとBundle IDを変えずに更新する。

GitHubに公開するのは追加済みdylib・補助スクリプト・チェックサムだけ。YouTubeアプリ本体、IPA、署名情報は公開しない。Sideloadlyでの署名や、iPhoneでの起動と同期は実機での確認が必要。

## iOS用ソースの取り込み

[YTKACE v1.1.9](https://github.com/itzzace/ytkace/releases/tag/v1.1.9) の公開ソースを別の作業コピーに用意する。公式タグと開発版コミット `1ebee15f5f7dc6db58d2de3f93fdf2f1de16c813` へのパッチ適用箇所を確認済み。

```sh
python3 ios/install-patch.py /path/to/ytkace
python3 ios/install-patch.py /path/to/ytkace --apply
```

既存の動画切り替えフックに通知を一箇所追加し、設定画面に専用項目を追加する。上流更新で対象が変わった際は自動適用を中断する。公式のビルド手順を使用し、利用する権限のあるベースのみで別のテスト用ビルドを作る。**このZIPにはYouTubeのアプリ本体・署名・鍵は含まない。**

実機合格条件：同じ動画を①開いてすぐ戻る、②1×で10秒、③2×で10秒、④前方にシークして5秒再生、⑤巻き戻し、⑥オフラインからオンラインへ。閲覧画面とJSONで、0秒のセッション・約25秒の実視聴・倍速の境目・二方向のシーク・重複のない再送を確認する。PiPなどはその後に個別検証する。

Cloudflare Freeでの保存・PCバックアップは [Cloudflare版](cloudflare/README.md) を参照。
