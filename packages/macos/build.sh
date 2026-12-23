#!/usr/bin/env bash
# Builds packages/macos/.build/Clip.app (Apple Silicon) for development. scripts/package-mac.ts adds
# the bundled daemon and produces the installable disk image.
# Pass --dev to build packages/macos/.build/dev/Clip.app, which runs from this checkout alongside
# the installed app using its own state directory.
set -euo pipefail

cd "$(dirname "$0")"
dev=false
if [ "${1:-}" = "--dev" ]; then
  dev=true
elif [ $# -gt 0 ]; then
  echo "Usage: $0 [--dev]" >&2
  exit 2
fi
if $dev; then
  app=".build/dev/Clip.app"
else
  app=".build/Clip.app"
fi

# Assemble the bundle beside the existing one and swap only after it signs successfully, so a
# failing compile never destroys the last working app.
staging_root="$(dirname "$app")/.Clip.staging.$$"
staging="$staging_root/Clip.app"
cleanup() { rm -rf "$staging_root"; }
trap cleanup EXIT
rm -rf "$staging_root"
mkdir -p "$staging/Contents/MacOS" "$staging/Contents/Resources"
cp Resources/Info.plist "$staging/Contents/Info.plist"
if $dev; then
  plutil -replace CFBundleIdentifier -string dev.clip.app.dev "$staging/Contents/Info.plist"
  plutil -insert ClipDev -bool true "$staging/Contents/Info.plist"
fi
if [ -f Resources/AppIcon.icns ]; then
  cp Resources/AppIcon.icns "$staging/Contents/Resources/AppIcon.icns"
fi
if ! $dev && [ -d Resources/xterm ]; then
  cp -R Resources/xterm "$staging/Contents/Resources/xterm"
fi

/usr/bin/swiftc -O -swift-version 6 -target arm64-apple-macosx14.0 \
  -framework AppKit -framework Carbon -framework UserNotifications -framework WebKit \
  -o "$staging/Contents/MacOS/Clip" \
  Sources/ClipApp/*.swift

# Ad-hoc signature: notifications and Automation permission need a signed bundle.
codesign --force --sign - "$staging"

rm -rf "$app"
mv "$staging" "$app"
rmdir "$staging_root" 2>/dev/null || true
trap - EXIT

echo "Built $PWD/$app"
