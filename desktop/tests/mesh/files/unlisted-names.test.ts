// Another device's file is never written through a name its folder does not list.
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { MeshProject } from '../../../src/main/mesh/files/project';
import { FilesWorld } from './world';

vi.setConfig({ testTimeout: 180_000 });
afterEach(() => { vi.restoreAllMocks(); });
const project = (w: FilesWorld, n: string): MeshProject => w.devs.get(n)!.project;

describe('a name the disk answers to but its folder does not list (a Windows short name)', () => {
  // (Linux has no such names: a real file stands in for what the disk answers with, and the listing is told to leave it out)
  it.each(['ENV~1', 'CONFIG~1/local.json'])('%s is never moved, written over or removed', async (rel) => {
    const w = new FilesWorld(['A', 'B']);
    const unlisted = rel.split('/')[0];
    await w.device('A');
    await w.device('B', { windowsNames: true, listFolder: async (dir) => (await fs.promises.readdir(dir)).filter((n) => n !== unlisted) });
    w.write('A', 'plain.txt', 'hello');
    expect(await w.quiesce({ cap: 60 })).not.toBeNull();
    const proto = MeshProject.prototype as unknown as { integrateLocked(...a: unknown[]): Promise<unknown> };
    const real = proto.integrateLocked;
    vi.spyOn(proto, 'integrateLocked').mockImplementation(async function (this: MeshProject, ...a: unknown[]) {
      // it appears as an update is about to be written, after this round's save has looked: a save never lists a name the disk only answers to
      if (this === project(w, 'B') && w.git('B', ['for-each-ref', 'refs/mesh/']) !== '' && w.read('B', rel) === null) w.write('B', rel, 'only on B\n');
      return real.apply(this, a);
    });
    w.write('A', rel, 'from A\n'); w.write('A', 'after.txt', 'later\n');
    expect(await w.quiesce({ cap: 60 })).not.toBeNull();
    expect(w.read('B', 'after.txt')).toBe('later\n');
    expect(w.read('B', rel)).toBe('only on B\n');
    expect(w.files('B').filter((f) => f.includes('(from'))).toEqual([]);
    // nor changed by A's next version
    w.write('A', rel, 'from A again\n');
    expect(await w.quiesce({ cap: 60 })).not.toBeNull();
    // and what it holds never leaves B
    expect(w.files('A').map((f) => w.read('A', f))).not.toContain('only on B\n');
    // nor removed when A removes that name (what B's own save does with this stand-in afterwards is not looked at: the real disk has no such file to list)
    w.rm('A', rel);
    for (let i = 0; i < 6; i++) await w.step();
    expect(w.read('B', rel)).toBe('only on B\n');
  });

  // with no saved record of it (state lost, a restart): the save itself leaves it out
  it.each(['ENV~1', 'CONFIG~1/local.json'])('%s is never saved or sent', async (rel) => {
    const w = new FilesWorld(['A', 'B']);
    await w.device('A');
    await w.device('B', { windowsNames: true, listFolder: async (dir) => (await fs.promises.readdir(dir)).filter((n) => n !== rel.split('/')[0]) });
    w.write('B', rel, 'only on B\n'); w.write('B', 'plain.txt', 'hello');
    expect(await w.quiesce({ cap: 60 })).not.toBeNull();
    w.write('B', rel, 'only on B, changed\n'); w.write('B', 'plain.txt', 'again');
    expect(await w.quiesce({ cap: 60 })).not.toBeNull();
    expect(w.read('A', 'plain.txt')).toBe('again');
    expect(w.read('A', rel)).toBeNull();
  });

  it('a file that really is named that way syncs and updates, on Windows too', async () => {
    const w = new FilesWorld(['A', 'B']);
    await w.device('A'); await w.device('B', { windowsNames: true });
    for (const text of ['one\n', 'two\n']) {
      w.write('A', 'REPORT~1.TXT', text); w.write('A', 'DIR~2/x', text);
      expect(await w.quiesce({ cap: 60 })).not.toBeNull();
      expect([w.read('B', 'REPORT~1.TXT'), w.read('B', 'DIR~2/x')]).toEqual([text, text]);
    }
  });
});
