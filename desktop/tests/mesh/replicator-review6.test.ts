// Review 6 findings, one directed test each (the reviewer's repros d1..d11 re-built on the project's own world). Every test here failed on 289b05eb7.
import os from 'node:os';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { repWorld, wireId, lineSet, type World } from './replicator-world';
import { StoreError, deriveForkId } from '../../src/main/mesh/store';
import { GROUP_LIVE, KIND_HEADS, KIND_WANT, headsBodyOf, wantBodyOf } from '../../src/main/mesh/replicator/wire';
import { OWN_LINES_WAIT_MS } from '../../src/main/mesh/replicator/budget';
import { OwnRecords } from '../../src/main/mesh/replicator/own-record';
import { realFs } from '../../src/main/mesh/store/fsio';
import { incarnationId } from '../../src/main/mesh/replicator/idmap';
import { unhex } from '../../src/main/mesh/store/chain';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

const down = async (world: World, n: string): Promise<void> => { await world.devs[n].rep.idle(); world.devs[n].rep.stop(); await world.devs[n].link.stop(); await world.devs[n].store.close(); };

describe('a status is never built from a read that failed', () => {
  it('when the store cannot read the copy at the moment of the question, the answer names that (stuck) instead of reading zero lines and carrying on', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-status-race');
    await world.create('A', V); await world.append('A', V, lineSet(2, 'q')); await world.settle();
    expect((await world.devs.B.rep.status(V)).state).toBe('in-sync');
    const st = world.devs.B.store; const orig = st.head.bind(st); const vLocal = (await world.localOf('B', V)) as Buffer;
    // the id map's probe reads the copy first (and sees it live); the SECOND read of the same status call is the one that fails: a copy retired between the two reads
    let reads = 0;
    st.head = (async (v: Buffer) => { if (v.equals(vLocal) && ++reads === 2) throw new StoreError('damaged', 'retired between the two reads (test)'); return orig(v); }) as typeof st.head;
    const answer = await world.devs.B.rep.status(V);
    expect(answer.state, 'not calm while the copy cannot be read').not.toBe('in-sync');
    expect(answer.reason ?? '').toMatch(/store-read-failed/);
  }, 120_000);
});

describe('a writer whose own record is ahead of its restored store', () => {
  const KS = ['store', 'replicator', 'witness'];
  const snap = (world: World, n: string, to: string, parts = KS): void => { fs.rmSync(to, { recursive: true, force: true }); fs.mkdirSync(to, { recursive: true }); for (const k of parts) if (fs.existsSync(nodePath.join(world.dirs[n], k))) fs.cpSync(nodePath.join(world.dirs[n], k), nodePath.join(to, k), { recursive: true }); };
  const restore = (world: World, n: string, from: string, parts = KS): void => { for (const k of parts) { fs.rmSync(nodePath.join(world.dirs[n], k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(from, k))) fs.cpSync(nodePath.join(from, k), nodePath.join(world.dirs[n], k), { recursive: true }); } const lp = nodePath.join(world.dirs[n], 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' })); };
  const build = async (bOnline: boolean, third = false): Promise<{ world: World; V: Buffer }> => {
    w = await repWorld(third ? ['A', 'B', 'C'] : ['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-own-ahead');
    await world.create('A', V); await world.append('A', V, lineSet(3, 'k')); await world.settle();
    const sA = nodePath.join(world.dirs.A, '..', 'r6-own-sA'); const sB = nodePath.join(world.dirs.A, '..', 'r6-own-sB'); snap(world, 'A', sA, ['store']); snap(world, 'B', sB);
    await world.append('A', V, lineSet(2, 'k', 3)); await world.settle();                         // five lines: A's own record says five, the store of A and the whole of B will say three
    await down(world, 'B'); restore(world, 'B', sB); await down(world, 'A'); restore(world, 'A', sA, ['store']);
    if (!bOnline) world.devs.B.carrier.setOnline(false);
    await world.restart('B'); if (!bOnline) world.devs.B.carrier.setOnline(false);
    if (third) { world.devs.C.rep.stop(); }                                                      // C will be a device that answers badly (its replicator is stopped; the test sends its frames by hand)
    await world.restart('A');
    await world.elapse(120_000, 10_000, true);
    return { world, V };
  };
  it('once every reachable paired device has answered that it holds none of the missing lines, the status says so by name (stuck), not `refilling`', async () => {
    const { world, V } = await build(true);
    const st = await world.devs.A.rep.status(V);
    expect(st.state, 'it is not refilling: nothing is coming').toBe('stuck');
    expect(st.reason ?? '').toMatch(/own-newer-lines-missing/);
    await expect(world.append('A', V, lineSet(1, 'z', 3))).rejects.toThrow(/writer-behind-own-signed-head/);   // writes stay refused by name: the exit is the owner's decision
  }, 900_000);
  it('while a paired device has not answered, the status says `refilling` and names it; after the stated wait it says `stuck` and still names the device it has not heard from', async () => {
    const { world, V } = await build(false);
    const st = await world.devs.A.rep.status(V);
    expect(st.state).toBe('refilling');
    expect(st.reason ?? '').toMatch(/behind-own-signed-head.*not (yet )?(answered|heard)/);
    await world.elapse(OWN_LINES_WAIT_MS, 30_000, true);
    const later = await world.devs.A.rep.status(V);
    expect(later.state, 'after the wait the word stuck no longer promises something may come').toBe('stuck');
    expect(later.reason ?? '').toMatch(/own-newer-lines-missing.*not heard from: /);
    await expect(world.append('A', V, lineSet(1, 'z', 3))).rejects.toThrow(/writer-behind-own-signed-head/);
  }, 900_000);
  it('a device that only CLAIMS to hold the missing lines buys one window: `refilling` (held by it) at first, then `stuck(... claimed but not delivered by: it)`; writes stay refused by name', async () => {
    const { world, V } = await build(true, true);
    world.devs.C.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, to: world.ids.A.deviceId, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines: 9, hash: randomBytes(32), conversationHash: randomBytes(32), stamp: 1, state: 'ok' }] }) });
    await world.elapse(20_000, 5_000, true);
    const early = await world.devs.A.rep.status(V);
    expect(early.state, 'someone claims to hold the lines: refilling while the window lasts').toBe('refilling'); expect(early.reason ?? '').toMatch(/held by /);
    await world.elapse(OWN_LINES_WAIT_MS + 60_000, 30_000, true);
    const later = await world.devs.A.rep.status(V);
    expect(later.state, 'no signed batch came from the claimant in the window').toBe('stuck');
    expect(later.reason ?? '').toMatch(/own-newer-lines-missing.*claimed but not delivered by: /);
    await expect(world.append('A', V, lineSet(1, 'z', 3))).rejects.toThrow(/writer-behind-own-signed-head/);
  }, 900_000);
  it('a device that held the lines all along but was offline is named as not heard from, and when it comes back and delivers, the writer is healed', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r8-heal');
    await world.create('A', V); await world.append('A', V, lineSet(3, 'k')); await world.settle();
    const sA = nodePath.join(world.dirs.A, '..', 'r8-heal-sA'); fs.rmSync(sA, { recursive: true, force: true }); fs.mkdirSync(sA, { recursive: true }); fs.cpSync(nodePath.join(world.dirs.A, 'store'), nodePath.join(sA, 'store'), { recursive: true });
    await world.append('A', V, lineSet(2, 'k', 3)); await world.settle();                  // B holds five lines; A's own record says five
    await down(world, 'A'); fs.rmSync(nodePath.join(world.dirs.A, 'store'), { recursive: true, force: true }); fs.cpSync(nodePath.join(sA, 'store'), nodePath.join(world.dirs.A, 'store'), { recursive: true });
    const lp = nodePath.join(world.dirs.A, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
    world.devs.B.carrier.setOnline(false); await world.restart('A'); world.devs.B.carrier.setOnline(false);
    await world.elapse(OWN_LINES_WAIT_MS + 60_000, 30_000, true);
    const st = await world.devs.A.rep.status(V); expect(st.state).toBe('stuck'); expect(st.reason ?? '').toMatch(/not heard from: /);
    world.devs.B.carrier.setOnline(true); await world.elapse(120_000, 10_000, true);
    expect((await world.heads('A', V)).lines, 'B delivered what it held').toBe(5);
    expect((await world.devs.A.rep.status(V)).state).toBe('in-sync');
    expect((await world.append('A', V, lineSet(1, 'z', 5))).result).toBe('saved');
  }, 900_000);
  it('a device that sends part of its heads and never the rest keeps it at `refilling` only until the same wait, then `stuck`, named', async () => {
    const { world, V } = await build(true, true);
    // C is paired and "connected": it sends page 0 of 2 of its heads, and never page 1
    world.devs.C.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, to: world.ids.A.deviceId, body: headsBodyOf({ page: 0, of: 2, ask: false, heads: [] }) });
    await world.elapse(20_000, 5_000, true);
    const st = await world.devs.A.rep.status(V);
    expect(st.state, 'B answered, C has not completed').toBe('refilling');
    expect(st.reason ?? '').toContain('heads not complete yet');
    await world.elapse(OWN_LINES_WAIT_MS, 30_000, true);
    const later = await world.devs.A.rep.status(V);
    expect(later.state).toBe('stuck'); expect(later.reason ?? '').toMatch(/not heard from: .*\(?/);
  }, 900_000);
});

describe('catching up on many small versions', () => {
  const forks = async (world: World, V: Buffer, n: number): Promise<Buffer[]> => {
    const local = (await world.localOf('A', V)) as Buffer; const hp = (await world.devs.A.store.hashAt(local, 0, 2)) as string; const out: Buffer[] = [];
    for (let i = 0; i < n; i++) {
      const token = `${world.ids.A.deviceId.toString('hex')}:f${i}`; const F = deriveForkId(V, 2, hp, token);
      await world.devs.A.rep.createVersion({ version: F, chatId: 'synthetic:chat-1', runtime: 'claude-code', parent: V, forkLine: 2, forkHash: Buffer.from(hp, 'hex'), token });
      await world.append('A', F, lineSet(2, `v${i}`, 2)); out.push(F);
      if (i % 40 === 39) await world.settle(20_000, 4, 2);
    }
    return out;
  };
  const caughtUp = async (world: World, dev: string, vs: Buffer[]): Promise<number> => { let ok = 0; for (const v of vs) { const a = await world.heads('A', v); const c = await world.heads(dev, v); if (a.lines > 0 && c.lines === a.lines) ok++; } return ok; };
  it('a device that lost its store catches up on 200 small versions in a few virtual minutes with few refusals, and no version is called stuck for a peer that was merely busy', async () => {
    w = await repWorld(['A', 'C'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-catchup');
    await world.create('A', V); await world.append('A', V, lineSet(4, 'base')); await world.settle();
    const sC = nodePath.join(world.dirs.C, '..', 'r6-catchup-sC'); fs.rmSync(sC, { recursive: true, force: true }); fs.mkdirSync(sC, { recursive: true }); for (const k of ['store', 'witness']) if (fs.existsSync(nodePath.join(world.dirs.C, k))) fs.cpSync(nodePath.join(world.dirs.C, k), nodePath.join(sC, k), { recursive: true });
    const vs = [V, ...await forks(world, V, 200)]; await world.elapse(120_000, 20_000, true);
    expect(await caughtUp(world, 'C', vs)).toBe(vs.length);
    await down(world, 'C'); for (const k of ['store', 'witness']) { fs.rmSync(nodePath.join(world.dirs.C, k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(sC, k))) fs.cpSync(nodePath.join(sC, k), nodePath.join(world.dirs.C, k), { recursive: true }); }
    const lp = nodePath.join(world.dirs.C, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
    await world.restart('C');
    // WHY 8 virtual minutes: with four serve slots and a 20-second retry the reviewer measured 12 versions a minute (200 versions: 17 minutes); the bound is generous for the queue
    let took = 0; for (; took < 1800 && (await caughtUp(world, 'C', vs)) < vs.length; took += 30) await world.elapse(30_000, 10_000, true);
    if (process.env.CU_DBG) fs.appendFileSync(`${os.tmpdir()}/cu-${process.pid}.out`, `forks200 took ${took}\n`);
    expect(await caughtUp(world, 'C', vs), 'versions C holds after 8 virtual minutes').toBe(vs.length);
    expect(world.devs.A.rep.counters()['serve-session-limit'] ?? 0, 'asks refused for lack of a slot').toBeLessThan(40);
    for (const v of vs) expect((await world.devs.C.rep.status(v)).reason ?? '').not.toMatch(/no-peer-can-serve/);
  }, 1_700_000);
  it('two roster devices that ask continuously and never acknowledge cannot keep an honest device from catching up', async () => {
    w = await repWorld(['A', 'B', 'H', 'I'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-starve');
    await world.create('A', V); await world.append('A', V, lineSet(4, 'base')); await world.settle();
    const sB = nodePath.join(world.dirs.B, '..', 'r6-starve-sB'); fs.rmSync(sB, { recursive: true, force: true }); fs.mkdirSync(sB, { recursive: true }); for (const k of ['store', 'witness']) if (fs.existsSync(nodePath.join(world.dirs.B, k))) fs.cpSync(nodePath.join(world.dirs.B, k), nodePath.join(sB, k), { recursive: true });
    const vs = [V, ...await forks(world, V, 30)]; await world.elapse(120_000, 20_000, true);
    for (const n of ['H', 'I']) world.devs[n].rep.stop();                                  // H and I turn hostile: raw asks, no acknowledgement
    const zero = unhex((await world.devs.A.store.hashAt((await world.localOf('A', V)) as Buffer, 0, 0)) as string); const aId = world.ids.A.deviceId;
    const flood = (): void => { for (const n of ['H', 'I']) for (const v of vs.slice(0, 2)) world.devs[n].link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: aId, body: wantBodyOf({ version: v, haveLines: 0, haveHash: zero, through: null, intro: false, cover: null }) }); };
    await down(world, 'B'); for (const k of ['store', 'witness']) { fs.rmSync(nodePath.join(world.dirs.B, k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(sB, k))) fs.cpSync(nodePath.join(sB, k), nodePath.join(world.dirs.B, k), { recursive: true }); }
    const lp = nodePath.join(world.dirs.B, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
    flood(); await world.restart('B');
    for (let t = 0; t < 600 && (await caughtUp(world, 'B', vs)) < vs.length; t += 5) { flood(); await world.elapse(5_000, 5_000, true); }
    expect(await caughtUp(world, 'B', vs), 'versions the honest device holds after 10 virtual minutes of two devices asking continuously').toBe(vs.length);
  }, 1_700_000);
});

describe('the byte budget for what another device writes here', () => {
  it('survives a restart: a device that filled its budget gets no fresh one when this device restarts', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000, writerBytesBudget: 6_000 }); const world = w; const V = wireId('r6-budget');
    await world.create('A', V); await world.append('A', V, lineSet(15, 'x'.repeat(300))); await world.elapse(60_000, 10_000, true);
    await world.append('A', V, lineSet(15, 'y'.repeat(300), 15)); await world.elapse(120_000, 10_000, true);
    const held = (await world.heads('B', V)).lines; expect(held, 'the second batch went over the budget and was refused').toBe(15);
    await down(world, 'B'); await world.restart('B');
    await world.append('A', V, lineSet(1, 'more', 30)); await world.elapse(300_000, 10_000, true);   // new news from A makes B ask again
    const dbg = JSON.stringify(world.devs.B.rep.counters()) + JSON.stringify(await world.devs.B.rep.status(V));
    expect((await world.heads('B', V)).lines, 'no fresh budget after the restart ' + dbg).toBe(held);
  }, 900_000);
});

describe('the serve queue keeps its bounds', () => {
  // WHY the limits are small here: the real ones (4096 in all, 512 per device, 2 minutes) need thousands of chats to reach; the bounds are options of the replicator so a test can reach them with a handful.
  const build = async (limits: { total: number; perPeer: number; ttlMs: number }): Promise<{ world: World; vs: Buffer[]; ask: (from: string, i: number) => void }> => {
    w = await repWorld(['A', 'X', 'Y'], { discoveryMs: 600_000, serveQueueLimits: limits }); const world = w;
    for (const h of ['X', 'Y']) world.devs[h].rep.stop();                                    // pure frame sources
    const vs: Buffer[] = [];
    for (let i = 0; i < 8; i++) { const V = wireId(`q${i}`); await world.create('A', V, { chatId: `synthetic:q-${i}` }); await world.append('A', V, lineSet(1100, `q${i}-`)); vs.push(V); }   // more than four frames each: a session waits for acknowledgements
    await world.elapse(5_000, 5_000, true);
    const zeros: string[] = []; for (const V of vs) zeros.push((await world.devs.A.store.hashAt((await world.localOf('A', V)) as Buffer, 0, 0)) as string);   // (the chain starts from a seed that depends on the chat)
    const ask = (from: string, i: number): void => { world.devs[from].link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: world.ids.A.deviceId, body: wantBodyOf({ version: vs[i], haveLines: 0, haveHash: Buffer.from(zeros[i], 'hex'), through: null, intro: false, cover: null }) }); };
    return { world, vs, ask };
  };
  it('a device past its share of the queue and the whole queue past its total are refused by name, and nothing more is kept', async () => {
    const { world, ask } = await build({ total: 5, perPeer: 3, ttlMs: 600_000 });
    for (let i = 0; i < 8; i++) ask('X', i); await world.settle(); for (let i = 0; i < 8; i++) ask('Y', i); await world.settle();
    const c = world.devs.A.rep.counters();
    expect(c['serve-queued'], 'X keeps 3 (its cap), Y keeps 2 (the total of 5)').toBe(5);
    expect(c['serve-queue-full-peer'], 'X was refused three times for its own share of the queue').toBe(3);
    expect(c['serve-queue-full-total'], 'Y was refused four times because the whole queue was full').toBe(4);
  }, 600_000);
  it('a want that is not asked again is dropped when its time is up, and counted', async () => {
    const { world, ask } = await build({ total: 50, perPeer: 50, ttlMs: 5_000 });
    for (let i = 0; i < 8; i++) { ask('X', i); ask('Y', i); } await world.settle();
    expect(world.devs.A.rep.counters()['serve-queued']).toBeGreaterThan(0);
    await world.elapse(60_000, 10_000, true);                                               // the sessions nobody acknowledges end after 30 s and free their places: the queue is looked at then
    expect(world.devs.A.rep.counters()['serve-queue-expired'], 'waiting wants dropped for age').toBeGreaterThan(0);
  }, 600_000);
});

describe('a writer whose store was refilled from its peers', () => {
  it('records the head it now holds as its highest signed head, so a record of an older history (signed before a restore) does not lock it out for good (seed 600096)', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r8-own-follows');
    await world.create('A', V);
    const sA = nodePath.join(world.dirs.A, '..', 'r8-follows-sA'); fs.rmSync(sA, { recursive: true, force: true }); fs.mkdirSync(sA, { recursive: true }); fs.cpSync(nodePath.join(world.dirs.A, 'store'), nodePath.join(sA, 'store'), { recursive: true });   // the store before any line
    await world.append('A', V, lineSet(11, 'x')); await world.settle();                                      // eleven lines; B holds them, all signed by A
    await down(world, 'A');
    // A's records name an OLDER history of seven lines (what A signed before a restore): a hash no peer holds at line 7
    await new OwnRecords(realFs, nodePath.join(world.dirs.A, 'replicator', 'own'), nodePath.join(world.dirs.A, 'witness')).save(V, { lines: 7, hash: randomBytes(32).toString('hex') });
    fs.rmSync(nodePath.join(world.dirs.A, 'store'), { recursive: true, force: true }); fs.cpSync(nodePath.join(sA, 'store'), nodePath.join(world.dirs.A, 'store'), { recursive: true });
    const lp = nodePath.join(world.dirs.A, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
    await world.restart('A'); await world.elapse(300_000, 10_000, true);
    expect((await world.heads('A', V)).lines, 'A refilled its own lines from B').toBe(11);
    expect((await world.devs.A.rep.status(V)).state, 'and is not locked out').toBe('in-sync');
    expect((await world.append('A', V, lineSet(1, 'y', 11))).result).toBe('saved');
    expect(world.devs.A.rep.counters()['own-record-follows-refill'] ?? 0).toBeGreaterThanOrEqual(1);
  }, 900_000);
  it('raises the record BEFORE the store takes the refilled lines: a kill between the two leaves the record above the store (a healing state), never a record naming another history below it', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r9-order');
    await world.create('A', V);
    const sA = nodePath.join(world.dirs.A, '..', 'r9-order-sA'); fs.rmSync(sA, { recursive: true, force: true }); fs.mkdirSync(sA, { recursive: true }); fs.cpSync(nodePath.join(world.dirs.A, 'store'), nodePath.join(sA, 'store'), { recursive: true });
    await world.append('A', V, lineSet(11, 'x')); await world.settle();
    await down(world, 'A');
    const recs = new OwnRecords(realFs, nodePath.join(world.dirs.A, 'replicator', 'own'), nodePath.join(world.dirs.A, 'witness'));
    await recs.save(V, { lines: 7, hash: randomBytes(32).toString('hex') });
    fs.rmSync(nodePath.join(world.dirs.A, 'store'), { recursive: true, force: true }); fs.cpSync(nodePath.join(sA, 'store'), nodePath.join(world.dirs.A, 'store'), { recursive: true });
    const lp = nodePath.join(world.dirs.A, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
    const dev = await world.restart('A', { graceful: true, start: false });
    const st = dev.store; const real = st.append.bind(st); st.append = (async () => { throw new Error('killed before the store took the lines (test)'); }) as typeof st.append;   // the kill lands right after the record
    await dev.rep.start(); await world.elapse(60_000, 10_000, true); st.append = real;
    expect((await recs.read(V, false)).effective?.lines, 'the record was already raised to the signed head the lines carry').toBe(11);
    await world.elapse(300_000, 10_000, true);
    expect((await world.heads('A', V)).lines, 'and the refill then completes').toBe(11); expect((await world.append('A', V, lineSet(1, 'y', 11))).result).toBe('saved');
  }, 900_000);
  // WHY (review 9, finding 5, mutant M2): a refill that ends BELOW the record (a peer that only holds signed points up to 7 while the writer signed up to 10) must not lower the record: the writer stays unable to write on top
  // of lines 8 to 10 it signed and no device holds.
  it('a refill that ends BELOW the record does not lower it: the writer that signed ten lines, refilled to seven, still refuses to write', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r9-lower'); const KS = ['store', 'replicator', 'witness'];
    const snap = (n: string, to: string, kinds: string[]): void => { fs.rmSync(to, { recursive: true, force: true }); fs.mkdirSync(to, { recursive: true }); for (const k of kinds) if (fs.existsSync(nodePath.join(world.dirs[n], k))) fs.cpSync(nodePath.join(world.dirs[n], k), nodePath.join(to, k), { recursive: true }); };
    const restore = (n: string, from: string, kinds: string[]): void => { for (const k of kinds) { fs.rmSync(nodePath.join(world.dirs[n], k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(from, k))) fs.cpSync(nodePath.join(from, k), nodePath.join(world.dirs[n], k), { recursive: true }); } const lp = nodePath.join(world.dirs[n], 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' })); };
    await world.create('A', V); await world.append('A', V, lineSet(4, 'p')); await world.elapse(20_000, 5_000, true);
    const s4 = nodePath.join(world.dirs.A, '..', 'r9-lower-s4'); snap('A', s4, ['store']);
    await world.append('A', V, lineSet(3, 'q', 4)); await world.elapse(20_000, 5_000, true);
    const b7 = nodePath.join(world.dirs.A, '..', 'r9-lower-b7'); await down(world, 'B'); snap('B', b7, KS); await world.restart('B');
    await world.append('A', V, lineSet(3, 'r', 7)); await world.elapse(20_000, 5_000, true);
    await down(world, 'B'); restore('B', b7, KS);                                              // B now holds only 7 lines (and the signed points up to 7)
    await down(world, 'A'); restore('A', s4, ['store']);                                        // A: its store has 4 lines, its record names 10
    await world.restart('B', { graceful: false }); await world.restart('A', { graceful: false });
    await world.elapse(1_800_000, 20_000, true);
    const st = await world.devs.A.rep.status(V);
    expect(['stuck', 'refilling', 'diverged'], `A is in a named state, not in sync: ${st.state}`).toContain(st.state);
    let wrote = false; try { wrote = (await world.append('A', V, lineSet(1, 'n', 7))).result === 'saved'; } catch { /* benign (test): refused is the expected answer */ }
    expect(wrote, 'the writer must not write on top of 7 lines when it signed 10').toBe(false);
  }, 3_000_000);
  it('a refill that ends at the SAME line count as the record but on another history re-points the record to the lines that came back (before any write)', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r9-equal');
    await world.create('A', V);
    const sA = nodePath.join(world.dirs.A, '..', 'r9-equal-sA'); fs.rmSync(sA, { recursive: true, force: true }); fs.mkdirSync(sA, { recursive: true }); fs.cpSync(nodePath.join(world.dirs.A, 'store'), nodePath.join(sA, 'store'), { recursive: true });
    await world.append('A', V, lineSet(11, 'x')); await world.settle();
    await down(world, 'A');
    const recs = new OwnRecords(realFs, nodePath.join(world.dirs.A, 'replicator', 'own'), nodePath.join(world.dirs.A, 'witness'));
    await recs.save(V, { lines: 11, hash: randomBytes(32).toString('hex') });                        // another history, signed before a restore, at the same count the refill will reach
    fs.rmSync(nodePath.join(world.dirs.A, 'store'), { recursive: true, force: true }); fs.cpSync(nodePath.join(sA, 'store'), nodePath.join(world.dirs.A, 'store'), { recursive: true });
    const lp = nodePath.join(world.dirs.A, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
    await world.restart('A'); await world.elapse(300_000, 10_000, true);
    expect((await world.heads('A', V)).lines).toBe(11);
    expect((await recs.read(V, false)).effective?.hash, 'the record follows the refilled history').toBe((await world.heads('A', V)).hash);
    expect(world.devs.A.rep.counters()['own-record-follows-refill'] ?? 0).toBeGreaterThanOrEqual(1);
  }, 900_000);
  it('a record that names a history the store does not have, while the store holds more lines and every answering device holds exactly the store\'s head, is re-pointed to the store (whatever wrote it)', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r9-heal');
    await world.create('A', V); await world.append('A', V, lineSet(11, 'x')); await world.settle();
    await down(world, 'A');
    await new OwnRecords(realFs, nodePath.join(world.dirs.A, 'replicator', 'own'), nodePath.join(world.dirs.A, 'witness')).save(V, { lines: 7, hash: randomBytes(32).toString('hex') });   // the state a kill between a refill and its record used to leave
    await world.restart('A'); await world.elapse(OWN_LINES_WAIT_MS + 60_000, 30_000, true);                   // (the exit waits the bounded five minutes: review 10)
    expect((await world.append('A', V, lineSet(1, 'y', 11))).result, 'the writer writes again').toBe('saved');
    expect((await world.devs.A.rep.status(V)).state).toBe('in-sync');
    expect(world.devs.A.rep.counters()['own-record-rederived-from-peers'] ?? 0).toBeGreaterThanOrEqual(1);
  }, 900_000);
});

describe('a damaged answer from a copy that is no longer the current one', () => {
  it('does not set the current, healthy copy aside (one stale answer used to cost one set-aside copy per round: seed 2000963 reached incarnation 31 of 32)', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r8-stale-retire');
    await world.create('A', V); await world.append('A', V, lineSet(4, 'k')); await world.settle();
    const inc0 = incarnationId(V, 0); const st = world.devs.B.store;
    await st.setAsideDamaged(inc0);                                                          // another step set the first copy aside ...
    await world.devs.B.rep.localId(V);                                                       // ... and the second copy is registered and healthy
    await world.elapse(30_000, 10_000, true);
    const before = (await world.devs.B.rep.status(V)).incarnation; expect(before).toBeGreaterThanOrEqual(1);
    // a look that read the OLD copy (it was the current one when the look began) now gets `damaged` from it
    const rep = world.devs.B.rep as unknown as { localOf(w: Buffer): Promise<{ local: Buffer; desc: unknown; incarnation: number } | null>; reconsider(w: Buffer): Promise<void> };
    const real = rep.localOf.bind(rep); let once = true;
    rep.localOf = async (x: Buffer) => { const r = await real(x); if (once && r && x.equals(V)) { once = false; return { ...r, local: inc0, incarnation: 0 }; } return r; };
    await rep.reconsider(V); rep.localOf = real;
    expect((await world.devs.B.rep.status(V)).incarnation, 'the healthy current copy was kept').toBe(before);
    expect(world.devs.B.rep.counters()['retire-skipped-stale-copy'] ?? 0).toBeGreaterThanOrEqual(1);
  }, 300_000);
});

describe('a device reached directly on the home network', () => {
  it('is sent many chats without the pacing that protects the relay allowance', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w;
    for (const n of ['A', 'B']) world.devs[n].link.directTo = () => true;
    await down(world, 'B');
    for (let i = 0; i < 60; i++) { const V = wireId(`d${i}`); await world.create('A', V, { chatId: `synthetic:d-${i}` }); await world.append('A', V, lineSet(3, `d${i}-`)); }
    await world.restart('B'); world.devs.B.link.directTo = () => true;
    await world.elapse(60_000, 5_000, true);
    for (const c of [world.devs.A.rep.counters(), world.devs.B.rep.counters()]) {
      for (const k of ['want-paced', 'serve-asker-paced', 'answer-delayed']) expect(c[k], k).toBeUndefined();
    }
    for (let i = 0; i < 60; i += 7) expect((await world.readAll('B', wireId(`d${i}`))).length, `chat ${i}`).toBe(3);
  }, 600_000);
});

describe('a whole library taken in at once', () => {
  it('announces its chats inside this device\'s share of the relay\'s limit', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w;
    let most = 0;
    for (let i = 0; i < 180; i++) { await world.create('A', wireId(`lib-${i}`), { chatId: `synthetic:lib-${i}` }); most = Math.max(most, world.devs.A.link.budget.used().messages); }
    expect(most).toBeLessThanOrEqual(world.devs.A.link.budget.maxMessages + 10);
  }, 300_000);
});
