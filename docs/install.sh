#!/bin/bash
# Installs or updates Clip from the latest GitHub release:
#
#   curl -fsSL https://useclip.straystream.com/install.sh | bash
#
# Installs to /Applications, or ~/Applications when that is not writable. Set CLIP_INSTALL_DIR to
# choose another folder. Never uses sudo.
set -euo pipefail

releases="https://github.com/sjha2048/clip/releases"
temp=""
staging=""

fail() {
  echo "clip: $*" >&2
  exit 1
}

cleanup() {
  if [ -n "$temp" ]; then
    if [ -d "$temp/mount" ]; then hdiutil detach "$temp/mount" -force -quiet 2>/dev/null || true; fi
    rm -rf "$temp"
  fi
  if [ -n "$staging" ]; then
    # Interrupted between the two renames: put the previous version back.
    if [ -d "$staging/old.app" ] && [ ! -e "$app" ]; then mv "$staging/old.app" "$app"; fi
    rm -rf "$staging"
  fi
}

# The app and its background service, which keeps agent sessions alive after the app quits.
clip_pids() {
  pgrep -U "$(id -u)" -f "^$app/Contents/" || true
}

confirm_stop() {
  local answer=""
  [ -n "$(clip_pids)" ] || return 0
  echo "Clip is running. Updating quits it and ends any agent sessions that are still open."
  if ! { printf 'Continue? [y/N] ' >/dev/tty && read -r answer </dev/tty; } 2>/dev/null; then
    fail "run this in a terminal so you can confirm. Nothing was changed."
  fi
  case "$answer" in
    y | Y | yes) ;;
    *) fail "cancelled. Nothing was changed." ;;
  esac
}

stop_clip() {
  local pids tries=0
  pids=$(clip_pids)
  while [ -n "$pids" ]; do
    [ "$tries" -lt 75 ] || fail "Clip did not quit. Quit it from the menu bar and run this again."
    # shellcheck disable=SC2086
    if [ "$tries" -eq 0 ]; then kill $pids 2>/dev/null || true; fi
    tries=$((tries + 1))
    sleep 0.2
    pids=$(clip_pids)
  done
}

# Everything runs from main, called on the last line, so a partial download of this script does nothing.
main() {
  local dir latest version dmg
  [ "$(uname -s)" = Darwin ] || fail "Clip runs only on macOS."
  [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ] || fail "Clip needs an Apple Silicon Mac."
  [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 ] || fail "Clip needs macOS 14 or later."

  dir="${CLIP_INSTALL_DIR:-/Applications}"
  if [ -z "${CLIP_INSTALL_DIR:-}" ] && [ ! -w "$dir" ]; then dir="$HOME/Applications"; fi
  mkdir -p "$dir"
  dir=$(cd "$dir" && pwd -P)
  app="$dir/Clip.app"

  latest=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$releases/latest") || fail "could not reach GitHub."
  version="${latest##*/v}"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "could not find the latest version."
  dmg="Clip-$version-arm64.dmg"

  confirm_stop

  trap cleanup EXIT
  trap 'exit 130' INT TERM HUP
  temp=$(mktemp -d)

  echo "Downloading Clip $version"
  curl -fsSL -o "$temp/checksums.txt" "$releases/download/v$version/checksums.txt" &&
    curl -fL --progress-bar -o "$temp/$dmg" "$releases/download/v$version/$dmg" ||
    fail "could not download Clip $version. If it was just released, try again in a few minutes."
  (cd "$temp" && grep "  $dmg\$" checksums.txt | shasum -a 256 -c - >/dev/null 2>&1) ||
    fail "the download does not match its checksum. Nothing was changed."

  mkdir "$temp/mount"
  hdiutil attach "$temp/$dmg" -mountpoint "$temp/mount" -nobrowse -readonly -quiet || fail "could not open the disk image."
  # Beside the destination, so that replacing the old version is only a rename.
  staging=$(mktemp -d "$dir/.clip-install.XXXXXX")
  ditto "$temp/mount/Clip.app" "$staging/new.app"
  codesign --verify --deep --strict "$staging/new.app" 2>/dev/null || fail "the app is damaged. Nothing was changed."

  stop_clip
  if [ -e "$app" ]; then
    mv "$app" "$staging/old.app" || fail "could not replace $app. Move it to the Trash and run this again."
  fi
  mv "$staging/new.app" "$app"

  echo "Installed Clip $version in $dir"
  open "$app"
  echo "Clip is in the menu bar. Press Option-Space on any page to open it."
}

main
