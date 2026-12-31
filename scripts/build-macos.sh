#!/usr/bin/env bash
# Build a universal macOS client using Apple's Command Line Tools.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
python3 "$root/scripts/apple-versions.py"
out="${CONVAULT_MAC_OUT:-$root/macos/dist}"
mkdir -p "$out"
stage=$(mktemp -d "$out/.build.XXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/image/Convault.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$stage/Convault.iconset"

cp "$root/macos/Info.plist" "$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist"
minimum=$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$app/Contents/Info.plist")
for arch in arm64 x86_64; do
  xcrun --sdk macosx swiftc -O -whole-module-optimization -target "$arch-apple-macos$minimum" \
    "$root"/macos/Sources/*.swift \
    "$root"/ios/Shared/{CaptureAccess,Incoming,CaptureModel,TransferStore,TransferDelivery,Relay,RelayPairing}.swift -o "$stage/Convault-$arch"
done
lipo -create "$stage/Convault-arm64" "$stage/Convault-x86_64" -output "$app/Contents/MacOS/Convault"
for arch in arm64 x86_64; do
  lipo "$app/Contents/MacOS/Convault" -verify_arch "$arch"
done
if [[ -n "${CONVAULT_MAC_ICON:-}" ]]; then
  # Reuse the identical packaged mark on build hosts without icon services.
  cp "$CONVAULT_MAC_ICON" "$app/Contents/Resources/Convault.icns"
else
  xcrun --sdk macosx swift "$root/macos/make-icon.swift" "$root/frontend/public/icon-512.png" "$stage/Convault.iconset"
  iconutil -c icns "$stage/Convault.iconset" -o "$app/Contents/Resources/Convault.icns"
fi

identity=${CONVAULT_MAC_SIGN_IDENTITY:--}
sign_args=(--sign "$identity" --options runtime --entitlements "$root/macos/Convault.entitlements")
if [[ "$identity" != "-" ]]; then sign_args+=(--timestamp); fi
codesign "${sign_args[@]}" "$app"
codesign --verify --strict --all-architectures "$app"
if [[ "${1:-}" == --app-only ]]; then
  # A local installation does not need disk image services.
  test ! -e "$out/Convault.app"
  mv "$app" "$out/Convault.app"
  printf '%s\n' "$out/Convault.app"
  exit 0
fi
ln -s /Applications "$stage/image/Applications"
hdiutil create -quiet -fs HFS+ -format UDZO -volname Convault -srcfolder "$stage/image" "$stage/Convault.dmg"
if [[ "$identity" != "-" ]]; then codesign --sign "$identity" --timestamp "$stage/Convault.dmg"; fi
hdiutil verify -quiet "$stage/Convault.dmg"

# Keep previous builds usable until the new application and disk image have passed verification.
if [[ -e "$out/Convault.app" ]]; then mv "$out/Convault.app" "$stage/previous.app"; fi
if ! mv "$app" "$out/Convault.app"; then
  if [[ -d "$stage/previous.app" ]]; then mv "$stage/previous.app" "$out/Convault.app"; fi
  exit 1
fi
mv -f "$stage/Convault.dmg" "$out/Convault.dmg"
printf '%s\n' "$out/Convault.app" "$out/Convault.dmg"
