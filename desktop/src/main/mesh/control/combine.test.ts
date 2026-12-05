// Combining chats two devices already both hold (combine.ts + decide.ts, design 5.4 rules 5/6/9, 2.4, 2.7). Real signed entries, real roster, real decide.
// Copies are modelled as a list of conversation lines (symbols) with bookkeeping noise that only changes the RAW chain.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { identityFromSecrets, type DeviceIdentity } from '../crypto/identity';
import { RosterVerifier, makeAddEntry, makeGenesisEntry, encodeEntry, seenForNextEntry, type SignedEntry } from '../crypto/roster';
import { makeEntry, readStored, type NewEntry } from './entries';
import { decide, type Decision, type DecisionTools } from './decide';
import { planRelation, relatedPairs, convHeadOf } from './combine';
import { rosterView } from './roster-view';
import type { ParsedEntry } from './fold';

const CHAT = 'synthetic:combine';
const ident = (n: number): DeviceIdentity => identityFromSecrets(Buffer.alloc(32, n), Buffer.alloc(32, n + 50));
const DEVS = [1, 2, 3, 4, 5].map(ident);
const hexId = (d: DeviceIdentity): string => d.deviceId.toString('hex');
const sha = (a: Buffer | string, b: string): string => createHash('sha256').update(a).update(b).digest('hex');
const SEED = sha('seed', CHAT);

function roster(devs: DeviceIdentity[]) {
  const v = new RosterVerifier('first-admitted'); const list: SignedEntry[] = [];
  const push = (e: SignedEntry): void => { v.add(e); list.push(e); };
  push(makeGenesisEntry(devs[0], 'a', 'test', 1));
  for (const d of devs.slice(1)) push(makeAddEntry(devs[0], { name: 'x', platform: 'test', signKey: d.signKey, agreeKey: d.agreeKey }, seenForNextEntry(list, devs[0].deviceId), 2));
  return rosterView(v, list);
}

/** One device's copy of the chat: its conversation lines, plus how many bookkeeping lines it has (only the RAW chain sees those). */
interface Copy { dev: DeviceIdentity; conv: string[]; noise: number }
/** conversation chain value after k lines of this copy */
const convAt = (c: Copy, k: number): string | null => { if (k > c.conv.length) return null; let h = SEED; for (let i = 0; i < k; i++) h = sha(h, c.conv[i]); return h; };
const rawHead = (c: Copy): { segment: number; lines: number; hash: string } => ({ segment: 0, lines: c.conv.length + c.noise, hash: sha(SEED, c.conv.join(',') + '#' + c.noise + '#' + c.dev.deviceId.toString('hex')) });

class Log {
  all: ParsedEntry[] = []; at = 0;
  mk(who: DeviceIdentity, n: NewEntry, seen: ParsedEntry[] | 'all' = 'all'): ParsedEntry {
    const cited = seen === 'all' ? this.tips() : seen;
    const e = makeEntry(who, CHAT, n, cited.map((p) => Buffer.from(p.idHex, 'hex')), 1_000 + this.at++);
    const { entry, body } = readStored(encodeEntry(e));
    const p: ParsedEntry = { entry, idHex: entry.id.toString('hex'), seenHex: entry.seen.map((s) => s.toString('hex')), body };
    this.all.push(p); return p;
  }
  tips(): ParsedEntry[] { const cited = new Set(this.all.flatMap((p) => p.seenHex)); return this.all.filter((p) => !cited.has(p.idHex)); }
}

const claimOf = (c: Copy, o: { ran?: boolean; withConv?: boolean } = {}): NewEntry => ({
  kind: 'claim', host: c.dev.deviceId, ranHere: o.ran ? c.dev.deviceId : null, head: rawHead(c),
  ...(o.withConv === false ? {} : { conv: convHeadOf({ conversationLines: c.conv.length, conversationHash: convAt(c, c.conv.length) as string, conversationChainStale: false }) }),
});

/** Every device runs the relation duty until nothing more is written (what HostChange.relations does in the service). Returns how many relations were written. */
async function settle(l: Log, copies: Copy[], r: ReturnType<typeof roster>): Promise<number> {
  let written = 0;
  for (let round = 0; round < 40; round++) {
    let wrote = false;
    for (const c of copies) {
      const d = decide(CHAT, l.all, r);
      const mv = d.versions[d.main];
      if (!mv?.pending || !mv.candidates) continue;
      const byId = new Map(l.all.map((e) => [e.idHex, e]));
      const have = relatedPairs(l.all);
      const cands = [...mv.candidates].sort();
      for (let i = 0; i < cands.length; i++) for (let j = i + 1; j < cands.length; j++) {
        if (have.has([cands[i], cands[j]].join('|'))) continue;
        const plan = await planRelation(byId.get(cands[i]) as ParsedEntry, byId.get(cands[j]) as ParsedEntry, hexId(c.dev), async (n) => convAt(c, n));
        if (plan.kind !== 'write') continue;
        l.mk(c.dev, { kind: 'relation', ...plan.relation }); wrote = true; written++;
        have.add([cands[i], cands[j]].join('|'));
      }
    }
    if (!wrote) break;
  }
  return written;
}
const shuffled = <T,>(a: T[], seed: number): T[] => { const b = [...a]; let s = seed + 1; for (let i = b.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) & 0x7fffffff; const j = s % (i + 1); [b[i], b[j]] = [b[j], b[i]]; } return b; };
const shown = (d: Decision): string[] => Object.keys(d.versions);
const summary = (d: Decision & DecisionTools): string => JSON.stringify({ main: d.main, versions: Object.fromEntries(Object.entries(d.versions).map(([k, v]) => [k, [v.host, v.hostEntry, v.pending]])), status: Object.fromEntries(Object.entries(d.status).sort()), relVoid: Object.fromEntries(Object.entries(d.relVoid).sort()) });
const lines = (n: number, tag = 'm'): string[] => Array.from({ length: n }, (_, i) => `${tag}${i}`);

describe('combining copies of one chat that two devices both hold', () => {
  const [A, B, C] = DEVS;
  const r = roster(DEVS);

  it('IDENTICAL conversation with different bookkeeping: one chat, one version, nothing pending, the other claim absorbed', async () => {
    const l = new Log(); const a: Copy = { dev: A, conv: lines(6), noise: 0 }; const b: Copy = { dev: B, conv: lines(6), noise: 4 };
    l.mk(A, claimOf(a), []); l.mk(B, claimOf(b), []);
    // without combining the raw heads differ: the original rule would call these two versions
    expect(await settle(l, [a, b], r)).toBe(1);
    const d = decide(CHAT, l.all, r);
    expect(shown(d)).toEqual([d.main]); expect(d.versions[d.main].pending).toBe(false);
    expect(Object.values(d.status).filter((s) => s === 'loser')).toHaveLength(1);
    expect(d.control.hostConflict).toBeFalsy();
  });
  it('identical copies: the claim marked ran-here hosts; otherwise the lower claim id (content only, same on every device)', async () => {
    const l = new Log(); const a: Copy = { dev: A, conv: lines(3), noise: 0 }; const b: Copy = { dev: B, conv: lines(3), noise: 2 };
    l.mk(A, claimOf(a), []); l.mk(B, claimOf(b, { ran: true }), []);
    await settle(l, [a, b], r);
    expect(decide(CHAT, l.all, r).versions[CHAT].host).toBe(hexId(B));
    const l2 = new Log(); const a2 = l2.mk(A, claimOf(a), []); const b2 = l2.mk(B, claimOf(b), []);
    await settle(l2, [a, b], r);
    expect(decide(CHAT, l2.all, r).versions[CHAT].hostEntry).toBe([a2.idHex, b2.idHex].sort()[0]);
  });
  it('PREFIX: the longer copy stands and hosts; the shorter is absorbed, whichever device holds it', async () => {
    for (const swap of [false, true]) {
      const l = new Log(); const long: Copy = { dev: swap ? B : A, conv: lines(9), noise: 1 }; const short: Copy = { dev: swap ? A : B, conv: lines(4), noise: 5 };
      l.mk(long.dev, claimOf(long), []); l.mk(short.dev, claimOf(short), []);
      await settle(l, [long, short], r);
      const d = decide(CHAT, l.all, r);
      expect(shown(d)).toHaveLength(1); expect(d.versions[d.main].host).toBe(hexId(long.dev));
    }
  });
  it('DIFFER after a common start: exactly two versions, listed together, nothing pending', async () => {
    const l = new Log(); const a: Copy = { dev: A, conv: [...lines(4), 'x1', 'x2'], noise: 0 }; const b: Copy = { dev: B, conv: [...lines(4), 'y1'], noise: 0 };
    l.mk(A, claimOf(a), []); l.mk(B, claimOf(b), []);
    await settle(l, [a, b], r);
    const d = decide(CHAT, l.all, r);
    expect(shown(d)).toHaveLength(2); expect(Object.values(d.versions).some((v) => v.pending)).toBe(false);
  });
  it('same length but different content is two versions, not identical', async () => {
    const l = new Log(); const a: Copy = { dev: A, conv: ['a', 'b'], noise: 0 }; const b: Copy = { dev: B, conv: ['a', 'c'], noise: 0 };
    l.mk(A, claimOf(a), []); l.mk(B, claimOf(b), []); await settle(l, [a, b], r);
    expect(shown(decide(CHAT, l.all, r))).toHaveLength(2);
  });
  it('without a relation the chat is `checking` (pending), never a guess; only the author of the longer copy can write it', async () => {
    const l = new Log(); const a: Copy = { dev: A, conv: lines(5), noise: 0 }; const b: Copy = { dev: B, conv: lines(2), noise: 0 };
    const ca = l.mk(A, claimOf(a), []); const cb = l.mk(B, claimOf(b), []);
    expect(decide(CHAT, l.all, r).versions[CHAT].pending).toBe(true);
    expect((await planRelation(ca, cb, hexId(B), async (n) => convAt(b, n))).kind).toBe('not-mine');   // the shorter copy's device does not speak
    expect((await planRelation(ca, cb, hexId(A), async (n) => convAt(a, n))).kind).toBe('write');
  });
  it('a device only signs what it verified: its own copy rolled back, stale or missing means it writes nothing', async () => {
    const a: Copy = { dev: A, conv: lines(5), noise: 0 }; const b: Copy = { dev: B, conv: lines(2), noise: 0 };
    const l = new Log(); const ca = l.mk(A, claimOf(a), []); const cb = l.mk(B, claimOf(b), []);
    expect(await planRelation(ca, cb, hexId(A), async () => null)).toEqual({ kind: 'cannot-verify', why: 'no-own-copy' });
    const rolled: Copy = { dev: A, conv: ['zzz', ...lines(4)], noise: 0 };   // this device's copy no longer matches what its claim said
    expect(await planRelation(ca, cb, hexId(A), async (n) => convAt(rolled, n))).toEqual({ kind: 'cannot-verify', why: 'own-copy-differs' });
    expect(convHeadOf({ conversationLines: 3, conversationHash: 'x', conversationChainStale: true })).toBeUndefined();   // a stale chain puts no `conv` on a claim
  });
  it('claims without a conversation head (older or stale) are left to the raw-chain rule, and a conversation relation naming them is ignored', async () => {
    const a: Copy = { dev: A, conv: lines(3), noise: 0 }; const b: Copy = { dev: B, conv: lines(3), noise: 0 };
    const l = new Log(); const ca = l.mk(A, claimOf(a, { withConv: false }), []); const cb = l.mk(B, claimOf(b), []);
    expect((await planRelation(ca, cb, hexId(A), async (n) => convAt(a, n))).kind).toBe('raw');
    l.mk(B, { kind: 'relation', a: ca.idHex, b: cb.idHex, prefix: true, basis: 'conversation' });   // hostile: cannot order a copy that has no conversation head
    expect(decide(CHAT, l.all, r).versions[CHAT].pending).toBe(true);
  });
  it('a lying relation cannot make the chat appear settled in a way other devices disagree on: two relations for one pair, the lower id wins on every device', async () => {
    const a: Copy = { dev: A, conv: lines(3), noise: 0 }; const b: Copy = { dev: B, conv: lines(3), noise: 1 };
    const l = new Log(); const ca = l.mk(A, claimOf(a), []); const cb = l.mk(B, claimOf(b), []);
    l.mk(A, { kind: 'relation', a: ca.idHex, b: cb.idHex, prefix: true, basis: 'conversation' }, [ca, cb]); l.mk(B, { kind: 'relation', a: ca.idHex, b: cb.idHex, prefix: false, basis: 'conversation' }, [ca, cb]);
    const ref = summary(decide(CHAT, l.all, r));
    for (let s = 0; s < 20; s++) expect(summary(decide(CHAT, shuffled([...l.all, ...l.all], s), r))).toBe(ref);
  });
  it('a later delete, rename-free takeover and restore behave as on any other chat after combining', async () => {
    const a: Copy = { dev: A, conv: lines(6), noise: 0 }; const b: Copy = { dev: B, conv: lines(6), noise: 3 };
    const l = new Log(); l.mk(A, claimOf(a), []); l.mk(B, claimOf(b), []); await settle(l, [a, b], r);
    const d0 = decide(CHAT, l.all, r);     const del = l.mk(C, { kind: 'deleted', version: d0.versions[d0.main].stableId });
    expect(decide(CHAT, l.all, r).versions[CHAT].deleted).toBe(true);
    l.mk(C, { kind: 'restored', deleted: del.idHex });
    expect(decide(CHAT, l.all, r).versions[CHAT].deleted).toBe(false);
    const hostDev = d0.versions[d0.main].host === hexId(A) ? A : B;
    const other = hostDev === A ? B : A;
    // WHY every claim as parent: a takeover names the host entry it takes over AND every host entry of its own device still at a tip (rule 4), the absorbed claim included
    l.mk(other, { kind: 'takeover', parent: l.all.filter((e) => e.body?.kind === 'claim').map((e) => e.idHex), to: other.deviceId, segment: 0, atLines: 2, atHash: sha('t', 'x'), reason: 'chip', knowing: false });
    const d1 = decide(CHAT, l.all, r);
    expect(d1.versions[CHAT].host).toBe(hexId(other)); expect(d1.versions[CHAT].pending).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------- fuzz
function rng(seed: number): () => number { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0x100000000; }; }

describe('fuzz: 2-5 devices hold random prefixes and divergences of the same chats', () => {
  const RUNS = Number(process.env.MESH_COMBINE_FUZZ ?? 120);
  it('every device decides the same, in any order, with duplicates; identical and prefix copies end as ONE visible chat, divergent as exactly the number of maximal distinct copies', async () => {
    for (let run = 0; run < RUNS; run++) {
      const rnd = rng(run * 7919 + 13);
      const n = 2 + Math.floor(rnd() * 4);
      const devs = DEVS.slice(0, n); const r = roster(devs);
      // a trunk, then each device takes a prefix of it, sometimes extended by its own divergent tail (shared tails across devices test "identical" too)
      const trunk = lines(1 + Math.floor(rnd() * 8), 't');
      const tails = [lines(3, 'p'), lines(3, 'q')];
      const copies: Copy[] = devs.map((dev) => {
        const cut = Math.floor(rnd() * (trunk.length + 1));
        let conv = trunk.slice(0, cut);
        const kind = rnd();
        if (cut === trunk.length && kind < 0.4) conv = [...conv, ...tails[Math.floor(rnd() * 2)].slice(0, 1 + Math.floor(rnd() * 3))];
        return { dev, conv, noise: Math.floor(rnd() * 5) };
      }).filter((c) => c.conv.length > 0);
      if (copies.length < 2) continue;
      const l = new Log();
      for (const c of copies) l.mk(c.dev, claimOf(c, { ran: rnd() < 0.3 }), []);
      await settle(l, copies, r);
      const base = decide(CHAT, l.all, r);
      // expected: the number of distinct maximal conversations (a conversation that is a prefix of another, or equal to another, is absorbed)
      const seqs = [...new Set(copies.map((c) => c.conv.join(',')))];
      const isPrefix = (x: string, y: string): boolean => y === x || y.startsWith(x + ',');
      const maximal = seqs.filter((x) => !seqs.some((y) => y !== x && isPrefix(x, y)));
      expect(Object.values(base.versions).some((v) => v.pending), `run ${run} pending`).toBe(false);
      expect(shown(base).length, `run ${run} versions`).toBe(maximal.length);
      // every version is hosted by a device that holds a maximal copy: the full longest content is reachable from its host
      for (const v of Object.values(base.versions)) { const hc = copies.find((c) => hexId(c.dev) === v.host) as Copy; expect(maximal, `run ${run} host`).toContain(hc.conv.join(',')); }
      // nothing is ever deleted: every claim is still held and every absorbed one is named by `relVoid` or stands as a host
      expect(Object.keys(base.status).length, `run ${run} claims`).toBe(copies.length);
      const ref = summary(base);
      // every device, any arrival order, duplicates: the same answer
      for (let s = 0; s < 6; s++) {
        const mix = shuffled([...l.all, ...l.all.filter(() => rnd() < 0.5)], run * 31 + s);
        expect(summary(decide(CHAT, mix, r)), `run ${run} order ${s}`).toBe(ref);
      }
    }
  }, 600_000);
  it('the harness can fail: with the raw rule alone (no conversation relations) identical-but-noisy copies are wrongly two versions', async () => {
    const a: Copy = { dev: DEVS[0], conv: lines(4), noise: 0 }; const b: Copy = { dev: DEVS[1], conv: lines(4), noise: 3 };
    const r = roster(DEVS); const l = new Log(); const ca = l.mk(a.dev, claimOf(a), []); const cb = l.mk(b.dev, claimOf(b), []);
    // the OLD duty: compare raw heads (they differ because of the bookkeeping lines)
    l.mk(b.dev, { kind: 'relation', a: ca.idHex, b: cb.idHex, prefix: false });
    expect(shown(decide(CHAT, l.all, r))).toHaveLength(2);
  });
});
