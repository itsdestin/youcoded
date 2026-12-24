// Receiving a bundle in pieces: nothing is applied until whole and checked; a crash loses at most the piece being written.
import fs from 'fs';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { Inbox, InboxRefusal } from '../../../src/main/mesh/files/inbox';
import { BUNDLE_UNIT, CHUNK_BYTES, type ChunkBody } from '../../../src/main/mesh/files/wire';
import { tmp } from '../helpers';

const SENDER = 'ab'.repeat(16); const OTHER = 'cd'.repeat(16);
function parts(bytes: Buffer, id = Buffer.alloc(16, 7)): ChunkBody[] {
  const of = Math.ceil(bytes.length / CHUNK_BYTES); const sha = createHash('sha256').update(bytes).digest();
  return Array.from({ length: of }, (_, i) => ({ project: 'p', bundle: id, at: i * CHUNK_BYTES, total: bytes.length, sha, newTip: 'a'.repeat(40), baseTip: null, bytes: bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES) }));
}
const data = randomBytes(CHUNK_BYTES * 2 + 100);

describe('inbox', () => {
  it('assembles in any order, once, and only when whole', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
    const ps = parts(data);
    expect(await ib.accept(SENDER, ps[2])).toBeNull();
    expect(await ib.accept(SENDER, ps[0])).toBeNull();
    const done = await ib.accept(SENDER, ps[1]);
    expect(done).not.toBeNull();
    expect(fs.readFileSync(done!.file).equals(data)).toBe(true);
    // parts and notes are gone
    expect(fs.readdirSync(dir).filter((n) => !n.endsWith('.bundle'))).toEqual([]);
  });
  it('pieces of different sizes, some sent twice in smaller ones, assemble whole (also after a restart)', async () => {
    const dir = tmp('inbox-'); const q = { quotaBytes: 10 * 1024 * 1024 };
    const whole = randomBytes(40 * BUNDLE_UNIT + 77); const sha = createHash('sha256').update(whole).digest(); const id = Buffer.alloc(16, 9);
    const piece = (unit: number, units: number): ChunkBody => ({ project: 'p', bundle: id, at: unit * BUNDLE_UNIT, total: whole.length, sha, newTip: 'a'.repeat(40), baseTip: null, bytes: whole.subarray(unit * BUNDLE_UNIT, (unit + units) * BUNDLE_UNIT) });
    const first = new Inbox(dir, q);
    for (const c of [piece(0, 8), piece(16, 24), piece(16, 2), piece(4, 2)]) expect(await first.accept(SENDER, c)).toBeNull();
    const after = new Inbox(dir, q);
    expect((await after.have(SENDER, id, whole.length)).toString('hex')).toBe('ff00ffffff00');
    expect(await after.accept(SENDER, piece(40, 1))).toBeNull();
    const done = await after.accept(SENDER, piece(8, 8));
    expect(fs.readFileSync(done!.file).equals(whole)).toBe(true);
    expect(fs.readdirSync(dir).filter((n) => !n.endsWith('.bundle'))).toEqual([]);
  });
  it('a repeated part changes nothing', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
    const ps = parts(data);
    await ib.accept(SENDER, ps[0]); await ib.accept(SENDER, ps[0]); await ib.accept(SENDER, ps[1]);
    const done = await ib.accept(SENDER, ps[2]);
    expect(fs.readFileSync(done!.file).equals(data)).toBe(true);
  });
  it('a crash after any part loses nothing: a new inbox on the same folder finishes the transfer', async () => {
    const dir = tmp('inbox-'); const ps = parts(data);
    for (const point of ['inbox:before-part', 'inbox:after-part']) {
      fs.rmSync(dir, { recursive: true, force: true });
      const a = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
      await a.accept(SENDER, ps[0]);
      const crashing = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024, crash: (p) => { if (p === point) throw new Error('crash'); } });
      await expect(crashing.accept(SENDER, ps[1])).rejects.toThrow('crash');
      const b = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 }); // a restart
      await b.accept(SENDER, ps[1]); // the sender's frame is redelivered
      const done = await b.accept(SENDER, ps[2]);
      expect(fs.readFileSync(done!.file).equals(data), point).toBe(true);
    }
  });
  it('a crash after assembling, before import, leaves a whole bundle that leftovers() finds', async () => {
    const dir = tmp('inbox-'); const ps = parts(data);
    const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
    await ib.accept(SENDER, ps[0]); await ib.accept(SENDER, ps[1]); await ib.accept(SENDER, ps[2]);
    expect((await new Inbox(dir, { quotaBytes: 1 }).leftovers()).map((l) => l.sender)).toEqual([SENDER]);
  });
  it('a bundle whose checksum does not match is deleted and refused, never offered for import', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
    const ps = parts(data).map((p) => ({ ...p, sha: Buffer.alloc(32, 9) }));
    await ib.accept(SENDER, ps[0]); await ib.accept(SENDER, ps[1]);
    await expect(ib.accept(SENDER, ps[2])).rejects.toMatchObject({ code: 'checksum' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('a chunk that disagrees with its transfer is refused', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
    const ps = parts(data);
    await ib.accept(SENDER, ps[0]);
    await expect(ib.accept(SENDER, { ...ps[1], sha: Buffer.alloc(32, 1) })).rejects.toBeInstanceOf(InboxRefusal);
  });
  it('the quota is enforced for the whole declared size at the first chunk', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: CHUNK_BYTES });
    await expect(ib.accept(SENDER, parts(data)[0])).rejects.toMatchObject({ code: 'quota' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('one device cannot add parts to another device\'s transfer', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
    const ps = parts(data);
    await ib.accept(SENDER, ps[0]); await ib.accept(SENDER, ps[1]);
    expect(await ib.accept(OTHER, ps[2])).toBeNull(); // a different (sender, id): its own transfer, still incomplete
    const done = await ib.accept(SENDER, ps[2]);
    expect(done!.sender).toBe(SENDER);
  });
  it('half-received transfers go stale and are removed', async () => {
    const dir = tmp('inbox-'); let t = 1000;
    const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024, staleMs: 500, now: () => t });
    await ib.accept(SENDER, parts(data)[0]);
    t += 400; expect(await ib.sweep()).toBe(0);
    t += 200; expect(await ib.sweep()).toBe(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('files are private to the owner', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(path.join(dir, 'in'), { quotaBytes: 10 * 1024 * 1024 });
    await ib.accept(SENDER, parts(data)[0]);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, 'in')).mode & 0o077).toBe(0);
  });
});

describe('inbox: a newer bundle from the same sender replaces its unfinished older ones', () => {
  it('a growing file replaced five times never fills the inbox: the sixth, whole bundle is still taken', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: 4 * 1024 * 1024 });
    const big = randomBytes(3 * 1024 * 1024);
    for (let v = 0; v < 5; v++) {
      const ps = parts(randomBytes(3 * 1024 * 1024), Buffer.alloc(16, 20 + v));
      await ib.accept(SENDER, ps[0]); await ib.accept(SENDER, ps[1]);        // two pieces arrive, then the sender replaces the bundle
    }
    const final = parts(big, Buffer.alloc(16, 99)); let done = null as Awaited<ReturnType<Inbox['accept']>>;
    for (const p of final) done = await ib.accept(SENDER, p);
    expect(done).not.toBeNull(); expect(fs.readFileSync(done!.file).equals(big)).toBe(true);
    expect(fs.readdirSync(dir).filter((n) => !n.endsWith('.bundle'))).toEqual([]);   // nothing of the five older ones is left
  });
  it("another sender's transfer is not touched", async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
    await ib.accept(OTHER, parts(data, Buffer.alloc(16, 1))[0]);
    await ib.accept(SENDER, parts(data, Buffer.alloc(16, 2))[0]);
    await ib.accept(SENDER, parts(data, Buffer.alloc(16, 3))[0]);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith(OTHER) && n.endsWith('.part'))).toHaveLength(1);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith(SENDER) && n.endsWith('.part'))).toHaveLength(1);
  });
});

describe('inbox: review notes', () => {
  it('a late piece of a bundle that is already whole starts nothing and does not throw away the sender\'s newer unfinished transfer', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
    const old = parts(data, Buffer.alloc(16, 1)); const newer = parts(data, Buffer.alloc(16, 2));
    let done = null as Awaited<ReturnType<Inbox['accept']>>; for (const p of old) done = await ib.accept(SENDER, p);
    expect(done).not.toBeNull();
    await ib.accept(SENDER, newer[0]);                                         // the newer transfer is under way
    expect(await ib.accept(SENDER, old[1])).toBeNull();                        // a duplicate of an old piece arrives late
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.part'))).toHaveLength(1);   // the newer transfer's piece is still there
    expect(fs.readdirSync(dir).filter((n) => n.includes(`-${Buffer.alloc(16, 1).toString('hex')}.`) && !n.endsWith('.bundle'))).toEqual([]);   // and nothing of the old one came back
  });
  it('a dropped transfer is forgotten completely: the same transfer sent again from the start is whole again', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
    const ps = parts(data);
    await ib.accept(SENDER, ps[0]); await ib.accept(SENDER, ps[1]);
    await ib.drop(`${SENDER}-${ps[0].bundle.toString('hex')}`);
    expect(await ib.accept(SENDER, ps[2])).toBeNull();                         // the memory of pieces 0 and 1 went with the drop: not whole
    await ib.accept(SENDER, ps[0]);
    const done = await ib.accept(SENDER, ps[1]); expect(done).not.toBeNull();
  });
  it('sweep removes the temp files of pieces a crash left behind (older than a minute), and only those', async () => {
    const dir = tmp('inbox-'); const ib = new Inbox(dir, { quotaBytes: 10 * 1024 * 1024 });
    await ib.accept(SENDER, parts(data)[0]);
    const old = path.join(dir, `${SENDER}-${Buffer.alloc(16, 7).toString('hex')}.1.part.tmp.4242.9`); const fresh = path.join(dir, `${SENDER}-${Buffer.alloc(16, 7).toString('hex')}.2.part.tmp.4242.10`);
    fs.writeFileSync(old, 'x'); fs.writeFileSync(fresh, 'y'); const past = new Date(Date.now() - 120_000); fs.utimesSync(old, past, past);
    await ib.sweep();
    expect(fs.existsSync(old)).toBe(false); expect(fs.existsSync(fresh)).toBe(true);
  });
});
