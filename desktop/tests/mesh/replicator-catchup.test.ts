// A device that lost everything catches up on many tiny chats quickly, announcements first, with the asks paced and the serve slots freed at the last batch (review 7, finding 7).
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { repWorld, wireId, lineSet, type World } from './replicator-world';
import { GROUP_LIVE, KIND_WANT, wantBodyOf } from '../../src/main/mesh/replicator/wire';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

async function run(K: number, hostile: number): Promise<{ virtualSeconds: number; all: boolean }> {
  const hn = Array.from({ length: hostile }, (_, i) => `X${i}`); const names = ['A', 'D', ...hn];
  w = await repWorld(names, { discoveryMs: 600_000 }); const world = w;
  const KS = ['store', 'replicator', 'witness']; const snapD = world.dirs.D + '-empty'; fs.rmSync(snapD, { recursive: true, force: true }); fs.mkdirSync(snapD, { recursive: true });
  for (const k of KS) if (fs.existsSync(nodePath.join(world.dirs.D, k))) fs.cpSync(nodePath.join(world.dirs.D, k), nodePath.join(snapD, k), { recursive: true });
  for (const h of hn) world.devs[h].rep.stop();                                       // their replicators are stopped: pure frame sources
  const vs: Buffer[] = [];
  const linesOf = async (n: string): Promise<number> => { let have = 0; for (const V of vs) { const l = await world.devs[n].rep.localId(V).catch(() => null); if (l) have += (await world.devs[n].store.head(l).catch(() => ({ lines: 0 }))).lines; } return have; };
  const q = (): Promise<void> => world.settle(300_000, 15, 3);                        // (the world's own settle: it waits for real quiescence, so work is never behind the virtual clock)
  for (let i = 0; i < K; i++) { const V = wireId(`cu${i}`); await world.create('A', V, { chatId: `synthetic:chat-${i}` }); await world.append('A', V, lineSet(30, `c${i}`)); vs.push(V); if (i % 50 === 49) await q(); }
  const STEP = 5000; const tick = async (): Promise<void> => { await world.clock.advance(STEP); await q(); };
  for (let t = 0; t < 240 && (await linesOf('D')) < K * 30; t++) await tick();       // D is fully in sync with A before it loses everything
  expect(await linesOf('D')).toBe(K * 30);
  // D loses everything (store, replicator folder, witness); the relay holds nothing for it any more
  await world.devs.D.rep.idle(); world.devs.D.rep.stop(); world.devs.D.link.stop(); await world.devs.D.store.close();
  for (const k of KS) { fs.rmSync(nodePath.join(world.dirs.D, k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(snapD, k))) fs.cpSync(nodePath.join(snapD, k), nodePath.join(world.dirs.D, k), { recursive: true }); }
  const lp = nodePath.join(world.dirs.D, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
  world.hub.stored.length = 0;
  const zero = (await world.devs.A.store.hashAt((await world.localOf('A', vs[0])) as Buffer, 0, 0)) as string; const aId = world.ids.A.deviceId;
  const flood = (): void => { for (const h of hn) for (const V of vs.slice(0, 40)) world.devs[h].link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: aId, body: wantBodyOf({ version: V, haveLines: 0, haveHash: Buffer.from(zero, 'hex'), through: null, intro: false, round: 0, cover: null }) }); };
  await world.restart('D');
  let t = 0; let all = false;
  for (; t < 120; t++) { if (hostile) flood(); await tick(); if (process.env.CU_DBG) fs.appendFileSync('/tmp/cu.out', `${t} ${await linesOf('D')} A${JSON.stringify(world.devs.A.rep.counters())} D${JSON.stringify(world.devs.D.rep.counters())}\n`); if ((await linesOf('D')) === K * 30) { all = true; t += 1; break; } }
  return { virtualSeconds: t * (STEP / 1000), all };
}

describe('a device that lost everything catches up on many tiny chats', () => {
  it('300 chats of 30 lines from its one holder within 40 virtual seconds (before the fix: 60 chats took 570)', async () => {
    const r = await run(300, 0); expect(r.all, 'every chat complete').toBe(true); expect(r.virtualSeconds).toBeLessThanOrEqual(40);
  }, 1_800_000);
  it('the same with two hostile roster devices asking for lines every second and never acknowledging', async () => {
    const r = await run(300, 2); expect(r.all, 'every chat complete').toBe(true); expect(r.virtualSeconds).toBeLessThanOrEqual(40);
  }, 1_800_000);
  it.skipIf(!process.env.MESH_REPLICATOR_BIG)('1,000 chats within well under 5 virtual minutes, with and without two hostile devices (MESH_REPLICATOR_BIG=1; about 10 minutes of real time)', async () => {
    for (const h of [0, 2]) { const r = await run(1000, h); if (process.env.MESH_REPLICATOR_BIG_OUT) fs.appendFileSync(process.env.MESH_REPLICATOR_BIG_OUT, `1000 chats, hostile ${h}: ${r.virtualSeconds} virtual seconds, complete ${r.all}\n`); expect(r.all, `every chat complete (hostile ${h})`).toBe(true); expect(r.virtualSeconds, `virtual seconds (hostile ${h})`).toBeLessThanOrEqual(120); await w?.stopAll(); w?.cleanup(); w = null; }
  }, 7_200_000);
});
