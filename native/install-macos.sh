#!/usr/bin/env bash
# Registers the Tako yt-dlp native messaging helper on macOS
# (Chrome, Chromium, Brave, Edge, Vivaldi, and Firefox).
#   Install:   ./native/install.sh
#   Uninstall: ./native/install.sh --uninstall
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This installer is for macOS. Use install.ps1 on Windows or the Linux release on Linux." >&2
  exit 1
fi

NAME="com.grabmoji.ytdlp"
EXT_ID="diejdekojeebkeaopjabnhjgopcfmfnk"
FIREFOX_ID="tako@grabmoji.com"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

CHROMIUM_DIRS=(
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  "$HOME/Library/Application Support/Vivaldi/NativeMessagingHosts"
)
FIREFOX_DIR="$HOME/Library/Application Support/Mozilla/NativeMessagingHosts"

if [[ "${1:-}" == "--uninstall" || "${1:-}" == "-u" ]]; then
  for d in "${CHROMIUM_DIRS[@]}"; do
    rm -f "$d/$NAME.json"
  done
  rm -f "$FIREFOX_DIR/$NAME.json"
  rm -f "$HERE/$NAME.json" "$HERE/$NAME.firefox.json" "$HERE/host.sh" "$HERE/config.json"
  rm -rf "$HERE/cookies"
  echo "Helper removed."
  exit 0
fi

# Ensure Homebrew paths on Apple Silicon & Intel Macs are searched even from GUI shells.
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

find_tool() {
  local cmd="$1"
  local found
  found="$(command -v "$cmd" 2>/dev/null || true)"
  if [[ -z "$found" ]]; then
    echo "Error: '$cmd' not found. Install required tools with: brew install deno yt-dlp ffmpeg" >&2
    exit 1
  fi
  if command -v realpath >/dev/null 2>&1; then
    local resolved
    resolved="$(realpath "$found" 2>/dev/null || echo "$found")"
    if [[ "$(basename "$resolved")" == "$cmd" ]]; then
      found="$resolved"
    fi
  fi
  printf '%s' "$found"
}

DENO="$(find_tool deno)"
YTDLP="$(find_tool yt-dlp)"
FFMPEG="$(find_tool ffmpeg)"
PKILL="$(command -v pkill 2>/dev/null || true)"
OPENER="/usr/bin/open"
OUT_DIR="$HOME/Downloads"
mkdir -p "$OUT_DIR"

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

cat > "$HERE/config.json" <<EOF
{
  "ytdlp": "$(json_escape "$YTDLP")",
  "ffmpeg": "$(json_escape "$FFMPEG")",
  "deno": "$(json_escape "$DENO")",
  "outDir": "$(json_escape "$OUT_DIR")",
  "pkill": "$(json_escape "$PKILL")",
  "opener": "$(json_escape "$OPENER")"
}
EOF

ALLOW_RUN="$YTDLP,$FFMPEG,$OPENER"
[[ -n "$PKILL" ]] && ALLOW_RUN="$ALLOW_RUN,$PKILL"

cat > "$HERE/host.sh" <<EOF
#!/usr/bin/env bash
exec "$DENO" run --quiet --no-config --no-prompt --allow-read="$HERE,$OUT_DIR" --allow-write="$HERE/cookies,$OUT_DIR" --allow-run="$ALLOW_RUN" "$HERE/host.ts"
EOF
chmod +x "$HERE/host.sh"

cat > "$HERE/$NAME.json" <<EOF
{
  "name": "$NAME",
  "description": "Tako yt-dlp helper",
  "path": "$(json_escape "$HERE/host.sh")",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
EOF

cat > "$HERE/$NAME.firefox.json" <<EOF
{
  "name": "$NAME",
  "description": "Tako yt-dlp helper",
  "path": "$(json_escape "$HERE/host.sh")",
  "type": "stdio",
  "allowed_extensions": [
    "$FIREFOX_ID"
  ]
}
EOF

for d in "${CHROMIUM_DIRS[@]}"; do
  mkdir -p "$d"
  cp "$HERE/$NAME.json" "$d/$NAME.json"
done

mkdir -p "$FIREFOX_DIR"
cp "$HERE/$NAME.firefox.json" "$FIREFOX_DIR/$NAME.json"

echo "Helper installed on macOS for Chrome, Brave, Edge, Chromium, Vivaldi, and Firefox."
echo "Downloads go to: $OUT_DIR"
echo "Reload Tako on chrome://extensions to start using it."
