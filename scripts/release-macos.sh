#!/usr/bin/env bash
# Build a signed, notarized macOS release (.app + .dmg).
#
# Tauri signs and notarizes during `tauri build` when these are set; this
# script only refuses to produce an unsigned "release" by accident, and checks
# the result afterwards.
#
#   APPLE_SIGNING_IDENTITY  "Developer ID Application: Name (TEAMID)"
#   APPLE_ID                Apple ID e-mail used for notarization
#   APPLE_PASSWORD          an app-specific password for that Apple ID
#   APPLE_TEAM_ID           the 10-character team id
#
# Keep them out of the repo and out of shell history (e.g. export them from a
# qsafe-decrypted env file for the duration of the build).
set -euo pipefail
cd "$(dirname "$0")/.."

missing=()
for v in APPLE_SIGNING_IDENTITY APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID; do
  [ -n "${!v:-}" ] || missing+=("$v")
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "refusing to build an unsigned release — not set: ${missing[*]}" >&2
  exit 1
fi
if ! security find-identity -v -p codesigning | grep -qF "$APPLE_SIGNING_IDENTITY"; then
  echo "signing identity not in the keychain: $APPLE_SIGNING_IDENTITY" >&2
  exit 1
fi

npm ci
npm run tauri build

target="${CARGO_TARGET_DIR:-src-tauri/target}"
app="$(find "$target/release/bundle/macos" -maxdepth 1 -name '*.app' | head -1)"
dmg="$(find "$target/release/bundle/dmg" -maxdepth 1 -name '*.dmg' | head -1)"
[ -n "$app" ] || { echo "no .app produced" >&2; exit 1; }

echo "— verifying —"
codesign --verify --deep --strict --verbose=2 "$app"
spctl --assess --type execute --verbose=2 "$app"
xcrun stapler validate "$app"
if [ -n "$dmg" ]; then
  xcrun stapler validate "$dmg" || echo "note: the .dmg is not stapled (the .app inside is)"
  shasum -a 256 "$dmg"
fi
echo "signed + notarized: $app"
