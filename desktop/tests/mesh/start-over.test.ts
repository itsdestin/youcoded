// "Start this chat over on this device" (owner deck 17, R-3), at the replicator level: a stuck copy of another device's chat is set aside (never deleted), a fresh copy is fetched from the
// other devices, and what the stuck copy held that nobody else has stays on THIS device as an ordinary second version (`unlistedView`), with no new concept and nothing announced.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { repWorld, wireId, lineSet, CHAT, type World } from './replicator-world';
import { headsBodyOf, KIND_HEADS } from '../../src/main/mesh/replicator/wire';
import { incarnationId } from '../../src/main/mesh/replicator/idmap';
import { FaultFs } from '../../src/main/mesh/store/fault-fs';
import { listChats } from '../../src/main/mesh/chat-read';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });   // (the world's folders are removed when each test ends, pass or fail)

const EXTRA = lineSet(2, 'extra', 10);
/** A writes ten lines to B and C; B's own store then holds two more lines nobody else has; C lies that it holds twelve lines of another chain, so B reads its copy as diverged. */
async function stuck(fsFor?: (n: string) => FaultFs | undefined): Promise<{ world: World; V: Buffer }> {
  const world = await repWorld(['A', 'B', 'C'], { discoveryMs: 600_000, ...(fsFor ? { fsFor } : {}) }); w = world;
  const V = wireId('start-over');
  await world.create('A', V); await world.append('A', V, lineSet(10));
  await vi.waitFor(async () => { for (const n of ['B', 'C']) expect((await world.heads(n, V)).lines).toBe(10); });
  await world.settle();
  const local = (await world.localOf('B', V)) as Buffer;
  await world.devs.B.store.append(local, 0, 10, EXTRA);
  world.devs.C.rep.stop();
  world.devs.C.link.sendLive({ group: 'rep.live', kind: KIND_HEADS, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines: 12, hash: randomBytes(32), conversationHash: randomBytes(32), stamp: 1, state: 'ok' }] }) });
  await vi.waitFor(async () => expect(['diverged', 'stuck', 'faulted']).toContain((await world.devs.B.rep.status(V)).state), { timeout: 30_000, interval: 25 });
  return { world, V };
}

describe('start this chat over on this device', () => {
  it('a stuck copy is set aside, a fresh copy comes from the other devices, and the two extra lines stay on this device as a second version that no other device sees', async () => {
    const { world, V } = await stuck();
    const versionsBefore = ['A', 'B', 'C'].map((n) => world.devs[n].rep.versions().length);
    const r = await world.devs.B.rep.startOver(V);
    expect(r.outcome).toBe('started');
    const B = world.devs.B;
    const rowsB = (): ReturnType<typeof listChats> => listChats({ rep: B.rep, store: B.store, roster: { activeDevices: () => [] } as never, self: world.ids.B.deviceId });
    // WHILE THE FRESH COPY IS ON ITS WAY (C still lies, so it stays on its way): the leftover is not listed as a second version, and the chat says `checking`
    await world.elapse(5_000, 1_000, true);
    const first = await B.rep.unlistedView();
    expect(first.length, 'no version is shown until the fresh copy stopped growing').toBe(0);
    expect((await B.rep.unlistedWaiting()).has(CHAT), 'the chat is waiting to be compared').toBe(true);
    expect((await rowsB()).find((x) => x.chatId === CHAT)?.state, 'the chat shows its existing checking state').toBe('checking');
    // the fresh copy stops growing (C still lies, which changes nothing about what B holds): the comparison shows what is truly left over, and only then does it appear
    const seen: number[] = [];
    for (let i = 0; i < 12; i++) { await world.elapse(10_000, 10_000, true); seen.push((await B.rep.unlistedView()).length); }
    expect(seen.join(), 'it appeared once and never flickered back to nothing').toMatch(/^(0,)*(1,)*1$/);
    expect((await rowsB()).find((x) => x.chatId === CHAT)?.state).toBe('ok');
    expect(((await world.localOf('B', V)) as Buffer).equals(incarnationId(V, 1)), 'a new copy: the stuck one was set aside, not reused').toBe(true);
    expect(await world.readAll('B', V)).toEqual(await world.readAll('A', V));
    const view = await world.devs.B.rep.unlistedView();
    expect(view.length, 'one leftover on this device').toBe(1);
    expect(view[0]).toMatchObject({ heldBy: world.ids.B.deviceId.toString('hex'), lines: 12, partingPoint: 10, parent: V.toString('hex') });
    const text = ((await world.devs.B.store.read(Buffer.from(view[0].copies[0], 'hex'), 0, 10, 12)) as Buffer[]).map(String);
    expect(text).toEqual(EXTRA.map(String));
    expect(await world.devs.A.rep.unlistedView(), 'A shows nothing').toEqual([]);
    expect(['A', 'B', 'C'].map((n) => world.devs[n].rep.versions().length), 'nothing was announced: no device lists a new version').toEqual(versionsBefore);
    expect(fs.readdirSync(path.join(world.dirs.B, 'store', 'aside')).length, 'the set-aside copy is kept on disk, not deleted').toBeGreaterThan(0);
  }, 600_000);

  it('refuses by name: a calm copy, a version this device wrote, a version nobody announced', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('so-refuse');
    await world.create('A', V); await world.append('A', V, lineSet(4)); await world.settle();
    expect(await world.devs.B.rep.startOver(V)).toEqual({ outcome: 'refused', why: 'not-stuck' });
    expect(await world.devs.A.rep.startOver(V)).toEqual({ outcome: 'refused', why: 'own-version' });
    expect(await world.devs.B.rep.startOver(wireId('nobody'))).toEqual({ outcome: 'refused', why: 'unknown-version' });
    expect(((await world.localOf('B', V)) as Buffer).equals(incarnationId(V, 0)), 'nothing was set aside').toBe(true);
  }, 300_000);

  it('a stuck copy that is the same as the fresh copy shows no leftover (it is hidden by content, kept on disk)', async () => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 600_000 }); const world = w; const V = wireId('so-same');
    await world.create('A', V); await world.append('A', V, lineSet(6)); await world.settle();
    world.devs.C.rep.stop();
    world.devs.C.link.sendLive({ group: 'rep.live', kind: KIND_HEADS, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines: 6, hash: randomBytes(32), conversationHash: randomBytes(32), stamp: 1, state: 'ok' }] }) });
    await vi.waitFor(async () => expect((await world.devs.B.rep.status(V)).state).toBe('diverged'), { timeout: 30_000, interval: 25 });
    const r = await world.devs.B.rep.startOver(V);
    expect(r.outcome).toBe('started');
    // the leftover is kept (a claim never decides), and hidden because the fresh copy covers it entirely
    // WHY the fresh copy's own line count is the signal, not a fixed stretch of time: the leftover is hidden only by comparing it with a fresh copy that has ARRIVED in full (the copy arrives over the link, in real time)
    // and then stayed quiet for the quiet period; a fixed 80 s of pretend time could end before the last lines landed
    const freshLines = async (): Promise<number> => (await world.devs.B.store.head((await world.localOf('B', V)) as Buffer)).lines;
    for (let i = 0; i < 60 && (await freshLines()) < 6; i++) await world.elapse(1_000, 1_000, true);
    expect(await freshLines(), 'the fresh copy arrived in full').toBe(6);
    await world.elapse(31_000, 1_000, true);                                    // quiet longer than the 30 s the rule asks
    expect(await world.devs.B.rep.unlistedView()).toEqual([]);
    expect((await world.devs.B.rep.unlistedWaiting()).size, 'nothing is left waiting to be judged').toBe(0);
  }, 300_000);
});

describe('what a device CLAIMS never hides lines that only this device holds', () => {
  it('HOSTILE: C first lies (B turns stuck), then claims B\'s exact twelve-line head without holding it; after start over the two extra lines are still listed as a second version', async () => {
    const { world, V } = await stuck();
    const h = await world.devs.B.store.head((await world.localOf('B', V)) as Buffer);
    world.devs.C.link.sendLive({ group: 'rep.live', kind: KIND_HEADS, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines: h.lines, hash: Buffer.from(h.hash, 'hex'), conversationHash: randomBytes(32), stamp: 2, state: 'ok' }] }) });
    await world.elapse(5_000, 1_000, true);
    const r = await world.devs.B.rep.startOver(V);
    expect(r.outcome).toBe('started'); expect(r.outcome === 'started' && r.leftover, 'the leftover is kept').not.toBeNull();
    let view = await world.devs.B.rep.unlistedView();
    for (let i = 0; i < 14 && view.length === 0; i++) { await world.elapse(10_000, 10_000, true); view = await world.devs.B.rep.unlistedView(); }
    expect(view.length, 'the extra lines are reachable from the list').toBe(1);
    expect((await world.devs.B.store.read(Buffer.from(view[0].copies[0], 'hex'), 0, 10, 12) as Buffer[]).map(String)).toEqual(EXTRA.map(String));
  }, 600_000);

  // a seeded random mix: how many lines only B holds, what C claims (nothing, a wrong chain, B's exact head), whether A is away while B starts over and when it comes back
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`randomized (seed ${seed}): after start over every line only this device held is reachable from the list, in any arrival order`, async () => {
      let x = seed * 7919; const rnd = (): number => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x / 0x7fffffff; };
      const extraN = 1 + Math.floor(rnd() * 4); const claim = Math.floor(rnd() * 3); const aAway = rnd() < 0.5; const backAfter = Math.floor(rnd() * 5) * 15_000;
      const world = await repWorld(['A', 'B', 'C'], { discoveryMs: 600_000 }); w = world;
      const V = wireId(`rand-${seed}`);
      await world.create('A', V); await world.append('A', V, lineSet(10));
      await vi.waitFor(async () => { for (const n of ['B', 'C']) expect((await world.heads(n, V)).lines).toBe(10); });
      await world.settle();
      const extra = lineSet(extraN, 'only-here', 10);
      const local = (await world.localOf('B', V)) as Buffer;
      await world.devs.B.store.append(local, 0, 10, extra);
      world.devs.C.rep.stop();
      const say = (lines: number, hash: Buffer): void => { world.devs.C.link.sendLive({ group: 'rep.live', kind: KIND_HEADS, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines, hash, conversationHash: randomBytes(32), stamp: 1, state: 'ok' }] }) }); };
      say(10 + extraN, randomBytes(32));
      await vi.waitFor(async () => expect(['diverged', 'stuck', 'faulted']).toContain((await world.devs.B.rep.status(V)).state), { timeout: 30_000, interval: 25 });
      if (claim === 2) { const h = await world.devs.B.store.head(local); say(h.lines, Buffer.from(h.hash, 'hex')); }
      if (aAway) world.devs.A.carrier.setOnline(false);
      const r = await world.devs.B.rep.startOver(V);
      expect(r.outcome).toBe('started');
      if (aAway) { await world.elapse(backAfter, 15_000, true); world.devs.A.carrier.setOnline(true); }
      let view = await world.devs.B.rep.unlistedView();
      for (let i = 0; i < 20 && view.length === 0; i++) { await world.elapse(10_000, 10_000, true); view = await world.devs.B.rep.unlistedView(); }
      expect(view.length, `seed ${seed}: the lines only B held are reachable`).toBe(1);
      const got = (await world.devs.B.store.read(Buffer.from(view[0].copies[0], 'hex'), 0, 10, 10 + extraN) as Buffer[]).map(String);
      expect(got).toEqual(extra.map(String));
    }, 600_000);
  }
});

describe('start over, killed at every file operation', () => {
  it('after any kill the two extra lines are still on this device, and once asked again the fresh copy matches the writer', async () => {
    // (a kill inside the store's own queue leaves a rejected promise nobody can await: only that exact error is held back)
    const realEmit = process.emit.bind(process);
    process.emit = ((ev: string | symbol, ...a2: unknown[]) => (ev === 'unhandledRejection' && /injected crash/.test(String((a2[0] as { message?: string } | undefined)?.message ?? '')) ? true : (realEmit as (e: string | symbol, ...x: unknown[]) => boolean)(ev, ...a2))) as typeof process.emit;
    try {
      const once = async (k: number, tear: boolean): Promise<number> => {
        const ffs = new FaultFs(0, { tear });
        const { world, V } = await stuck((n) => (n === 'B' ? ffs : undefined));
        const before = ffs.ops;
        if (k > 0) (ffs as unknown as { failAt: number }).failAt = before + k;
        const dev = world.devs.B;
        for (const m of ['head', 'scrubStep', 'read', 'hashAt', 'append', 'forkVersion', 'verify', 'listVersions', 'exclusive', 'state', 'load', 'mutate'] as const) { const st = dev.store as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>; const orig = st[m].bind(st); st[m] = (...a: unknown[]) => { const p = orig(...a); p.catch(() => undefined /* benign (test): the injected kill; callers that wait still get it */); return p; }; }
        await world.devs.B.rep.startOver(V).catch(() => undefined /* benign (test): the kill lands inside the step */);
        const ops = ffs.ops - before;
        await world.restart('B', { graceful: false });
        world.devs.C.rep.stop();
        await world.elapse(60_000, 10_000, true);
        // asked again if it is still stuck (after a restart the lie of C is gone, so the copy may already be calm)
        if (((await world.localOf('B', V)) as Buffer).equals(incarnationId(V, 0))) {
          const again = await world.devs.B.rep.startOver(V); void again;
        }
        await world.elapse(120_000, 10_000, true);
        const keep = async (): Promise<boolean> => {
          let view = await world.devs.B.rep.unlistedView();
          for (let i = 0; i < 12 && !view.some((x) => x.lines === 12); i++) { await world.elapse(10_000, 10_000, true); view = await world.devs.B.rep.unlistedView(); }
          if (view.some((x) => x.lines === 12)) return true;
          // not set aside at all: the 12-line copy is still the live one
          return (await world.heads('B', V)).lines === 12;
        };
        expect(await keep(), `k=${k} tear=${tear}: the two extra lines are still on B`).toBe(true);
        if (!((await world.localOf('B', V)) as Buffer).equals(incarnationId(V, 0))) expect(await world.readAll('B', V), `k=${k} tear=${tear}: the fresh copy is the writer's`).toEqual(await world.readAll('A', V));
        await world.stopAll(); world.cleanup(); w = null;
        return ops;
      };
      const total = await once(0, false);
      expect(total).toBeGreaterThan(3);
      for (let k = 1; k <= total; k++) for (const tear of [false, true]) await once(k, tear);
    } finally { process.emit = realEmit as typeof process.emit; }
  }, 1_800_000);
});
