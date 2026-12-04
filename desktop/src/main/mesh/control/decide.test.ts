// decide (design 5.4, rules 1-15) and the notice rows (2.7): directed tests with real signed entries and a real roster. The fuzzer is decide-fuzz.test.ts.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { identityFromSecrets, type DeviceIdentity } from '../crypto/identity';
import { RosterVerifier, makeAddEntry, makeGenesisEntry, makeRemoveEntry, encodeEntry, seenForNextEntry, type SignedEntry } from '../crypto/roster';
import { ControlRefused, makeEntry, openEntry, readStored, type NewEntry } from './entries';
import { decide, type Decision } from './decide';
import { noticesFor } from './notices';
import { rosterView, makeHeld } from './roster-view';
import type { ParsedEntry } from './fold';

const CHAT = 'synthetic:chat';
const ident = (n: number): DeviceIdentity => identityFromSecrets(Buffer.alloc(32, n), Buffer.alloc(32, n + 50));
const [A, B, C, D] = [ident(1), ident(2), ident(3), ident(4)];
const id = (d: DeviceIdentity): string => d.deviceId.toString('hex');
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const H = (s: string): string => sha('hash:' + s);

/** A roster of the given devices (first one is the genesis), and the entries so tests can remove devices. */
function roster(devs: DeviceIdentity[], removals: Array<{ by: DeviceIdentity; target: DeviceIdentity; held: Record<string, { lastEntry: string | null; backed?: string[] }> }> = []) {
  const v = new RosterVerifier('first-admitted'); const list: SignedEntry[] = [];
  const push = (e: SignedEntry): void => { v.add(e); list.push(e); };
  push(makeGenesisEntry(devs[0], 'a', 'test', 1));
  for (const d of devs.slice(1)) push(makeAddEntry(devs[0], { name: 'x', platform: 'test', signKey: d.signKey, agreeKey: d.agreeKey }, seenForNextEntry(list, devs[0].deviceId), 2));
  for (const r of removals) push(makeRemoveEntry(r.by, r.target.deviceId, seenForNextEntry(list, r.by.deviceId), 3, makeHeld(r.held)));
  return { verifier: v, view: rosterView(v, list) };
}

/** Builds entries for a chat, each citing exactly what its author is told it had seen (so tests make concurrent entries on purpose). */
class Log {
  all: ParsedEntry[] = [];
  at = 0;
  mk(who: DeviceIdentity, n: NewEntry, seen: ParsedEntry[] | 'all' = 'all'): ParsedEntry {
    const cited = seen === 'all' ? this.tips() : seen;
    const e = makeEntry(who, CHAT, n, cited.map((p) => Buffer.from(p.idHex, 'hex')), 1_000 + this.at++);
    const { entry, body } = readStored(encodeEntry(e));
    const p: ParsedEntry = { entry, idHex: entry.id.toString('hex'), seenHex: entry.seen.map((s) => s.toString('hex')), body };
    this.all.push(p); return p;
  }
  tips(): ParsedEntry[] { const cited = new Set(this.all.flatMap((p) => p.seenHex)); return this.all.filter((p) => !cited.has(p.idHex)); }
}
const claim = (who: DeviceIdentity, lines = 4, ran = true): NewEntry => ({ kind: 'claim', host: who.deviceId, ranHere: ran ? who.deviceId : null, head: { segment: 0, lines, hash: H('c' + lines) } });
const takeover = (who: DeviceIdentity, parent: ParsedEntry[], atLines: number, reason: 'chip' | 'host-offline' | 'host-removed' | 'no-connection' = 'host-offline', knowing = false): NewEntry => ({ kind: 'takeover', parent: parent.map((p) => p.idHex), to: who.deviceId, segment: 0, atLines, atHash: H('t' + atLines), reason, knowing });
const released = (who: DeviceIdentity, t: ParsedEntry, role: 'self' | 'parent', owner: DeviceIdentity, tailLines: number, lastEnd: number | null): NewEntry => ({ kind: 'released', takeover: t.idHex, role, owner: owner.deviceId, tailLines, tailHash: H('r' + tailLines), lastReplyEndInTail: lastEnd });
const relation = (a: ParsedEntry, b: ParsedEntry, prefix: boolean): NewEntry => ({ kind: 'relation', a: a.idHex, b: b.idHex, prefix });
const shuffled = <T,>(a: T[], seed: number): T[] => { const b = [...a]; let s = seed; for (let i = b.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) & 0x7fffffff; const j = s % (i + 1); [b[i], b[j]] = [b[j], b[i]]; } return b; };
const run = (l: Log, r = roster([A, B, C])): Decision => decide(CHAT, l.all, r.view);
const mainOf = (d: Decision) => d.versions[d.main];

describe('entry kinds', () => {
  it('every Phase 5 kind round-trips through the strict reader', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); const t = l.mk(B, takeover(B, [c], 2));
    const made: NewEntry[] = [released(A, t, 'parent', A, 2, 1), relation(c, t, true), { kind: 'version', from: c.idHex, atLines: 2, deliberate: true, splitBy: [t.idHex] }, { kind: 'bound', runtimeSessionId: 'abc' }, { kind: 'talk-only', on: true }, { kind: 'deleted' }, { kind: 'restored', deleted: c.idHex }, { kind: 'format', minAppVersion: 3 }];
    for (const n of made) { const e = l.mk(A, n); expect(e.body?.kind).toBe(n.kind); }
    expect(l.all.every((p) => p.body !== null)).toBe(true);
  });
  it('a takeover with no parent is refused unless it says the host was removed; and `to` must be the author', () => {
    const l = new Log();
    expect(() => l.mk(B, takeover(B, [], 2, 'host-offline'))).toThrow(ControlRefused);
    expect(() => l.mk(B, takeover(B, [], 2, 'host-removed'))).not.toThrow();
    const c = l.mk(A, claim(A));
    expect(() => l.mk(B, { ...takeover(A, [c], 2) })).toThrow(/host-not-author/);
  });
  it('a stored entry of a kind that is not known is kept and ignored (so a later build can add kinds)', () => {
    const x = makeEntry(A, CHAT, { kind: 'renamed', title: 'x' }, [], 1);
    const wrong = { ...x, kind: 'witness' };
    expect(readStored(encodeEntry(wrong as SignedEntry)).body).toBeNull();
  });
  it('openEntry still refuses a bad body of a Phase 5 kind', () => {
    const r = roster([A, B]);
    const bad = makeEntry(A, CHAT, { kind: 'relation', a: 'aa'.repeat(32), b: 'bb'.repeat(32), prefix: true }, [], 1);
    expect(() => openEntry(encodeEntry({ ...bad, body: { a: Buffer.alloc(32, 1), b: Buffer.alloc(32, 1), prefix: true } }), (d) => r.verifier.keyFor(d.toString('hex')) ?? null)).toThrow(ControlRefused);
  });
});

describe('who hosts the chat', () => {
  it('one claim: that device hosts; no takeover', () => {
    const l = new Log(); l.mk(A, claim(A)); const d = run(l);
    expect(mainOf(d)).toMatchObject({ host: id(A), pending: false }); expect(d.takeover).toBe('none'); expect(d.control.host).toBe(id(A));
  });
  it('a chip takeover (parent named): the new device hosts, no tail, settled', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); l.mk(B, takeover(B, [c], 4, 'chip'));
    const d = run(l);
    expect(mainOf(d).host).toBe(id(B)); expect(d.takeover).toBe('settled');
    expect(d.tails.find((t) => t.owner === id(A))).toMatchObject({ fate: 'none' });
  });
  it('a takeover never leaves two hosts: a second concurrent takeover with no relation is PENDING, with the last known host', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const t1 = l.mk(B, takeover(B, [c], 4), [c]); l.mk(C, takeover(C, [c], 4), [c]);
    const d = run(l);
    expect(mainOf(d)).toMatchObject({ host: 'pending', pending: true, lastKnownHost: id(A) }); expect(d.takeover).toBe('pending');
    expect(d.control.host).toBe(id(A));                                    // a message typed here still goes to the last known host
    expect(t1.idHex).toBeTruthy();
  });
  it('once a relation says "prefix", the longer copy hosts and the shorter is absorbed (one host)', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const t1 = l.mk(B, takeover(B, [c], 4), [c]); const t2 = l.mk(C, takeover(C, [c], 6), [c]);
    l.mk(C, relation(t1, t2, true), [t1, t2]);
    const d = run(l);
    expect(mainOf(d).host).toBe(id(C)); expect(Object.values(d.versions).filter((v) => !v.tail)).toHaveLength(1);
    expect(d.status[t1.idHex]).toBe('loser');
  });
  it('relation "differ" makes two versions: the lower root keeps the chat id; the other has a root-named id and an alias', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const t1 = l.mk(B, takeover(B, [c], 4), [c]); const t2 = l.mk(C, takeover(C, [c], 4), [c]);
    l.mk(C, relation(t1, t2, false), [t1, t2]);
    const d = run(l);
    const live = Object.values(d.versions).filter((v) => !v.tail); expect(live).toHaveLength(2);
    expect(d.main).toBe(CHAT); expect(Object.keys(d.aliases).length).toBeGreaterThan(0);
    expect(noticesFor(d, { self: id(A), hostOnline: true, localLines: 4 }).some((n) => n.row === 'two-versions')).toBe(true);
  });
  it('a takeover over a PENDING chat that names every tip as parent settles it ("Continue here" after the wait)', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const t1 = l.mk(B, takeover(B, [c], 4), [c]); const t2 = l.mk(C, takeover(C, [c], 4), [c]);
    expect(run(l).takeover).toBe('pending');
    l.mk(D, takeover(D, [t1, t2], 4));
    const d = decide(CHAT, l.all, roster([A, B, C, D]).view);
    expect(mainOf(d)).toMatchObject({ host: id(D), pending: false });
  });
  it('when the host was removed the version has no host and the row says who was removed', () => {
    const l = new Log(); const c = l.mk(B, claim(B));
    const r = roster([A, B, C], [{ by: A, target: B, held: { [CHAT]: { lastEntry: c.idHex, backed: [c.idHex] } } }]);
    const d = decide(CHAT, l.all, r.view);
    expect(mainOf(d)).toMatchObject({ host: null, hostRemoved: id(B) });
    expect(noticesFor(d, { self: id(C), hostOnline: false, localLines: 4 })).toEqual([{ row: 'host-removed', host: id(B) }]);
  });
});

describe('tails: a finished reply is never thrown away', () => {
  const setup = (): { l: Log; c: ParsedEntry; t: ParsedEntry } => { const l = new Log(); const c = l.mk(A, claim(A)); const t = l.mk(B, takeover(B, [c], 2)); return { l, c, t }; };
  it('waiting until the old host speaks', () => { const { l } = setup(); expect(run(l).tails.find((t) => t.owner === id(A))?.fate).toBe('waiting'); });
  it('an unfinished reply only is set aside (no version)', () => {
    const { l, t } = setup(); l.mk(A, released(A, t, 'parent', A, 2, null));
    const d = run(l); expect(d.tails.find((x) => x.owner === id(A))).toMatchObject({ fate: 'unfinished', version: null });
    expect(noticesFor(d, { self: id(A), hostOnline: true, localLines: 4 })).toContainEqual({ row: 'continued-elsewhere', by: id(B), discardedUnfinished: true });
  });
  it('a finished reply becomes a second version', () => {
    const { l, t } = setup(); l.mk(A, released(A, t, 'parent', A, 3, 5));
    const d = run(l); const tail = d.tails.find((x) => x.owner === id(A))!;
    expect(tail.fate).toBe('version'); expect(d.versions[tail.version as string]).toMatchObject({ tail: true, upTo: 5 });
  });
  it('a takeover marked `knowing` makes a deliberate version: no "two versions" prompt', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); const t = l.mk(B, takeover(B, [c], 2, 'host-offline', true)); l.mk(A, released(A, t, 'parent', A, 3, 5));
    const d = run(l); expect(Object.values(d.versions).some((v) => v.tail && v.deliberate)).toBe(true);
    expect(noticesFor(d, { self: id(C), hostOnline: true, localLines: 4 }).some((n) => n.row === 'two-versions')).toBe(false);
  });
  it('the longest release for one (takeover, owner, role) wins; a release by a device that is not the owner (and owner not removed) is ignored', () => {
    const { l, t } = setup(); l.mk(A, released(A, t, 'parent', A, 1, null)); l.mk(A, released(A, t, 'parent', A, 3, 5)); l.mk(C, released(C, t, 'parent', A, 9, 9));
    expect(run(l).tails.find((x) => x.owner === id(A))).toMatchObject({ fate: 'version' });
  });
  it('a release for the wrong role does not count', () => {
    const { l, t } = setup(); l.mk(A, released(A, t, 'self', A, 3, 5));
    expect(run(l).tails.find((x) => x.owner === id(A))?.fate).toBe('waiting');
  });
  it('the author of a takeover that lost owes its own tail ("self"), and the loser row says someone just took over', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const t1 = l.mk(B, takeover(B, [c], 4), [c]); const t2 = l.mk(C, takeover(C, [c], 6), [c]); l.mk(C, relation(t1, t2, true), [t1, t2]);
    const d = run(l);
    expect(d.tails.find((x) => x.owner === id(B) && x.loser)).toMatchObject({ fate: 'waiting', kind: 'takeover' });
    expect(noticesFor(d, { self: id(B), hostOnline: true, localLines: 4 })).toContainEqual({ row: 'lost-race', winner: id(C), by: id(B) });
  });
});

describe('delete and restore', () => {
  it('deleted; restored (having seen it) undoes it; a delete concurrent with a restore stays', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const del = l.mk(A, { kind: 'deleted' }); expect(mainOf(run(l)).deleted).toBe(true);
    l.mk(B, { kind: 'restored', deleted: del.idHex }); expect(mainOf(run(l)).deleted).toBe(false);
    l.mk(C, { kind: 'deleted' }, [c]);                         // concurrent with the restore
    expect(mainOf(run(l)).deleted).toBe(true);
  });
  it('a chat stays deleted for a device that returns after weeks, whatever else it sends and whenever it hears (no clock is read)', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); l.mk(A, { kind: 'deleted' });
    // the returning device only knew the claim; it wrote a rename and a summary on its old view, very late
    l.mk(B, { kind: 'renamed', title: 'late' }, [c]); l.mk(B, { kind: 'summary', lastLineAt: 9e12, lines: 99, replyEndLines: 99 }, [c]);
    expect(mainOf(run(l)).deleted).toBe(true);
    expect(readFileSync(new URL('./decide.ts', import.meta.url), 'utf8')).not.toMatch(/\.at\b|Date\.now|new Date/);   // the answer cannot depend on a clock
  });
  it('a deleted chat: the notice rows are empty, and tails go with it', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); const t = l.mk(B, takeover(B, [c], 2)); l.mk(A, released(A, t, 'parent', A, 3, 5)); l.mk(A, { kind: 'deleted' });
    const d = run(l);
    expect(d.tails.find((x) => x.owner === id(A))?.fate).toBe('removed-with-version'); expect(noticesFor(d, { self: id(A), hostOnline: false, localLines: 1 })).toEqual([]);
  });
  it('round 15 C-10: a delete leaves alone a version whose host entry its author never saw, and says so', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const t1 = l.mk(B, takeover(B, [c], 4), [c]); const t2 = l.mk(C, takeover(C, [c], 4), [c]); l.mk(C, relation(t1, t2, false), [t1, t2]);
    const main = run(l); const sideOf = (t: ParsedEntry): string => main.entryVersion[t.idHex];
    l.mk(B, { kind: 'deleted' }, [t1]);                       // B saw only its own line
    const d = run(l);
    expect(d.versions[sideOf(t1)].deleted).toBe(true); expect(d.versions[sideOf(t2)].deleted).toBe(false); expect(d.leftLive).toEqual([sideOf(t2)]);
  });
  it('a delete that saw only the claim, before the chat forked, covers every line that continues from it (a delete never un-covers a line it covered)', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    l.mk(A, { kind: 'deleted' }, [c]);
    const t1 = l.mk(B, takeover(B, [c], 4), [c]); const t2 = l.mk(C, takeover(C, [c], 4), [c]); l.mk(C, relation(t1, t2, false), [t1, t2]);
    const d = run(l);
    expect(Object.values(d.versions).filter((v) => !v.tail).every((v) => v.deleted)).toBe(true);
  });
});

describe('order, duplication, the roster', () => {
  const build = (): Log => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const t1 = l.mk(B, takeover(B, [c], 4), [c]); const t2 = l.mk(C, takeover(C, [c], 6), [c]);
    l.mk(C, relation(t1, t2, true), [t1, t2]); l.mk(A, released(A, t1, 'parent', A, 3, 5), [c]); l.mk(B, { kind: 'renamed', title: 'x' }); l.mk(C, { kind: 'renamed', title: 'y' }, [c]);
    l.mk(A, { kind: 'format', minAppVersion: 2 }); l.mk(B, { kind: 'format', minAppVersion: 5 }); l.mk(C, { kind: 'bound', runtimeSessionId: 'r1' });
    return l;
  };
  it('the same set in any order and with duplicates gives the identical answer', () => {
    const l = build(); const r = roster([A, B, C]); const base = JSON.stringify(decide(CHAT, l.all, r.view));
    for (let s = 1; s <= 25; s++) { const es = shuffled([...l.all, ...l.all.filter((_, i) => (i + s) % 3 === 0)], s); expect(JSON.stringify(decide(CHAT, es, r.view))).toBe(base); }
    const d = decide(CHAT, l.all, r.view); expect(d.minAppVersion).toBe(5); expect(d.runtimeSessionId).toBe('r1');
  });
  it('an entry whose signer is not on the roster yet is parked, and applies as soon as it is known', () => {
    const l = new Log(); l.mk(A, claim(A)); const x = l.mk(D, { kind: 'renamed', title: 'from D' });
    const early = decide(CHAT, l.all, roster([A, B, C]).view);
    expect(early.parked).toEqual([x.idHex]); expect(early.control.title).toBeNull();
    const late = decide(CHAT, l.all, roster([A, B, C, D]).view);
    expect(late.parked).toEqual([]); expect(late.control.title).toBe('from D');
  });
  it('an entry by a removed device is void unless inside the cut-off', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); const keep = l.mk(B, { kind: 'renamed', title: 'kept' }, [c]); const lost = l.mk(B, { kind: 'renamed', title: 'beyond' }, [keep]);
    const r = roster([A, B, C], [{ by: A, target: B, held: { [CHAT]: { lastEntry: keep.idHex } } }]);
    const d = decide(CHAT, l.all, r.view);
    expect(d.void).toEqual([lost.idHex]); expect(d.control.title).toBe('kept');
  });
  it('a remaining device that holds the later entry can witness it back in (a witness extends the cut-off)', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); const keep = l.mk(B, { kind: 'renamed', title: 'kept' }, [c]); const later = l.mk(B, { kind: 'renamed', title: 'later' }, [keep]);
    const base = roster([A, B, C], [{ by: A, target: B, held: { [CHAT]: { lastEntry: keep.idHex } } }]);
    const rv = base.view; const rem = rv.removalsOf(id(B))[0];
    const withWitness = { ...rv, removalsOf: (d: string) => rv.removalsOf(d).map((x) => (x.id === rem.id ? { ...x, witnesses: [{ device: id(C), held: { [CHAT]: { lastEntry: later.idHex, backed: [] } } }] } : x)) };
    expect(decide(CHAT, l.all, withWitness).control.title).toBe('later');
  });
  it('a host entry signed by a removed device that no remaining device vouches for is UNBACKED: not a candidate', () => {
    const l = new Log(); const c = l.mk(B, claim(B));
    const unvouched = roster([A, B, C], [{ by: A, target: B, held: { [CHAT]: { lastEntry: c.idHex, backed: [] } } }]);
    expect(decide(CHAT, l.all, unvouched.view)).toMatchObject({ unbacked: [c.idHex] });
    expect(mainOf(decide(CHAT, l.all, unvouched.view)).hostEntry).toBeNull();
    const vouched = roster([A, B, C], [{ by: A, target: B, held: { [CHAT]: { lastEntry: c.idHex, backed: [c.idHex] } } }]);
    expect(decide(CHAT, l.all, vouched.view).unbacked).toEqual([]);
  });
  it('mutual removal is the roster\'s answer (first-admitted stays); decide just follows it', () => {
    const l = new Log(); l.mk(A, claim(A));
    const r = roster([A, B, C], [{ by: A, target: B, held: {} }, { by: B, target: A, held: {} }]);
    const d = decide(CHAT, l.all, r.view);
    expect(d.members[id(A)]).toBe('member'); expect(d.members[id(B)]).toBe('removed');
  });
  it('decide never discards chat lines: it has no line input and writes none (it only classifies; tails are kept as versions or set aside)', () => {
    const src = readFileSync(new URL('./decide.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/\.(unlink|rm|rmSync|writeFile)\b|fs\./);
  });
});

describe('notice rows (2.7)', () => {
  const base = (): { l: Log; c: ParsedEntry } => { const l = new Log(); const c = l.mk(A, claim(A)); l.mk(A, { kind: 'summary', lastLineAt: 1, lines: 120, replyEndLines: 120 }); return { l, c }; };
  it('host is on: the chip row; host offline: offline + may be behind / known behind', () => {
    const { l } = base(); const d = run(l);
    expect(noticesFor(d, { self: id(B), hostOnline: true, localLines: 120 })).toEqual([{ row: 'chip', host: id(A) }]);
    expect(noticesFor(d, { self: id(B), hostOnline: false, localLines: 120 })).toEqual([{ row: 'host-offline', host: id(A) }]);
    expect(noticesFor(d, { self: id(B), hostOnline: false, localLines: null })).toEqual([{ row: 'host-offline', host: id(A) }, { row: 'maybe-behind', host: id(A) }]);
    expect(noticesFor(d, { self: id(B), hostOnline: false, localLines: 0 })).toContainEqual({ row: 'known-behind', host: id(A), newerLines: 120 });
  });
  it('host went offline mid-reply', () => {
    const l = new Log(); l.mk(A, claim(A)); l.mk(A, { kind: 'summary', lastLineAt: 1, lines: 12, replyEndLines: 10 });
    expect(noticesFor(run(l), { self: id(B), hostOnline: false, localLines: 12 })[0]).toEqual({ row: 'host-offline-mid-reply', host: id(A) });
  });
  it('the host itself sees none of the host rows; a pending chat only "checking"; an old app only "update"', () => {
    const { l, c } = base(); expect(noticesFor(run(l), { self: id(A), hostOnline: true, localLines: 120 })).toEqual([]);
    l.mk(B, { kind: 'format', minAppVersion: 9 });
    expect(noticesFor(run(l), { self: id(C), hostOnline: true, localLines: 120, appVersion: 3 })).toEqual([{ row: 'update-needed', minAppVersion: 9 }]);
    const p = new Log(); const pc = p.mk(A, claim(A)); p.mk(B, takeover(B, [pc], 4), [pc]); p.mk(C, takeover(C, [pc], 4), [pc]);
    expect(noticesFor(run(p), { self: id(A), hostOnline: true, localLines: 4 })).toEqual([{ row: 'checking', lastKnownHost: id(A) }]);
    expect(c).toBeTruthy();
  });
});

describe('independent-test defects (review 2026-12-04), each from the tester\'s minimal history', () => {
  const E5 = ident(5);
  const roster5 = () => roster([A, B, C, D, E5]);
  it('F1: three devices taking over one claim at once are THREE versions, each with its own id and one host', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const tb = l.mk(B, takeover(B, [c], 4), [c]); const tc = l.mk(C, takeover(C, [c], 4), [c]); const td = l.mk(D, takeover(D, [c], 4), [c]);
    l.mk(B, relation(tb, tc, false), [tb, tc]); l.mk(B, relation(tb, td, false), [tb, td]); l.mk(C, relation(tc, td, false), [tc, td]);
    const d = decide(CHAT, l.all, roster([A, B, C, D]).view);
    const live = Object.values(d.versions).filter((v) => !v.tail);
    expect(live).toHaveLength(3); expect(new Set(live.map((v) => v.id)).size).toBe(3);
    expect(new Set(live.map((v) => v.host)).size).toBe(3);
    expect(new Set([tb, tc, td].map((t) => d.entryVersion[t.idHex])).size).toBe(3);
  });
  it('F2a: which fork is "the chat" does not change when a later takeover extends either fork', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const tb = l.mk(B, takeover(B, [c], 4), [c]); const tc = l.mk(C, takeover(C, [c], 4), [c]); l.mk(B, relation(tb, tc, false), [tb, tc]);
    const hostBefore = decide(CHAT, l.all, roster([A, B, C, D]).view).versions[CHAT].host;
    for (const [side, other] of [[tb, tc], [tc, tb]]) for (let at = 0; at < 30; at++) {
      const l2 = new Log(); l2.all = [...l.all];
      const te = l2.mk(D, { ...takeover(D, [side], at) }, [side]); l2.mk(D, relation(te, other, false), [te, other]);
      const d = decide(CHAT, l2.all, roster([A, B, C, D]).view);
      const main = d.versions[CHAT].host;
      // the chat is still the fork it was; D's takeover only extended one side (either way the SAME fork keeps the name)
      expect(main === hostBefore || main === id(D) && side === l.all.find((x) => x.idHex === (hostBefore === id(B) ? tb.idHex : tc.idHex))).toBe(true);
    }
  });
  it('F2b: a delete means the version its author looked at, never "whatever is main later"', () => {
    const l = new Log(); const a = l.mk(A, claim(A), []); const b = l.mk(B, claim(B), []);
    const del = l.mk(B, { kind: 'deleted' }, [b]);                          // no version named: it means what B had seen (its own claim)
    l.mk(A, relation(a, b, false), [a, b, del]);
    const d = decide(CHAT, l.all, roster([A, B]).view);
    const ofB = Object.values(d.versions).find((v) => v.host === id(B))!; const ofA = Object.values(d.versions).find((v) => v.host === id(A))!;
    expect(ofB.deleted).toBe(true); expect(ofA.deleted).toBe(false);
    expect(d.leftLive).toEqual([ofA.id]);
  });
  it('F2b: a delete naming the stable id of a version stays on that version, and a stale id still resolves', () => {
    const l = new Log(); const a = l.mk(A, claim(A), []); const b = l.mk(B, claim(B), []); l.mk(A, relation(a, b, false), [a, b]);
    const d0 = decide(CHAT, l.all, roster([A, B]).view);
    const sideB = Object.values(d0.versions).find((v) => v.host === id(B))!;
    l.mk(A, { kind: 'deleted', version: sideB.stableId });
    const d = decide(CHAT, l.all, roster([A, B]).view);
    expect(Object.values(d.versions).find((v) => v.host === id(B))!.deleted).toBe(true);
    expect(Object.values(d.versions).find((v) => v.host === id(A))!.deleted).toBe(false);
  });
  it('a stable id made while its claim was the only tip still resolves after the claim is taken over', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const d0 = decide(CHAT, l.all, roster([A, B]).view); const sid = d0.versions[CHAT].stableId as string;
    l.mk(B, takeover(B, [c], 4, 'chip')); l.mk(A, { kind: 'deleted', version: sid });
    expect(decide(CHAT, l.all, roster([A, B]).view).versions[CHAT].deleted).toBe(true);
  });
  it('F3a: the old host is not told "continued on X" about a takeover that lost', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const tc = l.mk(C, takeover(C, [c], 7, 'chip'), [c]); const td = l.mk(D, takeover(D, [c], 0, 'host-offline'), [c]);
    l.mk(D, relation(tc, td, true), [tc, td]);
    const d = decide(CHAT, l.all, roster([A, B, C, D]).view);
    expect(noticesFor(d, { self: id(A), hostOnline: true, localLines: 4 }).some((n) => n.row === 'continued-elsewhere' && n.by === id(D) && d.status[td.idHex] === 'loser')).toBe(false);
  });
  it('F3b: a device that is the current host is never shown "X just took over" about itself', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const tb = l.mk(B, takeover(B, [c], 4, 'chip'), [c]); const td = l.mk(C, takeover(C, [tb], 4, 'chip'), [tb]);
    const tb2 = l.mk(B, takeover(B, [td], 4, 'chip'), [td]); l.mk(B, relation(tb, tb2, true), [tb2]);
    const r = roster([A, B, C], [{ by: A, target: C, held: { [CHAT]: { lastEntry: null, backed: [] } } }]);
    const d = decide(CHAT, l.all, r.view);
    expect(d.versions[CHAT].host).toBe(id(B));
    expect(noticesFor(d, { self: id(B), hostOnline: true, localLines: 4 }).map((n) => n.row)).not.toContain('lost-race');
    // B still owes a (possibly empty) release for its older takeover: skipping it for a same-device winner loses replies (T12b P3 caught that), so only the notice is silenced.
  });
  it('F4: a chain of 6,000 takeovers does not overflow the stack, and decides in time', () => {
    const l = new Log(); let prev = l.mk(A, claim(A)); const who = [A, B];
    for (let i = 0; i < 6000; i++) prev = l.mk(who[(i + 1) % 2], takeover(who[(i + 1) % 2], [prev], 4 + (i % 3), 'host-offline'), [prev]);
    const t0 = Date.now(); const d = decide(CHAT, l.all, roster([A, B]).view);
    expect(d.versions[CHAT].host).toBe(id(who[0]));
    expect(Date.now() - t0).toBeLessThan(20_000);
    void E5; void roster5;
  }, 120_000);
});

describe('independent-test defects: a finished reply is never lost to a disagreeing longer release', () => {
  it('two releases for one key disagree: a shorter one with a finished reply beats a longer one that says none finished', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); const t = l.mk(B, takeover(B, [c], 2));
    l.mk(A, released(A, t, 'parent', A, 2, 2)); l.mk(A, released(A, t, 'parent', A, 3, null));
    const d = decide(CHAT, l.all, roster([A, B, C]).view);
    expect(d.tails.find((x) => x.owner === id(A))).toMatchObject({ fate: 'version' });
  });
});
