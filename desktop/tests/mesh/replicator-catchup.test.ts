// A device that lost everything catches up on many tiny chats quickly, announcements first, with the asks paced and the serve slots freed at the last batch (review 7, finding 7).
import os from 'node:os';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { chatGroup } from '../../src/main/mesh/replicator/ctx';
import { repWorld, wireId, lineSet, type World } from './replicator-world';
import { GROUP_LIVE, KIND_ACK, KIND_HEADS, KIND_WANT, ackBodyOf, ackMessage, headsBodyOf, wantBodyOf } from '../../src/main/mesh/replicator/wire';
import { RELAY_MAX_MESSAGES, RELAY_SELF_SHARE } from '../../src/main/mesh/relay-limits';
import { signWith } from '../../src/main/mesh/crypto/identity';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

async function run(K: number, hostile: number, junk = false): Promise<{ dPaced: number; peakA: number; virtualSeconds: number; all: boolean; closes: Record<string, number>; over: Record<string, number> }> {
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
  await world.devs.D.rep.idle(); world.devs.D.rep.stop(); await world.devs.D.link.stop(); await world.devs.D.store.close();
  for (const k of KS) { fs.rmSync(nodePath.join(world.dirs.D, k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(snapD, k))) fs.cpSync(nodePath.join(snapD, k), nodePath.join(world.dirs.D, k), { recursive: true }); }
  const lp = nodePath.join(world.dirs.D, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
  world.hub.stored.length = 0;
  const zero = (await world.devs.A.store.hashAt((await world.localOf('A', vs[0])) as Buffer, 0, 0)) as string; const aId = world.ids.A.deviceId;
  // `junk`: the reviewer's flooder (review 9): wants whose first lines do not match (one cheap nak each), intro asks and a heads ask, so no slot is held and the flood is pure answer traffic
  const bogus = Buffer.alloc(32, 7); let round = 0;
  const junkFlood = (): void => { round++; for (const h of hn) { const dl = world.devs[h].link; const vv = vs.slice((round * 7) % K, (round * 7) % K + 30); for (const V of vv) dl.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: aId, body: wantBodyOf({ version: V, haveLines: 3, haveHash: bogus, through: null, intro: false, round: 0, cover: null }) }); for (const V of vs.slice(0, 30)) dl.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: aId, body: wantBodyOf({ version: V, haveLines: 0, haveHash: Buffer.alloc(32), through: null, intro: true, round: 0, cover: null }) }); dl.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, to: aId, body: headsBodyOf({ page: 0, of: 1, ask: true, heads: [] }) }); } };
  const flood = (): void => { if (junk) { junkFlood(); return; } for (const h of hn) for (const V of vs.slice(0, 40)) world.devs[h].link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: aId, body: wantBodyOf({ version: V, haveLines: 0, haveHash: Buffer.from(zero, 'hex'), through: null, intro: false, round: 0, cover: null }) }); };
  const base = world.relayStats();
  await world.restart('D');
  let t = 0; let all = false; let peakA = 0;
  for (; t < (K > 300 ? 720 : 120); t++) { if (hostile) flood(); await world.clock.advance(STEP / 5); peakA = Math.max(peakA, world.devs.A.link.budget.used().messages); await q(); peakA = Math.max(peakA, world.devs.A.link.budget.used().messages); await world.clock.advance(STEP * 4 / 5); await q(); if (process.env.CU_DBG) fs.appendFileSync(dbgFile, `${t} ${await linesOf('D')} Dver${world.devs.D.rep.versions().length} Abud${JSON.stringify(world.devs.A.link.budget.used())} Dbud${JSON.stringify(world.devs.D.link.budget.used())} Dops${JSON.stringify(world.devs.D.carrier.windowOps())} Aops${JSON.stringify(world.devs.A.carrier.windowOps())} relay${JSON.stringify(world.relayStats())} A${JSON.stringify(world.devs.A.rep.counters())} D${JSON.stringify(world.devs.D.rep.counters())}\n`); if ((await linesOf('D')) === K * 30) { all = true; t += 1; break; } }
  const now = world.relayStats(); const closes = Object.fromEntries(names.map((n) => [n, now[n].closes - base[n].closes])); const over = Object.fromEntries(names.map((n) => [n, now[n].overLimit - base[n].overLimit]));
  const out = { linkEvents: { A: world.linkEvents.A, D: world.linkEvents.D }, dPaced: world.devs.D.rep.counters()['want-paced'] ?? 0, peakA, virtualSeconds: t * (STEP / 1000), all, closes, over, lastClose: Object.fromEntries(names.map((n) => [n, world.devs[n].carrier.relayStats.lastClose])) };
  if (process.env.MESH_REPLICATOR_BIG_OUT) fs.appendFileSync(process.env.MESH_REPLICATOR_BIG_OUT, `${K} chats, hostile ${hostile}: ${JSON.stringify(out)}\n`);
  return out;
}

// Measured 120 to 160 virtual seconds over about 60 runs (17 alone, 30 five at a time, a dozen more while looking for the cause): 125 x10, 130 x2, 135 x10, 140 x8 in the five-at-a-time batch, 160 the highest ever seen.
// 175 is that worst case plus three of the test's own 5-second steps. A real slowdown (hostile asks starving the honest device) is a multiple of this, not a few seconds.
const HOSTILE_CATCHUP_MAX_VIRTUAL_S = 175;

describe('a device that lost everything catches up on many tiny chats, inside the relay\'s real limits', () => {
  // WHY these bounds (review 8): the world models the relay's per-connection rules (a connection that sends more than 300 messages in 10 s is CLOSED, a hold past 100 in 10 s is refused) and every device plans
  // to use half of that. Each tiny chat costs the catching-up device about four messages (the link's fetches, the ask, the acknowledgement), so the honest speed is a few chats a second, not hundreds.
  it('100 chats of 30 lines from its one holder: complete, no connection closed, no hold refused', async () => {
    const r = await run(100, 0); expect(r.all, 'every chat complete').toBe(true); expect(r.dPaced, 'asks the catching-up device held back for its own ask rate and the connection\'s room (a hundred chats are more than one burst of asks)').toBeGreaterThan(0); expect(r.virtualSeconds).toBeLessThanOrEqual(90);
    expect(Object.values(r.closes).reduce((a, b) => a + b, 0), 'connections closed by the relay').toBe(0); expect(Object.values(r.over).reduce((a, b) => a + b, 0), 'holds refused').toBe(0);
  }, 1_800_000);
  it('the same with two hostile roster devices asking for lines every few seconds and never acknowledging', async () => {
    // WHY the spread is real and is not the machine's load or the keys: virtual time is NOT the same for the same inputs. Tried, each measured over 3 to 4 runs: fixed device keys (spread stayed 120-160); fixed keys plus every store/replicator
    // file call finished one at a time in the order asked (still 120-135); fixed random numbers too (still 125-155). Tracing every frame of two identical runs, they part ways at the first real-time race: a frame, a file call
    // and a one-millisecond relay delivery all finish on the operating system's schedule, and each result is acted on in whatever order they land inside one virtual step (the replicator then arms its next timer a different
    // distance from the step's edge). A world made fully repeatable would need an in-memory disk and virtual deliveries (a rewrite of the world); the bound is the measured worst case instead.
    const r = await run(100, 2); expect(r.all, 'every chat complete').toBe(true); expect(r.virtualSeconds).toBeLessThanOrEqual(HOSTILE_CATCHUP_MAX_VIRTUAL_S);
    expect(Object.values(r.closes).reduce((a, b) => a + b, 0), 'connections closed by the relay').toBe(0); expect(Object.values(r.over).reduce((a, b) => a + b, 0), 'holds refused').toBe(0);
  }, 1_800_000);
  it.skipIf(!process.env.MESH_REPLICATOR_BIG)('300 and 1,000 chats, with and without two hostile devices (MESH_REPLICATOR_BIG=1; the numbers are in the plan)', async () => {
    for (const [k, h] of ([[300, 0], [300, 2], [1000, 0], [1000, 2]] as Array<[number, number]>).filter(([k2]) => !process.env.MESH_REPLICATOR_BIG_ONLY || k2 === Number(process.env.MESH_REPLICATOR_BIG_ONLY))) { const r = await run(k, h); expect(r.all, `every chat complete (${k}, hostile ${h})`).toBe(true); expect(Object.values(r.closes).reduce((a, b) => a + b, 0), `closes (${k}, ${h})`).toBe(0); await w?.stopAll(); w?.cleanup(); w = null; }
  }, 14_400_000);
});

// WHY not a fixed /tmp/cu.out: two copies of the suite on one machine would write into each other's file; the process id keeps every copy's debug output apart (only used with CU_DBG set)
const dbgFile = `${os.tmpdir()}/cu-${process.pid}.out`;
describe('the relay\'s limits hold under the things that used to break them', () => {
  const sum = (o: Record<string, number>): number => Object.values(o).reduce((a, b) => a + b, 0);
  // WHY (review 9, finding 2): answers used to be sent whether or not the connection had room, and each asker started with more answers than its cap, so 14 hostile askers at once pushed the honest device past the
  // relay's limit and it was closed. Answers now wait for room in the same budget as everything else.
  it('fifteen hostile roster devices asking for lines at once: the honest device is never cut off by the relay, its own catch-up completes, and a live line still reaches it', async () => {
    const r = await run(30, 15, true); expect(r.all, 'every chat complete').toBe(true);
    expect(Object.entries(r.closes).filter(([n]) => !n.startsWith('X')).reduce((a, [, b]) => a + b, 0), 'honest devices closed by the relay').toBe(0);
    expect(Object.entries(r.over).filter(([n]) => !n.startsWith('X')).reduce((a, [, b]) => a + b, 0), 'honest holds refused').toBe(0);
    expect(r.peakA, 'most messages the honest device sent in any ten seconds (the relay closes a connection above 300)').toBeLessThanOrEqual(RELAY_MAX_MESSAGES);
    const world = w as World; const V = wireId('cu0');
    const before = (await world.heads('D', V)).lines; await world.append('A', V, lineSet(1, 'live', before));
    for (let i = 0; i < 4; i++) { await world.clock.advance(500); await world.settle(300_000, 15, 3); }
    expect((await world.heads('D', V)).lines, 'the live line reached D within two virtual seconds').toBe(before + 1);
  }, 3_000_000);
  it('an answer is counted in the connection\'s message budget: with the budget spent it waits (the budget never goes over, nothing is dropped) and is sent once there is room', async () => {
    w = await repWorld(['A', 'X'], { discoveryMs: 600_000 }); const world = w; const V = wireId('ans-budget');
    await world.create('A', V, { chatId: 'synthetic:chat-x' }); await world.append('A', V, lineSet(3, 'q')); await world.settle(300_000, 15, 3);
    world.devs.X.rep.stop();
    const A = world.devs.A; const aId = world.ids.A.deviceId; const bud = A.link.budget;
    for (let i = 0; i < RELAY_MAX_MESSAGES; i++) bud.spend();                                   // the connection has used everything the relay allows in this window
    const ops = (): number => Object.values(A.carrier.windowOps()).reduce((a, b) => a + b, 0);      // what the relay counted from A in the last ten seconds
    await world.clock.advance(11_000); await world.settle(300_000, 15, 3); for (let i = 0; i < RELAY_MAX_MESSAGES; i++) bud.spend();
    const sent0 = ops();
    world.devs.X.link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: aId, body: wantBodyOf({ version: V, haveLines: 0, haveHash: Buffer.alloc(32), through: null, intro: true, round: 0, cover: null }) });
    await world.settle(300_000, 15, 3);
    let peak = 0; let peakOps = 0; for (let i = 0; i < 8; i++) { await world.clock.advance(1_000); peak = Math.max(peak, bud.used().messages); peakOps = Math.max(peakOps, ops()); }
    expect(peak, 'messages in the window while the answer waits').toBeLessThanOrEqual(RELAY_MAX_MESSAGES);
    expect(A.rep.counters()['answer-delayed'] ?? 0, 'the answer was kept, not dropped').toBeGreaterThanOrEqual(1);
    expect(peakOps, 'nothing was sent while the budget was spent').toBeLessThanOrEqual(sent0);
    for (let i = 0; i < 6; i++) { await world.clock.advance(1_000); await world.settle(300_000, 15, 3); }
    expect(ops(), 'the answer went out once there was room').toBeGreaterThan(0);
  }, 600_000);
  // WHY (review 9, finding 5): the link's pacing is what keeps a device inside the relay's limits, so each of its guards is pinned by a test that fails when it is removed.
  it('the link acknowledges received frames only when the connection has room: with one message of room left, the fetch goes and the acknowledgement waits for the window', async () => {
    w = await repWorld(['A', 'D'], { discoveryMs: 600_000 }); const world = w; const V = wireId('ack-pace');
    await world.create('A', V, { chatId: 'synthetic:ack-pace' }); await world.append('A', V, lineSet(2, 'a')); await world.settle(300_000, 15, 3);
    const D = world.devs.D; const bud = D.link.budget; const recv = (): number => D.carrier.windowOps().received ?? 0;
    await world.clock.advance(12_000); await world.settle(300_000, 15, 3);                              // a quiet window
    for (let i = 0; i < Math.floor(RELAY_MAX_MESSAGES * RELAY_SELF_SHARE) - 1; i++) bud.spend();                                       // one message of room left
    const before = recv();
    await world.append('A', V, lineSet(1, 'b', 2)); await world.settle(300_000, 15, 3);
    for (let i = 0; i < 4; i++) { await world.clock.advance(1_000); await world.settle(300_000, 15, 3); }
    expect(recv() - before, 'acknowledgements sent while the connection had no room').toBe(0);
    for (let i = 0; i < 12; i++) { await world.clock.advance(1_000); await world.settle(300_000, 15, 3); }
    expect(recv() - before, 'the acknowledgement went once there was room').toBeGreaterThan(0);
  }, 600_000);
  it('an asker\'s serving is paced by ITS share of the window, which is divided among the devices asking: with thirteen askers, no more than a few batches in a window each', async () => {
    const ys = Array.from({ length: 13 }, (_, i) => `Y${i}`); w = await repWorld(['A', ...ys], { discoveryMs: 600_000 }); const world = w; for (const y of ys) world.devs[y].rep.stop();
    const V = wireId('share-chat'); await world.create('A', V, { chatId: 'synthetic:share-chat' });
    const fat = Array.from({ length: 1000 }, (_, i) => Buffer.from(`{"type":"user","message":{"content":"${String(i).padStart(4, '0')}${'x'.repeat(2000)}"}}\n`));
    for (let i = 0; i < 1000; i += 50) expect((await world.append('A', V, fat.slice(i, i + 50))).result).toBe('saved');
    await world.elapse(20_000, 5_000, true);
    const l = (await world.localOf('A', V)) as Buffer; const zero = (await world.devs.A.store.hashAt(l, 0, 0)) as string;
    for (const y of ys) world.devs[y].link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: world.ids.A.deviceId, body: wantBodyOf({ version: V, haveLines: 0, haveHash: Buffer.from(zero, 'hex'), through: null, intro: false, round: 0, cover: null }) });
    for (let t = 0; t < 10; t++) { await world.clock.advance(1000); await world.settle(300_000, 15, 3); }
    expect(world.devs.A.rep.counters()['serve-asker-paced'] ?? 0, 'askers held to their share of the batches in a window').toBeGreaterThan(0);
  }, 900_000);
  // WHY (review 10, finding 1): four devices that ask continuously and never acknowledge held every serving place, and a freed place went to the first waiting entry, which was always one of theirs (their steady
  // repeats keep their entries old); an honest device that asked late got nothing for as long as the flood lasted. The reviewer's shape: the honest device was away while the chats were made, the hostile devices
  // start a minute before it comes back (twenty valid asks each every five seconds, never acknowledged), and what the relay held for it is gone, so it can only ask.
  // The bounds. With four hostile devices the honest one is done within 150 virtual seconds (95 measured; on the old head nothing arrived in 300 s, and in the reviewer's twenty-minute run its first chat came after thirteen
  // minutes). With fourteen the fairness is by place-time held, so the honest device gets about a fifteenth of the places' time (a chat takes it twenty seconds or more of a place): its 30 chats took 17 virtual
  // minutes in one measured run, far too long to run here, so that case asserts that it IS served steadily (at least 4 chats in 300 s; the old head: 0) and that it says why it waits.
  for (const [hostile, bound] of [[4, 150], [14, 300]] as Array<[number, number]>) it(`${hostile} never-acknowledging devices asking continuously do not keep a late honest device from being served (${hostile === 4 ? 'all 30 chats within 150 virtual seconds' : 'at least 4 of 30 chats within 300 virtual seconds'}), and it says why while it waits`, async () => {
    const hn = Array.from({ length: hostile }, (_, i) => `X${i}`); w = await repWorld(['A', 'B', ...hn], { discoveryMs: 60_000 }); const world = w; const K = 30;
    world.devs.B.carrier.setOnline(false);
    const vs: Buffer[] = []; for (let i = 0; i < K; i++) { const V = wireId(`late${i}`); await world.create('A', V, { chatId: `synthetic:late-${i}` }); await world.append('A', V, lineSet(3 + (i % 4), `l${i}`)); vs.push(V); }
    for (let k = 0; k < 40; k++) { await world.clock.advance(3000); await world.settle(300_000, 15, 3); }
    for (const h of hn) world.devs[h].rep.stop();
    const zh = await Promise.all(vs.map(async (V) => Buffer.from((await world.devs.A.store.hashAt((await world.localOf('A', V)) as Buffer, 0, 0)) as string, 'hex'))); const aId = world.ids.A.deviceId;
    let tick = 0; const flood = (): void => { for (const h of hn) for (let j = 0; j < 20; j++) { const c = (tick * 3 + j) % K; world.devs[h].link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: aId, body: wantBodyOf({ version: vs[c], haveLines: 0, haveHash: zh[c], through: null, intro: false, round: 0, cover: null }) }); } tick++; };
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
  // WHY eight quiet looks, not three (review 9, finding 2): the world calls the devices quiet after a few real-time looks with nothing moving, then advances the VIRTUAL clock. On a machine already running other work, sixteen devices'
  // answers can still be in flight after three looks, and the clock then advances over work that has not been done yet, so what the relay counts in one virtual window is more than the devices chose to send. That is the test's own
  // clock, not the product (the one failure seen under a load of 8 to 13 did not repeat alone); more looks make it far less likely.
  it('a reconnect of all sixteen devices at once, each following forty chats, closes nobody and refuses nothing', async () => {
    const names = 'ABCDEFGHIJKLMNOP'.split(''); w = await repWorld(names, { discoveryMs: 600_000 }); const world = w;
    const vs: Buffer[] = []; for (let i = 0; i < 40; i++) { const V = wireId(`rc${i}`); await world.create('A', V, { chatId: `synthetic:rc-${i}` }); await world.append('A', V, lineSet(3, `r${i}`)); vs.push(V); }
    for (let t = 0; t < 60; t++) { await world.clock.advance(5000); await world.settle(300_000, 15, 8); let all = true; for (const n of names) for (const V of vs) { if ((await world.heads(n, V)).lines !== 3) { all = false; break; } if (!all) break; } if (all) break; }
    const base = world.relayStats();
    for (const n of names) world.devs[n].carrier.setOnline(false);
    await world.clock.advance(5000); for (const n of names) world.devs[n].carrier.setOnline(true);
    for (let t = 0; t < 24; t++) { await world.clock.advance(5000); await world.settle(300_000, 15, 8); }
    const now = world.relayStats();
    expect(sum(Object.fromEntries(names.map((n) => [n, now[n].closes - base[n].closes]))), 'connections closed by the relay').toBe(0);
    expect(sum(Object.fromEntries(names.map((n) => [n, now[n].overLimit - base[n].overLimit]))), 'holds refused').toBe(0);
  }, 3_600_000);
  it('a hostile device\'s one empty heads frame every 31 seconds makes no honest device exceed the relay\'s limits, and a live line still reaches the other device within two seconds', async () => {
    w = await repWorld(['A', 'D', 'X'], { discoveryMs: 600_000 }); const world = w; world.devs.X.rep.stop();
    const vs: Buffer[] = []; for (let i = 0; i < 100; i++) { const V = wireId(`pt${i}`); await world.create('A', V, { chatId: `synthetic:pt-${i}` }); await world.append('A', V, lineSet(3, `p${i}`)); vs.push(V); }
    for (let t = 0; t < 60; t++) { await world.clock.advance(5000); await world.settle(300_000, 15, 3); let have = 0; for (const V of vs) have += (await world.heads('D', V)).lines; if (have === 300) break; }
    const base = world.relayStats(); const trigger = (): void => { for (const to of [world.ids.A.deviceId, world.ids.D.deviceId]) world.devs.X.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, to, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [] }) }); };
    let delay = -1;
    for (let sec = 0; sec < 300; sec++) {
      if (sec % 31 === 0) trigger();
      if (sec === 100) await world.append('A', vs[0], lineSet(1, 'live', 3));
      await world.clock.advance(1000); await world.settle(300_000, 15, 3);
      if (sec >= 100 && delay < 0 && (await world.heads('D', vs[0])).lines === 4) delay = sec - 100 + 1;
    }
    const now = world.relayStats();
    expect(sum(Object.fromEntries(['A', 'D'].map((n) => [n, now[n].closes - base[n].closes]))), 'honest connections closed by the relay').toBe(0);
    expect(sum(Object.fromEntries(['A', 'D'].map((n) => [n, now[n].overLimit - base[n].overLimit]))), 'holds refused').toBe(0);
    expect(delay, 'virtual seconds until the live line reached D (-1: never)').toBeGreaterThan(0); expect(delay).toBeLessThanOrEqual(2);
  }, 3_600_000);
  it('a greedy asker that acknowledges every batch in advance and asks for the big chats over and over takes no more than its share of what A may send: no connection closed, an honest device still catches up, a live line reaches it within two seconds', async () => {
    w = await repWorld(['A', 'D', 'E', 'X'], { discoveryMs: 600_000 }); const world = w; world.devs.X.rep.stop();                        // X sends its frames by hand, signed with its own key
    const bigs: Buffer[] = []; for (let i = 0; i < 4; i++) { const V = wireId(`amp-big${i}`); await world.create('A', V, { chatId: `synthetic:amp-big-${i}` }); await world.append('A', V, lineSet(1100, `B${i}`)); bigs.push(V); }   // more than four frames each: an acknowledged session goes on sending
    const small: Buffer[] = []; for (let i = 0; i < 20; i++) { const V = wireId(`amp${i}`); await world.create('A', V, { chatId: `synthetic:amp-${i}` }); await world.append('A', V, lineSet(3, `a${i}`)); small.push(V); }
    const lines = async (n: string, vs: Buffer[]): Promise<number> => { let have = 0; for (const V of vs) have += (await world.heads(n, V)).lines; return have; };
    for (let t = 0; t < 240; t++) { await world.clock.advance(5000); await world.settle(300_000, 15, 3); if ((await lines('E', small)) === 60 && (await lines('E', bigs)) === 4400 && (await lines('D', small)) === 60) break; }
    const aId = world.ids.A.deviceId; const xId = world.devs.X.id; const zero: string[] = []; const full: string[] = [];
    for (const V of bigs) { const l = (await world.localOf('A', V)) as Buffer; zero.push((await world.devs.A.store.hashAt(l, 0, 0)) as string); full.push((await world.devs.A.store.hashAt(l, 0, 1100)) as string); }
    const greedy = (i: number): void => {
      const V = bigs[i % bigs.length];
      world.devs.X.link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: aId, body: wantBodyOf({ version: V, haveLines: 0, haveHash: Buffer.from(zero[i % bigs.length], 'hex'), through: null, intro: false, round: 0, cover: null }) });
      const h = Buffer.from(full[i % bigs.length], 'hex'); world.devs.X.link.sendLive({ group: GROUP_LIVE, kind: KIND_ACK, to: aId, body: ackBodyOf({ version: V, lines: 1100, hash: h, round: 0, sig: signWith(xId, ackMessage(xId.deviceId, V, 1100, h, 0)) }) });
    };
    const base = world.relayStats(); let delay = -1;
    for (let sec = 0; sec < 90; sec++) {
      for (let k = 0; k < 4; k++) greedy(sec * 4 + k);
      if (sec === 60) await world.append('A', small[0], lineSet(1, 'live', 3));
      await world.clock.advance(1000); await world.settle(300_000, 15, 3);
      if (sec >= 60 && delay < 0 && (await world.heads('E', small[0])).lines === 4) delay = sec - 60 + 1;
    }
    const now = world.relayStats();
    expect(['A', 'D', 'E'].reduce((n, d) => n + now[d].closes - base[d].closes, 0), 'honest connections closed by the relay').toBe(0);
    expect(['A', 'D', 'E'].reduce((n, d) => n + now[d].overLimit - base[d].overLimit, 0), 'holds refused').toBe(0);
    expect(world.devs.A.rep.counters()['serve-asker-paced'] ?? 0, 'the greedy asker was held to its share of the window').toBeGreaterThan(0);
    expect(delay, 'virtual seconds until the live line reached E (-1: never)').toBeGreaterThan(0); expect(delay).toBeLessThanOrEqual(2);
    expect(await lines('E', small), 'the honest device kept its small chats (and got the live line)').toBe(61);
  }, 3_600_000);
  it('a live line goes ahead of the catch-up batches queued in the link: it reaches another device within two seconds while a wiped device is copying big chats', async () => {
    w = await repWorld(['A', 'D', 'E'], { discoveryMs: 600_000 }); const world = w;
    const KS = ['store', 'replicator', 'witness']; const snapD = world.dirs.D + '-empty'; fs.rmSync(snapD, { recursive: true, force: true }); fs.mkdirSync(snapD, { recursive: true });
    for (const k of KS) if (fs.existsSync(nodePath.join(world.dirs.D, k))) fs.cpSync(nodePath.join(world.dirs.D, k), nodePath.join(snapD, k), { recursive: true });
    const bigs: Buffer[] = []; for (let i = 0; i < 8; i++) { const V = wireId(`lv-big${i}`); await world.create('A', V, { chatId: `synthetic:lv-big-${i}` }); await world.append('A', V, lineSet(1100, `L${i}`)); bigs.push(V); }
    const live = wireId('lv-small'); await world.create('A', live, { chatId: 'synthetic:lv-small' }); await world.append('A', live, lineSet(3, 's'));
    const all = [...bigs, live];
    for (let t = 0; t < 240; t++) { await world.clock.advance(5000); await world.settle(300_000, 15, 3); let ok = true; for (const V of all) for (const n of ['D', 'E']) if ((await world.heads(n, V)).lines === 0) ok = false; if (ok && (await world.heads('D', bigs[7])).lines === 1100 && (await world.heads('E', bigs[7])).lines === 1100) break; }
    await world.devs.D.rep.idle(); world.devs.D.rep.stop(); await world.devs.D.link.stop(); await world.devs.D.store.close();
    for (const k of KS) { fs.rmSync(nodePath.join(world.dirs.D, k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(snapD, k))) fs.cpSync(nodePath.join(snapD, k), nodePath.join(world.dirs.D, k), { recursive: true }); }
    const lp = nodePath.join(world.dirs.D, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
    world.hub.stored.length = 0; await world.restart('D');
    for (let sec = 0; sec < 20; sec++) { await world.clock.advance(1000); await world.settle(300_000, 15, 3); }        // the copy of the big chats is under way
    await world.append('A', live, lineSet(1, 'live', 3)); let delay = -1;
    for (let sec = 0; sec < 20; sec++) { await world.clock.advance(1000); await world.settle(300_000, 15, 3); if (delay < 0 && (await world.heads('E', live)).lines === 4) delay = sec + 1; }
    expect(delay, 'virtual seconds until the live line reached E (-1: never)').toBeGreaterThan(0); expect(delay).toBeLessThanOrEqual(2);
  }, 3_600_000);
  it('a hostile device\'s empty heads frame every second queues each announcement once, and the pushes use at most a fifth of A\'s message share', async () => {
    w = await repWorld(['A', 'D', 'X'], { discoveryMs: 600_000 }); const world = w; world.devs.X.rep.stop();
    for (let i = 0; i < 250; i++) { const V = wireId(`pg${i}`); await world.create('A', V, { chatId: `synthetic:pg-${i}` }); await world.append('A', V, lineSet(2, `p${i}`)); }
    for (let t = 0; t < 60; t++) { await world.clock.advance(5000); await world.settle(300_000, 15, 3); }
    // X lists nothing, so every empty list from X makes A want to push all 250 announcements to it (X's replicator is stopped: it never learns them)
    const startsBefore = world.devs.A.rep.counters()['intro-push-started'] ?? 0; let peak = 0;
    for (let sec = 0; sec < 60; sec++) {
      world.devs.X.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, to: world.ids.A.deviceId, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [] }) });
      await world.clock.advance(1000); await world.settle(300_000, 15, 3); peak = Math.max(peak, world.devs.A.link.budget.used().messages);
    }
    expect((world.devs.A.rep.counters()['intro-push-started'] ?? 0) - startsBefore, 'pushes started by sixty triggers in sixty seconds (each announcement is queued once per window)').toBeLessThanOrEqual(4);
    expect(peak, 'the most messages A had used in one window while it was being triggered (its share is 150)').toBeLessThanOrEqual(90);
  }, 3_600_000);
  // WHY (review 9, finding 3): a session was released after thirty seconds without an acknowledgement even while its parts were still going out, so the asker's next ask started a SECOND stream of the same line (hundreds of
  // `part-out-of-order` restarts, two to four times slower). A part leaving is progress.
  it('a 60 MiB line that takes longer than the thirty-second stall timer to send goes out as ONE stream: the session is not released while parts are still leaving', async () => {
    // (every relay call and delivery takes up to 20 real ms: the line must arrive whole when the relay is slow, as the product has to cope with; the virtual clock must not care how long that takes in real time)
    w = await repWorld(['A', 'D'], { discoveryMs: 600_000, jitterMs: 20 }); const world = w; const V = wireId('huge-line'); const group = chatGroup(world.setId, 'synthetic:huge-line');
    world.devs.D.carrier.setOnline(false);
    await world.create('A', V, { chatId: 'synthetic:huge-line' }); await world.append('A', V, [Buffer.concat([Buffer.from('{"type":"user","message":{"content":"'), Buffer.alloc(60 * 1024 * 1024, 0x62), Buffer.from('"}}\n')])]);
    for (let i = 0; i < 12; i++) { await world.clock.advance(5_000); await world.settle(300_000, 15, 8); }       // a minute of the clock: the link paces the 120 parts of a 60 MiB line, so the push takes a while; (the writer's own push of the new line is finished before the test slows the link: it must not be a second stream)
    world.hub.releaseThrough(group, 1_000_000);
    const link = world.devs.A.link as unknown as { sendDurable: (a: unknown) => Promise<{ counter: number }> }; const real = link.sendDurable.bind(link);
    link.sendDurable = async (a: unknown) => { await new Promise<void>((r) => { world.clock.setTimeout(() => r(), 500); }); return real(a); };       // 120 parts at half a second each: a minute, twice the stall timer
    world.devs.D.carrier.setOnline(true);
    for (let t = 0; t < 120; t++) { await world.clock.advance(2000); await world.settle(300_000, 15, 3); if ((await world.heads('D', V)).lines === 1) break; }
    expect((await world.heads('D', V)).lines, 'the big line arrived whole').toBe(1);
    expect(world.devs.D.rep.counters()['part-out-of-order'] ?? 0, 'restarts of the stream seen by the receiver').toBe(0);
    expect(world.devs.A.rep.counters()['serve-stalled'] ?? 0, 'sessions released by the stall timer').toBe(0);
  }, 1_800_000);
  // WHY (the 60 MiB failure under real-time jitter was the test world's fault, proven by `world-clock.test.ts`; this pins that the PRODUCT does not lose a big line when the relay is slow and repeats frames): a 5 MiB line, every relay
  // call delayed by up to 20 real ms and every held part stored twice, still arrives whole, once.
  it('a big line arrives whole and once when the relay is slow and stores every part twice', async () => {
    w = await repWorld(['A', 'D'], { discoveryMs: 600_000, jitterMs: 20 }); const world = w; const V = wireId('dup-line'); const group = chatGroup(world.setId, 'synthetic:dup-line');
    world.devs.D.carrier.setOnline(false);
    await world.create('A', V, { chatId: 'synthetic:dup-line' }); await world.append('A', V, [Buffer.concat([Buffer.from('{"type":"user","message":{"content":"'), Buffer.alloc(5 * 1024 * 1024, 0x62), Buffer.from('"}}\n')])]);
    for (let i = 0; i < 6; i++) { await world.clock.advance(5_000); await world.settle(300_000, 15, 3); }
    world.hub.groups.clear(); world.hub.holdFilter = () => 'dup';
    world.devs.D.carrier.setOnline(true);
    for (let t = 0; t < 120 && (await world.heads('D', V)).lines < 1; t++) { await world.clock.advance(2000); await world.settle(300_000, 15, 3); }
    expect((await world.heads('D', V)).lines, 'the line arrived').toBe(1);
    expect((await world.readAll('D', V))[0].length, 'whole').toBe((await world.readAll('A', V))[0].length);
    void group;
  }, 600_000);
  it('an ask repeated while the first one is still being SENT does not start a second stream of the same big line (the asker would see part 0, part 1, part 0 ... and neither would finish)', async () => {
    w = await repWorld(['A', 'D'], { discoveryMs: 600_000 }); const world = w; const V = wireId('big-line'); const group = chatGroup(world.setId, 'synthetic:big-line');
    world.devs.D.carrier.setOnline(false);
    await world.create('A', V, { chatId: 'synthetic:big-line' }); await world.append('A', V, [Buffer.concat([Buffer.from('{"type":"user","message":{"content":"'), Buffer.alloc(3 * 1024 * 1024, 0x62), Buffer.from('"}}\n')])]);
    world.hub.releaseThrough(group, 1_000_000);                                                    // nothing waits at the relay: D can only ask A
    // A's link sends slowly (each part takes a long time to get its hold), longer than D's stall timer
    const link = world.devs.A.link as unknown as { sendDurable: (a: unknown) => Promise<{ counter: number }> }; const real = link.sendDurable.bind(link);
    link.sendDurable = async (a: unknown) => { await new Promise<void>((r) => { world.clock.setTimeout(() => r(), 6_000); }); return real(a); };
    world.devs.D.carrier.setOnline(true);
    for (let t = 0; t < 40; t++) { await world.clock.advance(3000); await world.settle(300_000, 15, 3); if ((await world.heads('D', V)).lines === 1) break; }
    expect((await world.heads('D', V)).lines, 'the big line arrived whole').toBe(1);
    expect(world.devs.A.rep.counters()['serve-repeat-ask-while-sending'] ?? 0, 'D asked again while A was still sending').toBeGreaterThan(0);
  }, 1_800_000);
  it('an asker is also held to its share of the BYTES of a window: with a small allowance, an asker is paced after its first batch even though the window would allow four', async () => {
    w = await repWorld(['A', 'X'], { discoveryMs: 600_000, serveQueueLimits: { bytesPerWindow: 1024 * 1024 } }); const world = w; world.devs.X.rep.stop();
    const V = wireId('bytes-chat'); await world.create('A', V, { chatId: 'synthetic:bytes-chat' });
    const fat = Array.from({ length: 1000 }, (_, i) => Buffer.from(`{"type":"user","message":{"content":"${String(i).padStart(4, '0')}${'x'.repeat(2000)}"}}\n`));
    for (let i = 0; i < 1000; i += 50) expect((await world.append('A', V, fat.slice(i, i + 50))).result).toBe('saved');
    await world.elapse(20_000, 5_000, true);
    const l = (await world.localOf('A', V)) as Buffer; const zero = (await world.devs.A.store.hashAt(l, 0, 0)) as string;
    world.devs.X.link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: world.ids.A.deviceId, body: wantBodyOf({ version: V, haveLines: 0, haveHash: Buffer.from(zero, 'hex'), through: null, intro: false, round: 0, cover: null }) });
    for (let t = 0; t < 10; t++) { await world.clock.advance(1000); await world.settle(300_000, 15, 3); }
    expect(world.devs.A.rep.counters()['serve-asker-paced-bytes'] ?? 0, 'the asker was held back by the bytes of the window').toBeGreaterThan(0);
  }, 900_000);
});
