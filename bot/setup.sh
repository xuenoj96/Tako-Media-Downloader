#!/usr/bin/env bash
# Sets up the Tako Telegram bot on macOS or Linux: creates a private Python venv and bot/config.json.
# Run once (after ./native/install.sh):  ./bot/setup.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -f "$HERE/../native/config.json" ]]; then
  echo "Install the native helper first: ./native/install.sh" >&2
  exit 1
fi

PYTHON_BIN=""
for candidate in python3.12 python3 python; do
  if command -v "$candidate" >/dev/null 2>&1; then
    PYTHON_BIN="$candidate"
    break
  fi
done

if [[ -z "$PYTHON_BIN" ]]; then
  echo "Python 3.11+ is missing. Install Python 3 with brew or your package manager." >&2
  exit 1
fi

if [[ ! -x "$HERE/.venv/bin/python" ]]; then
  "$PYTHON_BIN" -m venv "$HERE/.venv"
fi

"$HERE/.venv/bin/python" -m pip install --quiet --disable-pip-version-check -r "$HERE/requirements.txt"

if [[ ! -f "$HERE/config.json" ]]; then
  cp "$HERE/config.example.json" "$HERE/config.json"
  echo "Created bot/config.json - fill in api_id, api_hash and bot_token (see README.md)."
fi

echo "Done. Start the bot with ./bot/start-bot.sh"
