#!/usr/bin/env sh
# One-shot test + typecheck sweep. Prints a GREEN/FAIL summary line.
set -e
cd "$(dirname "$0")"
find . -name '._*' -not -path './node_modules/*' -delete 2>/dev/null || true
echo "— tsc —";    npx tsc --noEmit
echo "— vitest —"; npx vitest run --reporter=dot
echo "— cargo —";  ( cd src-tauri && cargo test --quiet )
echo "ALL GREEN ✅"
