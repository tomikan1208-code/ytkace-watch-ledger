import base64
import binascii
import hashlib
import hmac
import html
import json
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from urllib.parse import parse_qs

TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{32,128}")
ID_RE = re.compile(r"[A-Za-z0-9_-]{11}")
UUID_RE = re.compile(r"[0-9a-f-]{36}")
STATES = {"open", "play", "pause", "waiting", "unknown", "end"}
REQUIRED_SESSION_FIELDS = {"id", "video", "started", "revision", "events"}
METADATA_FIELDS = {"title", "channel"}
OPTIONAL_SESSION_FIELDS = METADATA_FIELDS | {"surface"}
INVALID_METADATA = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]")
BLANK_METADATA = re.compile(r"[\s\ufeff]*")

def integer(value, lo, hi):
    if type(value) is not int or not lo <= value <= hi:
        raise ValueError("invalid integer")
    return value

def validate(d):
    if not isinstance(d, dict) or not REQUIRED_SESSION_FIELDS <= set(d) <= (REQUIRED_SESSION_FIELDS | OPTIONAL_SESSION_FIELDS):
        raise ValueError("invalid session")
    if "surface" in d and d["surface"] not in ("shorts", "regular"):
        raise ValueError("Invalid playback surface")
    for field in METADATA_FIELDS & set(d):
        value = d[field]
        if (not isinstance(value, str) or len(value) > 200 or BLANK_METADATA.fullmatch(value)
            or INVALID_METADATA.search(value)):
            raise ValueError("invalid metadata")
    if not isinstance(d["id"], str) or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", d["id"]):
        raise ValueError("invalid session id")
    if not isinstance(d["video"], str) or not ID_RE.fullmatch(d["video"]):
        raise ValueError("invalid video id")
    integer(d["started"], 1577836800000, 4102444800000)
    integer(d["revision"], 1, 2**53-1)
    ev = d["events"]
    if not isinstance(ev, list) or not 1 <= len(ev) <= 600:
        raise ValueError("invalid event count")
    for i, e in enumerate(ev):
        if not isinstance(e, list) or len(e) != 5:
            raise ValueError("invalid event")
        kind, a, b, speed, wall = e
        integer(a, 0, 604800000)
        integer(b, 0, 604800000)
        integer(speed, 0, 16000)
        integer(wall, 0, 86400000)
        if kind == "watch" and b > a and speed > 0 and wall > 0:
            continue
        if kind == "seek" and b != a and speed == 0 and wall == 0:
            continue
        if isinstance(kind, str) and kind in STATES and a == b and speed == 0 and (kind == "pause" or wall == 0):
            if (i == 0) == (kind == "open"):
                if kind != "end" or i == len(ev) - 1:
                    continue
        raise ValueError("invalid event values")
    if ev[0][0] != "open":
        raise ValueError("missing first event")
    return d

def duration(ms):
    s = ms / 1000
    return f"{int(s)//60}分 {s%60:04.1f}秒" if s >= 60 else f"{s:.1f}秒"

def when(stamp):
    return datetime.fromtimestamp(stamp / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")

def render(rows, detail=None, next_before=None, older_at=None, video=""):
    safe = html.escape
    def label(d):
        return safe(d.get("title", d["video"]))
    def channel(d):
        return f' · {safe(d["channel"])}' if "channel" in d else ""
    def desc(d):
        watch = [e for e in d["events"] if e[0] == "watch"]
        return f'{duration(sum(e[4] for e in watch))} 視聴 / 動画内 {duration(sum(e[2]-e[1] for e in watch))} / シーク {sum(e[0]=="seek" for e in d["events"])}回'
    out = ['''<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>視聴ログ</title><style>
    body{font:16px system-ui,sans-serif;color:#1c2538;background:#f3f6fc;max-width:740px;padding:20px;margin:auto}
    article,form,table{border-radius:12px;background:white;margin:12px 0;padding:16px;box-sizing:border-box;width:100%}
    h1{margin-bottom:4px}small{color:#52617b}a{color:#2456b2}td,th{text-align:left;padding:7px;border-bottom:1px solid #e4e9f3}
    input,button{font:inherit;max-width:100%;padding:5px}nav{margin:12px 0}article p{margin:.3em 0}
    </style><main><h1>視聴ログ</h1><small>再生していた実時間と、動画内で進んだ尺を別々に表示します。</small>
    <nav><a href="/">一覧</a> ・ <a href="/export.json">JSONを書き出す</a></nav>''']
    if detail:
        d = detail
        v = d["video"]
        out.append(f'<article><a href="https://www.youtube.com/watch?v={v}" rel="noreferrer">{label(d)}</a><small>{channel(d)}</small><p>{when(d["started"])}</p><p>{desc(d)}</p></article>')
        out.append('<table><thead><tr><th>記録</th><th>動画内の位置</th><th>実時間</th></tr></thead><tbody>')
        names = {"open":"記録開始","play":"再生","pause":"一時停止","waiting":"バッファ待ち","unknown":"判定不能","end":"記録終了"}
        for kind, a, b, speed, wall in d["events"]:
            name = (f"{speed/1000:g}× で視聴" if kind=="watch" else
                    ("スキップ" if b>a else "巻き戻し") if kind=="seek" else names[kind])
            at = duration(a) + (f" → {duration(b)}" if kind in {"watch","seek"} else "")
            out.append(f"<tr><td>{name}</td><td>{at}</td><td>{duration(wall) if wall else '—'}</td></tr>")
        out.append("</tbody></table>")
    else:
        out.append(f'<form method="get"><label>動画ID <input name="video" placeholder="例: dQw4w9WgXcQ" value="{safe(video)}"></label> <button>絞り込む</button></form>')
        if not rows:
            out.append("<article>視聴ログはまだありません。</article>")
        for d in rows:
            out.append(f'<article><a href="/session/{d["id"]}">{label(d)}</a><small>{channel(d)} · {when(d["started"])}</small><p>{desc(d)}</p></article>')
        if next_before:
            out.append(f'<a href="/?before={next_before}&amp;at={older_at}&amp;video={safe(video)}">古いログへ</a>')
    return ("".join(out) + "</main></html>").encode()

def make_app(path, account, viewer_password, device_token):
    if not account or ":" in account or not TOKEN_RE.fullmatch(viewer_password or "") or not TOKEN_RE.fullmatch(device_token or "") or hmac.compare_digest(viewer_password,device_token):
        raise RuntimeError("Set a username and two different random secrets (32–128 URL-safe chars).")
    viewer = hashlib.sha256(f"{account}:{viewer_password}".encode()).digest()
    writer = hashlib.sha256(device_token.encode()).digest()
    def connect():
        return sqlite3.connect(path, timeout=10)
    with closing(connect()) as db, db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, video TEXT NOT NULL, started INTEGER NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL)")
        db.execute("CREATE INDEX IF NOT EXISTS date_idx ON sessions(started DESC, id DESC)")
        db.execute("CREATE INDEX IF NOT EXISTS video_idx ON sessions(video, started DESC, id DESC)")
    def application(environ, start_response):
        def response(status, body=b"", typ="text/plain; charset=utf-8", more=()):
            start_response(status, [("Content-Type",typ), ("Cache-Control","private, no-store"),
                ("X-Content-Type-Options","nosniff"),("Referrer-Policy","no-referrer"),
                ("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"),*more])
            return [body] if isinstance(body,bytes) else body
        method, route = environ["REQUEST_METHOD"], environ["PATH_INFO"]
        auth = environ.get("HTTP_AUTHORIZATION", "")
        if route == "/api/v1/session":
            if not auth.startswith("Bearer ") or not hmac.compare_digest(hashlib.sha256(auth[7:].encode()).digest(),writer):
                return response("401 Unauthorized")
            if method != "POST":
                return response("405 Method Not Allowed")
            try:
                if environ.get("CONTENT_TYPE","").split(";")[0].lower() != "application/json":
                    return response("415 Unsupported Media Type")
                size = int(environ.get("CONTENT_LENGTH","0"))
                if not 1 <= size <= 128000:
                    return response("413 Payload Too Large")
                d = validate(json.loads(environ["wsgi.input"].read(size)))
            except (ValueError, TypeError, RecursionError):
                return response("400 Bad Request")
            with closing(connect()) as db, db:
                current = db.execute("SELECT video,started FROM sessions WHERE id=?", (d["id"],)).fetchone()
                if current and current != (d["video"], d["started"]):
                    return response("409 Conflict")
                db.execute("""INSERT INTO sessions VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                           revision=excluded.revision, body=excluded.body WHERE sessions.revision < excluded.revision
                           AND sessions.video=excluded.video AND sessions.started=excluded.started""",
                           (d["id"],d["video"],d["started"],d["revision"],json.dumps(d,separators=(",",":"))))
            return response("204 No Content")
        try:
            authorized = auth.startswith("Basic ") and hmac.compare_digest(hashlib.sha256(base64.b64decode(auth[6:],validate=True)).digest(),viewer)
        except (ValueError,binascii.Error):
            authorized = False
        if not authorized:
            return response("401 Unauthorized",more=[("WWW-Authenticate",'Basic realm="Private watch ledger", charset="UTF-8"')])
        if method != "GET":
            return response("405 Method Not Allowed")
        if route == "/export.json":
            def stream():
                with closing(connect()) as db:
                    yield b'['
                    sep=b''
                    for (body,) in db.execute("SELECT body FROM sessions ORDER BY started,id"):
                        yield sep + body.encode()
                        sep=b',\n'
                    yield b']\n'
            return response("200 OK",stream(),"application/json", [("Content-Disposition",'attachment; filename="watch-ledger.json"')])
        if route == "/":
            try:
                params = parse_qs(environ.get("QUERY_STRING",""),max_num_fields=8)
                video = params.get("video",[""])[0]
                at = params.get("at",[""])[0]
                before = int(params.get("before",["4102444800001"])[0])
                if (video and not ID_RE.fullmatch(video)) or (at and not UUID_RE.fullmatch(at)):
                    raise ValueError()
                integer(before,0,4102444800001)
            except ValueError:
                return response("400 Bad Request", "動画IDまたはページ指定が不正です。".encode())
            with closing(connect()) as db:
                rows = db.execute("SELECT body FROM sessions WHERE (started < ? OR (started = ? AND id < ?))"
                                  + (" AND video = ?" if video else "") +
                                  " ORDER BY started DESC,id DESC LIMIT 41",
                                  (before,before,at)+( (video,) if video else () )).fetchall()
            ds = [json.loads(row[0]) for row in rows[:40]]
            cut = ds[-1] if len(rows)>40 else {}
            return response("200 OK",render(ds,next_before=cut.get("started"),older_at=cut.get("id"),video=video),"text/html; charset=utf-8")
        if route.startswith("/session/") and UUID_RE.fullmatch(route[9:]):
            with closing(connect()) as db:
                row = db.execute("SELECT body FROM sessions WHERE id=?",(route[9:],)).fetchone()
            return response("200 OK",render([],detail=json.loads(row[0])),"text/html; charset=utf-8") if row else response("404 Not Found")
        return response("404 Not Found")
    return application

def from_env():
    os.umask(0o077)
    return make_app(os.getenv("LEDGER_DB","ledger.sqlite3"), os.getenv("LEDGER_USER","owner"),
                    os.getenv("LEDGER_PASSWORD",""), os.getenv("LEDGER_TOKEN",""))

if __name__ == "__main__":
    from wsgiref.simple_server import make_server
    with make_server("127.0.0.1", 8765, from_env()) as server:
        print("http://127.0.0.1:8765",flush=True)
        server.serve_forever()
