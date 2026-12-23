// scripts/patch-markdown-speed.js: the installed markdown libraries carry both speed patches, and the
// patched table edit list merges exactly as the original did.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { patchSource, TARGETS, MARK } = require('../scripts/patch-markdown-speed.js') as {
  patchSource: (text: string, target: unknown) => { text: string; status: string };
  TARGETS: { file: string }[];
  MARK: string;
};
const modules = path.join(__dirname, '..', 'node_modules');

describe('markdown library speed patches', () => {
  for (const target of TARGETS) {
    it(`${target.file} is installed patched, and patching again changes nothing`, () => {
      const text = fs.readFileSync(path.join(modules, target.file), 'utf8');
      expect(text, 'run `node scripts/patch-markdown-speed.js`').toContain(MARK);
      expect(patchSource(text, target)).toEqual({ text, status: 'already-patched' });
    });
  }

  it('leaves an unknown shape alone', () => {
    expect(patchSource('export const x = 1', TARGETS[0])).toEqual({ text: 'export const x = 1', status: 'not-found' });
  });

  it('merges edits at the same position in arrival order, also after being emptied', async () => {
    const url = pathToFileURL(path.join(modules, 'micromark-extension-gfm-table/lib/edit-map.js')).href;
    const { EditMap } = await import(url);
    const map = new EditMap();
    for (let round = 0; round < 2; round++) {
      map.add(5, 1, ['a']);
      map.add(2, 0, ['b']);
      map.add(5, 2, ['c']);
      map.add(9, 0, []); // nothing to do: not recorded
      expect(map.map).toEqual([[5, 3, ['a', 'c']], [2, 0, ['b']]]);
      map.consume([0, 1, 2, 3, 4, 5, 6, 7, 8]);
      expect(map.map).toEqual([]);
    }
  });
});
