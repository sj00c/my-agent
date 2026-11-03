#!/bin/bash
# Builds dist/helpers/MyBotComputerUse.app: an ad-hoc signed, LSUIElement JSON-lines helper.
# macOS TCC stores Accessibility/Screen Recording grants against this bundle's code signature.
# Ad-hoc signatures are identified by their cdhash, so the build is skipped when sources are
# unchanged; any real rebuild requires granting the permissions again in System Settings.
set -euo pipefail
[[ "$(uname -s)" == Darwin ]] || { echo "My-bot Computer Use is macOS-only." >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
app="$root/dist/helpers/MyBotComputerUse.app"
binary="$app/Contents/MacOS/MyBotComputerUse"
stamp="$app/Contents/Resources/source.sha256"
target="$(uname -m)-apple-macos14.0"
digest="$( (echo "$target"; swiftc --version 2>&1; cat "$here/Info.plist" "$here"/Sources/*.swift) | shasum -a 256 | cut -d' ' -f1)"
if [[ -x "$binary" && -f "$stamp" && "$(cat "$stamp")" == "$digest" ]] && codesign --verify --strict "$app" 2>/dev/null; then
  echo "My-bot Computer Use is up to date: $app"; exit 0
fi
staging="$(mktemp -d "${TMPDIR:-/tmp}/my-bot-computer-use.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
bundle="$staging/MyBotComputerUse.app"
mkdir -p "$bundle/Contents/MacOS" "$bundle/Contents/Resources"
swiftc -O -swift-version 5 -target "$target" -module-name MyBotComputerUse \
  -framework AppKit -framework ApplicationServices -framework ScreenCaptureKit -framework CoreGraphics \
  "$here"/Sources/*.swift -o "$bundle/Contents/MacOS/MyBotComputerUse"
cp "$here/Info.plist" "$bundle/Contents/Info.plist"
printf 'APPL????' > "$bundle/Contents/PkgInfo"
echo "$digest" > "$bundle/Contents/Resources/source.sha256"
codesign --force --sign - --identifier local.my-bot.computer-use --timestamp=none "$bundle"
codesign --verify --strict "$bundle"
mkdir -p "$(dirname "$app")"
rm -rf "$app"
mv "$bundle" "$app"
echo "Built My-bot Computer Use: $app"
