// A late honest device is still served while other devices ask without stopping. Its own file, apart from replicator-catchup.test.ts, so the slow cases run side by side (several minutes of real CPU).
import { afterEach, describe, expect, it } from 'vitest';
import { repWorld, wireId, lineSet, type World } from './replicator-world';
import { GROUP_LIVE, KIND_WANT, wantBodyOf } from '../../src/main/mesh/replicator/wire';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

describe('the relay\'s limits hold under the things that used to break them', () => {
  // WHY (review 10, finding 1): four devices that ask continuously and never acknowledge held every serving place, and a freed place went to the first waiting entry, which was always one of theirs (their steady
  // repeats keep their entries old); an honest device that asked late got nothing for as long as the flood lasted. The reviewer's shape: the honest device was away while the chats were made, the hostile devices
  // start a minute before it comes back (twenty valid asks each every five seconds, never acknowledged), and what the relay held for it is gone, so it can only ask.
  // The bounds. With four hostile devices the honest one is done within 150 virtual seconds (95 measured; on the old head nothing arrived in 300 s, and in the reviewer's twenty-minute run its first chat came after thirteen
  // minutes). With fourteen the fairness is by place-time held, so the honest device gets about a fifteenth of the places' time (a chat takes it twenty seconds or more of a place): its 30 chats took 17 virtual
  // minutes in one measured run, far too long to run here, so that case asserts that it IS served steadily (at least 4 chats in 300 s; the old head: 0) and that it says why it waits.
  for (const [hostile, bound] of [[4, 150], [14, 300]] as Array<[number, number]>) it(`${hostile} never-acknowledging devices asking continuously do not keep a late honest device from being served (${hostile === 4 ? 'all 30 chats within 150 virtual seconds' : 'at least 4 of 30 chats within 300 virtual seconds'}), and it says why while it waits`, async () => {
    const hn = Array.from({ length: hostile }, (_, i) => `X${i}`); w = await repWorld(['A', 'B', ...hn], { discoveryMs: 60_000 }); const world = w; const K = 30;
    world.devs.B.carrier.setOnline(false);
    const vs: Buffer[] = []; for (let i = 0; i < K; i++) { const V = wireId(`late${i}`); await world.create('A', V, { chatId: `claude-code:synthetic-late-${i}` }); await world.append('A', V, lineSet(3 + (i % 4), `l${i}`)); vs.push(V); }
    for (let k = 0; k < 40; k++) { await world.clock.advance(3000); await world.settle(300_000, 15, 3); }
    for (const h of hn) world.devs[h].rep.stop();
    const zh = await Promise.all(vs.map(async (V) => Buffer.from((await world.devs.A.store.hashAt((await world.localOf('A', V)) as Buffer, 0, 0)) as string, 'hex'))); const aId = world.ids.A.deviceId;
    let tick = 0; const flood = (): void => { for (const h of hn) for (let j = 0; j < 20; j++) { const c = (tick * 3 + j) % K; world.devs[h].link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: aId, body: wantBodyOf({ version: vs[c], haveLines: 0, haveHash: zh[c], through: null, intro: false, cover: null }) }); } tick++; };
    world.hub.groups.clear();                                                                // (what the relay held for the honest device is gone: it can only ask)
    const second = async (): Promise<void> => { await world.clock.advance(1000); await world.settle(300_000, 15, 3); };
    for (let r = 0; r < 12; r++) { flood(); for (let k = 0; k < 5; k++) await second(); }
    world.devs.B.carrier.setOnline(true);
    const held = async (): Promise<number> => { let g = 0; for (const V of vs) if ((await world.heads('B', V)).lines > 0) g++; return g; };
    let secs = 0; let sawReason = false;
    for (let r = 0; r < bound / 5 && (await held()) < K; r++) {
      flood(); for (let k = 0; k < 5; k++) await second(); secs += 5;
      if (secs >= 90 && (await held()) < K) for (const V of world.devs.B.rep.versions()) { const st = await world.devs.B.rep.status(V); if (st.state === 'pulling' && /waiting-for-a-turn/.test(st.reason ?? '')) sawReason = true; }
    }
    if (hostile === 4) { expect(await held(), 'chats held by the late honest device').toBe(K); expect(secs, 'virtual seconds from the honest device coming back').toBeLessThanOrEqual(bound); }
    else expect(await held(), 'chats held by the late honest device after five virtual minutes').toBeGreaterThanOrEqual(4);
    expect(world.relayStats().A.closes + world.relayStats().B.closes, 'honest devices closed by the relay').toBe(0);
    if (hostile === 14) expect(sawReason, 'a device waiting more than a minute for a turn says so by name').toBe(true);
  }, 3_000_000);
});
