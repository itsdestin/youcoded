// "Rename all" for names Windows cannot save: what is renamed, what is left out, and that nothing is ever replaced.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { renameNames } from '../../../src/main/mesh/files/rename-names';
import { tmp } from '../helpers';

const project = (files: Record<string, string>): string => {
  const root = tmp('rename-');
  for (const [rel, text] of Object.entries(files)) {
    const at = path.join(root, rel); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, text);
    fs.utimesSync(at, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  }
  return root;
};
const read = (root: string, rel: string): string | null => (fs.existsSync(path.join(root, rel)) ? fs.readFileSync(path.join(root, rel), 'utf8') : null);

describe.skipIf(process.platform === 'win32')('renaming the files Windows cannot save', () => {
  it('renames them all, a bad folder name included', async () => {
    const root = project({ 'What? notes.md': 'a', 'Q3: plans/plan.md': 'b' });
    expect(await renameNames(root, [{ path: 'What? notes.md', to: 'What notes.md' }, { path: 'Q3: plans/plan.md', to: 'Q3- plans/plan.md' }])).toEqual({ renamed: 2, left: [] });
    expect(read(root, 'What notes.md')).toBe('a');
    expect(read(root, 'Q3- plans/plan.md')).toBe('b');
    expect(fs.existsSync(path.join(root, 'Q3: plans'))).toBe(false);
  });
  it('never replaces a file, and says which it left', async () => {
    const root = project({ 'a?.md': 'old', 'a.md': 'mine' });
    expect(await renameNames(root, [{ path: 'a?.md', to: 'a.md' }])).toEqual({ renamed: 0, left: ['a?.md'] });
    expect([read(root, 'a?.md'), read(root, 'a.md')]).toEqual(['old', 'mine']);
  });
  it('leaves out a file written a moment ago, one that is gone, and a new name outside the project', async () => {
    const root = project({ 'b?.md': 'b', 'c?.md': 'c' });
    fs.writeFileSync(path.join(root, 'b?.md'), 'still writing');
    const r = await renameNames(root, [{ path: 'b?.md', to: 'b.md' }, { path: 'gone?.md', to: 'gone.md' }, { path: 'c?.md', to: '../c.md' }]);
    expect(r).toEqual({ renamed: 0, left: ['b?.md', 'gone?.md', 'c?.md'] });
  });
  it.skipIf(process.platform !== 'linux')('leaves out a file a program has open', async () => {
    const root = project({ 'd?.md': 'd' });
    const fd = fs.openSync(path.join(fs.realpathSync(root), 'd?.md'), 'r');
    try { expect(await renameNames(root, [{ path: 'd?.md', to: 'd.md' }])).toEqual({ renamed: 0, left: ['d?.md'] }); } finally { fs.closeSync(fd); }
  });
});
