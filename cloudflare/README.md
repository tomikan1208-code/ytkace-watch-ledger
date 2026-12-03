# Cloudflare版（検証用。まだ未デプロイ）

YTKACEは従来の `/api/v1/session` に送信する。Workerで書き込み専用トークンを確認し、D1に同一IDの最新revisionを保存。保存が確認できたときだけHTTP 204。端末側のログは204を受けてから削除する。

- 通信モード：Wi-Fiのみ自動（既定）／モバイルデータも自動／手動のみ。手動モードもセルラー通信は許可しない。Wi-FiのみはiOSのセルラー禁止を使う。未接続は再送待ち。
- 失敗時はiPhone側のキューに保持し、YTKACE設定の「視聴ログの同期」で未送信件数と警告を表示する。容量上限（HTTP 507）と日次上限（429）を区別。既定500セッションに達したら既存データを消さずに新規記録を止める。共有シートの「未送信ログを書き出す」から Files 等に救出できる。アプリ削除前に先に書き出す。
- Cloudflare側のバックアップはPCから閲覧用パスワードで取得。既存ファイルは正常に全ページを取得するまで書き換えない。復元は明示実行のみで、同じrevisionを再投入しても二重にならない。
- SQLiteの集計画面はまだWorkerに移植していない。この版では受信とバックアップAPIを検証。iPhone上の設定UI、実機の再送やバックグラウンド同期の動作確認は未実施。

## PCでバックアップ・復元

Python 3のみ。Windowsは `python3` の代わりに `py -3` で実行可能。

```sh
python3 cloudflare/backup.py pull https://YOUR-WORKER.workers.dev watch-history.json
python3 cloudflare/backup.py restore https://YOUR-WORKER.workers.dev watch-history.json
```

後者はサーバーにデータを書き込む。iPhoneの共有シートから救出した未送信JSONにも同じ restore が使える。初期はローカルに置き、共有フォルダやリポジトリに入れない。パスワードや端末トークンは入力を求められたときだけ入れる。CSVや日時別レポートとは別で、JSONは再分析可能な元データ。

## 本番設置の概要（まだ未実行）

自分のCloudflareアカウントのWorkers FreeにD1を作り、`wrangler.example.toml` を `wrangler.toml` にコピーしてDB IDを記入。閲覧パスワードと書き込みトークンには別々の32文字以上のランダムな英数字・URL-safeの文字列を使い、Worker secretsに登録する。CSVやJSON、シークレットをリポジトリ・チャットに貼らない。オフライン検証にはローカルD1と架空データのみを使う。

[Wrangler D1](https://developers.cloudflare.com/workers/wrangler/commands/d1/) ・ [D1無料枠](https://developers.cloudflare.com/d1/platform/limits/)
