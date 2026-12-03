import base64
import http.client
import json
import tempfile
import threading
import unittest
import uuid
from copy import deepcopy
from pathlib import Path
from wsgiref.simple_server import make_server

from server.app import make_app

OWNER = "owner"
PASSWORD = "p" * 32
TOKEN = "t" * 32
BASIC = "Basic " + base64.b64encode(f"{OWNER}:{PASSWORD}".encode()).decode()
BEARER = "Bearer " + TOKEN
VIDEO = "aaaaaaaaaaa"
T0 = 1796230800000

def session():
    return {
        "id":str(uuid.uuid4()), "video":VIDEO, "started":T0, "revision":3,
        "events":[["open",0,0,0,0],["play",0,0,0,0],["watch",0,10000,1000,10000],
                  ["watch",10000,30000,2000,10000],["seek",30000,60000,0,0],
                  ["watch",60000,65000,1000,5000],["seek",65000,50000,0,0],
                  ["pause",50000,50000,0,0],["end",50000,50000,0,0]]
    }

class LedgerTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = str(Path(self.dir.name)/"local.sqlite")
        self.start_server()

    def start_server(self):
        app = make_app(self.path,OWNER,PASSWORD,TOKEN)
        self.srv = make_server("127.0.0.1",0,app)
        self.thread = threading.Thread(target=self.srv.serve_forever,kwargs={"poll_interval":0.01})
        self.thread.start()

    def stop_server(self):
        self.srv.shutdown()
        self.thread.join()
        self.srv.server_close()

    def tearDown(self):
        self.stop_server()
        self.dir.cleanup()

    def request(self, path="/", auth=BASIC, d=None, raw=None):
        conn=http.client.HTTPConnection("127.0.0.1",self.srv.server_port,timeout=3)
        try:
            method = "POST" if d is not None or raw is not None else "GET"
            headers={ "Content-Type":"application/json" }
            if auth: headers["Authorization"]=auth
            conn.request(method,path,body=raw if raw is not None else json.dumps(d) if d is not None else None,headers=headers)
            r=conn.getresponse()
            return r.status,r.read()
        finally:
            conn.close()

    def put(self,d,auth=BEARER):
        return self.request("/api/v1/session",auth,d)[0]

    def test_http_record_and_dashboard(self):
        d=session()
        self.assertEqual(self.put(d),204)
        status,body=self.request("/session/"+d["id"])
        self.assertEqual(status,200)
        for detail in ("25.0秒 視聴","35.0秒","2×","スキップ","巻き戻し"):
            self.assertIn(detail,body.decode())
        self.assertEqual(json.loads(self.request("/export.json")[1]),[d])

    def test_private_roles(self):
        d=session()
        self.assertEqual(self.put(d,BASIC),401)
        self.assertEqual(self.put(d,None),401)
        self.assertEqual(self.request("/",None)[0],401)
        self.assertEqual(self.request("/export.json",BEARER)[0],401)
        self.assertEqual(self.request("/api/v1/session",BEARER)[0],405)

    def test_optional_metadata_is_persisted_and_escaped(self):
        d={**session(),"title":'日本語/<script> "title" 😀',"channel":'a & b'}
        self.assertEqual(self.put(d),204)
        self.assertEqual(json.loads(self.request("/export.json")[1]),[d])
        for route in ("/","/session/"+d["id"]):
            page=self.request(route)[1].decode()
            self.assertIn("日本語/&lt;script&gt; &quot;title&quot; 😀",page)
            self.assertIn("a &amp; b",page)
            self.assertNotIn("<script>",page)
        self.assertEqual(self.put({**d,"revision":d["revision"]+1,"title":"😀"*201}),400)

    def test_retry_and_persistence(self):
        d=session()
        self.assertEqual(self.put(d),204)
        self.assertEqual(self.put(d),204)
        old=deepcopy(d); old["revision"]=1; old["events"]=old["events"][:1]
        self.assertEqual(self.put(old),204)
        changed=deepcopy(d); changed["video"]="bbbbbbbbbbb"
        self.assertEqual(self.put(changed),409)
        self.stop_server()
        self.start_server()
        self.assertEqual(json.loads(self.request("/export.json")[1]),[d])

    def test_open_without_play(self):
        d=session(); d["events"]=d["events"][:1]
        self.assertEqual(self.put(d),204)
        self.assertIn("0.0秒 視聴",self.request("/")[1].decode())

    def test_bad_body_and_types(self):
        d=session(); d["events"][2][4]=True
        self.assertEqual(self.put(d),400)
        self.assertEqual(self.request("/api/v1/session",BEARER,raw=b"not json")[0],400)
        self.assertEqual(self.request("/api/v1/session",BEARER,raw=b"x"*128001)[0],413)
        self.assertEqual(self.request("/?video=%3Cscript%3E")[0],400)

    def test_cursor_with_same_timestamp_and_video(self):
        for k in range(42):
            d=session()
            if k == 0: d["video"]="bbbbbbbbbbb"
            self.assertEqual(self.put(d),204)
        _,body=self.request("/?video="+VIDEO)
        self.assertEqual(body.count(b'<article>'),40)
        import re
        href=re.search(rb'<a href="(/\?before=[^"]+)">',body).group(1).decode().replace("&amp;","&")
        self.assertEqual(self.request(href)[1].count(b'<article>'),1)
