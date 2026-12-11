// Project file CONTENT never goes into the relay's storage (third live run: a 100 MB file written in steps filled the relay's 32 MiB share for the group, every later send was refused for good, and
// the chat feed froze behind it). It travels as live pieces to a device that is connected, paced and resumed by that device's answers, and waits (nothing queued anywhere) for one that is not.
// The test world's link has no durable path for content at all: any durable send is counted and must stay zero.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { FilesWorld } from './world';

const settle = async (w: FilesWorld, net?: Parameters<FilesWorld['quiesce']>[0]): Promise<void> => { expect(await w.quiesce({ cap: 400, ...net })).not.toBeNull(); };
const bytesOf = (w: FilesWorld, name: string, rel: string): Buffer => fs.readFileSync(path.join(w.devs.get(name)!.root, rel));
const outFiles = (w: FilesWorld, name: string): string[] => { try { return fs.readdirSync(path.join(w.devs.get(name)!.root, '.youcoded', 'mesh-files', 'out')); } catch { return []; } };

describe('project content as live pieces', () => {
  it('a big file that changes in steps ends on the other device with the final bytes, and nothing of it was ever sent as a stored frame', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    const steps = [randomBytes(1_000_000), randomBytes(3_000_000), randomBytes(5_000_000)];
    for (const b of steps) {
      fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), b);
      await w.step(); await w.step();                                          // each version is cut and started before the next one is written
    }
    await settle(w);
    expect(bytesOf(w, 'B', 'big.bin').equals(steps[2])).toBe(true);
    expect(w.durableSent).toBe(0);
    expect(outFiles(w, 'A')).toEqual([]);                                      // no bundle is left behind once it was taken in
    expect((await w.heads())[0]).toBe((await w.heads())[1]);
  }, 120_000);

  it('a newer snapshot replaces a bundle that is still on its way: only one is ever kept, and the other device ends on the newest', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    const v1 = randomBytes(3_000_000); const v2 = randomBytes(4_000_000);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), v1);
    await w.devs.get('A')!.project.pump();                                      // started, nothing delivered yet
    await w.step();                                                             // a few pieces arrive
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), v2);
    await w.devs.get('A')!.project.pump();
    expect(outFiles(w, 'A')).toHaveLength(1);                                   // the old bundle's file was removed when it was replaced
    await settle(w);
    expect(bytesOf(w, 'B', 'big.bin').equals(v2)).toBe(true);                   // never the half-arrived older version
    expect(w.durableSent).toBe(0);
  }, 120_000);

  it('a device that is not connected gets nothing queued anywhere; when it returns and says hello it is sent the update', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    w.offline.add('B');
    const data = randomBytes(2_000_000);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), data);
    for (let i = 0; i < 6; i++) await w.step({ only: ['A'] });
    expect(w.queue.filter((m) => m.kind === 'files.bundle-chunk')).toEqual([]); // not a single piece was made for it
    expect(w.durableSent).toBe(0);
    expect(outFiles(w, 'A')).toEqual([]);                                       // and no bundle was even cut
    expect(w.read('B', 'big.bin')).toBeNull();
    w.offline.delete('B'); await w.devs.get('B')!.project.hello();
    await settle(w);
    expect(bytesOf(w, 'B', 'big.bin').equals(data)).toBe(true);
  }, 120_000);

  it('a device that goes away in the middle gets the rest from where it stopped when it returns', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    const data = randomBytes(4_000_000);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), data);
    await w.step(); await w.step();                                             // a part of the pieces went across
    w.offline.add('B'); w.queue = [];                                           // it drops off; what was on the wire is lost
    for (let i = 0; i < 12; i++) await w.step({ only: ['A'] });                 // time passes
    expect(w.read('B', 'big.bin')).toBeNull();
    w.offline.delete('B'); await w.devs.get('B')!.project.hello();
    await settle(w);
    expect(bytesOf(w, 'B', 'big.bin').equals(data)).toBe(true);
    expect(w.durableSent).toBe(0);
  }, 120_000);

  it('lost live frames only slow it down: the same bytes arrive', async () => {
    const w = new FilesWorld(['A', 'B'], { seed: 7 }); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    const data = randomBytes(3_000_000);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), data);
    await settle(w, { net: { pDropLive: 0.25 } });
    expect(bytesOf(w, 'B', 'big.bin').equals(data)).toBe(true);
  }, 120_000);
});
