#!/usr/bin/env bash
# Registers the Tako yt-dlp native messaging helper on Linux
# (Chrome, Chromium, Brave, Edge, Vivaldi, and Firefox).
#   Install:   ./native/install.sh
#   Uninstall: ./native/install.sh --uninstall
set -euo pipefail

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "This installer is for Linux. Use install.ps1 on Windows or the macOS release on macOS." >&2
  exit 1
fi

NAME="com.grabmoji.ytdlp"
EXT_ID="diejdekojeebkeaopjabnhjgopcfmfnk"
FIREFOX_ID="tako@grabmoji.com"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

CHROMIUM_DIRS=(
  "$HOME/.config/google-chrome/NativeMessagingHosts"
  "$HOME/.config/chromium/NativeMessagingHosts"
  "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/.config/microsoft-edge/NativeMessagingHosts"
  "$HOME/.config/vivaldi/NativeMessagingHosts"
)
FIREFOX_DIR="$HOME/.mozilla/native-messaging-hosts"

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

# Include ~/.deno/bin and ~/.local/bin automatically if Deno or yt-dlp were installed per-user.
export PATH="$HOME/.deno/bin:$HOME/.local/bin:/usr/local/bin:$PATH"

find_tool() {
  local cmd="$1"
  local found
  found="$(command -v "$cmd" 2>/dev/null || true)"
  if [[ -z "$found" ]]; then
    echo "Error: '$cmd' not found on PATH. Install deno, yt-dlp, and ffmpeg with your package manager." >&2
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
OPENER="$(command -v xdg-open 2>/dev/null || true)"

OUT_DIR=""
if command -v xdg-user-dir >/dev/null 2>&1; then
  OUT_DIR="$(xdg-user-dir DOWNLOAD 2>/dev/null || true)"
fi
if [[ -z "$OUT_DIR" || ! -d "$OUT_DIR" ]]; then
  OUT_DIR="$HOME/Downloads"
fi
mkdir -p "$OUT_DIR"

# YouTube look-ups are kept here (memory-backed, private, emptied at logout) so a download needn't repeat them.
# Without a runtime folder the helper simply doesn't keep any.
CACHE_DIR=""
if [[ -n "${XDG_RUNTIME_DIR:-}" && -d "$XDG_RUNTIME_DIR" && "$XDG_RUNTIME_DIR" != *,* ]]; then
  CACHE_DIR="$XDG_RUNTIME_DIR/tako-ytdlp"
fi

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
  "opener": "$(json_escape "$OPENER")",
  "cacheDir": "$(json_escape "$CACHE_DIR")"
}
EOF

ALLOW_RUN="$YTDLP,$FFMPEG"
[[ -n "$PKILL" ]] && ALLOW_RUN="$ALLOW_RUN,$PKILL"
[[ -n "$OPENER" ]] && ALLOW_RUN="$ALLOW_RUN,$OPENER"

cat > "$HERE/host.sh" <<EOF
#!/usr/bin/env bash
exec "$DENO" run --quiet --no-config --no-prompt --allow-read="$HERE,$OUT_DIR${CACHE_DIR:+,$CACHE_DIR}" --allow-write="$HERE/cookies,$OUT_DIR${CACHE_DIR:+,$CACHE_DIR}" --allow-run="$ALLOW_RUN" "$HERE/host.ts"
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

echo "Helper installed on Linux for Chrome, Chromium, Brave, Edge, Vivaldi, and Firefox."
echo "Downloads go to: $OUT_DIR"
echo "Reload Tako on chrome://extensions to start using it."
