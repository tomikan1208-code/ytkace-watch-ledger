"""Authenticated, paginated local backup and idempotent restore. Python stdlib only."""
import argparse
import base64
import getpass
import json
import os
from pathlib import Path
import sys
import tempfile
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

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

def load(path):
    with open(path,encoding="utf-8") as f:
        d=json.load(f)
    if not isinstance(d,dict) or d.get("version")!=1 or not isinstance(d.get("sessions"),list):
        raise ValueError("Unknown backup format")
    return d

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
        if data.get("version")!=1 or not isinstance(data.get("sessions"),list):
            raise ValueError("Unexpected server format")
        for d in data["sessions"]:
            old=items.get(d["id"])
            if old is None or d["revision"]>old["revision"]: items[d["id"]]=d
        next_cursor=data.get("next")
        if next_cursor is not None and (next_cursor["after"],next_cursor["id"]) <= (cursor["after"],cursor["id"]):
            raise ValueError("Backup did not advance")
        cursor=next_cursor
    save_atomic(path,{"version":1,"origin":base,"sessions":sorted(items.values(),key=lambda d:(d["started"],d["id"]))})
    return len(items)

def restore(base,path,token,send=wire):
    opener=build_opener(NoRedirect)
    data=load(path)
    for d in data["sessions"]:
        send(opener,base,"/api/v1/session","Bearer "+token,json.dumps(d,separators=(",",":")).encode())
    return len(data["sessions"])

def main():
    p=argparse.ArgumentParser()
    p.add_argument("action",choices=["pull","restore"])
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
        n=restore(base,args.file,token)
    print(f"{n} sessions: {args.action} complete")

if __name__=="__main__":
    try: main()
    except (ValueError,OSError,KeyError,TypeError) as e: sys.exit(str(e))
