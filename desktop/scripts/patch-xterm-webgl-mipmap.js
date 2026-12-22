#!/usr/bin/env node
// Applies upstream xterm.js PR #5987 to @xterm/addon-webgl 0.19.0: some Linux GPU drivers fail
// generateMipmap and every glyph draws as a black block. Patches both the CJS and ESM builds.
// Writes a new file, never in place: worktrees hardlink node_modules.
// Remove, with its postinstall and test, at addon-webgl 0.20 (the test will tell you).

const fs = require('fs');
const path = require('path');

/** Relative to the addon package root. Order = package.json `main`, `module`. */
const ADDON_LIB_FILES = ['lib/addon-webgl.js', 'lib/addon-webgl.mjs'];

// The minified upload + mipmap pair; \1 pins the same GL identifier.
const UNPATCHED =
  /(\w+)\.texImage2D\(\1\.TEXTURE_2D,0,\1\.RGBA,\1\.RGBA,\1\.UNSIGNED_BYTE,(\w+)\.pages\[(\w+)\]\.canvas\),\1\.generateMipmap\(\1\.TEXTURE_2D\),/;

// The same upload with upstream's filter calls in front and no mipmap after.
const PATCHED_MARK = /\.texParameteri\(\w+\.TEXTURE_2D,\w+\.TEXTURE_MIN_FILTER,\w+\.LINEAR\)/;

/**
 * Pure, for tests.
 * @param {string} text
 * @returns {{ text: string, status: 'patched' | 'already-patched' | 'not-found' }}
 */
function patchXtermWebglSource(text) {
  if (PATCHED_MARK.test(text) && !text.includes('generateMipmap')) {
    return { text, status: 'already-patched' };
  }
  const m = UNPATCHED.exec(text);
  if (!m) return { text, status: 'not-found' };
  const gl = m[1];
  const upload = m[0].replace(`,${gl}.generateMipmap(${gl}.TEXTURE_2D),`, ',');
  const filters =
    `${gl}.texParameteri(${gl}.TEXTURE_2D,${gl}.TEXTURE_MIN_FILTER,${gl}.LINEAR),` +
    `${gl}.texParameteri(${gl}.TEXTURE_2D,${gl}.TEXTURE_MAG_FILTER,${gl}.LINEAR),`;
  return { text: text.replace(m[0], filters + upload), status: 'patched' };
}

function main() {
  const addonDir = path.join(__dirname, '..', 'node_modules', '@xterm', 'addon-webgl');
  if (!fs.existsSync(addonDir)) {
    // Not installed yet (or a main-only install) — nothing to patch.
    console.log('addon-webgl: not installed — skipping mipmap patch');
    return;
  }
  for (const rel of ADDON_LIB_FILES) {
    const target = path.join(addonDir, rel);
    if (!fs.existsSync(target)) {
      console.log(`addon-webgl: ${rel} missing — skipping`);
      continue;
    }
    const { text, status } = patchXtermWebglSource(fs.readFileSync(target, 'utf8'));
    if (status === 'already-patched') {
      console.log(`addon-webgl: ${rel} already has the atlas-mipmap patch — skipping`);
      continue;
    }
    if (status === 'not-found') {
      // Don't guess: tests/xterm-webgl-mipmap-patch.test.ts fails on the
      // installed file, which is the right place to notice a changed shape.
      console.log(`addon-webgl: ${rel} atlas-upload pattern not found — NOT patched (shape changed upstream?)`);
      continue;
    }
    const tmp = `${target}.patch-tmp`;
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, target);
    console.log(`addon-webgl: ${rel} — removed glyph-atlas generateMipmap, set LINEAR filters (xterm.js #5987)`);
  }
}

module.exports = { patchXtermWebglSource, ADDON_LIB_FILES };

if (require.main === module) main();
