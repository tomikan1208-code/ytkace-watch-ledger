import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from cloudflare.backup import pull, restore, save_atomic, origin, session_key, verify

B="https://example.test"
A={"started":1796230800000,"id":"00000000-0000-0000-0000-000000000001","video":"aaaaaaaaaaa","revision":1,"events":[["open",0,0,0,0]]}
class BackupTest(unittest.TestCase):
    def test_pause_durations_keep_existing_tuple_shape(self):
        d={**A, "events":[A["events"][0],["pause",0,0,0,192340]]}
        self.assertEqual(session_key(d),(A["started"],A["id"]))
        with self.assertRaises(ValueError):
            session_key({**A, "events":[A["events"][0],["seek",0,1,0,192340]]})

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

    def test_round_trip_and_verify_unicode_metadata(self):
        d={**A, "revision":4, "events":[["open",0,0,0,0],["watch",0,10000,2000,5000],["end",10000,10000,0,0]],
           "title":'日本語/abc "題名" 😀', "channel":"テスト <ch> & 🧪"}
        with tempfile.TemporaryDirectory() as tmp:
            dest=Path(tmp)/"b.json"
            def page(*args):
                return {"version":1,"sessions":[d],"next":None}
            self.assertEqual(pull(B,dest,"owner","secret",send=page),1)
            sent=[]
            self.assertEqual(restore(B,dest,"token",send=lambda *args: sent.append(json.loads(args[-1]))),1)
            self.assertEqual(sent,[d])

            # Same fixture and golden UTF-8 digest used in iOS and Cloudflare tests.
            with patch("cloudflare.backup.build_opener") as make_opener:
                def respond(req, *, timeout):
                    self.assertEqual(req.get_header("X-watchledger-digest"),"db39afd6ac2f82074bdce7bb09a9c1fcb3f0ed6f48d585b09cd7d8e2169d5ea6")
                    result=MagicMock()
                    result.__enter__.return_value.status=204
                    result.__enter__.return_value.headers={"X-WatchLedger-Replica":"verified"}
                    return result
                make_opener.return_value.open.side_effect=respond
                self.assertEqual(verify(B,dest,"token"),(1,0))

    def test_surface_round_trip_without_relabeling_legacy(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest=Path(tmp)/"b.json"
            new={**A,"id":"00000000-0000-0000-0000-000000000002","surface":"shorts"}
            self.assertEqual(pull(B,dest,"owner","secret",send=lambda *a:
                {"version":1,"sessions":[A,new],"next":None}),2)
            self.assertEqual(json.loads(dest.read_text())["sessions"],[A,new])
            with self.assertRaises(ValueError):
                session_key({**A,"surface":"unknown"})

    def test_invalid_metadata_does_not_enter_backups(self):
        for field in ("title","channel"):
            for value in ("", "\ufeff ", None, 5, "a\nb", "\ud800", "😀"*201):
                with self.subTest(field=field,value=value),self.assertRaises(ValueError):
                    session_key({**A,field:value})
        self.assertEqual(session_key({**A,"title":"😀"*200}),(A["started"],A["id"]))
