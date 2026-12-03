import json
import tempfile
import unittest
from pathlib import Path

from cloudflare.backup import pull, restore, save_atomic, origin

B="https://example.test"
A={"started":1796230800000,"id":"00000000-0000-0000-0000-000000000001","video":"aaaaaaaaaaa","revision":1,"events":[["open",0,0,0,0]]}
class BackupTest(unittest.TestCase):
    def test_atomic_on_failure_then_merge_and_restore(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest=Path(tmp)/"b.json"
            old={"version":1,"origin":B,"sessions":[A]}
            save_atomic(dest,old)
            before=dest.read_bytes()
            new={**A,"revision":2}
            other={**A,"id":"00000000-0000-0000-0000-000000000002"}
            def page(_,host,path,auth):
                self.assertEqual(host,B);self.assertTrue(auth.startswith("Basic "))
                if "after=0" in path: return {"version":1,"sessions":[new],"next":{"after":A["started"],"id":A["id"]}}
                raise OSError("connection interrupted")
            with self.assertRaises(OSError): pull(B,dest,"owner","secret",send=page)
            self.assertEqual(dest.read_bytes(),before)
            def success(*args):
                try:return page(*args)
                except OSError:return {"version":1,"sessions":[other],"next":None}
            self.assertEqual(pull(B,dest,"owner","secret",send=success),2)
            self.assertEqual(json.loads(dest.read_text())["sessions"],[new,other])
            sent=[]
            def put(_,host,path,auth,payload):
                self.assertEqual((host,path,auth),(B,"/api/v1/session","Bearer token"))
                sent.append(json.loads(payload))
            self.assertEqual(restore(B,dest,"token",send=put),2)
            self.assertEqual(sent,[new,other])
    def test_reject_insecure_origins(self):
        for u in ["http://example.test","https://name@example.test","https://example.test/a"]:
            with self.assertRaises(ValueError):origin(u)
        self.assertEqual(origin(B+"/"), B)
