// A kill between every disk step of a takeover (design 10, Phase 5 "a kill between every step of a takeover"; 5.4 "Becoming host: a crash at any step is safe").
// The steps that touch disk are: the new host writes its `takeover`, and the old host writes its `released`. Each is killed at EVERY disk operation
// (whole, and torn), the stores are reopened, the three devices exchange everything they hold, and every device must give the SAME decide answer, with
// exactly one host and nothing lost. Redoing the interrupted step then settles it.
import { describe, it, expect, afterEach } from 'vitest';
import * as path from 'node:path';
import { ControlStore } from '../store/control';
import { realFs } from '../store/fsio';
import { FaultFs, InjectedCrash } from '../../../../tests/mesh/support/store/fault-fs';
import { tmpRoot } from '../../../../tests/mesh/support/store/testkit';
import { identityFromSecrets } from '../crypto/identity';
import { RosterVerifier, makeAddEntry, makeGenesisEntry, seenForNextEntry, type SignedEntry } from '../crypto/roster';
import { ControlLog, type ControlStoreLike } from './control-log';
import { decide, type Decision } from './decide';
import { rosterView } from './roster-view';

const CHAT = 'synthetic:crash-chat';
const [A, B, C] = [1, 2, 3].map((n) => identityFromSecrets(Buffer.alloc(32, n + 20), Buffer.alloc(32, n + 70)));
const hex = (b: Buffer): string => b.toString('hex');
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

const verifier = new RosterVerifier(); const rlist: SignedEntry[] = [];
{
  const push = (e: SignedEntry): void => { verifier.add(e); rlist.push(e); };
  push(makeGenesisEntry(A, 'a', 'test', 1));
  for (const d of [B, C]) push(makeAddEntry(A, { name: 'x', platform: 'test', signKey: d.signKey, agreeKey: d.agreeKey }, seenForNextEntry(rlist, A.deviceId), 2));
}
const rview = rosterView(verifier, rlist);
const signKeyFor = (d: Buffer): Buffer | null => verifier.keyFor(hex(d)) ?? null;
const link = { follow: () => {}, sendLive: () => true, sendDurable: async () => ({ counter: 1 }) };
const mk = (cs: ControlStore): ControlStoreLike => ({ appendControl: (e) => cs.append(e), controlLog: (c) => cs.log(c), controlChats: () => cs.chats() });
const logOn = (cs: ControlStore, who: typeof A): ControlLog => new ControlLog({ store: mk(cs), identity: who, signKeyFor, link, setId: Buffer.alloc(32, 9), now: () => 1 });
const HEAD = { segment: 0, lines: 4, hash: 'ab'.repeat(32) };

async function exchange(logs: ControlLog[], stores: ControlStore[]): Promise<void> {
  for (let round = 0; round < 2; round++) for (const from of stores) for (const to of logs) for (const e of await from.log(CHAT)) await to.accept(e.body);
}
async function answers(logs: ControlLog[]): Promise<Decision[]> { return Promise.all(logs.map((l) => l.decision(CHAT, rview))); }
const canon = (d: Decision): string => JSON.stringify(d);

describe('kill between every step of a takeover', () => {
  for (const which of ['takeover written by the new host', 'release written by the old host'] as const) {
    it(`killed at every disk step of the ${which}: every device resolves it the same way, one host, nothing lost`, async () => {
      // the world before the interrupted step: A hosts (claim + summary), every device holds both
      // `failAt` is an absolute disk-operation number on the faulted device's store; the world is built with the same store, so the probe run tells us how many
      // operations the world takes (`before`) and the step takes (`total`); the real runs die at before + k.
      const faultOn = which === 'takeover written by the new host' ? 'B' : 'A';
      const faultIdx = faultOn === 'B' ? 1 : 0;
      const setup = async (failAt: number, tear: boolean): Promise<{ roots: string[]; fs: FaultFs; crashed: boolean; claimId: string; before: number }> => {
        const roots: string[] = [];
        for (let i = 0; i < 3; i++) { const t = await tmpRoot('mesh-takeover-crash-'); cleanups.push(t.cleanup); roots.push(path.join(t.dir, 'control')); }
        const fs = new FaultFs(failAt, { tear });
        const stores = roots.map((r, i) => new ControlStore(i === faultIdx ? fs : realFs, r));
        const logs = stores.map((s, i) => logOn(s, [A, B, C][i]));
        const claim = await logs[0].claim(CHAT, { head: HEAD, ranHere: true }); await logs[0].summary(CHAT, { lastLineAt: 1, lines: 4, replyEndLines: 4 });
        await exchange(logs, stores);
        const cid = hex(claim.id); const before = fs.ops;
        let crashed = false;
        try {
          const t = await logs[1].takeover(CHAT, { parent: [cid], segment: 0, atLines: 4, atHash: 'ab'.repeat(32), reason: 'host-offline' });
          if (which !== 'takeover written by the new host') {
            // the takeover is complete everywhere; the old host now writes its release (killed here)
            await exchange(logs, stores);
            await logs[0].released(CHAT, { takeover: hex(t.id), role: 'parent', owner: A.deviceId, tailLines: 3, tailHash: 'cd'.repeat(32), lastReplyEndInTail: 5 });
          }
        } catch (e) { if (!(e instanceof InjectedCrash)) throw e; crashed = true; }
        return { roots, fs, crashed, claimId: cid, before };
      };
      // count the disk operations of the step, in a run that never dies
      const probe = await setup(Number.MAX_SAFE_INTEGER, false);
      expect(probe.crashed).toBe(false);
      const total = probe.fs.ops - probe.before; expect(total).toBeGreaterThan(3);
      for (const tear of [false, true]) for (let k = 1; k <= total; k++) {
        const r = await setup(probe.before + k, tear);
        expect(r.crashed, `k=${k}`).toBe(true);
        // restart: every device reopens its folder with the real fs
        const stores = r.roots.map((root) => new ControlStore(realFs, root));
        const logs = stores.map((s, i) => logOn(s, [A, B, C][i]));
        for (const s of stores) expect(await s.damage(CHAT), `k=${k} tear=${tear}`).toEqual([]);
        await exchange(logs, stores);
        const ds = await answers(logs);
        const text = ds.map(canon);
        expect(new Set(text).size, `k=${k} tear=${tear}: devices disagree`).toBe(1);
        const d = ds[0];
        expect(d.versions[d.main].pending).toBe(false);
        expect([hex(A.deviceId), hex(B.deviceId)]).toContain(d.versions[d.main].host);        // exactly one host, one of the two
        expect(Object.values(d.versions).filter((v) => !v.tail)).toHaveLength(1);               // never a second live version from a kill
        // redo the interrupted step (what the service does on restart): it settles to the full answer
        if (which === 'takeover written by the new host') {
          if (d.versions[d.main].host === hex(A.deviceId)) await logs[1].takeover(CHAT, { parent: [r.claimId], segment: 0, atLines: 4, atHash: 'ab'.repeat(32), reason: 'host-offline' });
          await exchange(logs, stores);
          expect((await logs[2].decision(CHAT, rview)).versions[CHAT].host).toBe(hex(B.deviceId));
        } else {
          const cur = await logs[0].decision(CHAT, rview);
          const tail = cur.tails.find((t) => t.owner === hex(A.deviceId));
          if (tail && tail.fate === 'waiting') await logs[0].released(CHAT, { takeover: tail.entry, role: 'parent', owner: A.deviceId, tailLines: 3, tailHash: 'cd'.repeat(32), lastReplyEndInTail: 5 });
          await exchange(logs, stores);
          const fin = await Promise.all(logs.map((l) => l.decision(CHAT, rview)));
          expect(new Set(fin.map(canon)).size).toBe(1);
          expect(fin[0].tails.find((t) => t.owner === hex(A.deviceId))?.fate).toBe('version');   // the finished reply is kept as a version, not lost
        }
      }
    }, 600_000);
  }
});
