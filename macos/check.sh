#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
python3 scripts/apple-versions.py
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
minimum=$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' macos/Info.plist)
compiler=(xcrun --sdk macosx swiftc -target "$(uname -m)-apple-macos$minimum" -module-cache-path "${CLANG_MODULE_CACHE_PATH:-$tmp/cache}")
"${compiler[@]}" -typecheck macos/Sources/*.swift \
    ios/Shared/{CaptureAccess,Incoming,CaptureModel,TransferStore,TransferDelivery,Relay,RelayPairing}.swift
echo 'PASS  macOS app typecheck'
run_test() {
    local name=$1
    shift
    "${compiler[@]}" "$@" "macos/Tests/$name.swift" -o "$tmp/$name"
    "$tmp/$name"
}
run_test UpdateChecks macos/Sources/{ServerLocation,DesktopSession,ClientUpdates}.swift
python3 macos/Tests/UpdateHTTP.py "$tmp/UpdateChecks"
run_test FileTransfers macos/Sources/BrowserFiles.swift
run_test LocalOfficeChecks macos/Sources/{ServerLocation,DesktopSession,LocalOfficeFiles}.swift
run_test TaskMenuChecks macos/Sources/{ServerLocation,DesktopSession,TaskMenu}.swift
run_test SearchHitChecks macos/Sources/{ServerLocation,SearchHit}.swift
# BatchCaptureChecks runs with the shared iOS code in ios/check.sh.
