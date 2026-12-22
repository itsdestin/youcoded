#!/usr/bin/env node
// macOS: node-pty rewrites app.asar to app.asar.unpacked even when the path already is unpacked
// (system Node in pty-worker), giving "posix_spawn failed". A negative lookahead fixes it.

const fs = require('fs');
const path = require('path');

const TARGET = path.join(
  __dirname,
  '..',
  'node_modules',
  'node-pty',
  'lib',
  'unixTerminal.js'
);

if (!fs.existsSync(TARGET)) {
  // node-pty not installed yet or Windows-only build — skip silently
  process.exit(0);
}

const content = fs.readFileSync(TARGET, 'utf8');

const UNSAFE_PATTERN = "helperPath.replace('app.asar', 'app.asar.unpacked')";
const SAFE_REPLACEMENT =
  "helperPath.replace(/app\\.asar(?!\\.unpacked)/, 'app.asar.unpacked')";

if (content.includes(SAFE_REPLACEMENT)) {
  console.log('node-pty: spawn-helper patch already applied — skipping');
  process.exit(0);
}

if (!content.includes(UNSAFE_PATTERN)) {
  console.log('node-pty: spawn-helper replacement pattern not found — skipping (may be fixed upstream)');
  process.exit(0);
}

const patched = content.replace(UNSAFE_PATTERN, SAFE_REPLACEMENT);
fs.writeFileSync(TARGET, patched, 'utf8');
console.log('node-pty: patched spawn-helper path replacement with negative lookahead');
