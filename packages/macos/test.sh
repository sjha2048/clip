#!/usr/bin/env bash
# Builds Tests/*.swift together with the app's sources (all but its main.swift) and runs them.
# An argument runs only the tests whose name contains it.
set -euo pipefail

cd "$(dirname "$0")"
mkdir -p .build/tests

sources=()
for file in Sources/ClipApp/*.swift; do
  [ "$file" = Sources/ClipApp/main.swift ] || sources+=("$file")
done

/usr/bin/swiftc -Onone -swift-version 6 -target arm64-apple-macosx26.0 \
  -framework AppKit -framework Carbon -framework UserNotifications \
  -framework AVFoundation -framework Speech \
  -module-name ClipTests -o .build/tests/ClipTests \
  "${sources[@]}" Tests/*.swift

exec .build/tests/ClipTests "$@"
