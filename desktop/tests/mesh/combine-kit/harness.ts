// Reviewer's harness for the combine rule. Imports the combine checkout by absolute path; touches nothing there.
// Real signed entries, real roster, real decide, real planRelation, and (for the byte-level repros) the REAL ChatStore + analyseLine.
import { createHash } from 'node:crypto';
const M = '../../../src/main/mesh';
// GUARD: refuse to run unless HOME is the project's throwaway redirect (vitest.config.ts).
// WHY by name and not "under os.tmpdir()": a test's temp folder is now its own per-run folder BESIDE its HOME, so that check refused every run.
if (!process.env.HOME || process.env.HOME !== process.env.YOUCODED_TEST_HOME || process.env.HOME === process.env.YOUCODED_REAL_HOME) throw new Error('refusing to run: HOME is not a temp redirect');

export * as idm from '../../../src/main/mesh/crypto/identity';
import { identityFromSecrets, type DeviceIdentity } from '../../../src/main/mesh/crypto/identity';
import { RosterVerifier, makeAddEntry, makeGenesisEntry, encodeEntry, seenForNextEntry, type SignedEntry } from '../../../src/main/mesh/crypto/roster';
import { makeEntry, readStored, type NewEntry } from '../../../src/main/mesh/control/entries';
import { decide } from '../../../src/main/mesh/control/decide';
import { planRelation, relatedPairs, acceptsCombineRelation, combineOf, orderPair } from '../../../src/main/mesh/control/combine';
import { rosterView } from '../../../src/main/mesh/control/roster-view';
import type { ParsedEntry } from '../../../src/main/mesh/control/fold';
export { decide, planRelation, relatedPairs, acceptsCombineRelation, combineOf, orderPair, makeEntry, readStored, encodeEntry, identityFromSecrets };
export type { ParsedEntry, NewEntry, DeviceIdentity };
export { M };

export const CHAT = 'synthetic:combine-review';
export const ident = (n: number): DeviceIdentity => identityFromSecrets(Buffer.alloc(32, n), Buffer.alloc(32, n + 50));
export const DEVS = [1, 2, 3, 4, 5].map(ident);
export const hexId = (d: DeviceIdentity): string => d.deviceId.toString('hex');
export const sha = (a: Buffer | string, b: string): string => createHash('sha256').update(a).update(b).digest('hex');

export function roster(devs: DeviceIdentity[]) {
  const v = new RosterVerifier(); const list: SignedEntry[] = [];
  const push = (e: SignedEntry): void => { v.add(e); list.push(e); };
  push(makeGenesisEntry(devs[0], 'a', 'test', 1));
  for (const d of devs.slice(1)) push(makeAddEntry(devs[0], { name: 'x', platform: 'test', signKey: d.signKey, agreeKey: d.agreeKey }, seenForNextEntry(list, devs[0].deviceId), 2));
  return rosterView(v);
}

export class Log {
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
export const shuffled = <T,>(a: T[], seed: number): T[] => { const b = [...a]; let s = seed + 1; for (let i = b.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) & 0x7fffffff; const j = s % (i + 1); [b[i], b[j]] = [b[j], b[i]]; } return b; };
export function rng(seed: number): () => number { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0x100000000; }; }
export const summary = (d: ReturnType<typeof decide>): string => JSON.stringify({ main: d.main, versions: Object.fromEntries(Object.entries(d.versions).map(([k, v]) => [k, [v.host, v.hostEntry, v.pending, v.deleted, v.tail === true]])), status: Object.fromEntries(Object.entries(d.status).sort()), relVoid: Object.fromEntries(Object.entries(d.relVoid).sort()), tails: d.tails.map((t) => [t.entry, t.fate, t.version]) });
