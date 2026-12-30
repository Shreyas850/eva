#!/usr/bin/env bash
# Eva installer for macOS & Linux.
#   curl -fsSL https://raw.githubusercontent.com/Shreyas850/eva/main/get.sh | bash
set -euo pipefail

REPO="Shreyas850/eva"
API="https://api.github.com/repos/${REPO}/releases/latest"

echo "Installing Eva…"

OS="$(uname -s)"
ARCH="$(uname -m)"

# Resolve latest release asset URLs.
JSON="$(curl -fsSL "$API")"
asset_url() {
  # $1 = substring to match in asset name
  echo "$JSON" | grep -o "\"browser_download_url\": *\"[^\"]*$1[^\"]*\"" | head -1 | cut -d'"' -f4
}

case "$OS" in
  Darwin)
    case "$ARCH" in
      arm64) PATTERN="macos-arm64.dmg" ;;
      x86_64) PATTERN="macos-x64.dmg" ;;
      *) echo "Unsupported Mac architecture: $ARCH"; exit 1 ;;
    esac
    URL="$(asset_url "$PATTERN")"
    [ -n "$URL" ] || URL="$(asset_url ".dmg")"
    [ -n "$URL" ] || { echo "Could not find a macOS download in the latest release."; exit 1; }
    TMP="$(mktemp -d)"
    echo "Downloading $URL"
    curl -fsSL "$URL" -o "$TMP/Eva.dmg"
    hdiutil attach "$TMP/Eva.dmg" -nobrowse -quiet
    APP="$(ls -d /Volumes/*/Eva.app 2>/dev/null | head -1)"
    [ -n "$APP" ] || { echo "Eva.app not found in the disk image."; exit 1; }
    cp -R "$APP" /Applications/
    hdiutil detach "$(dirname "$APP")" -quiet || true
    rm -rf "$TMP"
    echo "✅ Eva installed to /Applications. Open it and say: hold Ctrl+Shift+Space and talk."
    ;;
  Linux)
    URL="$(asset_url ".AppImage")"
    [ -n "$URL" ] || { echo "Could not find a Linux AppImage in the latest release."; exit 1; }
    mkdir -p "$HOME/.local/bin"
    echo "Downloading $URL"
    curl -fsSL "$URL" -o "$HOME/.local/bin/eva"
    chmod +x "$HOME/.local/bin/eva"
    echo "✅ Eva installed to ~/.local/bin/eva"
    echo "   Make sure ~/.local/bin is on your PATH, then run: eva"
    echo "   Tip: install xdotool for mouse/keyboard control (e.g. sudo apt install xdotool)."
    ;;
  *)
    echo "Unsupported OS: $OS. On Windows, use get.ps1 instead."
    exit 1
    ;;
esac
