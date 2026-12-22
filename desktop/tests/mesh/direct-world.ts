// A small world for the same-wifi direct path: real devices (identity, roster, link) joined by real sockets on 127.0.0.1 only
// (ephemeral ports; a test never listens on a public interface) and, optionally, an in-memory relay beside them.
import { generateIdentity, setIdFor, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, makeRemoveEntry, seenForNextEntry, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { MemoryCarrier, MemoryHub } from '../../src/main/mesh/carrier-memory';
import { Link, type Carrier } from '../../src/main/mesh/link';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { noteBody, parseNoteBody } from '../../src/main/mesh/wire';
import { DirectCarrier, type DirectLimits } from '../../src/main/mesh/direct/peers';
import { PathCarrier } from '../../src/main/mesh/direct/path-carrier';
import { tmp } from './helpers';

export const secret = newSetSecret();
export interface Dev { name: string; id: DeviceIdentity; hex: string; dir: string; roster: RosterStore; direct: DirectCarrier; carrier: Carrier; relay: MemoryCarrier | null; link: Link; got: string[]; saves: { n: number } }

export async function world(names: string[], o: { hub?: MemoryHub; limits?: Partial<DirectLimits>; connect?: boolean; /** Per device: how it finds the others (default none). */ discovery?: (name: string) => import('../../src/main/mesh/direct/discovery').Discovery; /** Per device: its own clock (default: the real one). */ clock?: (name: string) => (() => number) | undefined; /** Receives every direct log line, with the device's name. */ log?: (name: string, event: string, fields?: Record<string, string | number>) => void; /** Per device: extra set secrets it still holds from before, by label (the current one is always label 1). */ oldSecrets?: (name: string) => Array<[number, Buffer]> } = {}) {
  const ids = Object.fromEntries(names.map((n) => [n, generateIdentity()]));
  const first = ids[names[0]];
  const setId = setIdFor(first.signKey);
  const entries: SignedEntry[] = [makeGenesisEntry(first, names[0], 'linux', 1)];
  for (const n of names.slice(1)) entries.push(makeAddEntry(first, { name: n, platform: 'linux', signKey: ids[n].signKey, agreeKey: ids[n].agreeKey }, seenForNextEntry(entries, first.deviceId), 2));
  const devs: Record<string, Dev> = {};
  const hexOf = (n: string): string => ids[n].deviceId.toString('hex');
  for (const n of names) {
    const dir = tmp(`direct-${n}-`);
    const roster = new RosterStore(dir); await roster.load();
    for (const e of entries) await roster.append(e);
    const direct = new DirectCarrier({ identity: ids[n], secrets: () => new Map([[1, secret], ...(o.oldSecrets?.(n) ?? [])]), currentLabel: () => 1, signKeyFor: (d) => roster.signKeyFor(d), bindHosts: ['127.0.0.1'], allowLoopback: true, limits: o.limits, discovery: o.discovery?.(n), now: o.clock?.(n), log: o.log ? (e, f) => o.log?.(n, e, f) : undefined });
    const relay = o.hub ? o.hub.carrier(n) : null;
    if (relay) relay.deviceHex = hexOf(n);
    const carrier: Carrier = relay ? new PathCarrier({ relay, direct, members: () => names.filter((x) => x !== n).map(hexOf).filter((h) => roster.signKeyFor(Buffer.from(h, 'hex'))) }) : direct;
    const got: string[] = []; const saves = { n: 0 };
    const link = new Link({
      identity: ids[n], setId, carrier, meshDir: dir, secrets: () => new Map([[1, secret]]), signKeyFor: (d) => roster.signKeyFor(d), isRemoved: (d) => roster.isRemoved(d),
      counter: { get: () => saves.n, set: async (v) => { saves.n = Math.max(saves.n, v); } },
      onFrame: (f) => { got.push(parseNoteBody(f.body)); },
    });
    await direct.start();
    await link.start(['g']);
    devs[n] = { name: n, id: ids[n], hex: hexOf(n), dir, roster, direct, carrier, relay, link, got, saves };
  }
  const stop = async (): Promise<void> => { for (const d of Object.values(devs)) { await d.link.stop(); await d.direct.stop(); } };
  /** Everyone dials everyone with the lower index (one dial per pair is enough; the duplicate rule is tested on its own). */
  const connectAll = async (): Promise<void> => {
    for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) devs[names[i]].direct.dial('127.0.0.1', devs[names[j]].direct.port);
    for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) await waitUntil(() => devs[names[i]].direct.hasPeer(devs[names[j]].hex) && devs[names[j]].direct.hasPeer(devs[names[i]].hex));
  };
  const remove = async (by: string, target: string): Promise<void> => {
    const e = makeRemoveEntry(ids[by], ids[target].deviceId, seenForNextEntry(entries, ids[by].deviceId), 5);
    for (const n of names) await devs[n].roster.append(e);
  };
  if (o.connect) await connectAll();
  return { devs, ids, setId, entries, stop, connectAll, remove };
}
export const send = (d: Dev, text: string): Promise<{ counter: number }> => d.link.sendDurable({ group: 'g', kind: 'note', body: noteBody(text) });
export const waitUntil = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  const end = performance.now() + ms;
  while (!cond()) { if (performance.now() > end) throw new Error('waitUntil timed out'); await new Promise((r) => setTimeout(r, 5)); }
};
