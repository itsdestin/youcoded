#!/usr/bin/env bash
# build-resources.sh — everything the Xcode project needs that is not Swift, then the project itself:
#   build/Resources/web        the shared page (desktop renderer, `npm run build:web`)
#   build/Resources/backend    the desktop backend as one bundle (runtime/build-backend.mjs), plus the built-in command
#                              line's worker and the licence texts of the packages it carries
#                              (YOUCODED_IOS_SHELL_SELFTEST=1 also bundles the simulator-only self-test)
#   build/Frameworks/…         Node for iOS (runtime/fetch-node.sh)
#   YouCoded.xcodeproj         generated from project.yml (needs xcodegen; skipped with a note when absent)
#
# Runs on macOS (CI: .github/workflows/ios-ci.yml) and — for everything except the Xcode project — on Linux,
# which is how the backend bundle is tested off a Mac (desktop/tests/ios-backend-boot.test.ts).
#
# Flags: --skip-web      reuse build/Resources/web (the page build is the slow step)
#        --skip-install  do not run `npm ci` in desktop/ (dependencies are already there)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
DESKTOP="$REPO/desktop"
BUILD="$HERE/build"
SKIP_WEB=0; SKIP_INSTALL=0
for arg in "$@"; do
  case "$arg" in
    --skip-web) SKIP_WEB=1 ;;
    --skip-install) SKIP_INSTALL=1 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done
say() { echo "[ios] $*"; }

mkdir -p "$BUILD/Resources" "$BUILD/Frameworks"

if [ "$SKIP_INSTALL" = 0 ]; then
  say "installing desktop dependencies"
  (cd "$DESKTOP" && npm ci --no-audit --no-fund)
fi

if [ "$SKIP_WEB" = 0 ] || [ ! -f "$BUILD/Resources/web/index.html" ]; then
  say "building the page"
  (cd "$DESKTOP" && npm run build:web)
  [ -f "$DESKTOP/dist/renderer/index.html" ] || { echo "[ios] the page build produced no dist/renderer/index.html" >&2; exit 1; }
  rm -rf "$BUILD/Resources/web"
  cp -R "$DESKTOP/dist/renderer" "$BUILD/Resources/web"
fi

# Python for the assistant (ios/runtime/python/): Pyodide's own files and the two small scripts that run it, served
# to the page from the same folder as the page itself. WHY copied here and not built into the page: only the iPhone
# needs them (a computer and Android run the real python), and they are 13 MB.
say "adding Python (Pyodide) to the page"
PYODIDE="$HERE/runtime/node_modules/pyodide"
[ -f "$PYODIDE/pyodide.asm.wasm" ] || (cd "$HERE/runtime" && npm ci --ignore-scripts --no-audit --no-fund)
rm -rf "$BUILD/Resources/web/pyodide"
mkdir -p "$BUILD/Resources/web/pyodide"
for f in pyodide.mjs pyodide.asm.mjs pyodide.asm.wasm python_stdlib.zip pyodide-lock.json; do cp "$PYODIDE/$f" "$BUILD/Resources/web/pyodide/$f"; done
cp "$HERE/runtime/python/python-worker.mjs" "$HERE/runtime/python/python-page.js" "$BUILD/Resources/web/pyodide/"
# Its licence (MPL-2.0) travels with it.
for f in "$PYODIDE"/LICENSE* "$PYODIDE"/licen[sc]e*; do [ -f "$f" ] && cp "$f" "$BUILD/Resources/web/pyodide/"; done 2>/dev/null || true

# "The box" the app runs Claude Code in (runtime/box/page; BoxHost.swift opens host.html from this folder): the
# "unkernel" engine from npm, and its small Alpine Linux image, which is not in the npm package and is downloaded by
# checksum like Node (runtime/pins.env).
# WHY only these files: the page needs the web build and the kernel; the rest of the package is its Node and graphics halves.
# NOTE the kernel is GPL-2.0 (Linux): its source offer is ios/source-bundle/ (docs/ios-runtime.md, "Source for the open-source parts").
rm -rf "$BUILD/Resources/web/box"
mkdir -p "$BUILD/Resources/web/box"
cp "$HERE/runtime/box/page/host.html" "$HERE/runtime/box/page/host-worker.mjs" "$HERE/runtime/box/page/box-fs.mjs" "$HERE/runtime/box/page/box-net.mjs" "$HERE/runtime/box/page/shared-probe.js" "$BUILD/Resources/web/box/"
UNKERNEL="$HERE/runtime/node_modules/unkernel"
[ -f "$UNKERNEL/dist/unkernel.wasm" ] || (cd "$HERE/runtime" && npm ci --ignore-scripts --no-audit --no-fund)
mkdir -p "$BUILD/Resources/web/box/uk/_chunks" "$BUILD/Resources/web/box/distro"
cp "$UNKERNEL/dist/web.mjs" "$UNKERNEL/dist/unkernel.wasm" "$UNKERNEL/LICENSE" "$UNKERNEL/LICENSE-MIT" "$UNKERNEL/THIRD-PARTY.md" "$BUILD/Resources/web/box/uk/"
for f in core.mjs client.mjs rolldown-runtime.mjs vk-host.mjs vk-shader.mjs; do cp "$UNKERNEL/dist/_chunks/$f" "$BUILD/Resources/web/box/uk/_chunks/"; done
# WHY these texts (legal review 2026-12-21, item 1): the GPL says each recipient must get a copy of the licence, and a link
# is not a copy. The kernel, BusyBox and Alpine packages (GPL-2.0), Pyodide and the CA list (MPL-2.0) and OpenSSL (Apache-2.0)
# are inside the app, so their texts and the "where is the source" notice travel with it. The source itself is attached to
# a GitHub release for every build by the `source` job of ios-testflight.yml (ios/source-bundle/). No LGPL part is shipped.
mkdir -p "$BUILD/Resources/web/box/licenses"
cp "$HERE"/runtime/box/licenses/* "$BUILD/Resources/web/box/licenses/"
# The engine's helper threads become real files: an iPhone page cannot start one from a "blob:" address.
node "$HERE/runtime/box/patch-unkernel.mjs" "$BUILD/Resources/web/box/uk"
# shellcheck disable=SC1091
. "$HERE/runtime/pins.env"
ALPINE_CACHE="$BUILD/cache/alpine-$UNKERNEL_ALPINE_SHA256.erofs"
if [ ! -f "$ALPINE_CACHE" ]; then
  mkdir -p "$BUILD/cache"
  curl -fsSL --retry 3 -o "$ALPINE_CACHE.part" "$UNKERNEL_ALPINE_URL"
  GOT="$( (sha256sum "$ALPINE_CACHE.part" 2>/dev/null || shasum -a 256 "$ALPINE_CACHE.part") | cut -d' ' -f1)"
  [ "$GOT" = "$UNKERNEL_ALPINE_SHA256" ] || { echo "[ios] the Alpine image's checksum is $GOT, expected $UNKERNEL_ALPINE_SHA256" >&2; rm -f "$ALPINE_CACHE.part"; exit 1; }
  mv "$ALPINE_CACHE.part" "$ALPINE_CACHE"
fi
cp "$ALPINE_CACHE" "$BUILD/Resources/web/box/distro/alpine"

say "bundling the backend"
# WHY --ignore-scripts: just-bash lists two optional native compressors (one is LGPL-licensed) with install scripts. The
# build never bundles them (build-backend.mjs leaves them out) and nothing here needs their scripts to run. `--omit=optional`
# is NOT used: esbuild itself ships its compiler as an "optional" per-platform package, so omitting them breaks the build.
for pkg in esbuild just-bash just-git pyodide; do
  [ -d "$HERE/runtime/node_modules/$pkg" ] || { (cd "$HERE/runtime" && npm ci --ignore-scripts --no-audit --no-fund); break; }
done
node "$HERE/runtime/build-backend.mjs" "$BUILD/Resources/backend"

say "fetching Node for iOS"
bash "$HERE/runtime/fetch-node.sh" "$BUILD/Frameworks"

VERSION="$(node -p "require('$DESKTOP/package.json').version")"
BUILD_NUMBER="${YOUCODED_IOS_BUILD_NUMBER:-1}"
if command -v xcodegen >/dev/null 2>&1; then
  say "generating YouCoded.xcodeproj ($VERSION build $BUILD_NUMBER)"
  # The version is stamped into a copy of the spec so project.yml itself never changes during a build.
  COPY=PUBLIC_COPY; [ "${YOUCODED_IOS_TOOLS:-0}" = 1 ] && COPY=DEV_TOOLS
  say "this is $([ $COPY = DEV_TOOLS ] && echo 'OUR copy, with the cable test tools' || echo 'the PUBLIC copy, without test tools')"
  sed -e "s/(inherited) PUBLIC_COPY/(inherited) $COPY/" \
      -e "s/MARKETING_VERSION: \"0.0.0\"/MARKETING_VERSION: \"$VERSION\"/" \
      -e "s/CURRENT_PROJECT_VERSION: \"1\"/CURRENT_PROJECT_VERSION: \"$BUILD_NUMBER\"/" \
      "$HERE/project.yml" > "$HERE/project.stamped.yml"
  (cd "$HERE" && xcodegen generate --spec project.stamped.yml --project .)
  rm -f "$HERE/project.stamped.yml"
else
  say "xcodegen not found: resources are ready, the Xcode project was not generated (macOS only: brew install xcodegen)"
fi
say "done"
