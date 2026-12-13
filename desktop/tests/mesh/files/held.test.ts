// "Restore deleted files": the list reads the holding place and a restore never overwrites.
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { listHeld, restoreHeld } from '../../../src/main/mesh/files/held';
import { removeToTrash } from '../../../src/main/mesh/files/trash';
import { tmp } from '../helpers';

const put = (root: string, rel: string, text: string): void => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const day = new Date('2026-12-11T00:00:00Z');

describe('held files', () => {
  it('lists what was removed with its original path, day and size', async () => {
    const root = tmp('held-'); put(root, 'notes/a.txt', 'hello'); await removeToTrash(root, 'notes/a.txt', { today: day });
    expect(await listHeld(root)).toEqual([{ id: '2026-12-11/notes/a.txt', path: 'notes/a.txt', removedMs: Date.parse('2026-12-11T00:00:00Z'), size: 5 }]);
  });
  it('a name removed twice in one day keeps its exact original path both times', async () => {
    const root = tmp('held-'); for (const c of ['one', 'two']) { put(root, 'a.txt', c); await removeToTrash(root, 'a.txt', { today: day }); }
    expect((await listHeld(root)).map((f) => f.path)).toEqual(['a.txt', 'a.txt']);
  });
  it('restores to the original path and empties the holding place', async () => {
    const root = tmp('held-'); put(root, 'notes/a.txt', 'hello'); await removeToTrash(root, 'notes/a.txt', { today: day });
    const r = await restoreHeld(root, ['2026-12-11/notes/a.txt'], { deviceName: 'Phone', now: day });
    expect(r).toEqual({ restored: [{ id: '2026-12-11/notes/a.txt', path: 'notes/a.txt', keptAs: 'notes/a.txt' }], failed: [] });
    expect(fs.readFileSync(path.join(root, 'notes/a.txt'), 'utf8')).toBe('hello');
    expect(await listHeld(root)).toEqual([]);
  });
  it('never overwrites: a file already there stays and the restored one is kept beside it', async () => {
    const root = tmp('held-'); put(root, 'a.txt', 'old'); await removeToTrash(root, 'a.txt', { today: day }); put(root, 'a.txt', 'new');
    const r = await restoreHeld(root, ['2026-12-11/a.txt'], { deviceName: 'Phone', now: day });
    expect(r.restored[0].keptAs).toBe('a (from Phone, 2026-12-11).txt');
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(root, 'a (from Phone, 2026-12-11).txt'), 'utf8')).toBe('old');
  });
  it('refuses ids that are not a plain path in a day folder, and leaves the file held', async () => {
    const root = tmp('held-'); put(root, 'a.txt', 'x'); await removeToTrash(root, 'a.txt', { today: day });
    const bad = ['../a.txt', '2026-12-11/../../x', '2026-12-11/', 'nope/a.txt', '2026-12-11//a.txt', '2026-12-11/missing.txt'];
    expect((await restoreHeld(root, bad, { deviceName: 'P' })).failed).toEqual(bad);
    expect((await listHeld(root)).length).toBe(1);
  });
  it('lists nothing when the holding place is a link', async () => {
    const root = tmp('held-'); const other = tmp('held-other-'); put(other, 'x/y.txt', 'z');
    fs.mkdirSync(path.join(root, '.youcoded')); fs.symlinkSync(other, path.join(root, '.youcoded', 'deleted'));
    expect(await listHeld(root)).toEqual([]);
  });
});
