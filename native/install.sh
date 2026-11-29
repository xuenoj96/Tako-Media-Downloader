#!/usr/bin/env bash
# Dispatcher when running directly from a git clone (release zips ship the OS-specific script directly).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$(uname -s)" in
  Darwin) exec "$HERE/install-macos.sh" "$@" ;;
  Linux)  exec "$HERE/install-linux.sh" "$@" ;;
  *)
    echo "Unsupported OS: $(uname -s) (on Windows, run native\\install.ps1 in PowerShell)" >&2
    exit 1
    ;;
esac
