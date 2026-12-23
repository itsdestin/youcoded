#!/usr/bin/env node
// Two speed patches to the markdown libraries (both run on every redraw of a streaming reply):
//  1. micromark-extension-gfm-table found each table edit by scanning every earlier one (quadratic).
//  2. unist-util-visit-parents wrote a debugging `name` onto a new function for every node it walked.
// Neither changes what is drawn. Writes a new file, never in place: worktrees hardlink node_modules.
// Run by postinstall AND by the vite/vitest configs, because a hardlinked worktree never reinstalls.

const fs = require('fs');
const path = require('path');

const MARK = 'youcoded-speed-patch';

const EDIT_MAP = /function addImplementation\(editMap, at, remove, add\) \{[\s\S]*?editMap\.map\.push\(\[at, remove, add\]\);?\r?\n\}/;
// The same merge-by-position, looked up in a Map. `consume` empties `map`, which restarts the Map.
const EDIT_MAP_FAST = `function addImplementation(editMap, at, remove, add) {
  // ${MARK}
  if (remove === 0 && add.length === 0) return
  if (editMap.map.length === 0) editMap.byAt = new Map()
  const found = editMap.byAt.get(at)
  if (found) {
    found[1] += remove
    found[2].push(...add)
    return
  }
  const change = [at, remove, add]
  editMap.byAt.set(at, change)
  editMap.map.push(change)
}`;

const VISIT_NAME = /Object\.defineProperty\(visit, 'name', \{[\s\S]*?\}\)/;

/** Relative to node_modules. The table library ships a second copy for `development` builds. */
const TARGETS = [
  { file: 'micromark-extension-gfm-table/lib/edit-map.js', from: EDIT_MAP, to: EDIT_MAP_FAST },
  { file: 'micromark-extension-gfm-table/dev/lib/edit-map.js', from: EDIT_MAP, to: EDIT_MAP_FAST },
  { file: 'unist-util-visit-parents/lib/index.js', from: VISIT_NAME, to: `/* ${MARK}: no debug name */` },
];

/** Pure, for tests. */
function patchSource(text, { from, to }) {
  if (text.includes(MARK)) return { text, status: 'already-patched' };
  if (!from.test(text)) return { text, status: 'not-found' };
  // A function, so `$` in the replacement is never read as a group reference.
  return { text: text.replace(from, () => to), status: 'patched' };
}

function applyMarkdownSpeedPatch(modules = path.join(__dirname, '..', 'node_modules')) {
  for (const target of TARGETS) {
    const file = path.join(modules, target.file);
    if (!fs.existsSync(file)) continue;
    const { text, status } = patchSource(fs.readFileSync(file, 'utf8'), target);
    // Not found = the library changed shape: tests/markdown-speed-patch.test.ts is what notices.
    if (status === 'not-found') console.warn(`${target.file}: shape changed, NOT patched`);
    if (status !== 'patched') continue;
    const tmp = `${file}.patch-tmp-${process.pid}`;
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
    console.log(`${target.file}: patched for speed`);
  }
}

module.exports = { patchSource, applyMarkdownSpeedPatch, TARGETS, MARK };

if (require.main === module) applyMarkdownSpeedPatch();
