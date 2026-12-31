#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
python3 scripts/apple-versions.py
python3 ios/Tests/ProjectChecks.py
mac=(macos/Sources/{ServerLocation,DesktopSession,BatchCaptureAPI}.swift)
common=("${mac[@]}" ios/Shared/*.swift)
opts=(-swift-version 5 -target "$(uname -m)-apple-macos14.0" -module-cache-path "${CLANG_MODULE_CACHE_PATH:-$tmp/cache}")
# Some standalone CLT installs lack the SwiftUI macro plug-in of their newest SDK.
old_sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ $(xcode-select -p) == /Library/Developer/CommandLineTools && -d "$old_sdk" ]]; then
    opts+=(-sdk "$old_sdk")
fi
swiftc -frontend -parse -target arm64-apple-ios17.0 -suppress-warnings "${common[@]}" macos/Sources/ClientUpdates.swift ios/App/*.swift
swiftc -frontend -parse -target arm64-apple-ios17.0 -suppress-warnings -D CONVAULT_SHARE "${common[@]}" ios/Share/*.swift
swiftc "${opts[@]}" -typecheck "${common[@]}" macos/Sources/ClientUpdates.swift ios/App/*.swift
swiftc "${opts[@]}" -typecheck -application-extension -D CONVAULT_SHARE "${common[@]}"
echo "PASS  iOS syntax, macOS SwiftUI and shared extension type checks"
swiftc "${opts[@]}" -D CONVAULT_SHARE -D CAPTURE_TEST "${mac[@]}" \
    ios/Shared/{CaptureAccess,Incoming,CaptureModel,TransferStore,TransferDelivery,Relay,RelayPairing}.swift ios/Tests/CaptureChecks.swift -o "$tmp/capture"
"$tmp/capture"
swiftc "${opts[@]}" ios/App/Notices.swift ios/Tests/NoticeChecks.swift -o "$tmp/notices"
"$tmp/notices"
swiftc "${opts[@]}" ios/App/RecentConversations.swift ios/Tests/RecentChecks.swift -o "$tmp/recents"
"$tmp/recents"
swiftc "${opts[@]}" macos/Sources/BatchCaptureAPI.swift macos/Tests/BatchCaptureChecks.swift -o "$tmp/batch"
"$tmp/batch"
if xcrun --sdk iphonesimulator --show-sdk-path >/dev/null 2>&1; then
    build=(xcodebuild -project ios/Convault.xcodeproj -scheme Convault -derivedDataPath "$tmp/derived")
    "${build[@]}" -configuration Debug -destination 'generic/platform=iOS Simulator' build
    simulator="$tmp/derived/Build/Products/Debug-iphonesimulator/Convault.app"
    extension="$simulator/PlugIns/ConvaultShare.appex"
    codesign --verify --strict "$simulator"
    codesign --verify --strict "$extension"
    for suffix in js css; do
        cmp "ios/App/PhoneNavigation.$suffix" "$simulator/PhoneNavigation.$suffix"
    done
    group=$(plutil -extract CaptureAccessGroup raw "$simulator/Info.plist")
    test -n "$group"
    test "$group" = "$(plutil -extract CaptureAccessGroup raw "$extension/Info.plist")"
    transfers=$(plutil -extract TransferGroup raw "$simulator/Info.plist")
    test "$transfers" = "$(plutil -extract TransferGroup raw "$extension/Info.plist")"
    test "$transfers.process" = "$(plutil -extract BGTaskSchedulerPermittedIdentifiers.0 raw "$simulator/Info.plist")"
    test "$transfers.process" = "$(plutil -extract BGTaskSchedulerPermittedIdentifiers.0 raw "$extension/Info.plist")"
    test "$transfers.notices" = "$(plutil -extract BGTaskSchedulerPermittedIdentifiers.1 raw "$simulator/Info.plist")"
    echo "PASS  simulator app and extension signatures, matching keychain, transfer group and processing identifiers"
    "${build[@]}" -configuration Release -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
    device="$tmp/derived/Build/Products/Release-iphoneos/Convault.app"
    lipo "$device/Convault" -verify_arch arm64
    lipo "$device/PlugIns/ConvaultShare.appex/ConvaultShare" -verify_arch arm64
    echo "PASS  unsigned arm64 device app and embedded share extension build"
else
    echo "SKIP  iOS SDK unavailable. Simulator build requires Xcode."
    if [[ "${REQUIRE_IOS_BUILD:-0}" == 1 ]]; then exit 1; fi
fi
