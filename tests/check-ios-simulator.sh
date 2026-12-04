#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"
sim=""
cleanup() {
    if [ -n "$sim" ]; then xcrun simctl shutdown "$sim" >/dev/null 2>&1 || true; fi
    rm -rf "$tmp"
}
trap cleanup EXIT
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"
arch="$(uname -m)"
bundle="$tmp/LedgerSmoke.app"
mkdir -p "$bundle"
cat > "$bundle/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>LedgerSmoke</string>
<key>CFBundleIdentifier</key><string>net.watchledger.simulatorsmoke</string>
<key>CFBundleName</key><string>LedgerSmoke</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>MinimumOSVersion</key><string>15.0</string>
<key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array>
<key>UIDeviceFamily</key><array><integer>1</integer></array>
<key>UILaunchScreen</key><dict/>
</dict></plist>
PLIST
xcrun --sdk iphonesimulator clang++ -target "$arch-apple-ios15.0-simulator" -isysroot "$sdk" \
  -std=c++11 -fobjc-arc -fmodules -fmodules-cache-path="$tmp/modules" \
  tests/ios-simulator-smoke.mm -framework Foundation -framework UIKit -framework Security -framework QuartzCore -framework CoreGraphics -o "$bundle/LedgerSmoke"
sim="$(xcrun simctl list devices available -j | python3 -c '
import json,sys
items=json.load(sys.stdin)["devices"]
phones=[d["udid"] for k in sorted(items,reverse=True) if ".iOS-" in k for d in items[k] if d.get("isAvailable") and d["name"].startswith("iPhone")]
if not phones: sys.exit("No available iPhone Simulator")
print(phones[0])')"
xcrun simctl boot "$sim"
xcrun simctl bootstatus "$sim" -b
xcrun simctl install "$sim" "$bundle"
id=net.watchledger.simulatorsmoke
data="$(xcrun simctl get_app_container "$sim" "$id" data)"
out="${LEDGER_UI_ARTIFACT_DIR:-}"
if [ -n "$out" ]; then
  mkdir -p "$out"
  xcrun simctl status_bar "$sim" override --time "9:41" --dataNetwork wifi --wifiMode active --wifiBars 3 --batteryState discharging --batteryLevel 100 || true
fi
for phase in write read detail; do
  xcrun simctl launch "$sim" "$id" -AppleLanguages "(ja)" -AppleLocale ja_JP "$phase"
  result="$data/Documents/$phase.txt"
  n=0
  while [ ! -s "$result" ] && [ "$n" -lt 25 ]; do sleep 1; n=$((n+1)); done
  test -s "$result"
  message="$(cat "$result")"
  printf '%s: %s\n' "$phase" "$message"
  test "$message" = ok
  if [ -n "$out" ] && [ "$phase" != write ]; then
    sleep 1
    xcrun simctl io "$sim" screenshot "$out/WatchLedger-$phase.png"
  fi
  xcrun simctl terminate "$sim" "$id"
done
echo "iPhone Simulator: pending and confirmed local copies survive relaunch; a failed write preserves pending data."
