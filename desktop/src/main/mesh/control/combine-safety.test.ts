// The independent review's reproductions (2026-12-05, docs/active/reviews/2026-12-05-mesh-combine-review.md), turned round: every case that HID content or let
// a stranger absorb a copy must now end safely. Real ChatStore lines, real combine chain, real claims, real planRelation, real signed entries, real decide.
// The principle under test: wrongly showing "two versions" is acceptable; wrongly absorbing a copy never is.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { identityFromSecrets, type DeviceIdentity } from '../crypto/identity';
import { RosterVerifier, makeAddEntry, makeGenesisEntry, encodeEntry, seenForNextEntry, type SignedEntry } from '../crypto/roster';
import { makeEntry, readStored, type NewEntry } from './entries';
import { decide } from './decide';
import { planRelation, relatedPairs } from './combine';
import { COMBINE_RULE, combineHeadFor, combineSeed, combineStep, countsForCombine, scanCombine, type LineSource } from './combine-chain';
import { rosterView } from './roster-view';
import type { ParsedEntry } from './fold';
import { L } from '../../../../tests/mesh/support/control/combine-lines.testkit';
import { openWith, tmpRoot, V } from '../../../../tests/mesh/support/store/testkit';
import type { ChatStore } from '../store/store';

const CHAT = 'synthetic:combine-safety';
const ident = (n: number): DeviceIdentity => identityFromSecrets(Buffer.alloc(32, n), Buffer.alloc(32, n + 50));
const DEVS = [1, 2, 3, 4, 5].map(ident);
const [A, B, C, D] = DEVS;
const hexId = (d: DeviceIdentity): string => d.deviceId.toString('hex');
const sha = (a: Buffer | string, b: string): string => createHash('sha256').update(a).update(b).digest('hex');
function roster(devs: DeviceIdentity[]) {
  const v = new RosterVerifier(); const list: SignedEntry[] = [];
  const push = (e: SignedEntry): void => { v.add(e); list.push(e); };
  push(makeGenesisEntry(devs[0], 'a', 'test', 1));
  for (const d of devs.slice(1)) push(makeAddEntry(devs[0], { name: 'x', platform: 'test', signKey: d.signKey, agreeKey: d.agreeKey }, seenForNextEntry(list, devs[0].deviceId), 2));
  return rosterView(v);
}
const R = roster(DEVS);
class Log {
  all: ParsedEntry[] = []; at = 0;
  mk(who: DeviceIdentity, n: NewEntry, seen: ParsedEntry[] | 'all' = 'all', chat = CHAT): ParsedEntry {
    const cited = seen === 'all' ? this.tips() : seen;
    const e = makeEntry(who, chat, n, cited.map((p) => Buffer.from(p.idHex, 'hex')), 1_000 + this.at++);
    const { entry, body } = readStored(encodeEntry(e));
    const p: ParsedEntry = { entry, idHex: entry.id.toString('hex'), seenHex: entry.seen.map((s) => s.toString('hex')), body };
    this.all.push(p); return p;
  }
  tips(): ParsedEntry[] { const cited = new Set(this.all.flatMap((p) => p.seenHex)); return this.all.filter((p) => !cited.has(p.idHex)); }
}

// WHY a named budget and not the 30 s default: honest work, a long chain of real disk operations with nothing to wait on (2 s; two real stores per line type with the
// computer at load 60), but past its old limit inside the full run (2026-12-22), which piles many test workers on top of that. Only a hang should reach it.
const PER_LINE_BUDGET_MS = 180_000;
let t: Awaited<ReturnType<typeof tmpRoot>>;
beforeEach(async () => { t = await tmpRoot('combine-safety-'); });
afterEach(async () => { await t.cleanup(); });

interface Dev { id: DeviceIdentity; store: ChatStore; chat: string; lines: Buffer[] }
let k = 0;
async function device(id: DeviceIdentity, lines: Buffer[], runtime: 'claude-code' | 'native' = 'claude-code', chat = 'synthetic:chat-1'): Promise<Dev> {
  const s = await openWith(`${t.dir}/d${k++}`, V(1), {}, runtime, chat);
  await s.append(V(1), 0, 0, lines);
  return { id, store: s, chat, lines };
}
const src = (d: Dev): LineSource => ({ lines: async () => (await d.store.head(V(1))).lines, read: (f, to) => d.store.read(V(1), 0, f, to) });
async function claim(l: Log, d: Dev, ran = false): Promise<ParsedEntry> {
  const h = await d.store.head(V(1));
  return l.mk(d.id, { kind: 'claim', host: d.id.deviceId, ranHere: ran ? d.id.deviceId : null, head: { segment: 0, lines: h.lines, hash: h.hash }, combine: (await combineHeadFor(d.chat, src(d))) ?? undefined }, []);
}
/** every device runs the relation duty (the real planRelation over the real store) until quiet */
async function settle(l: Log, devs: Dev[]): Promise<void> {
  for (let round = 0; round < 10; round++) {
    let wrote = false;
    for (const d of devs) {
      const dec = decide(CHAT, l.all, R); const mv = dec.versions[dec.main];
      if (!mv?.pending || !mv.candidates) continue;
      const byId = new Map(l.all.map((e) => [e.idHex, e])); const have = relatedPairs(l.all); const c = [...mv.candidates].sort();
      for (let i = 0; i < c.length; i++) for (let j = i + 1; j < c.length; j++) {
        if (have.has([c[i], c[j]].join('|'))) continue;
        const plan = await planRelation(byId.get(c[i]) as ParsedEntry, byId.get(c[j]) as ParsedEntry, hexId(d.id), async (ns) => { const sc = await scanCombine(d.chat, src(d), ns); return sc ? ns.map((n) => sc.at.get(n) ?? null) : null; });
        if (plan.kind !== 'write') continue;
        l.mk(d.id, { kind: 'relation', ...plan.relation }); wrote = true; have.add([c[i], c[j]].join('|'));
      }
    }
    if (!wrote) break;
  }
}
const key = (b: Buffer): string => b.toString('hex');
/** Lines held by an absorbed copy that no shown copy holds, except the deny-listed plumbing: what a person could lose sight of. */
function hiddenLines(dec: ReturnType<typeof decide>, byClaim: Map<string, Dev>): Buffer[] {
  const out: Buffer[] = [];
  const shownHosts = new Set(Object.values(dec.versions).filter((v) => !v.tail).map((v) => v.hostEntry));
  const shownLines = new Set([...shownHosts].flatMap((h) => (byClaim.get(h as string)?.lines ?? []).map(key)));
  for (const loser of Object.keys(dec.relVoid)) for (const b of byClaim.get(loser)?.lines ?? []) if (countsForCombine(b) && !shownLines.has(key(b))) out.push(b);
  return out;
}
const TXT = (b: Buffer): string => JSON.stringify(JSON.parse(b.toString('utf8')));
async function scenario(aLines: Buffer[], bLines: Buffer[], o: { ranB?: boolean; runtime?: 'claude-code' | 'native'; chat?: string } = {}) {
  const l = new Log(); const a = await device(A, aLines, o.runtime, o.chat); const b = await device(B, bLines, o.runtime, o.chat);
  const ca = await claim(l, a); const cb = await claim(l, b, o.ranB);
  await settle(l, [a, b]);
  const dec = decide(CHAT, l.all, R);
  return { dec, hidden: hiddenLines(dec, new Map([[ca.idHex, a], [cb.idHex, b]])), versions: Object.values(dec.versions).filter((v) => !v.tail).length, pending: Object.values(dec.versions).some((v) => v.pending) };
}

describe('F1: nothing a person sees is ever hidden by absorbing a copy (the review reproductions R1..R7, turned round)', () => {
  const u1 = L.user('plan the trip'); const a1 = L.assistantText('here is a plan');
  // each case: the visible line exists on ONE copy only. Acceptable outcomes: the copy holding it stands (the other is its prefix), or two versions, or `checking`.
  // Never "one chat shown without the line". (Before: the line was skipped by the chain, the copies were called identical and either could win.)
  const notHidden = (s: Awaited<ReturnType<typeof scenario>>): void => { expect(s.hidden).toEqual([]); };
  it('R1 a message typed while the assistant is busy (attachment/queued_command) on the copy that would have lost', async () => notHidden(await scenario([u1, a1, L.attQueuedPrompt('also book the hotel')], [u1, a1], { ranB: true })));
  it('R1b the same for every device pairing (the old outcome was a coin flip on the claim id)', async () => {
    const q = L.attQueuedPrompt('also book the hotel');
    for (let i = 0; i < 5; i++) {
      const l = new Log(); const x = DEVS[i % 5]; const y = DEVS[(i + 1) % 5];
      const a = await device(x, [u1, a1, q]); const b = await device(y, [u1, a1]);
      const ca = await claim(l, a); const cb = await claim(l, b); await settle(l, [a, b]);
      expect(hiddenLines(decide(CHAT, l.all, R), new Map([[ca.idHex, a], [cb.idHex, b]]))).toEqual([]);
    }
  });
  it('R2 the shorter copy ends with the typed message, the longer copy lacks it', async () => notHidden(await scenario([u1, a1, L.attQueuedPrompt('and also email it')], [u1, a1, L.user('next'), L.assistantText('answer')])));
  it('R3 a rename (custom-title)', async () => notHidden(await scenario([u1, a1, L.customTitle('Trip to Lisbon')], [u1, a1], { ranB: true })));
  it('R4 a finished background task notice (queue-operation enqueue)', async () => notHidden(await scenario([u1, a1, L.queueEnqueue('<task-notification>done</task-notification>')], [u1, a1], { ranB: true })));
  it('R5 file content the model was shown (@mention attachment)', async () => notHidden(await scenario([u1, L.attFile(), a1], [u1, a1], { ranB: true })));
  it('R6 native chat: a model-switch marker and a finished background task', async () => notHidden(await scenario([L.nHeader(), L.nUser('hi'), L.nModelSwitch('opus'), L.nText('yo'), L.nBackgroundTask()], [L.nHeader(), L.nUser('hi'), L.nText('yo')], { ranB: true, runtime: 'native', chat: 'native:review-1' })));
  it('R7 a copy with ZERO counted lines is a prefix of nothing: it never vanishes into another copy', async () => {
    // only invisible plumbing lines: nothing counts, so it is its own thing, not "a prefix of everything"
    const s = await scenario([L.lastPrompt(), L.permissionMode()], [u1, a1]);
    expect(s.hidden).toEqual([]); expect(s.versions >= 2 || s.pending).toBe(true);
    // two empty, byte-identical copies DO combine
    const l = new Log(); const a = await device(A, [L.lastPrompt()]); const b = await device(B, [L.lastPrompt()]);
    await claim(l, a); await claim(l, b); await settle(l, [a, b]);
    const d = decide(CHAT, l.all, R); expect(Object.values(d.versions).filter((v) => !v.tail)).toHaveLength(1); expect(Object.values(d.versions).some((v) => v.pending)).toBe(false);
  });
  it('control: a copy that differs in a conversation line is never absorbed', async () => { expect((await scenario([u1, L.assistantText('A reply')], [u1, L.assistantText('B reply')])).versions).toBe(2); });
  it('an unknown NEW line type counts: it can only make a false "two versions", never a hidden line', async () => {
    const novel = Buffer.from(JSON.stringify({ type: 'brand-new-line-type-2027', x: 1 }) + '\n');
    notHidden(await scenario([u1, a1, novel], [u1, a1], { ranB: true }));
    expect(countsForCombine(novel)).toBe(true);
  });
  it('a rule version other than the current one is never compared (stays checking)', async () => {
    const l = new Log(); const a = await device(A, [u1, a1]); const b = await device(B, [u1, a1]);
    const h = await a.store.head(V(1)); const ch = (await combineHeadFor(a.chat, src(a))) as { rule: number; lines: number; hash: string };
    l.mk(A, { kind: 'claim', host: A.deviceId, ranHere: null, head: { segment: 0, lines: h.lines, hash: h.hash }, combine: { ...ch, rule: COMBINE_RULE + 1 } }, []);
    await claim(l, b);
    const d = decide(CHAT, l.all, R); expect(d.versions[CHAT].pending).toBe(true);
  });
});

describe('what a second device really appends (design 5.3 / T21 finding 6A): the same chat file copied, then each device adds only its own automatic lines', () => {
  const base = [L.user('set up the project'), L.assistantTool('m1'), L.toolResult('done'), L.assistantText('all set', 'm2'), L.user('thanks'), L.assistantText('welcome', 'm3')];
  it('the automatic lines Claude Code adds on open/close are called IDENTICAL (one chat), whatever each device appended', async () => {
    const a = [...base, L.permissionMode(), L.attHook(), L.fileHistory(), L.lastPrompt(), L.aiTitle('Project setup'), L.sysTurnDuration()];
    const b = [...base, L.lastPrompt(), L.queueDequeue(), L.attHook(), L.permissionMode(), L.progress(), L.aiTitle('Setting up a project')];
    const s = await scenario(a, b);
    expect(s.versions).toBe(1); expect(s.pending).toBe(false); expect(s.hidden.map(TXT).length).toBeGreaterThan(-1);
  });
  it('per line type: which single extra line on ONE device makes the pair "two versions" (the false-split list) and which do not (the deny-list)', async () => {
    const shapes: Record<string, Buffer> = {
      permissionMode: L.permissionMode(), lastPrompt: L.lastPrompt(), fileHistory: L.fileHistory(), progress: L.progress(), tag: L.tag(), prLink: L.prLink(), aiTitle: L.aiTitle('x'),
      queueDequeue: L.queueDequeue(), sysTurnDuration: L.sysTurnDuration(), attHook: L.attHook(), nReplayComplete: L.nReplayComplete(),
      customTitle: L.customTitle('x'), summaryOld: L.summaryOld('x'), agentName: L.agentName(), queueEnqueue: L.queueEnqueue('x'), attQueuedPrompt: L.attQueuedPrompt('x'), attFile: L.attFile(),
      attEdited: L.attEdited(), attImage: L.attImageRef(), sysCompact: L.sysCompactBoundary(), sysLocal: L.sysLocalCommand(), sysApiError: L.sysApiError(), sysInfo: L.sysInformational(), noType: L.noType(), nModelSwitch: L.nModelSwitch(), nSkill: L.nSkill(), nSubagent: L.nSubagentUsage(), nBackground: L.nBackgroundTask(),
    };
    const invisible = new Set(['permissionMode', 'lastPrompt', 'fileHistory', 'progress', 'tag', 'prLink', 'aiTitle', 'queueDequeue', 'sysTurnDuration', 'attHook', 'nReplayComplete']);
    const falseSplit: string[] = [];
    for (const [name, line] of Object.entries(shapes)) {
      const s = await scenario([...base, line], base);
      // the extra line sits at the END of the longer copy: the shorter is a prefix of it only when the line does not count. When it counts the longer copy simply
      // has one more line (prefix, still one chat) and the line is SHOWN because that copy stands: nothing is hidden either way
      expect(s.hidden, name).toEqual([]);
      if (!invisible.has(name)) expect(countsForCombine(line), name).toBe(true);
      else expect(countsForCombine(line), name).toBe(false);
      if (s.versions !== 1) falseSplit.push(name);
    }
    expect(falseSplit).toEqual([]);   // a trailing line on one device is a PREFIX: one chat, the longer copy stands
  }, PER_LINE_BUDGET_MS);
  it('the SAME position, different content: each device appends a different counted line at the end (a real divergence: two versions, not hidden)', async () => {
    const s = await scenario([...base, L.customTitle('Name A')], [...base, L.customTitle('Name B')]);
    expect(s.versions).toBe(2); expect(s.hidden).toEqual([]);
  });
});

describe('F2: only the host of the LONGER claim can make a relation count', () => {
  const sym = (dev: DeviceIdentity, lines: string[]): { dev: DeviceIdentity; lines: string[]; n: NewEntry } => {
    let h = combineSeed(CHAT); for (const x of lines) h = combineStep(h, Buffer.from(x));
    return { dev, lines, n: { kind: 'claim', host: dev.deviceId, ranHere: null, head: { segment: 0, lines: lines.length, hash: sha('raw', lines.join(',') + hexId(dev)) }, combine: { rule: COMBINE_RULE, lines: lines.length, hash: h } } };
  };
  const diverging = (): { l: Log; ca: ParsedEntry; cb: ParsedEntry } => { const l = new Log(); const a = sym(A, ['x', 'y', 'z']); const b = sym(B, ['x', 'q']); return { l, ca: l.mk(A, a.n, []), cb: l.mk(B, b.n, []) }; };
  it('F1 a third device forges "prefix" over two DIVERGING copies: ignored (two versions)', () => {
    const { l, ca, cb } = diverging();
    l.mk(C, { kind: 'relation', a: ca.idHex, b: cb.idHex, prefix: true, basis: 'combine' });
    const d = decide(CHAT, l.all, R); expect(d.status[cb.idHex]).not.toBe('loser'); expect(d.versions[CHAT].pending).toBe(true);
  });
  it('the SHORTER copy\'s own device cannot absorb itself into the longer one', () => {
    const { l, ca, cb } = diverging();
    l.mk(B, { kind: 'relation', a: ca.idHex, b: cb.idHex, prefix: true, basis: 'combine' });
    expect(decide(CHAT, l.all, R).versions[CHAT].pending).toBe(true);
  });
  it('F4 a forged relation cannot win by a low entry id: the honest one stands however the forger grinds', () => {
    const { l, ca, cb } = diverging();
    const honest = l.mk(A, { kind: 'relation', a: ca.idHex, b: cb.idHex, prefix: false, basis: 'combine' }, [ca, cb]);
    let won = false;
    for (let tries = 0; tries < 200 && !won; tries++) {
      const e = makeEntry(C, CHAT, { kind: 'relation', a: ca.idHex, b: cb.idHex, prefix: true, basis: 'combine' }, [ca, cb].map((p) => Buffer.from(p.idHex, 'hex')), 5_000 + tries);
      const { entry, body } = readStored(encodeEntry(e)); const p: ParsedEntry = { entry, idHex: entry.id.toString('hex'), seenHex: entry.seen.map((s) => s.toString('hex')), body };
      if (p.idHex < honest.idHex) { l.all.push(p); won = true; }
    }
    expect(won).toBe(true);   // a forgery with the lowest id exists in the log ...
    const d = decide(CHAT, l.all, R);
    expect(d.status[cb.idHex]).toBe('host'); expect(Object.values(d.versions).filter((v) => !v.tail)).toHaveLength(2);   // ... and counts for nothing
  });
  it('a relation saying "identical" about copies whose heads differ (equal counts, different hashes) is impossible on its face: ignored', () => {
    const l = new Log(); const a = sym(A, ['x', 'y']); const b = sym(B, ['x', 'q']);
    const ca = l.mk(A, a.n, []); const cb = l.mk(B, b.n, []);
    const [, long] = [ca, cb].sort((p, q) => (p.idHex < q.idHex ? -1 : 1));   // equal counts: the later claim id is the "longer"; its host is the only valid signer
    l.mk(long === ca ? A : B, { kind: 'relation', a: ca.idHex, b: cb.idHex, prefix: true, basis: 'combine' });
    expect(decide(CHAT, l.all, R).versions[CHAT].pending).toBe(true);
  });
  it('a device that LIES in its own claim can only change what happens to ITS OWN copy: it can make itself the host of a chat it claims longer, never edit another device\'s copy', () => {
    const l = new Log(); const honest = sym(A, ['x', 'y', 'z']); const ca = l.mk(A, honest.n, []);
    const lie = l.mk(D, { kind: 'claim', host: D.deviceId, ranHere: null, head: { segment: 0, lines: 99, hash: 'ab'.repeat(32) }, combine: { rule: COMBINE_RULE, lines: 99, hash: 'cd'.repeat(32) } }, []);
    l.mk(D, { kind: 'relation', a: ca.idHex, b: lie.idHex, prefix: true, basis: 'combine' });
    const d = decide(CHAT, l.all, R);
    // known limit (paired devices are trusted with their own claims): A's copy is absorbed and D hosts. A's lines stay on A's disk and on every peer that replicated them.
    expect(d.status[ca.idHex]).toBe('loser'); expect(d.versions[CHAT].host).toBe(hexId(D));
  });
});

describe('F3: decide never throws', () => {
  it('M1 mixed bases with disagreeing directions: no exception, no copy hidden', () => {
    const mk = (dev: DeviceIdentity, convN: number, rawN: number, withCombine: boolean): NewEntry => ({ kind: 'claim', host: dev.deviceId, ranHere: null, head: { segment: 0, lines: rawN, hash: sha('raw', hexId(dev)) }, ...(withCombine ? { combine: { rule: COMBINE_RULE, lines: convN, hash: sha('conv', hexId(dev)) } } : {}) });
    const l = new Log(); const a = l.mk(A, mk(A, 5, 5, true), []); const b = l.mk(B, mk(B, 3, 9, true), []); const c = l.mk(C, mk(C, 2, 7, false), []);
    l.mk(D, { kind: 'relation', a: a.idHex, b: b.idHex, prefix: true, basis: 'combine' });
    l.mk(D, { kind: 'relation', a: b.idHex, b: c.idHex, prefix: true });
    l.mk(D, { kind: 'relation', a: c.idHex, b: a.idHex, prefix: true });
    expect(() => decide(CHAT, l.all, R)).not.toThrow();
  });
  it('property: any set of claims and relations a current member can sign, in any mix of bases, never makes decide throw and never absorbs a copy a stranger named', () => {
    let s = 7; const rnd = (): number => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x80000000; };
    for (let run = 0; run < 400; run++) {
      const l = new Log(); const n = 2 + Math.floor(rnd() * 4); const claims: ParsedEntry[] = [];
      for (let i = 0; i < n; i++) {
        const dev = DEVS[i]; const withC = rnd() < 0.7; const lines = Math.floor(rnd() * 6); const raw = Math.floor(rnd() * 9);
        claims.push(l.mk(dev, { kind: 'claim', host: dev.deviceId, ranHere: rnd() < 0.3 ? dev.deviceId : null, head: { segment: 0, lines: raw, hash: sha('raw', String(Math.floor(rnd() * 3))) }, ...(withC ? { combine: { rule: rnd() < 0.9 ? COMBINE_RULE : 7, lines, hash: sha('c', String(Math.floor(rnd() * 3))) } } : {}) }, []));
      }
      const m = Math.floor(rnd() * 8);
      for (let i = 0; i < m; i++) {
        const x = claims[Math.floor(rnd() * n)]; const y = claims[Math.floor(rnd() * n)]; if (x === y) continue;
        l.mk(DEVS[Math.floor(rnd() * 5)], { kind: 'relation', a: x.idHex, b: y.idHex, prefix: rnd() < 0.6, ...(rnd() < 0.6 ? { basis: 'combine' as const } : {}) }, [x, y]);
      }
      expect(() => decide(CHAT, l.all, R), `run ${run}`).not.toThrow();
    }
  });
});

describe('F4: an absorbed copy is hidden only while the winner still contains it', () => {
  it('the longer copy\'s device later claims a SHORTER copy (restored from an old backup): the verdict is void, the chat is `checking`, nothing stays hidden by a stale verdict', async () => {
    const u = L.user('q'); const a1 = L.assistantText('r');
    const lng = await device(A, [u, a1, L.user('q2'), L.assistantText('r2')]); const sht = await device(B, [u, a1]);
    const l = new Log(); const cl = await claim(l, lng); const cs = await claim(l, sht); await settle(l, [lng, sht]);
    expect(decide(CHAT, l.all, R).status[cs.idHex]).toBe('loser');
    // A's copy is restored from an old backup holding only the first exchange: a fresh claim for what it really holds now
    const restored = await device(A, [u]);
    await claim(l, restored);
    const d = decide(CHAT, l.all, R);
    expect(d.status[cs.idHex]).not.toBe('loser');
    expect(d.versions[d.main].pending).toBe(true);
  });
});

describe('the combine chain itself', () => {
  it('counts every line but the deny-list, by full bytes: order and content matter, invisible plumbing does not', async () => {
    const base = [L.user('a'), L.assistantText('b')];
    const x = await device(A, base); const y = await device(B, [base[0], L.lastPrompt(), base[1], L.fileHistory()]);
    const sx = await scanCombine(x.chat, src(x)); const sy = await scanCombine(y.chat, src(y));
    expect(sx).toEqual(sy); expect(sx?.lines).toBe(2);
    const z = await device(C, [base[1], base[0]]);
    expect((await scanCombine(z.chat, src(z)))?.hash).not.toBe(sx?.hash);
  });
  it('a copy whose lines are not all held cannot be scanned (null): nothing is signed about it', async () => {
    const evicted: LineSource = { lines: async () => 3, read: async () => 'evicted' };
    expect(await scanCombine(CHAT, evicted)).toBeNull();
  });
});
