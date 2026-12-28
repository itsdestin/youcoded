// WHY: a name that is ordinary on Linux or a Mac but that Windows cannot write ("what?.txt", "CON", "notes.") made the whole update be refused on a Windows
// device, and the project stopped syncing there. Now that one file is left out on that device, everything else arrives, and leaving it out is never a deletion.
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

  it.skipIf(process.platform === 'win32')('one such file is named to the person on the device that has it, with a name Windows can save', async () => {
    const w = new FilesWorld(['A']);
    let windowsHasIt = false;
    await w.device('A', { windowsNames: false, windowsPeer: async () => windowsHasIt });
    const project = (w as any).devs.get('A').project;
    const listed = () => project.attentionNow().filter((a: { reason: string }) => a.reason === 'windows-name');
    w.write('A', 'What? notes.md', 'x');
    w.write('A', 'What notes.md', 'taken');
    expect(await w.quiesce({ cap: 40 })).not.toBeNull();
    // no Windows device has sync on for this project: nothing to say
    expect(listed()).toEqual([]);
    // one turns it on later
    windowsHasIt = true;
    w.write('A', 'more.md', 'z');
    expect(await w.quiesce({ cap: 40 })).not.toBeNull();
    expect(listed()).toMatchObject([{ path: 'What? notes.md', to: 'What notes 2.md' }]);
    // several: each is listed, with a name of its own
    w.write('A', 'b: c.md', 'y'); w.write('A', 'a?.md', '1'); w.write('A', 'a*.md', '2');
    expect(await w.quiesce({ cap: 40 })).not.toBeNull();
    const many = listed() as Array<{ path: string; to: string }>;
    expect(many.map((a) => a.path).sort()).toEqual(['What? notes.md', 'a*.md', 'a?.md', 'b: c.md']);
    expect(new Set(many.map((a) => a.to.toLowerCase())).size).toBe(4);
  });
});
