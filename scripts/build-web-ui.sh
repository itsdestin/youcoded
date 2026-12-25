#!/usr/bin/env bash
set -euo pipefail

# Build the React UI from the desktop app and copy into mobile assets.
# Usage: ./scripts/build-web-ui.sh [/path/to/desktop]
# Defaults to the desktop/ directory in this repo.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DESKTOP_DIR="${1:-$REPO_ROOT/desktop}"
ASSETS_DIR="$REPO_ROOT/app/src/main/assets/web"

echo "Building React UI from $DESKTOP_DIR..."
cd "$DESKTOP_DIR"
npm ci
# WHY build:web and not build (2026-09-16, deck answer Q-3): the phone needs only
# dist/renderer. `npm run build` also ran electron-builder for four Linux installer
# formats — most of a 13-minute Android CI run spent on installers nobody downloads
# from it, and a build that broke whenever desktop packaging did.
# WHY YC_CSP_ANDROID (review 3, finding 8): the page's policy names the phone's own wall address only in the copy bundled into the Android app.
# YC_CSP_PHONE_APP: lets that copy show a paired computer's Office editor (app-csp.ts).
YC_CSP_PHONE_APP=1 YC_CSP_ANDROID=1 npm run build:web

if [ ! -d "$DESKTOP_DIR/dist/renderer" ]; then
  echo "ERROR: Build output not found at $DESKTOP_DIR/dist/renderer"
  echo "       The desktop build may have failed. Check npm run build output above."
  exit 1
fi

echo "Copying build output to $ASSETS_DIR..."
rm -rf "$ASSETS_DIR"
mkdir -p "$ASSETS_DIR"
cp -r "$DESKTOP_DIR/dist/renderer/"* "$ASSETS_DIR/"

echo "Done. React UI bundled at $ASSETS_DIR/"
ls -lah "$ASSETS_DIR/"
