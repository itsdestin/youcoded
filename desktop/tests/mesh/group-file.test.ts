// The one saved group file: a kill at any file operation leaves the state before a change or the state after it, never a mix, with nothing to repair at the next start.
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, makeRemoveEntry, parseEntry, seenForNextEntry, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { MeshKeyStore, insecureTestSealer, type MeshKeys } from '../../src/main/mesh/keystore';
import { adoptPairing } from '../../src/main/mesh/pair-flow';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { tmp } from './helpers';

const sealer = insecureTestSealer({ testMode: true });
const open = async (dir: string): Promise<{ keys: MeshKeyStore; roster: RosterStore }> => {
  const keys = new MeshKeyStore(dir, sealer); const roster = new RosterStore(keys);
  await roster.load();
  return { keys, roster };
};
afterEach(() => { vi.restoreAllMocks(); });

/** Kill `act` at its first file operation, then its second, and so on until it finishes; `check` judges what a fresh start reads each time. */
async function killEveryOperation(setup: (dir: string) => Promise<void>, act: (dir: string) => Promise<void>, check: (s: MeshKeys, finished: boolean) => void): Promise<void> {
  for (let n = 1; n < 100; n++) {
    const dir = tmp('grp-');
    await setup(dir);
    let ops = 0; let dead = false; let armed = true;
    const tick = (p: unknown): void => { if (armed && typeof p === 'string' && p.startsWith(dir) && (dead || ++ops >= n)) { dead = true; throw new Error('killed'); } };
    const real = { open: fs.promises.open.bind(fs.promises), rename: fs.promises.rename.bind(fs.promises), rm: fs.promises.rm.bind(fs.promises) };
    vi.spyOn(fs.promises, 'open').mockImplementation(((p: never, f: never, m: never) => { if (f !== 'r' && f !== undefined) tick(p); return real.open(p, f, m); }) as never);
    vi.spyOn(fs.promises, 'rename').mockImplementation(((a: never, b: never) => { tick(b); return real.rename(a, b); }) as never);
    vi.spyOn(fs.promises, 'rm').mockImplementation(((p: never, o: never) => { tick(p); return real.rm(p, o); }) as never);
    const ok = await act(dir).then(() => true, () => false);
    armed = false;
    vi.restoreAllMocks();
    const { keys } = await open(dir); // a fresh start: it must read, with no repair step
    check((await keys.load()) as MeshKeys, ok);
    if (ok) return;
  }
  throw new Error('never finished');
}

const info = (d: ReturnType<typeof generateIdentity>, name: string) => ({ name, platform: 'linux', signKey: d.signKey, agreeKey: d.agreeKey });
/** A group of two made by `a`. */
function group(a = generateIdentity(), b = generateIdentity()): { a: typeof a; b: typeof b; setId: Buffer; log: SignedEntry[] } {
  const g = makeGenesisEntry(a, 'a', 'linux', 1);
  return { a, b, setId: setIdFor(a.signKey), log: [g, makeAddEntry(a, info(b, 'b'), [g.id], 2)] };
}

describe('one saved group file', () => {
  it('joining by pairing: the set, its secrets and its device list arrive together or not at all', async () => {
    const X = group();
    await killEveryOperation(
      async (dir) => { await new MeshKeyStore(dir, sealer).loadOrCreate(); },
      async (dir) => { const { roster } = await open(dir); await adoptPairing({ setId: X.setId, secrets: new Map([[1, Buffer.alloc(32, 7)]]), stmts: new Map(), roster: X.log } as never, roster); },
      (s) => { expect([s.setId === null, s.secrets.size === 0, s.roster.length === 0]).toEqual(s.setId ? [false, false, false] : [true, true, true]); },
    );
  });

  it('switching groups: identity of the set, secrets, device list and what the server is owed change together', async () => {
    const Y = group(); const X = group(generateIdentity(), Y.b);
    await killEveryOperation(
      async (dir) => { const { keys, roster } = await open(dir); await keys.loadOrCreate(); await roster.switchTo(Y.log, (k) => { k.setId = Y.setId; k.secrets = new Map([[1, Buffer.alloc(32, 1)]]); }); },
      async (dir) => { const { roster } = await open(dir); await roster.switchTo(X.log, (k) => { k.past.push(Y.setId.toString('hex')); k.setId = X.setId; k.secrets = new Map([[1, Buffer.alloc(32, 2)]]); k.relay.pending = [X.log[1].id.toString('hex')]; }); },
      (s) => {
        const inX = s.setId!.equals(X.setId);
        expect(s.secrets.get(1)![0]).toBe(inX ? 2 : 1);
        // both lists are two entries long, so their ids are what tells them apart
        expect(s.roster.map((b) => parseEntry(b).id.toString('hex'))).toEqual((inX ? X.log : Y.log).map((e) => e.id.toString('hex')));
        expect(s.past).toEqual(inX ? [Y.setId.toString('hex')] : []);
        expect(s.relay.pending.length).toBe(inX ? 1 : 0);
      },
    );
  });

  it('removing a device: the removal is in the list exactly when the server is owed it', async () => {
    const X = group();
    const removal = makeRemoveEntry(X.a, X.b.deviceId, seenForNextEntry(X.log, X.a.deviceId), 3);
    await killEveryOperation(
      async (dir) => { const { keys, roster } = await open(dir); await keys.loadOrCreate(); await roster.switchTo(X.log, (k) => { k.setId = X.setId; }); },
      async (dir) => { const { roster } = await open(dir); await roster.append(removal, { tellRelay: true }); },
      (s) => { expect(s.relay.pending).toEqual(s.roster.length === 3 ? [removal.id.toString('hex')] : []); },
    );
  });
});
