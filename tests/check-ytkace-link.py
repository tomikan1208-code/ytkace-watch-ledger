#!/usr/bin/env python3
"""Compile/link reviewed YTKACE sources against Apple's SDK, without running upstream build scripts."""
from concurrent.futures import ThreadPoolExecutor
import argparse
import re
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import tarfile

REF = "585e6f4064ec6591ebc566b617f348db628cc9cc"  # YTKACE v1.1.9
SELF = Path(__file__).resolve().parents[1]


def run(*args, **kw):
    return subprocess.run(list(map(str, args)), check=True, text=True, **kw)


def main():
    flags = argparse.ArgumentParser()
    flags.add_argument("upstream", type=Path, help="clean YTKACE v1.1.9 checkout; copied before patching")
    flags.add_argument('--output', type=Path, help='copy the verified unsigned dylib here')
    args = flags.parse_args()
    root = args.upstream.resolve()
    rev = run("git", "-C", root, "rev-parse", "HEAD", capture_output=True).stdout.strip()
    if rev != REF or run("git", "-C", root, "status", "--porcelain", capture_output=True).stdout.strip():
        flags.error("expected a clean checkout at YTKACE v1.1.9 commit")
    sdk = run("xcrun", "--sdk", "iphoneos", "--show-sdk-path", capture_output=True).stdout.strip()
    with tempfile.TemporaryDirectory() as temp:
        tmp = Path(temp)
        source = tmp / "src"
        archive = tmp/"upstream.tar"
        run("git", "-C", root, "archive", "--format=tar", "-o", archive, "HEAD")
        source.mkdir()
        with tarfile.open(archive) as checkout:
            checkout.extractall(source, filter="data")
        run(sys.executable, SELF / "ios/install-patch.py", source, "--apply")
        makefile = (source / "Makefile").read_text()
        block = makefile.split("YTKACE_FILES = ", 1)[1].split("\n\n", 1)[0]
        paths = block.replace("\\", "").split()
        if len(paths) < 10 or "Tweak/PrivateWatchLedger/WatchLedger.mm" not in paths:
            raise ValueError("Missing expected YTKACE source list")
        if not all(re.fullmatch(r"(Tweak|Vendor/DuoKit)/[A-Za-z0-9_./-]+\.m{1,2}", x)
                   and ".." not in Path(x).parts and (source/x).is_file()
                   for x in paths):
            raise ValueError("Unexpected source path")
        opts = ["-target", "arm64-apple-ios15.0", "-isysroot", sdk, "-fobjc-arc", "-fmodules",
                f"-fmodules-cache-path={tmp/'modules'}", "-Werror=return-type",
                "-Wno-module-import-in-extern-c", "-DYTKACE_COMBINED_SABR=1",
                '-DYTKACE_VERSION_STRING="1.1.9"', "-I", source/"Vendor/FFmpeg/include",
                "-I", source/"Vendor/DuoKit"]
        def compile_(item):
            i, filename = item
            is_cpp = filename.endswith(".mm")
            out = tmp/f"{i:03d}.o"
            program = "clang++" if is_cpp else "clang"
            lang = "-std=c++17" if is_cpp else "-std=gnu17"
            ret = subprocess.run(list(map(str, ["xcrun", "--sdk", "iphoneos", program, lang, *opts,
                                 "-c", source/filename, "-o", out])), capture_output=True, text=True)
            if ret.returncode:
                raise RuntimeError(f"{filename}\n{ret.stdout}\n{ret.stderr}")
            return out
        with ThreadPoolExecutor(max_workers=3) as pool:
            objects = list(pool.map(compile_, enumerate(paths)))
        libs = [source/"Vendor/FFmpeg/lib"/f"lib{name}.a" for name in ("avformat","avcodec","avutil","swscale")]
        frameworks = "Foundation UIKit JavaScriptCore AVFoundation AVKit AudioToolbox Photos QuartzCore MediaPlayer Security SystemConfiguration UniformTypeIdentifiers VideoToolbox CoreMedia".split()
        output = tmp/"YTKACE.dylib"
        run("xcrun", "--sdk", "iphoneos", "clang++", "-target", "arm64-apple-ios15.0", "-isysroot", sdk,
            "-dynamiclib", "-Wl,-install_name,@rpath/YTKACE.dylib", "-o", output,
            *objects, *libs, "-lz", "-licucore", *(x for fw in frameworks for x in ("-framework",fw)))
        symbols = run("xcrun", "nm", "-gU", output, capture_output=True).stdout
        if not all(symbol in symbols for symbol in ("WLStart", "WLActivate", "WLConfigure", "WLShowHistory")):
            raise RuntimeError("Watch Ledger exports missing from YTKACE.dylib")
        if args.output:
            shutil.copyfile(output, args.output.resolve())
        print(f"Compiled and linked {len(paths)} sources into arm64 YTKACE.dylib including Watch Ledger; no app packaging or signing.")


if __name__ == "__main__":
    main()
