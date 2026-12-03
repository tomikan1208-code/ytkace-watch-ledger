#!/usr/bin/env sh
# Compile the added module against Apple's SDK, without a YouTube binary or signing.
set -eu
cd "$(dirname "$0")/.."
if ! command -v xcrun >/dev/null 2>&1; then
  echo "Apple Xcode and iPhoneOS SDK are required." >&2
  exit 2
fi
sdk="$(xcrun --sdk iphoneos --show-sdk-path)"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
xcrun --sdk iphoneos clang++ -target arm64-apple-ios15.0 -isysroot "$sdk" \
  -std=c++11 -fobjc-arc -fmodules -fmodules-cache-path="$dir/modules" -Wall -Wextra -Werror \
  -c ios/WatchLedger.mm -o "$dir/WatchLedger.o"
file "$dir/WatchLedger.o"
echo "YTKACE add-on compiled for arm64 against Apple's iPhoneOS SDK (unsigned)."
