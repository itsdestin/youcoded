#!/usr/bin/env bash
# Run the read-only Mesh audit tools: `bash scripts/mesh-audit.sh mesh-audit --mesh-dir <abs> [...]` or `... mesh-audit-diff a.json b.json [--json]`.
# WHY a wrapper: the repo has no ts runner, so the tool is compiled with the repo's own tsc into a throwaway folder first (same approach as
# src/main/mesh/store/tools/run-tool.sh). --noCheck because the sync rules it reuses import a wide slice of the app (types only); the real type check is `npm run typecheck`. Nothing here writes outside that folder and the tool's own temp snapshot (both removed on exit).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
desktop="$(cd "$here/.." && pwd)"
out="$(mktemp -d "${TMPDIR:-/tmp}/mesh-audit-build-XXXXXX")"
trap 'rm -rf "$out"' EXIT
"$desktop/node_modules/.bin/tsc" --outDir "$out" --rootDir "$desktop" \
  --ignoreConfig --module commonjs --target es2022 --moduleResolution bundler --esModuleInterop --skipLibCheck --strict --noCheck --jsx react-jsx \
  --types node --typeRoots "$desktop/node_modules/@types" \
  "$desktop/tests/mesh-audit/tool/cli.ts"
# node resolves the compiled tool's requires from the build folder; the repo's modules are plain node ones
NODE_PATH="$desktop/node_modules" node -e 'require(process.argv[1]).runAuditCli(process.argv.slice(2), { out: (s) => console.log(s) }).then((c) => process.exit(c), (e) => { console.error(String(e && e.message || e)); process.exit(2); })' "$out/tests/mesh-audit/tool/cli.js" "$@"
