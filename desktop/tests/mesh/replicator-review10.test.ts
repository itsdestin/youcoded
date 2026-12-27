// Review 10: the start-time re-point of the writer's own record (one test per clause of its rule), the kept answers' bounds and clearing at stop, the disk-full timer's reporting, and fair serving.
import * as nodePath from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { repWorld, wireId, lineSet, type World } from './replicator-world';
import { GROUP_LIVE, KIND_HEADS, KIND_WANT, headsBodyOf, wantBodyOf } from '../../src/main/mesh/replicator/wire';
import { DISK_FULL_BACKOFF_MS, OWN_LINES_WAIT_MS } from '../../src/main/mesh/replicator/budget';
import { OwnRecords } from '../../src/main/mesh/replicator/own-record';
import { realFs } from '../../src/main/mesh/store/fsio';
import { StoreError } from '../../src/main/mesh/store';
import { RELAY_MAX_MESSAGES } from '../../src/main/mesh/relay-limits';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

const down = async (world: World, n: string): Promise<void> => { await world.devs[n].rep.idle(); world.devs[n].rep.stop(); await world.devs[n].link.stop(); await world.devs[n].store.close(); };

/** A writer (A) whose store holds 11 of its lines while its record names ANOTHER history at 7 lines (the state a kill between a refill and its record used to leave), and two paired devices whose replicators are
 *  stopped, so that what they "claim" is exactly what a test forges. */
async function build(): Promise<{ world: World; V: Buffer; head11: string; claim: (from: string, lines: number, hash: string, o?: { state?: 'ok' | 'refilling' | 'damaged'; complete?: boolean }) => void }> {
  w = await repWorld(['A', 'B', 'C'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r10-exit');
  await world.create('A', V); await world.append('A', V, lineSet(11, 'x')); await world.settle();
  const head11 = (await world.devs.A.store.hashAt((await world.localOf('A', V)) as Buffer, 0, 11)) as string;
  await down(world, 'A');
  await new OwnRecords(realFs, nodePath.join(world.dirs.A, 'replicator', 'own'), nodePath.join(world.dirs.A, 'witness')).save(V, { lines: 7, hash: randomBytes(32).toString('hex') });
  for (const n of ['B', 'C']) world.devs[n].rep.stop();
  await world.restart('A');
  const claim = (from: string, lines: number, hash: string, o: { state?: 'ok' | 'refilling' | 'damaged'; complete?: boolean } = {}): void => {
    world.devs[from].link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, to: world.ids.A.deviceId, body: headsBodyOf({ page: 0, of: o.complete === false ? 2 : 1, ask: false, heads: [{ version: V, lines, hash: Buffer.from(hash, 'hex'), conversationHash: randomBytes(32), stamp: 1, state: o.state ?? 'ok' }] }) });
  };
  return { world, V, head11, claim };
}
const writes = async (world: World, V: Buffer): Promise<boolean> => { try { return (await world.append('A', V, lineSet(1, 'y', 11))).result === 'saved'; } catch { return false; } };
const recordLines = async (world: World, V: Buffer): Promise<number | undefined> => (await new OwnRecords(realFs, nodePath.join(world.dirs.A, 'replicator', 'own'), nodePath.join(world.dirs.A, 'witness')).read(V, false)).effective?.lines;

// WHY the rule is: a record that names a history the store does not have is re-pointed to the store only after the same bounded wait used elsewhere (five minutes since the start, OWN_LINES_WAIT_MS), by which time every
// paired device that is going to answer has answered, and only when at least one device that sent a COMPLETE list says it holds exactly the store's head and none says it holds more lines or another history there.
// A claim in a frame is not signed; one hostile device must not be enough on its own at the first moment (review 10, finding 3).
describe('the start-time re-point of the writer\'s own record: one test per clause', () => {
  it('waits: before five minutes since the start, even with a device agreeing, the writer is refused by name; after them it writes', async () => {
    const { world, V, head11, claim } = await build(); claim('B', 11, head11);
    await world.elapse(120_000, 10_000, true);
    expect(await writes(world, V), 'refused at two minutes').toBe(false);
    expect((await world.devs.A.rep.status(V)).reason ?? '').toMatch(/diverged-from-own-signed-head/);
    await world.elapse(OWN_LINES_WAIT_MS, 10_000, true); claim('B', 11, head11); await world.elapse(10_000, 5_000, true);
    expect(await writes(world, V), 'writes after the wait').toBe(true);
    expect(world.devs.A.rep.counters()['own-record-rederived-from-peers'] ?? 0).toBeGreaterThanOrEqual(1);
  }, 900_000);
  it('a device that holds MORE lines vetoes it, also when its claim is older than the ten minutes the ordinary gate remembers', async () => {
    const { world, V, head11, claim } = await build(); claim('B', 11, head11); claim('C', 13, randomBytes(32).toString('hex'));
    await world.elapse(11 * 60_000, 30_000, true); claim('B', 11, head11); await world.elapse(10_000, 5_000, true);      // C's claim is eleven minutes old now; B's is fresh
    expect(await writes(world, V), 'a stale claim of more lines still stops the re-point').toBe(false);
    expect(await recordLines(world, V), 'the record was not touched').toBe(7);
  }, 900_000);
  it('a device that holds ANOTHER history at the same count vetoes it, also when its claim is older than ten minutes', async () => {
    const { world, V, head11, claim } = await build(); claim('B', 11, head11); claim('C', 11, randomBytes(32).toString('hex'));
    await world.elapse(11 * 60_000, 30_000, true); claim('B', 11, head11); await world.elapse(10_000, 5_000, true);
    expect(await writes(world, V), 'a stale claim of another history still stops the re-point').toBe(false);
    expect(await recordLines(world, V)).toBe(7);
  }, 900_000);
  it('needs a device that sent its COMPLETE list: an agreeing claim from a list whose other page never came does not count', async () => {
    const { world, V, head11, claim } = await build(); claim('B', 11, head11, { complete: false });
    await world.elapse(OWN_LINES_WAIT_MS + 60_000, 30_000, true);
    expect(await writes(world, V), 'refused').toBe(false); expect(await recordLines(world, V)).toBe(7);
  }, 900_000);
  it('needs the agreeing claim to say state ok: a device that says it is refilling does not count', async () => {
    const { world, V, head11, claim } = await build(); claim('B', 11, head11, { state: 'refilling' });
    await world.elapse(OWN_LINES_WAIT_MS + 60_000, 30_000, true);
    expect(await writes(world, V), 'refused').toBe(false); expect(await recordLines(world, V)).toBe(7);
  }, 900_000);
  it('needs a device that agrees: with nobody having answered at all, the writer stays refused by name after the wait', async () => {
    const { world, V } = await build();
    await world.elapse(OWN_LINES_WAIT_MS + 60_000, 30_000, true);
    expect(await writes(world, V), 'refused').toBe(false); expect((await world.devs.A.rep.status(V)).reason ?? '').toMatch(/diverged-from-own-signed-head/);
  }, 900_000);
  it('a status look never writes the record: with every clause met, asking for the status leaves the record alone; the next write does it', async () => {
    const { world, V, head11, claim } = await build(); claim('B', 11, head11);
    await world.elapse(OWN_LINES_WAIT_MS + 60_000, 30_000, true); claim('B', 11, head11); await world.elapse(10_000, 5_000, true);
    for (let i = 0; i < 3; i++) await world.devs.A.rep.status(V);
    expect(await recordLines(world, V), 'the record after three status looks').toBe(7);
    expect(world.devs.A.rep.counters()['own-record-rederived-from-peers'] ?? 0).toBe(0);
    expect(await writes(world, V), 'the write itself re-points').toBe(true);
    expect(world.devs.A.rep.counters()['own-record-rederived-from-peers'] ?? 0).toBe(1);
  }, 900_000);
});

describe('the answers kept for later', () => {
  const spendAll = (world: World, n: string): void => { for (let i = 0; i < RELAY_MAX_MESSAGES; i++) world.devs[n].link.budget.spend(); };
  const askOf = (world: World, from: string, version: Buffer, intro: boolean): void => { world.devs[from].link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: world.ids.A.deviceId, body: wantBodyOf({ version, haveLines: 0, haveHash: Buffer.alloc(32), through: null, intro, cover: null }) }); };
  const ops = (world: World): Record<string, number> => world.devs.A.carrier.windowOps();
  it('an announcement ask and a lines ask for the same chat from the same device are BOTH kept (two kinds), and both answered once there is room', async () => {
    w = await repWorld(['A', 'X'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r10-kinds');
    await world.create('A', V, { chatId: 'claude-code:synthetic-r10-kinds' }); await world.append('A', V, lineSet(3, 'k')); await world.settle(300_000, 15, 3); world.devs.X.rep.stop();
    const zero = (await world.devs.A.store.hashAt((await world.localOf('A', V)) as Buffer, 0, 0)) as string;
    await world.clock.advance(12_000); await world.settle(300_000, 15, 3); spendAll(world, 'A');
    askOf(world, 'X', V, true); world.devs.X.link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: world.ids.A.deviceId, body: wantBodyOf({ version: V, haveLines: 0, haveHash: Buffer.from(zero, 'hex'), through: null, intro: false, cover: null }) });
    await world.settle(300_000, 15, 3);
    expect(world.devs.A.rep.counters()['answer-delayed'] ?? 0, 'both kept').toBe(2);
    for (let i = 0; i < 14; i++) { await world.clock.advance(1_000); await world.settle(300_000, 15, 3); }
    const o = ops(world); expect(o.pass ?? 0, 'the announcement went out').toBeGreaterThanOrEqual(1); expect(o.hold ?? 0, 'the lines went out').toBeGreaterThanOrEqual(1);
  }, 600_000);
  it('the table is bounded in all and per asker: with limits of 4 and 3, six asks from one device keep three (its cap), and a second device then keeps one more (the table was full at four)', async () => {
    w = await repWorld(['A', 'X', 'Y'], { discoveryMs: 600_000, serveQueueLimits: { total: 4, perPeer: 3 } }); const world = w;
    await world.settle(300_000, 15, 3); world.devs.X.rep.stop(); world.devs.Y.rep.stop(); spendAll(world, 'A');
    for (let i = 0; i < 6; i++) askOf(world, 'X', randomBytes(32), true);
    await world.settle(300_000, 15, 3);
    expect(world.devs.A.rep.counters()['answer-delayed'] ?? 0, 'kept from X: its cap, not the table\'s').toBe(3);
    expect(world.devs.A.rep.counters()['answer-delay-full'] ?? 0, 'refused from X').toBe(3);
    for (let i = 0; i < 6; i++) askOf(world, 'Y', randomBytes(32), true);
    await world.settle(300_000, 15, 3);
    const c = world.devs.A.rep.counters();
    expect(c['answer-delayed'] ?? 0, 'kept in all: three from X, one from Y (the table was full at four)').toBe(4);
    expect(c['answer-delay-full'] ?? 0, 'refused in all').toBe(8);
  }, 600_000);
  it('answers kept for later are forgotten when the device stops: nothing is sent after the stop even when there is room', async () => {
    w = await repWorld(['A', 'X'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r10-stop');
    await world.create('A', V, { chatId: 'claude-code:synthetic-r10-stop' }); await world.append('A', V, lineSet(2, 's')); await world.settle(300_000, 15, 3); world.devs.X.rep.stop();
    await world.clock.advance(12_000); await world.settle(300_000, 15, 3); spendAll(world, 'A');
    askOf(world, 'X', V, true); await world.settle(300_000, 15, 3);
    expect(world.devs.A.rep.counters()['answer-delayed'] ?? 0).toBe(1);
    world.devs.A.rep.stop();
    const before = ops(world).pass ?? 0;
    for (let i = 0; i < 14; i++) { await world.clock.advance(1_000); await world.settle(300_000, 15, 3); }
    expect(ops(world).pass ?? 0, 'announcements sent after the stop').toBeLessThanOrEqual(before);
  }, 600_000);
});

describe('a disk-full back-off that cannot look again says so', () => {
  it('when the look after the back-off fails for a reason other than the device having stopped, it is reported like the other timers\' failures', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r10-diskfull');
    await world.create('A', V); await world.append('A', V, lineSet(2, 'd')); await world.settle();
    const st = world.devs.B.store; const vLocal = (await world.localOf('B', V)) as Buffer; const orig = st.append.bind(st); let full = true;
    st.append = (async (local: Buffer, ...rest: unknown[]) => { if (full && local.equals(vLocal)) throw new StoreError('disk-full', 'no space left (test)'); return orig(local, ...(rest as [number, number, Buffer[]])); }) as typeof st.append;
    const rep = world.devs.B.rep as unknown as { reconsider(w: Buffer): Promise<void> }; const realReconsider = rep.reconsider.bind(rep); let broken = false;
    rep.reconsider = (async (x: Buffer) => { if (broken) throw new Error('the look failed (test)'); return realReconsider(x); }) as typeof rep.reconsider;
    await world.append('A', V, lineSet(2, 'e', 2)); await world.elapse(20_000, 5_000, true);
    expect(world.devs.B.rep.counters()['disk-full'] ?? 0, 'the disk-full path was entered').toBeGreaterThanOrEqual(1);
    broken = true; await world.elapse(DISK_FULL_BACKOFF_MS + 30_000, 10_000, true);
    expect(Object.keys(world.devs.B.rep.counters()).some((k) => k.startsWith('failure:look-at-a-chat-copy-again')), 'the failure of the look was counted and reported').toBe(true);
    broken = false; full = false;
  }, 600_000);
});

describe('a want-retry timer that cannot look again says so', () => {
  it('when the look after a stalled ask fails while the device is running, the failure is reported (it is only quiet when the device has stopped)', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000, stallMs: 5_000 }); const world = w; const V = wireId('r10-wantretry');
    await world.create('A', V); await world.settle();
    world.devs.B.carrier.setOnline(false); await world.append('A', V, lineSet(3, 'w')); await world.settle(300_000, 15, 3); world.hub.groups.clear();   // (the relay no longer holds the lines for B: it can only ask)
    const rep = world.devs.B.rep as unknown as { reconsider(w: Buffer): Promise<void> }; const real = rep.reconsider.bind(rep); let broken = false;
    rep.reconsider = (async (x: Buffer) => { if (broken) throw new Error('the look failed (test)'); return real(x); }) as typeof rep.reconsider;
    world.devs.A.rep.stop();                                                                     // A cannot answer an ask: it only says what it holds
    const h3 = Buffer.from((await world.devs.A.store.hashAt((await world.localOf('A', V)) as Buffer, 0, 3)) as string, 'hex');
    const say = (): void => { world.devs.A.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, to: world.ids.B.deviceId, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines: 3, hash: h3, conversationHash: randomBytes(32), stamp: 1, state: 'ok' }] }) }); };
    world.devs.B.carrier.setOnline(true); await world.elapse(3_000, 1_000, true);
    for (let i = 0; i < RELAY_MAX_MESSAGES; i++) world.devs.B.link.budget.spend();                 // B's connection has no room: its ask is paced and a retry timer is armed
    say(); await world.settle(300_000, 15, 3); broken = true; await world.elapse(60_000, 5_000, true);
    expect(Object.keys(world.devs.B.rep.counters()).some((k) => k.startsWith('failure:look-at-a-chat-copy-again')), 'the failure of the look was counted and reported ').toBe(true);
    broken = false;
  }, 300_000);
});
