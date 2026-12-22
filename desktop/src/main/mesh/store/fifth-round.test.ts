// Review round 5 (docs/active/reviews/2026-11-14-mesh-store-code-review-5.md): findings F1-F5, one named test each, plus the envelope's own checks.
//
// The class these close, for the last time: "a file that does not state what it is". Parked appends carried their position only in the file NAME, set-aside tails did not say which takeover
// they belong to, a whole chat folder put back was invisible. Synthetic data only; temp folders only.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ChatStore } from './store';
import { V, CHAT, tmpRoot } from './testkit';
import { nl } from './fixtures';
import { sealEnv, openEnv } from './envelope';
import { frameLines } from './records';
import { HW_EVERY, hwPath } from './highwater';
import { parkId } from './parked';

const mk = (tag: string, n: number) => Array.from({ length: n }, (_, i) => nl({ type: 'user', uuid: `${tag}${i}`, message: { role: 'user', content: `${tag} ${'x'.repeat(40)} ${i}` } }));
const opts = { chunkBytes: 700 };
const keyOf = (v: Buffer) => v.toString('hex');
const vdir = (root: string, v: Buffer = V(1)) => path.join(root, 'versions', keyOf(v));
const reg = (s: ChatStore, v: Buffer = V(1), chat = CHAT) => s.registerVersion(v, { chatId: chat, runtime: 'claude-code' });
async function open(root: string, o = opts, v: Buffer = V(1)): Promise<ChatStore> { const s = await ChatStore.open(root, o); await reg(s, v); return s; }
/** One char per line: '.' served identical, 'E' evicted, '!' typed corrupt, 'X' WRONG BYTES (never allowed), '?' untyped error. */
async function readAll(s: ChatStore, ls: Buffer[], v: Buffer = V(1)): Promise<string> {
  const out: string[] = [];
  for (let i = 0; i < ls.length; i++) {
    try { const r = await s.read(v, 0, i, i + 1); out.push(r === 'evicted' ? 'E' : r[0].equals(ls[i]) ? '.' : 'X'); } catch (e: any) { out.push(e?.code === 'corrupt' ? '!' : e?.code === 'bad-argument' ? '-' : '?'); }
  }
  return out.join('');
}
const parkFiles = (root: string) => fs.readdirSync(path.join(vdir(root), 'parked')).sort();

describe('the envelope', () => {
  const id = { role: 'park', version: 'aa', id: '0000000000000008-0123456789abcdef', fresh: 3 };
  const env = sealEnv(id, Buffer.from('payload'));
  it('opens when every field is what the caller expects', () => {
    const r = openEnv(env, { role: 'park', version: 'aa', id: id.id });
    expect(r.kind).toBe('ok'); if (r.kind === 'ok') { expect(r.payload.toString()).toBe('payload'); expect(r.fresh).toBe(3); }
  });
  it('a valid file of another ROLE is foreign, not believed', () => { expect(openEnv(env, { role: 'tail', version: 'aa' }).kind).toBe('foreign'); });
  it('a valid file of another VERSION is foreign', () => { expect(openEnv(env, { role: 'park', version: 'bb' }).kind).toBe('foreign'); });
  it('a valid file with another ID (position, takeover) is foreign', () => { expect(openEnv(env, { role: 'park', version: 'aa', id: '0000000000000009-0123456789abcdef' }).kind).toBe('foreign'); });
  it('the freshness counter is returned for the slot readers (slotfile.ts) to compare', () => { const r = openEnv(sealEnv({ ...id, fresh: 9 }, Buffer.from('x')), { role: 'park', version: 'aa' }); expect(r.kind === 'ok' && r.fresh).toBe(9); });
  it('a flipped bit anywhere, a cut and an extension are bad (never ok, never foreign)', () => {
    for (let i = 0; i < env.length; i++) { const b = Buffer.from(env); b[i] ^= 0x04; expect(openEnv(b, { role: 'park', version: 'aa' }).kind).toBe('bad'); }
    expect(openEnv(env.subarray(0, env.length - 1), { role: 'park', version: 'aa' }).kind).toBe('bad');
    expect(openEnv(Buffer.concat([env, Buffer.from([0])]), { role: 'park', version: 'aa' }).kind).toBe('bad');
    expect(openEnv(null, { role: 'park', version: 'aa' }).kind).toBe('absent');
  });
});

describe('F1 a parked file is bound to its own position and lines', () => {
  async function setup() {
    const t = await tmpRoot('r5-f1-');
    let s = await open(t.dir);
    const base = mk('base', 5), A = mk('AAAA', 3), B = mk('BBBB', 2), fill = mk('fill', 3);
    await s.append(V(1), 0, 0, base);
    expect(await s.append(V(1), 0, 8, A)).toBe('parked'); expect(await s.append(V(1), 0, 12, B)).toBe('parked');
    await s.close();
    const pd = path.join(vdir(t.dir), 'parked'); const names = parkFiles(t.dir);
    return { t, s, base, A, B, fill, pd, names, pa: path.join(pd, names[0]), pb: path.join(pd, names[1]) };
  }
  it('two parks swapped (each keeps a valid checksum): neither is applied, the head stays, the true lines are still wanted', async () => {
    const x = await setup();
    const ba = fs.readFileSync(x.pa), bb = fs.readFileSync(x.pb); fs.writeFileSync(x.pa, bb); fs.writeFileSync(x.pb, ba);
    const s = await open(x.t.dir);
    expect(await s.append(V(1), 0, 5, x.fill)).toBe('ok');
    const h = await s.head(V(1));
    expect(h.lines).toBe(8);                                   // the old store answered 10 and put B's first line at line 8
    expect(h.damagedFromLine).toBeNull();
    expect((await s.rejectedList(V(1))).length).toBe(1);       // the misplaced park is KEPT, not deleted
    // the caller resends what is still wanted: the true lines land at their true places
    await s.append(V(1), 0, 8, x.A); await s.append(V(1), 0, 11, mk('gap', 1)); await s.append(V(1), 0, 12, x.B);
    const all = await readAll(s, [...x.base, ...x.fill, ...x.A, ...mk('gap', 1), ...x.B]);
    expect(all).toBe('.'.repeat(5) + '.'.repeat(3) + '.'.repeat(3) + '.' + '..');
    await s.close(); await x.t.cleanup();
  });
  it('one park overwritten with a copy of the other: the copy is rejected when its place is reached, never applied at the wrong place', async () => {
    const x = await setup();
    fs.writeFileSync(x.pb, fs.readFileSync(x.pa));             // the line-12 park now holds the line-8 park's lines
    const s = await open(x.t.dir);
    await s.append(V(1), 0, 5, x.fill);                         // lines 5-7: the line-8 park applies (it is genuine), head 11
    await s.append(V(1), 0, 11, mk('gap', 1));                  // head 12: the file named 12 is reached
    const h = await s.head(V(1));
    expect(h.lines).toBe(12);                                   // the old store answered 15 with A's lines at 12-14
    expect((await s.rejectedList(V(1))).length).toBe(1);
    await s.close(); await x.t.cleanup();
  });
  it('a park whose id matches its name but whose lines are others (a forged hash) is rejected: the line hash is checked against the lines', async () => {
    const x = await setup();
    const forged = sealEnv({ role: 'park', version: keyOf(V(1)), id: parkId(x.names[0]) }, frameLines(x.B));   // sealed with A's name, holding B's lines
    fs.writeFileSync(x.pa, forged);
    const s = await open(x.t.dir);
    await s.append(V(1), 0, 5, x.fill);
    expect((await s.head(V(1))).lines).toBe(8);
    expect((await s.rejectedList(V(1))).length).toBe(1);
    await s.close(); await x.t.cleanup();
  });
  it('a park sealed for ANOTHER version or as ANOTHER kind is rejected, never applied', async () => {
    const x = await setup();
    fs.writeFileSync(x.pa, sealEnv({ role: 'park', version: keyOf(V(2)), id: parkId(x.names[0]) }, frameLines(x.A)));
    fs.writeFileSync(x.pb, sealEnv({ role: 'tail', version: keyOf(V(1)), id: parkId(x.names[1]) }, frameLines(x.B)));
    const s = await open(x.t.dir);
    await s.append(V(1), 0, 5, x.fill); await s.append(V(1), 0, 8, mk('Q', 4));
    const h = await s.head(V(1));
    expect(h.lines).toBe(12);
    await s.append(V(1), 0, 12, mk('R', 1));                    // reaching the second one
    expect((await s.rejectedList(V(1))).length).toBe(2);
    await s.close(); await x.t.cleanup();
  });
});

describe('F3 a whole chat folder put back is reported, never silent, nothing is deleted', () => {
  const copyDir = (a: string, b: string) => fs.cpSync(a, b, { recursive: true });
  async function setup() {
    const t = await tmpRoot('r5-f3-');
    const s = await open(t.dir);
    const L = mk('r', 30);
    await s.append(V(1), 0, 0, L.slice(0, 12)); await s.close();
    const snap = path.join(t.dir, '..', path.basename(t.dir) + '-snap'); copyDir(vdir(t.dir), snap);          // the backup: an hour ago
    const s2 = await open(t.dir); await s2.append(V(1), 0, 12, L.slice(12)); await s2.close();              // later work, 30 lines
    return { t, L, snap };
  }
  it('the folder restored as it was: the head is behind, and that is REPORTED with both numbers; nothing is deleted or cut', async () => {
    const { t, L, snap } = await setup();
    fs.rmSync(vdir(t.dir), { recursive: true }); copyDir(snap, vdir(t.dir));
    const before = fs.readdirSync(vdir(t.dir)).sort();
    const s = await open(t.dir);
    const h = await s.head(V(1));
    expect(h.lines).toBe(12);
    expect(h.rolledBack).toEqual({ from: 12, had: 30 });
    expect(h.damagedFromLine).toBe(12);                       // the existing damage channel: lines from 12 on are wanted
    expect(await readAll(s, L.slice(0, 12))).toBe('.'.repeat(12));
    for (const n of before) expect(fs.existsSync(path.join(vdir(t.dir), n)), n).toBe(true);                // nothing deleted (an open may add its scrub mark)
    expect(fs.existsSync(path.join(vdir(t.dir), 'torn'))).toBe(false); expect(fs.existsSync(path.join(vdir(t.dir), 'rejected'))).toBe(false);
    // the refetch fills the gap and the report ends
    await s.append(V(1), 0, 12, L.slice(12));
    const h2 = await s.head(V(1));
    expect(h2.lines).toBe(30); expect(h2.rolledBack).toBeNull(); expect(h2.damagedFromLine).toBeNull();
    await s.close(); fs.rmSync(snap, { recursive: true }); await t.cleanup();
  });
  it('a missing, damaged, foreign or older high-water record is harmless: it can only under-report', async () => {
    const { t, L, snap } = await setup();
    fs.rmSync(vdir(t.dir), { recursive: true }); copyDir(snap, vdir(t.dir));
    const hw = hwPath(t.dir, keyOf(V(1)));
    const good = fs.readFileSync(hw);
    for (const damage of [() => fs.unlinkSync(hw), () => fs.writeFileSync(hw, Buffer.alloc(2048)), () => fs.truncateSync(hw, 100)]) {
      fs.writeFileSync(hw, good); damage();
      const s = await open(t.dir);
      const h = await s.head(V(1));
      expect(h.lines).toBe(12); expect(h.rolledBack).toBeNull(); expect(h.damagedFromLine).toBeNull();
      expect(await readAll(s, L.slice(0, 12))).toBe('.'.repeat(12));
      await s.close();
    }
    fs.rmSync(snap, { recursive: true }); await t.cleanup();
  });
  it('another version\'s record put in its place is foreign: no report', async () => {
    const { t, snap } = await setup();
    const s0 = await open(t.dir, opts, V(2)); await s0.append(V(2), 0, 0, mk('o', 40)); await s0.close();
    fs.rmSync(vdir(t.dir), { recursive: true }); copyDir(snap, vdir(t.dir));
    fs.copyFileSync(hwPath(t.dir, keyOf(V(2))), hwPath(t.dir, keyOf(V(1))));
    const s = await open(t.dir);
    expect((await s.head(V(1))).rolledBack).toBeNull();
    await s.close(); fs.rmSync(snap, { recursive: true }); await t.cleanup();
  });
  it('a deliberate fork and a deliberate set-aside are never reported as rollbacks', async () => {
    const t = await tmpRoot('r5-f3b-');
    const s = await open(t.dir, { ...opts, chunkBytes: 100000 });
    await s.append(V(1), 0, 0, mk('c', 20)); await s.close();
    const s1 = await open(t.dir, { ...opts, chunkBytes: 100000 });
    await s1.forkVersion(V(1), 10, V(2)); await s1.close();
    const s2 = await open(t.dir, { ...opts, chunkBytes: 100000 });
    expect((await s2.head(V(2))).rolledBack).toBeNull(); expect((await s2.head(V(2))).lines).toBe(10);
    expect((await s2.head(V(1))).rolledBack).toBeNull(); expect((await s2.head(V(1))).lines).toBe(20);
    await s2.setAsideDamaged(V(1)); await s2.close();
    const s3 = await ChatStore.open(t.dir, { ...opts, chunkBytes: 100000 });
    await expect(s3.head(V(1))).rejects.toMatchObject({ code: 'damaged' });
    expect((await s3.head(V(2))).rolledBack).toBeNull();
    await s3.close(); await t.cleanup();
  });
  it('the record is raised every HW_EVERY lines and at close, so a rollback of more than that is seen', async () => {
    const t = await tmpRoot('r5-f3c-');
    const s = await open(t.dir, { ...opts, chunkBytes: 1 << 20 });
    await s.append(V(1), 0, 0, mk('h', HW_EVERY - 1));
    expect(fs.existsSync(hwPath(t.dir, keyOf(V(1))))).toBe(false);            // not yet: one write per HW_EVERY lines, not per append
    await s.append(V(1), 0, HW_EVERY - 1, mk('h2', 1));
    expect(fs.existsSync(hwPath(t.dir, keyOf(V(1))))).toBe(true);
    await s.close(); await t.cleanup();
  });
});

describe('the high-water record names its own points', () => {
  it('a head that falls BETWEEN two recorded points is still reported, using the nearest point below it', async () => {
    const t = await tmpRoot('r5-hw-');
    const L = mk('w', 3 * HW_EVERY + 40);
    let s = await open(t.dir, { ...opts, chunkBytes: 1 << 20 });
    await s.append(V(1), 0, 0, L.slice(0, HW_EVERY + 10)); await s.close();                      // point at HW_EVERY (during the append) and again at close
    const snap = path.join(t.dir, '..', path.basename(t.dir) + '-hwsnap'); fs.cpSync(vdir(t.dir), snap, { recursive: true });
    s = await open(t.dir, { ...opts, chunkBytes: 1 << 20 }); await s.append(V(1), 0, HW_EVERY + 10, L.slice(HW_EVERY + 10)); await s.close();
    fs.rmSync(vdir(t.dir), { recursive: true }); fs.cpSync(snap, vdir(t.dir), { recursive: true });
    s = await open(t.dir, { ...opts, chunkBytes: 1 << 20 });
    const h = await s.head(V(1));
    expect(h.lines).toBe(HW_EVERY + 10); expect(h.rolledBack).toEqual({ from: HW_EVERY + 10, had: L.length });
    await s.close(); fs.rmSync(snap, { recursive: true }); await t.cleanup();
  });
  it('a DIFFERENT history written under the same version id (the folder gone) contradicts the high-water record and retires the id (review 9 F1)', async () => {
    const t = await tmpRoot('r5-hw2-');
    let s = await open(t.dir, { ...opts, chunkBytes: 1 << 20 }); await s.append(V(1), 0, 0, mk('p', 256)); await s.append(V(1), 0, 256, mk('p2', 44)); await s.close();   // the record says 300 lines
    fs.rmSync(vdir(t.dir), { recursive: true });                                                  // the folder is gone, a DIFFERENT 280-line history of the same version is written
    s = await open(t.dir, { ...opts, chunkBytes: 1 << 20 });
    expect(await s.append(V(1), 0, 0, mk('other', 280))).toBe('ok');                              // below the recorded 300: nothing to compare with yet
    await s.close();
    s = await ChatStore.open(t.dir, { ...opts, chunkBytes: 1 << 20 });
    await expect(s.head(V(1))).rejects.toMatchObject({ code: 'damaged' });                       // another chain value than the record at the same line: not this version's lines, retired and kept in aside/
    expect(fs.readdirSync(path.join(t.dir, 'aside')).length).toBe(1);
    await s.close(); await t.cleanup();
  });
});

describe('each identity check can be killed on its own (the second layer that also catches the fault does not hide the first)', () => {
  it('a park with the SAME lines at ANOTHER position is rejected by its sealed id alone (the line hash in the name still matches)', async () => {
    const t = await tmpRoot('r5-iso1-');
    const same = mk('SAME', 2);
    let s = await open(t.dir); await s.append(V(1), 0, 0, mk('b', 5)); await s.append(V(1), 0, 8, same); await s.append(V(1), 0, 20, same);   // identical lines, two positions
    await s.close();
    const pd = path.join(vdir(t.dir), 'parked'); const [n8, n20] = parkFiles(t.dir);
    fs.copyFileSync(path.join(pd, n8), path.join(pd, n20));        // the position-20 park now says "position 8" inside, with a valid checksum and a matching line hash
    s = await open(t.dir);
    await s.append(V(1), 0, 5, mk('fill', 3)); await s.append(V(1), 0, 10, mk('g', 10));       // head 20: the file named 20 is reached
    expect((await s.head(V(1))).lines).toBe(20);
    expect((await s.rejectedList(V(1))).length).toBe(1);
    await s.close(); await t.cleanup();
  });
  it('an index of ANOTHER version in an EMPTY version is refused by its header tag alone (the checkpoint says 0 lines and cannot contradict it)', async () => {
    const t = await tmpRoot('r5-iso2-');
    let s = await open(t.dir, opts, V(2)); await s.append(V(2), 0, 0, mk('o', 6)); await s.close();
    s = await open(t.dir); await s.close();                                                   // version 1: registered, no lines
    fs.copyFileSync(path.join(vdir(t.dir, V(2)), 'index.bin'), path.join(vdir(t.dir), 'index.bin'));
    s = await open(t.dir);
    const h = await s.head(V(1));
    expect(h.lines).toBe(0); expect(h.damagedFromLine).toBeNull();
    await s.append(V(1), 0, 0, mk('mine', 3)); expect((await s.head(V(1))).lines).toBe(3);
    await s.close(); await t.cleanup();
  });
});

describe('an older, SHORTER index', () => {
  it('an index with fewer records than the checkpoint names is re-derived from the bodies, never walked past its end', async () => {
    const t = await tmpRoot('r5-short-');
    const L = mk('y', 21);
    let s = await open(t.dir); await s.append(V(1), 0, 0, L.slice(0, 6)); await s.close();
    const ix = path.join(vdir(t.dir), 'index.bin'); const old = fs.readFileSync(ix);              // 6 records
    s = await open(t.dir); for (let i = 6; i < 21; i += 3) await s.append(V(1), 0, i, L.slice(i, i + 3)); await s.close();
    fs.writeFileSync(ix, old);                                                                    // and an OLDER, shorter index (6 records) comes back
    s = await open(t.dir);
    expect((await s.head(V(1))).lines).toBe(21);
    expect(await readAll(s, L)).toBe('.'.repeat(21));
    await s.close(); await t.cleanup();
  });
});

