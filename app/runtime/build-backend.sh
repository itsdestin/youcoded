#!/usr/bin/env bash
# build-backend.sh <outDir>: the desktop's headless backend as <outDir>/backend.tgz, in the layout it
# expects (dist/, hook-scripts, install-hooks.js, package.json, the few packages that cannot be bundled). node-pty's
# native part is built by build-runtime.sh and copied in by RuntimeInstaller.kt.
set -euo pipefail

OUT="${1:?output dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"
DESKTOP="$(cd "$HERE/../../desktop" && pwd)"
STAGE="$OUT/stage"
DEPS="$OUT/deps"

say() { echo "[build-backend] $*"; }

[ -d "$DESKTOP/node_modules" ] || { echo "[build-backend] desktop/node_modules is missing: run the bundleWebUi task (or npm ci in desktop/) first" >&2; exit 1; }
# Production dependencies, installed fresh (never through the desktop's own node_modules) and only
# re-installed when the lockfile changes.
if ! cmp -s "$DESKTOP/package-lock.json" "$DEPS/package-lock.json" 2>/dev/null || [ ! -d "$DEPS/node_modules" ]; then
  say "installing production dependencies"
  rm -rf "$DEPS"; mkdir -p "$DEPS"
  cp "$DESKTOP/package.json" "$DESKTOP/package-lock.json" "$DEPS/"
  (cd "$DEPS" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
fi
rm -rf "$STAGE"; mkdir -p "$STAGE/dist/main" "$STAGE/dist/renderer/data" "$STAGE/scripts" "$STAGE/node_modules"

say "bundling"
node "$HERE/bundle-backend.mjs" "$STAGE/dist" "$OUT/packages.json"
cp "$DESKTOP/src/main/pty-worker.js" "$STAGE/dist/main/"
cp "$DESKTOP/package.json" "$STAGE/"
cp "$DESKTOP/src/renderer/data/skill-registry.json" "$STAGE/dist/renderer/data/"
cp -r "$DESKTOP/hook-scripts" "$STAGE/"
cp "$DESKTOP/scripts/install-hooks.js" "$STAGE/scripts/"

# --- packages kept outside the bundle (bundle-backend.mjs EXTERNAL) ---
# Only what the phone loads: each file here is one more to write on a first launch.
keep() { # <package> <path>...
  local pkg="$1" p; shift
  for p in package.json "$@"; do
    mkdir -p "$STAGE/node_modules/$pkg/$(dirname "$p")"
    cp -r "$DEPS/node_modules/$pkg/$p" "$STAGE/node_modules/$pkg/$p"
  done
}
keep node-pty lib
keep koffi index.js build/koffi/musl_arm64
keep pdfjs-dist legacy/build/pdf.mjs legacy/build/pdf.worker.mjs cmaps standard_fonts wasm iccs
find "$STAGE/node_modules" \( -name '*.map' -o -name '*.d.ts' -o -name '*.test.js' \) -type f -delete

# Every notice of every production package ships in the archive's legal/, including packages now inside the bundle.
python3 -I "$HERE/preserve-npm-legal.py" "$DEPS/node_modules" "$STAGE/legal"
python3 -I "$HERE/preserve-npm-legal.py" --mark-retained "$STAGE/node_modules" "$STAGE/legal" --packages "$OUT/packages.json"

# --- pack ---
# legal/ comes last: RuntimeInstaller stops there, because the notices only need to be in the app package.
TAR="$OUT/backend.tar"
rm -f "$TAR"
tar cf "$TAR" --exclude=./legal -C "$STAGE" .
tar rf "$TAR" -C "$STAGE" ./legal
gzip -n -c "$TAR" > "$OUT/backend.tgz"
rm -f "$TAR"
say "done: $(du -h "$OUT/backend.tgz" | cut -f1) packed, $(cd "$STAGE" && find . -path ./legal -prune -o -type f -print | wc -l) files to unpack"
