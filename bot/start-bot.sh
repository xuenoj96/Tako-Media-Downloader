#!/usr/bin/env bash
# Starts the Tako Telegram bot on macOS or Linux. Press Ctrl+C to stop.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

if [[ ! -x ".venv/bin/python" ]]; then
  echo "Run setup first: ./bot/setup.sh" >&2
  exit 1
fi

export PYTHONUTF8=1
exec ".venv/bin/python" -u bot.py
