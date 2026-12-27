// Project file CONTENT never goes into the relay's storage (third live run: a 100 MB file written in steps filled the relay's 32 MiB share for the group, every later send was refused for good, and
// the chat feed froze behind it). It travels as live pieces to a device that is connected, paced and resumed by that device's answers, and waits (nothing queued anywhere) for one that is not.
// The test world's link has no durable path for content at all: any durable send is counted and must stay zero.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CHUNK_BYTES } from '../../../src/main/mesh/files/wire';
import { decode, encode } from '../../../src/main/mesh/crypto/cbor';
const reported: string[] = [];
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: (r: { what: string; cause?: unknown }) => { reported.push(r.what + (r.cause instanceof Error ? ` | ${r.cause.message}` : '')); } }));
import { FilesWorld } from './world';
beforeEach(() => { reported.length = 0; });

const settle = async (w: FilesWorld, net?: Parameters<FilesWorld['quiesce']>[0]): Promise<void> => { expect(await w.quiesce({ cap: 400, ...net })).not.toBeNull(); };
const bytesOf = (w: FilesWorld, name: string, rel: string): Buffer => fs.readFileSync(path.join(w.devs.get(name)!.root, rel));
const outFiles = (w: FilesWorld, name: string): string[] => { try { return fs.readdirSync(path.join(w.devs.get(name)!.root, '.youcoded', 'mesh-files', 'out')); } catch { return []; } };

/** The "done" answers a device has been sent (the receiver says done only for an update it really took in). */
function acksSeenBy(w: FilesWorld, name: string): boolean[] {
  const p = w.devs.get(name)!.project; const seen: boolean[] = []; const orig = p.onHave.bind(p);
  (p as { onHave: typeof p.onHave }).onHave = (sender, h) => { if (h.done) seen.push(true); return orig(sender, h); };
  return seen;
}
// WHY 900 s on every test: a hang guard, not a speed limit. They take seconds alone (real file and git work under a virtual clock), and crossed 120-400 s on a machine loaded to four times its cores.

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
  }, 900_000);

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
  }, 900_000);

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
  }, 900_000);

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
  }, 900_000);

  it('lost live frames only slow it down: the same bytes arrive', async () => {
    const w = new FilesWorld(['A', 'B'], { seed: 7 }); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    const data = randomBytes(3_000_000);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), data);
    await settle(w, { net: { pDropLive: 0.25 } });
    expect(bytesOf(w, 'B', 'big.bin').equals(data)).toBe(true);
  }, 900_000);
});

/** Flip one byte inside every piece waiting in the world's network (a damaged transfer). Returns how many pieces went by. */
function damage(w: FilesWorld): number {
  let n = 0;
  for (const m of w.queue) if (m.kind === 'files.bundle-chunk' && !(m as { hit?: boolean }).hit) { (m as { hit?: boolean }).hit = true; const b = decode(m.body) as { bytes: Buffer }; const x = Buffer.from(b.bytes); x[0] ^= 0xff; m.body = encode({ ...b, bytes: x } as never) as Buffer; n++; }
  return n;
}
const refusals = (): string[] => reported.filter((x) => x.includes('keeps refusing the update'));

describe('a receiver that keeps refusing a transfer', () => {
  it('a damaged transfer is started over a few times, then stopped and reported once; a hello later brings a fresh cut that arrives', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    const data = randomBytes(3_000_000);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), data);
    // WHY stepped until the report, then a fixed few more (was a fixed 160 rounds of real git and disk, which a busy machine could not finish in time): the give-up is reached by counting restarts, not by waiting
    let pieces = 0; let n = 0;
    while (refusals().length === 0 && n++ < 160) { pieces += damage(w); await w.step(); }
    for (let i = 0; i < 12; i++) { pieces += damage(w); await w.step(); }       // and it stays quiet afterwards
    expect(refusals()).toHaveLength(1);                                       // loud, once
    expect(pieces).toBeLessThan(10 * Math.ceil(3_000_000 / CHUNK_BYTES));   // a bounded number of starts over (at wire speed it would be many hundreds)
    expect(w.read('B', 'big.bin')).toBeNull();
    await w.devs.get('B')!.project.hello();                                   // the receiver speaks (as it does when it comes back): a fresh cut, undamaged this time
    await settle(w);
    expect(bytesOf(w, 'B', 'big.bin').equals(data)).toBe(true);
  }, 900_000);

  it('a receiver with no room is refused the same way: bounded, reported once, and it takes the update when room exists', async () => {
    const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B', { maxBundleBytes: 1_000_000 });   // B takes no transfer over 1 MB
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    const data = randomBytes(3_000_000);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), data);
    for (let i = 0; i < 160; i++) await w.step();
    expect(refusals()).toHaveLength(1);
    expect(w.read('B', 'big.bin')).toBeNull();
    await w.device('B');                                                      // B restarts with its normal room and says hello
    await settle(w);
    expect(bytesOf(w, 'B', 'big.bin').equals(data)).toBe(true);
  }, 900_000);

  it('a receiver that restarts in the middle of a transfer is sent only what it lacks', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    const data = randomBytes(4_000_000);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), data);
    await w.step(); await w.step(); await w.step();
    const before = fs.readdirSync(path.join(w.devs.get('B')!.root, '.youcoded', 'mesh-files', 'in')).filter((n) => n.endsWith('.part')).length;
    expect(before).toBeGreaterThan(0);
    await w.device('B');                                                      // the receiver's process restarts: memory gone, the pieces on disk stay
    await settle(w);
    expect(bytesOf(w, 'B', 'big.bin').equals(data)).toBe(true);
  }, 900_000);
});

describe('files that never stop changing do not stop what the other device sends', () => {
  it('two files rewritten every moment for two minutes: the other device\'s change still lands within about 35 s, and the changing files are never committed torn', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    const changing = ['dev.log', 'out.bin'];
    w.devs.get('B')!.project.setUnsettled(async () => changing);               // the watcher says both are still being written, every look
    w.write('A', 'from-a.txt', 'hello from A');
    let landedAt = -1;
    for (let i = 0; i < 60; i++) {                                              // 60 ticks of 2 s = two minutes
      for (const f of changing) w.write('B', f, `rewrite ${i}`);
      await w.step();
      if (landedAt < 0 && w.read('B', 'from-a.txt') === 'hello from A') landedAt = i * 2;
    }
    expect(landedAt).toBeGreaterThanOrEqual(0); expect(landedAt).toBeLessThanOrEqual(36);
    const tracked = w.git('B', ['ls-tree', '-r', '--name-only', 'refs/heads/main']).split('\n');
    expect(tracked).not.toContain('dev.log'); expect(tracked).not.toContain('out.bin');
  }, 900_000);
});

describe('both devices edit while they cannot reach each other', () => {
  it('different files and the same file: after they return nothing is lost, the same-file clash keeps both versions, both folders agree', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'shared.txt', 'one\ntwo\nthree\n'); await settle(w);
    w.offline.add('A'); w.offline.add('B');
    w.write('A', 'only-a.txt', 'a'); w.write('A', 'shared.txt', 'one\nFROM-A\nthree\n');
    w.write('B', 'only-b.txt', 'b'); w.write('B', 'shared.txt', 'one\nFROM-B\nthree\n');
    for (let i = 0; i < 6; i++) await w.step();                                 // each commits on its own; nothing can be sent
    expect(w.read('B', 'only-a.txt')).toBeNull(); expect(w.read('A', 'only-b.txt')).toBeNull();
    w.offline.clear();
    await w.devs.get('A')!.project.hello(); await w.devs.get('B')!.project.hello();
    await settle(w);
    expect(w.files('A')).toEqual(w.files('B'));
    expect(w.read('A', 'only-a.txt')).toBe('a'); expect(w.read('A', 'only-b.txt')).toBe('b'); expect(w.read('B', 'only-a.txt')).toBe('a'); expect(w.read('B', 'only-b.txt')).toBe('b');
    const texts = w.files('A').filter((f) => f.startsWith('shared')).map((f) => w.read('A', f)).sort();
    expect(texts).toEqual(['one\nFROM-A\nthree\n', 'one\nFROM-B\nthree\n']);   // both versions kept
    expect(w.files('B').filter((f) => f.startsWith('shared')).map((f) => w.read('B', f)).sort()).toEqual(texts);
  }, 900_000);
});

describe('a large deletion held back while the folder keeps changing', () => {
  it('is sent after the ceiling, reported once, and nothing is merged into the half-empty folder meanwhile', async () => {
    const w = new FilesWorld(['A', 'B']); await w.device('A', { brakeMs: 30_000, brakeMaxMs: 120_000 }); await w.device('B');
    for (let i = 0; i < 30; i++) w.write('A', `f${i}.txt`, `file ${i}`);
    await settle(w);
    expect(w.files('B')).toHaveLength(30);
    w.write('B', 'b-news.txt', 'from B');                                       // an inbound change that must wait for the brake, not be merged into a half-empty folder
    for (let i = 0; i < 30; i++) w.rm('A', `f${i}.txt`);
    for (let i = 0; i < 40; i++) { w.write('A', `churn${i}.tmp`, 'x'); await w.step({ only: ['A', 'B'] }); }   // 80 s: the folder never goes quiet
    expect(w.files('B').filter((f) => f.startsWith('f'))).toHaveLength(30);     // still held
    expect(w.events('A').some((e) => e.type === 'folder-mismatch')).toBe(false);
    for (let i = 40; i < 80; i++) { w.write('A', `churn${i}.tmp`, 'x'); await w.step(); }
    await settle(w);
    expect(w.files('B').filter((f) => /^f\d/.test(f))).toHaveLength(0);          // the deletion went after the ceiling
    expect(reported.filter((x) => x.includes('large-deletion-sent-after-wait'))).toHaveLength(1);
    expect(w.read('A', 'b-news.txt')).toBe('from B');                           // and the inbound change landed afterwards
  }, 900_000);
});

describe('the other device edits a file that is still being rewritten here', () => {
  /** Shared starting file, then B edits it while A keeps rewriting it (A's watcher says it is still being written) for `ticks` ticks of 2 s. */
  async function scene(o: { ticks: number; bDeletes?: boolean; restartAt?: number; onlyA?: boolean }) {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'x.txt', 'start\n'); w.write('A', 'keep.txt', 'k'); await settle(w);
    let writing = true;
    w.devs.get('A')!.project.setUnsettled(async () => (writing ? ['x.txt'] : []));
    if (o.bDeletes) w.rm('B', 'x.txt'); else w.write('B', 'x.txt', 'EDIT-FROM-B\n');
    for (let i = 0; i < o.ticks; i++) {
      if (writing) w.write('A', 'x.txt', `A rewrite ${i}\n`);
      if (i === o.restartAt) { await w.device('A'); writing = false; }               // the app restarts: nothing is held back any more, and it stops writing
      await (o.onlyA && i > 10 ? w.step({ only: ["A"] }) : w.step());
      if (i < (o.restartAt ?? 12)) expect(w.read('A', 'x.txt')).toBe(`A rewrite ${i}\n`);                // while it is held, the other device's edit never overwrites it
    }
    if (o.restartAt === undefined) { writing = false; w.write('A', 'x.txt', 'A FINAL\n'); }
    return w;
  }
  const both = (w: FilesWorld, n: string): string[] => w.files(n).filter((f) => f.startsWith('x')).map((f) => w.read(n, f)!).sort();

  it('45 s of rewriting, then it settles: both versions end up on both devices, under the same names', async () => {
    const w = await scene({ ticks: 23 }); await settle(w);
    expect(both(w, 'A')).toEqual(['A FINAL\n', 'EDIT-FROM-B\n']);
    expect(w.files('A')).toEqual(w.files('B')); expect(both(w, 'B')).toEqual(both(w, 'A'));
  }, 900_000);

  it('the same, with the local device restarting in the middle', async () => {
    const w = await scene({ ticks: 14, restartAt: 8 });
    await settle(w);
    expect(both(w, 'A')).toEqual(['A rewrite 8\n', 'EDIT-FROM-B\n']);
    expect(w.files('A')).toEqual(w.files('B')); expect(both(w, 'B')).toEqual(both(w, 'A'));
  }, 900_000);

  it('the other device DELETES it while it is rewritten here: the edit wins and the file is back on the other device', async () => {
    const w = await scene({ ticks: 23, bDeletes: true }); await settle(w);
    expect(w.read('A', 'x.txt')).toBe('A FINAL\n'); expect(w.read('B', 'x.txt')).toBe('A FINAL\n');
    expect(w.files('A')).toEqual(['keep.txt', 'x.txt']); expect(w.files('B')).toEqual(['keep.txt', 'x.txt']);
  }, 900_000);

  it('it never settles for the ten-minute cap and is then committed as it is: both versions are kept just the same', async () => {
    const w = await scene({ ticks: 305, onlyA: true });
    await settle(w);
    expect(both(w, 'A')).toEqual(['A FINAL\n', 'EDIT-FROM-B\n']);
    expect(w.files('A')).toEqual(w.files('B')); expect(both(w, 'B')).toEqual(both(w, 'A'));
  }, 900_000);
});

describe('an announced update that never arrives', () => {
  it('is asked for a bounded number of times, then reported once by name', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), randomBytes(1_000_000));
    let wants = 0;
    for (let i = 0; i < 160; i++) {
      w.queue = w.queue.filter((m) => m.kind !== 'files.bundle-chunk');           // no piece ever gets through
      for (const m of w.queue) if (m.kind === 'files.want' && !(m as { hit?: boolean }).hit) { (m as { hit?: boolean }).hit = true; wants++; }
      if (i === 3) await w.devs.get('A')!.project.hello();                         // B is told where A is, and holds no such update
      await w.step();
    }
    expect(wants).toBeGreaterThan(0); expect(wants).toBeLessThanOrEqual(5);
    expect(reported.filter((x) => x.includes('update-never-arrived'))).toHaveLength(1);
    const said = async (): Promise<string[]> => (await w.devs.get('B')!.project.status()).attention.map((a) => a.reason);
    expect(await said()).toContain('update-never-arrived');
    // the sender turns out to be off: that is no problem of this project, only newer files that are elsewhere
    w.offline.add('A');
    for (let i = 0; i < 3; i++) { w.queue = w.queue.filter((m) => m.kind !== 'files.bundle-chunk'); await w.step(); }
    expect(await said()).not.toContain('update-never-arrived');
    expect(await said()).toContain('newer-files-elsewhere');
  }, 900_000);

  it('an update the receiver could not take in is never answered "done": a refusal leads to a new try that arrives (never acked and lost)', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    const imp = vi.spyOn(w.devs.get('B')!.project as unknown as { importBundle: (...a: unknown[]) => Promise<boolean> }, 'importBundle');
    imp.mockImplementationOnce(async (_sender, file) => { fs.rmSync(file as string, { force: true }); return false; });   // git refused the first one (and a refused bundle is removed)
    const acks = acksSeenBy(w, 'A');
    w.write('A', 'x.txt', 'new file');
    await settle(w);
    expect(imp.mock.calls.length).toBeGreaterThanOrEqual(2);                     // it was sent again, not dropped as delivered
    expect(acks.length).toBeGreaterThanOrEqual(1); expect(acks.length).toBeLessThanOrEqual((await Promise.all(imp.mock.results.map((r) => r.value))).filter(Boolean).length);   // never more "done" answers than updates really taken in
       // "done" only for what was really taken in
    expect(w.read('B', 'x.txt')).toBe('new file');
    expect((await w.heads())[0]).toBe((await w.heads())[1]);
  }, 900_000);

  it('a thin update whose base the receiver lacks (parked) is followed by a FULL one, and the files arrive', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    w.offline.add('B');
    w.write('A', 'x1.txt', 'one'); await w.step({ only: ['A'] }); await w.step({ only: ['A'] });
    const a = w.devs.get('A')!.project as unknown as { head(): Promise<string | null>; state: { peerHeads: Record<string, string> } };
    const c1 = (await a.head())!;
    w.write('A', 'x2.txt', 'two'); await w.step({ only: ['A'] }); await w.step({ only: ['A'] });
    // A believes B already holds c1 (B never did): the next update is cut thin on top of it, and B can only park it
    for (const k of Object.keys(a.state.peerHeads)) a.state.peerHeads[k] = c1;
    const acks = acksSeenBy(w, 'A'); const imp = vi.spyOn(w.devs.get('B')!.project as unknown as { importBundle: (...a: unknown[]) => Promise<boolean> }, 'importBundle');
    w.offline.clear(); await w.devs.get('B')!.project.hello();
    await settle(w);
    expect(acks.length).toBeGreaterThanOrEqual(1); expect(acks.length).toBeLessThanOrEqual((await Promise.all(imp.mock.results.map((r) => r.value))).filter(Boolean).length);   // never more "done" answers than updates really taken in
    
    expect(w.read('B', 'x1.txt')).toBe('one'); expect(w.read('B', 'x2.txt')).toBe('two');
    expect((await w.heads())[0]).toBe((await w.heads())[1]);
  }, 900_000);

  it('progress answers go back for at most one per interval, not one per piece (each answer is one more relay message), and the file still arrives whole', async () => {
    const w = new FilesWorld(['A', 'B'], { extra: { ackMinMs: 10 ** 9, ackLateMs: 20 } } as never); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    // WHY the bound is the INTERVAL, not a share of the pieces (full-check flake): an answer waits `ackLateMs` after a piece, so how many answers a transfer makes depends on how far apart the pieces arrive. On an idle machine they
    // arrive within a few milliseconds and about a quarter of the pieces get an answer; on a loaded one each piece can land after the previous timer fired and every piece gets one, which is still one per interval and the
    // design. What a flood looks like is answers closer together than the interval, read at the SENDER (a loaded machine only spreads them further apart), so that is what is checked.
    const ACK_LATE = 20; const B = w.devs.get('B')!.project as unknown as { sendHave: (...a: unknown[]) => boolean };
    const sentAt: number[] = []; const realSend = B.sendHave.bind(B);
    B.sendHave = (sender: unknown, bundle: unknown, have: unknown, finished: unknown, isProgress: unknown): boolean => { const ok = realSend(sender, bundle, have, finished, isProgress); if (ok && isProgress === true && finished === false) sentAt.push(Date.now()); return ok; };
    const big = randomBytes(6_000_000); const pieces = Math.ceil(big.length / 240 / 1024);   // about 25 pieces
    const t0 = Date.now(); fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), big);
    await settle(w);
    const elapsed = Date.now() - t0;
    expect(bytesOf(w, 'B', 'big.bin').equals(big)).toBe(true);
    expect(sentAt.length).toBeGreaterThan(0);
    expect(sentAt.length).toBeLessThanOrEqual(Math.ceil(elapsed / ACK_LATE) + 1);       // never more than one per interval
    for (let i = 1; i < sentAt.length; i++) expect(sentAt[i] - sentAt[i - 1], `answers ${i - 1} and ${i} (of ${pieces} pieces)`).toBeGreaterThanOrEqual(ACK_LATE * 0.75);   // (a per-piece answer follows its piece at once)
  }, 900_000);
});
