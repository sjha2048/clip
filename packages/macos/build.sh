#!/usr/bin/env bash
# Builds packages/macos/.build/Clip.app (Apple Silicon) for development. scripts/package-mac.ts adds
# the bundled daemon and produces the installable disk image.
set -euo pipefail

cd "$(dirname "$0")"
app=.build/Clip.app

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp Resources/Info.plist "$app/Contents/Info.plist"
if [ -f Resources/AppIcon.icns ]; then
  cp Resources/AppIcon.icns "$app/Contents/Resources/AppIcon.icns"
fi
if [ -d Resources/xterm ]; then
  cp -R Resources/xterm "$app/Contents/Resources/xterm"
fi

/usr/bin/swiftc -O -swift-version 6 -target arm64-apple-macosx14.0 \
  -framework AppKit -framework Carbon -framework UserNotifications -framework WebKit \
  -o "$app/Contents/MacOS/Clip" \
  Sources/ClipApp/*.swift

# Ad-hoc signature: notifications and Automation permission need a signed bundle.
codesign --force --sign - "$app"

echo "Built $PWD/$app"
