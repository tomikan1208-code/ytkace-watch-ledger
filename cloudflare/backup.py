"""Authenticated, paginated local backup and idempotent restore. Python stdlib only."""
import argparse
import base64
import getpass
import hashlib
import re
import json
import os
from pathlib import Path
import sys
import tempfile
from urllib.parse import urlencode, urlsplit
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

REQUIRED_SESSION_FIELDS = {"id", "video", "started", "revision", "events"}
METADATA_FIELDS = {"title", "channel"}
OPTIONAL_SESSION_FIELDS = METADATA_FIELDS | {"surface"}
INVALID_METADATA = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]")
BLANK_METADATA = re.compile(r"[\s\ufeff]*")

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def origin(value):
    u = urlsplit(value)
    if u.scheme != "https" or not u.hostname or u.username or u.password or u.query or u.fragment or u.path not in ("", "/"):
        raise ValueError("HTTPS origin required (no path, query or credentials)")
    return value.rstrip("/")

def wire(opener, base, path, auth, payload=None):
    req = Request(base+path,data=payload,headers={"Authorization":auth,"Content-Type":"application/json"})
    with opener.open(req,timeout=30) as r:
        if payload is not None:
            if r.status != 204:
                raise ValueError(f"Restore not acknowledged: HTTP {r.status}")
            return None
        raw = r.read(8_000_000)
        if len(raw) >= 8_000_000:
            raise ValueError("Unexpected oversized response")
        return json.loads(raw)

def save_atomic(path, bundle):
    path = Path(path)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".ledger-")
    try:
        with os.fdopen(fd,"w",encoding="utf-8") as handle:
            json.dump(bundle,handle,ensure_ascii=False,separators=(",",":"))
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary,path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)

def session_key(d):
    if (not isinstance(d, dict) or not REQUIRED_SESSION_FIELDS <= set(d) <= (REQUIRED_SESSION_FIELDS | OPTIONAL_SESSION_FIELDS)
        or not isinstance(d["id"], str)
        or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", d["id"])
        or not isinstance(d["video"], str) or not re.fullmatch(r"[A-Za-z0-9_-]{11}", d["video"])
        or type(d["started"]) is not int or not 1577836800000 <= d["started"] <= 4102444800000
        or type(d["revision"]) is not int or not 1 <= d["revision"] < 2**53
        or not isinstance(d["events"], list) or not 1 <= len(d["events"]) <= 600):
        raise ValueError("Invalid session in backup")
    if "surface" in d and d["surface"] not in ("shorts", "regular"):
        raise ValueError("Invalid playback surface")
    for field in METADATA_FIELDS & set(d):
        value = d[field]
        if (not isinstance(value, str) or len(value) > 200 or BLANK_METADATA.fullmatch(value)
            or INVALID_METADATA.search(value)):
            raise ValueError("Invalid metadata in backup")
    for i, event in enumerate(d["events"]):
        if (not isinstance(event, list) or len(event) != 5
            or not isinstance(event[0], str)
            or any(type(x) is not int for x in event[1:])):
            raise ValueError("Invalid event in backup")
        kind, a, b, speed, wall = event
        if not (0 <= a <= 604800000 and 0 <= b <= 604800000 and 0 <= speed <= 16000 and 0 <= wall <= 86400000):
            raise ValueError("Invalid event values in backup")
        if i == 0 and kind != "open":
            raise ValueError("Invalid first event in backup")
        if kind == "watch" and b > a and speed and wall:
            continue
        if kind == "seek" and a != b and not (speed or wall):
            continue
        if (kind in {"open", "play", "pause", "unknown", "waiting", "end"} and a == b
            and speed == 0 and (kind == "pause" or wall == 0) and (kind == "open") == (i == 0)
            and (kind != "end" or i == len(d["events"]) - 1)):
            continue
        raise ValueError("Invalid event in backup")
    return d["started"], d["id"]

def merge_revision(items, d):
    session_key(d)
    old=items.get(d["id"])
    if old is not None:
        if (old["video"],old["started"]) != (d["video"],d["started"]):
            raise ValueError("Conflicting session identity; backup left unchanged")
        if old["revision"]==d["revision"] and old!=d:
            raise ValueError("Conflicting same-revision session; backup left unchanged")
    if old is None or d["revision"]>old["revision"]:
        items[d["id"]]=d

def load(path):
    with open(path,encoding="utf-8") as f:
        d=json.load(f)
    if not isinstance(d,dict) or d.get("version")!=1 or not isinstance(d.get("sessions"),list):
        raise ValueError("Unknown backup format")
    items={}
    for session in d["sessions"]:
        merge_revision(items,session)
    return {**d,"sessions":list(items.values())}

def pull(base,path,user,password,send=wire):
    opener=build_opener(NoRedirect)
    auth="Basic "+base64.b64encode((user+":"+password).encode()).decode()
    items={}
    if Path(path).exists():
        prev=load(path)
        if prev.get("origin")!=base:
            raise ValueError("Existing backup belongs to another server; choose another filename")
        items={d["id"]:d for d in prev["sessions"]}
    cursor={"after":0,"id":""}
    while cursor:
        data=send(opener,base,"/api/v1/backup?"+urlencode(cursor),auth)
        if not isinstance(data,dict) or data.get("version")!=1 or not isinstance(data.get("sessions"),list) or "next" not in data:
            raise ValueError("Unexpected server format")
        minimum=cursor["after"],cursor["id"]
        for d in data["sessions"]:
            key=session_key(d)
            if key <= minimum:
                raise ValueError("Backup page did not advance in order")
            minimum=key
            merge_revision(items,d)
        next_cursor=data["next"]
        if next_cursor is not None and (not data["sessions"] or (next_cursor["after"],next_cursor["id"]) != minimum):
            raise ValueError("Backup cursor did not match page")
        cursor=next_cursor
    save_atomic(path,{"version":1,"origin":base,"sessions":sorted(items.values(),key=session_key)})
    return len(items)

def restore(base,path,token,send=wire):
    opener=build_opener(NoRedirect)
    data=load(path)  # Validate every record before touching a destination.
    for d in data["sessions"]:
        send(opener,base,"/api/v1/session","Bearer "+token,json.dumps(d,separators=(",",":")).encode())
    return len(data["sessions"])

def verify(base,path,token):
    opener=build_opener(NoRedirect)
    checked=missing=0
    for d in load(path)["sessions"]:
        query=urlencode({"id":d["id"],"revision":d["revision"]})
        canonical=json.dumps(d,sort_keys=True,separators=(",",":"),ensure_ascii=False).encode("utf-8")
        req=Request(base+"/api/v1/replica?"+query,headers={
            "Authorization":"Bearer "+token,"X-WatchLedger-Video":d["video"],
            "X-WatchLedger-Started":str(d["started"]),
            "X-WatchLedger-Digest":hashlib.sha256(canonical).hexdigest(),
            "Cache-Control":"no-cache"})
        try:
            with opener.open(req,timeout=30) as r:
                if r.status!=204 or r.headers.get("X-WatchLedger-Replica")!="verified":
                    raise ValueError("Verify endpoint returned no backup proof")
                checked+=1
        except HTTPError as exc:
            if exc.code != 404: raise
            missing+=1
    return checked,missing

def main():
    p=argparse.ArgumentParser()
    p.add_argument("action",choices=["pull","restore","verify"])
    p.add_argument("server")
    p.add_argument("file")
    p.add_argument("--user",default="owner")
    args=p.parse_args()
    base=origin(args.server)
    if args.action=="pull":
        password=os.environ.get("LEDGER_PASSWORD") or getpass.getpass("閲覧パスワード: ")
        n=pull(base,args.file,args.user,password)
    else:
        token=os.environ.get("LEDGER_TOKEN") or getpass.getpass("書き込みトークン: ")
        if args.action=="verify":
            checked,missing=verify(base,args.file,token)
            print(f"{checked} sessions verified; {missing} missing or different")
            return 1 if missing else 0
        n=restore(base,args.file,token)
    print(f"{n} sessions: {args.action} complete")

if __name__=="__main__":
    try: sys.exit(main())
    except (ValueError,OSError,KeyError,TypeError) as e: sys.exit(str(e))
