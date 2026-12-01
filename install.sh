#!/usr/bin/env sh
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 22.13 recommended) is required but not found on PATH." >&2
  exit 1
fi
exec node "$SCRIPT_DIR/scripts/install.mjs" "$@"
