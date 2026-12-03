# Cloudflare版（検証用。まだ未デプロイ）

YTKACEは `/api/v1/session` に送信。Workerで書き込み用トークンを確認し、D1に同じIDの最新revisionを保存する。同じ版の再送では二重登録しない。同じID・同じ版で異なる内容はエラーを返す。

- 通信モードは、Wi-Fiのみ自動（既定）／モバイルデータも自動／手動のみ。手動もセルラー通信を許可しない。同期済みログはiPhoneにも保持する。旧版のiPhoneモジュールは新しい照合に必要な情報を送らないため、自動整理せず保持し続ける。容量・オフライン時の動きは [端末保存ポリシー](../docs/retention.md) を参照。
- 圧迫時はD1のプライマリを確認し、同じ版なら内容のSHA-256まで一致するか、新しい版で同じセッションと確認できた場合だけ、古い端末保管分を整理する。未送信・確認不能の場合は消さない。
- WorkerのURLを開くと、閲覧パスワードで統計画面を見られる。日別・倍速別・動画ごとの実視聴、反復区間、A→Bの推定遷移を表示。表示上限を超えた場合は画面に明示する。全件はPCのバックアップで分析できる。
- D1がDB使用量を返せる場合、設定した上限の80%・95%でiPhoneに警告する。日次上限の残りは取得せず、上限エラーを受けた時点で表示する。
- iPhone実機の再送・警告、実際のクラウドへの配備はまだ確認していない。

## PCでバックアップ・復元

Python 3のみ。Windowsは `python3` の代わりに `py -3` で実行可能。

```sh
python3 cloudflare/backup.py pull https://YOUR-WORKER.workers.dev watch-history.json
python3 cloudflare/backup.py restore https://YOUR-WORKER.workers.dev watch-history.json
python3 cloudflare/backup.py verify  https://YOUR-WORKER.workers.dev watch-history.json
```

`restore` だけが書き込む。 `verify` は復元先の同じ版・同内容か、同じセッションのより新しい版を確認し、不足があれば終了コード1を返す。iPhoneの共有シートから救出した未送信JSONにも同じ restore が使える。初期はローカルに置き、共有フォルダやリポジトリに入れない。パスワードや端末トークンは入力を求められたときだけ入れる。CSVや日時別レポートとは別で、JSONは再分析可能な元データ。

## ローカルの通しテスト

Node.js 24 と Python 3 を使用。MiniflareとChromiumは開発時だけの依存で、実際のCloudflareや視聴データには接続しません。

```sh
npm install --prefix /tmp/ledger-test-deps miniflare@4.20260730.0
MINIFLARE_ROOT=/tmp/ledger-test-deps node tests/miniflare.cjs
MINIFLARE_ROOT=/tmp/ledger-test-deps node tests/recovery.cjs
```

Chromiumも確認する場合は、同じ依存先へ `playwright-core` を追加し、`CHROMIUM_PATH` に手元のChromium実行ファイルを指定する。

## 本番設置（このプロジェクトでは未デプロイ）

CloudflareアカウントでWorkers Freeを選び、Node.jsを導入したPCで以下を行う。ユーザー個人のCloudflareに一度だけ設定する。閲覧パスワードと書き込みトークンには、別々の32文字以上のランダムな英数字・URL-safe文字列を使い、チャットやリポジトリには貼らない。

```sh
cd cloudflare
npx wrangler@4 login
npx wrangler@4 d1 create private-watch-ledger
cp wrangler.example.toml wrangler.toml
# 作成結果の database_id を wrangler.toml に記入
npx wrangler@4 d1 migrations apply private-watch-ledger --remote
npx wrangler@4 deploy
npx wrangler@4 secret put LEDGER_PASSWORD
npx wrangler@4 secret put LEDGER_TOKEN
```

設定が揃うまでWorkerは503を返し、閲覧・記録はできない。デプロイ時に出たHTTPS URLをブラウザで開き、ユーザー名（既定 `owner`）と閲覧パスワードでログイン。記録アプリへは同じURLと書き込みトークンを入れる。YTKACEへの組み込みは [README](../README.md) を参照。個人データを入れる前に架空データで記録、Web表示、バックアップ、復元確認を試す。

[Wrangler D1](https://developers.cloudflare.com/workers/wrangler/commands/d1/) ・ [D1の上限](https://developers.cloudflare.com/d1/platform/limits/)


### Webのログインを覚える

Cloudflare版はブラウザでログイン画面を表示します。共有端末では「このブラウザを30日間覚える」を選ばないでください。ログアウトは現在のブラウザのCookieを消します。他のブラウザには影響しません。閲覧パスワードやユーザー名を変更すると、以前のCookieはすべて無効になります。PCのバックアップは引き続きHTTP Basic認証、iPhoneの書き込みはトークンです。追加のD1マイグレーションは不要です。
