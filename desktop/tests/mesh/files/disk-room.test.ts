// WHY: every incoming file was checked one at a time (each under the size cap), never all together. Git stores identical content once, so a tiny transfer
// can unpack into far more than the disk holds. An update that would leave the disk nearly full is not written; the project says so and catches up later.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { FilesWorld } from './world';

vi.setConfig({ testTimeout: 120_000 });
const GIB = 1024 ** 3;

describe('an incoming update that would fill the disk', () => {
  it('is not written and is said; once there is room it arrives', async () => {
    let free = GIB + 8 * 1024 * 1024; // B has 8 MiB more than what is kept free
    const w = new FilesWorld(['A', 'B']);
    await w.device('A');
    await w.device('B', { freeBytes: async () => free });
    const one = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 32; i++) w.write('A', `copy${i}.txt`, one); // 32 MiB on disk, about 1 MiB to send
    for (let i = 0; i < 8; i++) await w.step();
    expect(w.files('B')).toEqual([]);
    expect(w.events('B').some((e) => e.type === 'blocked' && /room/.test(e.why))).toBe(true);
    free = 100 * GIB;
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    expect(w.files('B').length).toBe(32);
  });
  it('a small update still arrives on a nearly full disk', async () => {
    const w = new FilesWorld(['A', 'B']);
    await w.device('A');
    await w.device('B', { freeBytes: async () => 1024 });
    w.write('A', 'note.txt', 'hello');
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    expect(w.read('B', 'note.txt')).toBe('hello');
  });
  // WHY: a first copy to a device with no room ended as "refused as unsafe", which is not what happened
  it('a first whole copy that does not fit says it is out of room, not that the files are unsafe', async () => {
    const w = new FilesWorld(['A', 'B']);
    const a = await w.device('A');
    const b = await w.device('B', { freeBytes: async () => 1024 });
    const one = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 32; i++) w.write('A', `copy${i}.txt`, one);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-room-')), 'whole.bundle');
    const { tip } = await a.project.cutWholeBundle(file);
    expect((await b.project.adoptWholeBundle(a.hex, file, tip)).refused).toBe('no-room');
  });
});
