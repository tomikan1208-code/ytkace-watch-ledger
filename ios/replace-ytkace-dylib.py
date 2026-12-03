#!/usr/bin/env python3
"""Make a local IPA copy with a new YTKACE library. Does not sign or install."""
import argparse
from copy import copy
from pathlib import Path
import plistlib
import re
from shutil import copyfileobj
import stat
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile


def make_copy(source, dylib, output):
    source, dylib, output = (Path(p).resolve() for p in (source, dylib, output))
    if output.exists() or output == dylib or output.suffix.lower() != '.ipa':
        raise ValueError('Choose a new .ipa filename; originals are never overwritten.')
    replacement = dylib.read_bytes()
    if (len(replacement) < 32 or replacement[:8] != bytes.fromhex('cffaedfe0c000001')
            or replacement[12:16] != bytes.fromhex('06000000')):
        raise ValueError('Use the arm64 YTKACE.dylib from the GitHub Actions artifact.')
    with ZipFile(source) as original:
        names = original.namelist()
        if len(set(names)) != len(names):
            raise ValueError('Unexpected duplicate archive paths.')
        apps = [n for n in names if re.fullmatch(r'Payload/[^/]+\.app/Info\.plist', n)]
        if len(apps) != 1:
            raise ValueError('Expected one top-level iOS application.')
        root = apps[0].rsplit('/', 1)[0]
        target = root + '/Frameworks/YTKACE.dylib'
        if target not in names or not any(n.startswith(root + '/YTKACE.bundle/') for n in names):
            raise ValueError('Start with a YTKACE IPA, not a stock IPA.')
        target_info = original.getinfo(target)
        if target_info.is_dir() or stat.S_ISLNK(target_info.external_attr >> 16):
            raise ValueError('Expected an existing regular YTKACE library.')
        info = original.getinfo(apps[0])
        if info.file_size > 1024 * 1024:
            raise ValueError('Unexpected Info.plist size.')
        version = plistlib.loads(original.read(info)).get('CFBundleShortVersionString')
        if version not in {'21.33.6', '21.47.6'}:
            raise ValueError('Use YTKACE v1.1.9 (YouTube 21.33.6 or 21.47.6).')
        with TemporaryDirectory(dir=output.parent) as td:
            temp = Path(td) / 'test.ipa'
            with ZipFile(temp, 'w', compression=ZIP_DEFLATED, compresslevel=1) as patched:
                for member in original.infolist():
                    entry = copy(member)
                    entry.compress_type = ZIP_DEFLATED
                    if member.filename == target:
                        patched.writestr(entry, replacement)
                    else:
                        with original.open(member) as inp, patched.open(entry, 'w') as out:
                            copyfileobj(inp, out)
            # Reserve the name exclusively; never overwrite an existing IPA.
            with output.open('xb'):
                pass
            try:
                temp.replace(output)
            except OSError:
                output.unlink(missing_ok=True)
                raise


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('original_ipa')
    cli.add_argument('verified_dylib')
    cli.add_argument('new_ipa')
    args = cli.parse_args()
    try:
        make_copy(args.original_ipa, args.verified_dylib, args.new_ipa)
    except (OSError, ValueError, BadZipFile, plistlib.InvalidFileException) as exc:
        cli.exit(1, f'Error: {exc}\n')
    print(f'Created test copy for Sideloadly: {args.new_ipa}')
