from pathlib import Path
import plistlib
import runpy
import tempfile
import unittest
from zipfile import ZipFile

make_copy = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'ios/replace-ytkace-dylib.py'))['make_copy']
APP = 'Payload/Test.app'
LIB = APP + '/Frameworks/YTKACE.dylib'


class PackageTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.src, self.dst, self.lib = (Path(tmp.name) / n for n in ('base.ipa', 'test.ipa', 'YTKACE.dylib'))
        self.lib.write_bytes(bytes.fromhex('cffaedfe0c0000010000000006000000') + bytes(32))

    def sample(self, version='21.47.6', existing=True):
        with ZipFile(self.src, 'w') as z:
            z.writestr(APP + '/Info.plist', plistlib.dumps({'CFBundleShortVersionString': version}))
            if existing:
                z.writestr(LIB, b'old')
            z.writestr(APP + '/YTKACE.bundle/strings', b'resources')
            z.writestr(APP + '/PlugIns/OpenInYTKACE.appex/Info.plist', b'extension')
            z.writestr(APP + '/Test', b'app')

    def test_replaces_only_library(self):
        self.sample()
        before = self.src.read_bytes()
        make_copy(self.src, self.lib, self.dst)
        self.assertEqual(self.src.read_bytes(), before)
        with ZipFile(self.dst) as out, ZipFile(self.src) as old:
            self.assertEqual(out.namelist(), old.namelist())
            self.assertEqual(out.read(LIB), self.lib.read_bytes())
            for name in old.namelist():
                if name != LIB:
                    self.assertEqual(out.read(name), old.read(name))

    def test_refusals_keep_original(self):
        for version, existing in [('21.47.6', False), ('24.0', True)]:
            self.sample(version, existing)
            with self.assertRaises(ValueError):
                make_copy(self.src, self.lib, self.dst)
            self.assertFalse(self.dst.exists())
        self.sample('21.33.6')
        with self.assertRaises(ValueError):
            make_copy(self.src, self.lib, self.src)
        self.dst.write_bytes(b'keep')
        with self.assertRaises(ValueError):
            make_copy(self.src, self.lib, self.dst)
        self.assertEqual(self.dst.read_bytes(), b'keep')


if __name__ == '__main__':
    unittest.main()
