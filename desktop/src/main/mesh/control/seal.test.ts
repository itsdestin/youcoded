// The `seal` entry (one writer per chat, phase A): the old holder's durable statement of "this is my complete head; I append nothing more to the
// main lineage". Directed tests with real signed entries; the rules are in seal.ts. decide is NOT changed by a seal (asserted below).
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { identityFromSecrets, type DeviceIdentity } from '../crypto/identity';
import { RosterVerifier, makeAddEntry, makeGenesisEntry, encodeEntry, seenForNextEntry, type SignedEntry } from '../crypto/roster';
import { makeEntry, readStored, ControlRefused, type NewEntry } from './entries';
import { decide } from './decide';
import { fold, type ParsedEntry } from './fold';
import { rosterView } from './roster-view';
import { currentSeal, sealOf } from './seal';

const CHAT = 'synthetic:chat';
const ident = (n: number): DeviceIdentity => identityFromSecrets(Buffer.alloc(32, n), Buffer.alloc(32, n + 50));
const [A, B, C] = [ident(1), ident(2), ident(3)];
const H = (s: string): string => createHash('sha256').update('hash:' + s).digest('hex');
function roster(devs: DeviceIdentity[]) {
  const v = new RosterVerifier('first-admitted'); const list: SignedEntry[] = [];
  const push = (e: SignedEntry): void => { v.add(e); list.push(e); };
  push(makeGenesisEntry(devs[0], 'a', 'test', 1));
  for (const d of devs.slice(1)) push(makeAddEntry(devs[0], { name: 'x', platform: 'test', signKey: d.signKey, agreeKey: d.agreeKey }, seenForNextEntry(list, devs[0].deviceId), 2));
  return rosterView(v, list);
}
class Log {
  all: ParsedEntry[] = []; at = 0;
  tips(): ParsedEntry[] { const cited = new Set(this.all.flatMap((p) => p.seenHex)); return this.all.filter((p) => !cited.has(p.idHex)); }
  mk(who: DeviceIdentity, n: NewEntry, seen: ParsedEntry[] | 'all' = 'all'): ParsedEntry {
    const cited = seen === 'all' ? this.tips() : seen;
    const e = makeEntry(who, CHAT, n, cited.map((p) => Buffer.from(p.idHex, 'hex')), 1_000 + this.at++);
    const { entry, body } = readStored(encodeEntry(e));
    const p: ParsedEntry = { entry, idHex: entry.id.toString('hex'), seenHex: entry.seen.map((s) => s.toString('hex')), body };
    this.all.push(p); return p;
  }
}
const claim = (who: DeviceIdentity, lines = 4): NewEntry => ({ kind: 'claim', host: who.deviceId, ranHere: who.deviceId, head: { segment: 0, lines, hash: H('c' + lines) } });
const takeover = (who: DeviceIdentity, parent: ParsedEntry[], atLines: number): NewEntry => ({ kind: 'takeover', parent: parent.map((p) => p.idHex), to: who.deviceId, segment: 0, atLines, atHash: H('t' + atLines), reason: 'chip' });
const seal = (lease: ParsedEntry, lines: number, replyEnd = lines): NewEntry => ({ kind: 'seal', lease: lease.idHex, lines, hash: H('s' + lines), replyEndLines: replyEnd });

describe('seal entries', () => {
  it('a seal round-trips through the strict reader and is refused when its numbers are wrong', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    const s = l.mk(A, seal(c, 9, 8));
    expect(s.body).toMatchObject({ kind: 'seal', lease: c.idHex, lines: 9, replyEndLines: 8 });
    // a reply cannot end beyond the lines that exist
    expect(() => l.mk(A, seal(c, 3, 5))).toThrow(ControlRefused);
  });

  it('the newest seal of the lease, written by the lease holder, is the one that counts', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    l.mk(A, seal(c, 5)); const s2 = l.mk(A, seal(c, 9));
    expect(sealOf(l.all, c.idHex)).toMatchObject({ entry: s2.idHex, lines: 9, hash: H('s9') });
  });

  it('a seal signed by a device that does not hold the lease is ignored', () => {
    const l = new Log(); const c = l.mk(A, claim(A));
    l.mk(B, seal(c, 9));
    expect(sealOf(l.all, c.idHex)).toBeNull();
  });

  it('a seal of an OLD lease never applies to the new lease', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); l.mk(A, seal(c, 6)); const t = l.mk(B, takeover(B, [c], 6));
    expect(sealOf(l.all, t.idHex)).toBeNull();
    const s2 = l.mk(B, seal(t, 12));
    expect(sealOf(l.all, t.idHex)?.entry).toBe(s2.idHex);
    expect(sealOf(l.all, c.idHex)?.lines).toBe(6);
  });

  it('a seal naming something that is not a host entry (or an entry we do not hold) is ignored', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); const r = l.mk(A, { kind: 'renamed', title: 'x' });
    l.mk(A, seal(r, 4));
    expect(sealOf(l.all, r.idHex)).toBeNull();
    expect(sealOf(l.all, H('nothing'))).toBeNull();
    expect(sealOf(l.all, c.idHex)).toBeNull();
  });

  it('a seal by a void entry (the caller says which) is ignored', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); const s = l.mk(A, seal(c, 9));
    expect(sealOf(l.all, c.idHex, new Set([s.idHex]))).toBeNull();
  });

  it('a seal changes nothing decide or fold says (old builds ignore it, new ones only read it)', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); const t = l.mk(B, takeover(B, [c], 4));
    const before = decide(CHAT, l.all, roster([A, B, C]));
    const beforeRow = fold(CHAT, l.all);
    l.mk(A, seal(c, 4));
    const after = decide(CHAT, l.all, roster([A, B, C]));
    expect({ ...after, control: { ...after.control, entryCount: 0 } }).toEqual({ ...before, control: { ...before.control, entryCount: 0 } });
    expect({ ...fold(CHAT, l.all), entryCount: 0 }).toEqual({ ...beforeRow, entryCount: 0 });
    expect(t.idHex).toBe(after.versions[after.main].hostEntry);
  });

  it('currentSeal finds the seal of the lease that is host now, and none for a lease that has moved on', () => {
    const l = new Log(); const c = l.mk(A, claim(A)); const s = l.mk(A, seal(c, 7));
    const r = roster([A, B, C]);
    expect(currentSeal(l.all, decide(CHAT, l.all, r))?.entry).toBe(s.idHex);
    l.mk(B, takeover(B, [c], 7));
    expect(currentSeal(l.all, decide(CHAT, l.all, r))).toBeNull();
  });
});
