// An update on a slow link: however long it takes, however often the sender's files change meanwhile and whoever restarts, it arrives,
// and the bytes that already crossed are not sent again.
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { decode } from '../../../src/main/mesh/crypto/cbor';
import { KIND_CHUNK, parseChunkBody } from '../../../src/main/mesh/files/wire';
import { FilesWorld, type Msg } from './world';

const SIZE = 6_000_000;
const big = randomBytes(SIZE);
const arrived = (w: FilesWorld): boolean => { try { return fs.readFileSync(path.join(w.devs.get('B')!.root, 'big.bin')).equals(big); } catch { return false; } };

/** A link that carries at most one piece of an update per step; everything else passes. Counts the bytes of the pieces it carried. */
async function slowStep(w: FilesWorld, sent: { bytes: number }): Promise<void> {
  const held: Msg[] = []; const pass: Msg[] = []; let carried = false;
  for (const m of w.queue) {
    if (m.kind !== KIND_CHUNK) pass.push(m);
    else if (!carried) { carried = true; pass.push(m); sent.bytes += parseChunkBody(decode(m.body)).bytes.length; }
    else held.push(m);
  }
  w.queue = pass;
  await w.step();
  w.queue.push(...held);
}

async function start(): Promise<{ w: FilesWorld; sent: { bytes: number } }> {
  const w = new FilesWorld(['A', 'B']); await w.all();
  w.write('A', 'small.txt', 'x\n'); expect(await w.quiesce()).not.toBeNull();
  fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), big);
  return { w, sent: { bytes: 0 } };
}

describe('an update slower than an hour', () => {
  it('arrives while new edits keep coming, without starting over', async () => {
    const { w, sent } = await start();
    let steps = 0;
    for (; steps < 200 && !arrived(w); steps++) {
      w.tick += 120;                                              // four minutes between pieces
      if (steps % 3 === 0) w.write('A', `edit${steps}.txt`, `${steps}\n`);
      if (steps % 5 === 4) await w.devs.get('A')!.project.hello();   // (a reconnect: B hears of a newer version than the one on its way)
      await slowStep(w, sent);
    }
    expect(arrived(w)).toBe(true);
    expect(steps * 4, 'minutes it took').toBeGreaterThan(60);
    expect(sent.bytes, 'bytes carried').toBeLessThan(SIZE * 1.6);
    expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    expect(w.files('B')).toEqual(w.files('A'));                  // the edits made meanwhile follow
  }, 300_000);

  it('a prepared update whose file is gone is cut again, and the other devices are still served', async () => {
    const w = new FilesWorld(['A', 'B', 'C']); await w.all();
    w.write('A', 'small.txt', 'x\n'); expect(await w.quiesce()).not.toBeNull();
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), big);
    for (let i = 0; i < 4; i++) { w.tick++; await slowStep(w, { bytes: 0 }); }   // under way to both, finished for neither
    const out = path.join(w.devs.get('A')!.root, '.youcoded', 'mesh-files', 'out');
    const first = w.hexOf('B');   // (B comes first in every round)
    for (const n of fs.readdirSync(out)) if (n.startsWith(first)) fs.rmSync(path.join(out, n));
    w.queue = []; w.tick += 60;
    expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    for (const n of ['B', 'C']) expect(fs.readFileSync(path.join(w.devs.get(n)!.root, 'big.bin')).equals(big), n).toBe(true);
  }, 300_000);

  it('continues after both apps restarted in the middle', async () => {
    const { w, sent } = await start();
    for (let i = 0; i < 8; i++) { w.tick++; await slowStep(w, sent); }
    expect(sent.bytes).toBeGreaterThan(SIZE / 4); expect(arrived(w)).toBe(false);
    for (const n of ['A', 'B']) w.devs.get(n)!.project.dropAcks();
    w.queue = [];                                                  // what was under way is gone with the apps
    w.tick += 3600;                                                // two hours later
    w.write('A', 'later.txt', 'l\n');
    await w.device('A'); await w.device('B');
    for (let i = 0; i < 60 && !arrived(w); i++) { w.tick += 15; await slowStep(w, sent); }
    expect(arrived(w)).toBe(true);
    expect(sent.bytes, 'bytes carried').toBeLessThan(SIZE * 1.6);
    expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    expect(w.read('B', 'later.txt')).toBe('l\n');
  }, 300_000);
});
