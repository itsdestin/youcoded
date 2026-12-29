// WHY: a name that is ordinary on Linux or a Mac but that Windows cannot write ("what?.txt", "CON", "notes.") made the whole update be refused on a Windows
// device, and the project stopped syncing there. Now that one file is left out on that device, everything else arrives, and leaving it out is never a deletion.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { FilesWorld } from './world';

vi.setConfig({ testTimeout: 180_000 });
const ODD = ['what?.txt', 'CON', 'aux.c', 'notes.', 'trailing /in.txt', 'q: next.md', 'tab\there'];

describe('file names Windows cannot write', () => {
  // skipped on Windows: the device that has the files must make names Windows itself refuses
  it.skipIf(process.platform === 'win32')('are left out on that device only, listed there, and never come back as deletions', async () => {
    const w = new FilesWorld(['A', 'B']);
    await w.device('A');
    await w.device('B', { windowsNames: true, foldsNames: true });
    w.write('A', 'plain.txt', 'hello');
    w.write('A', 'notes', 'keep me');
    for (const p of ODD) w.write('A', p, `odd ${p}`);
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    expect(w.files('B').sort()).toEqual(['notes', 'plain.txt']);
    expect((await (w as any).devs.get('B').project.notWrittenHere()).sort()).toEqual([...ODD].sort());

    // B sends its own version: the files it never had stay where they are
    w.write('B', 'from-b.txt', 'b');
    w.write('B', 'plain.txt', 'edited on b');
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    for (const p of ODD) expect(w.read('A', p)).toBe(`odd ${p}`);
    expect(w.read('A', 'plain.txt')).toBe('edited on b');

    // changed and deleted on A: B's own files are not touched, and the list follows
    w.write('A', 'CON', 'changed');
    w.rm('A', 'notes.');
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    expect(w.read('B', 'notes')).toBe('keep me');
    expect((await (w as any).devs.get('B').project.notWrittenHere()).sort()).toEqual(ODD.filter((p) => p !== 'notes.').sort());
    expect(w.read('A', 'CON')).toBe('changed');
    expect(w.events('B').filter((e) => e.type === 'refused' || e.type === 'blocked' || e.type === 'folder-mismatch')).toEqual([]);
  });

  // The real try on a clean Windows 11: 13 files, 4 arrived, both computers said "Synced". The Windows device's own list of what it lacks is what both say it from
  it.skipIf(process.platform === 'win32')('are said on both devices as soon as the Windows one has the project, from its own list, with no further change', async () => {
    const w = new FilesWorld(['A', 'B']);
    await w.device('A');
    for (const p of ['plain.txt', 'What? notes.md', 'b: c.md']) w.write('A', p, p);
    w.write('A', 'What notes.md', 'taken');
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    // Windows gets the project only now, and nothing is changed afterwards
    await w.device('B', { windowsNames: true, foldsNames: true });
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    const B = () => w.devs.get('B')!.project; const A = () => w.devs.get('A')!.project;
    const said = (p: ReturnType<typeof A>) => p.attentionNow().filter((a) => a.reason === 'windows-name').map((a) => ({ path: a.path, to: a.to, device: a.device })).sort((x, y) => x.path!.localeCompare(y.path!));
    const a8 = w.hexOf('A').slice(0, 8);
    expect(said(B())).toEqual([{ path: 'b: c.md', to: undefined, device: a8 }, { path: 'What? notes.md', to: undefined, device: a8 }]);
    expect(said(A())).toEqual([{ path: 'b: c.md', to: 'b- c.md', device: undefined }, { path: 'What? notes.md', to: 'What notes 2.md', device: undefined }]);
    expect(A().behind).toEqual([w.hexOf('B')]);
    // it is kept: the one with the files says it again after a restart, though the Windows one is off
    w.offline.add('B');
    await w.device('A'); expect(await w.quiesce({ cap: 40 })).not.toBeNull();
    expect(said(A()).map((x) => x.path)).toEqual(['b: c.md', 'What? notes.md']);
    expect(A().behind).toEqual([w.hexOf('B')]);
    // one that stopped syncing the project lacks nothing of it
    await w.device('A', { peerHas: async () => false }); expect(await w.quiesce({ cap: 40 })).not.toBeNull();
    expect(said(A())).toEqual([]); expect(A().behind).toEqual([]);
    await w.device('A'); expect(await w.quiesce({ cap: 40 })).not.toBeNull();
    expect(said(A())).toHaveLength(2);
    w.offline.delete('B');
    // renamed there: the list empties on both
    fs.renameSync(path.join(w.devs.get('A')!.root, 'b: c.md'), path.join(w.devs.get('A')!.root, 'b- c.md'));
    fs.renameSync(path.join(w.devs.get('A')!.root, 'What? notes.md'), path.join(w.devs.get('A')!.root, 'What notes 2.md'));
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    expect(said(A())).toEqual([]); expect(said(B())).toEqual([]); expect(A().behind).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('two names that differ only in capitals are on the same list, so neither device reads them as all there', async () => {
    const w = new FilesWorld(['A', 'B']);
    await w.device('A'); await w.device('B', { windowsNames: true, foldsNames: true });
    w.write('A', 'Readme.txt', '1'); w.write('A', 'readme.txt', '2');
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    expect(w.devs.get('B')!.project.cantHave.map((x) => x.why)).toEqual(['capitals']);
    expect(w.devs.get('A')!.project.behind).toEqual([w.hexOf('B')]);
  });
});
