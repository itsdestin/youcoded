// The independent storage-policy review (docs/active/reviews/2026-12-05-mesh-storage-policy-review.md), ported into the product suite: each finding is a test that failed on the first build.
// F1 rot on the anchor, F2 stale answers, F3 takeover racing the let-go, F4 takeover of a let-go chat, F5 removing the only holder, the clock guard, the size cap.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Replicator } from '../../src/main/mesh/replicator';
import { ClockGuard, CLOCK_SETTLE_MS, CLOCK_PEER_TOLERANCE_MS, MAX_FETCH_BYTES, mayLetGo, peersAgree, rangeHash, type LetGoFacts } from '../../src/main/mesh/storage-policy';
import { CHAT, DAY, exchange, setup, walk, type Rig } from './storage-rig';

// these run whole worlds on a virtual clock: minutes of machine time on a busy computer
vi.setConfig({ testTimeout: 600_000 });
let R: Rig;
const proto = Replicator.prototype as any;
const orig = { solicit: proto.solicitAcks, withVersion: proto.withVersion };
afterEach(async () => { proto.solicitAcks = orig.solicit; proto.withVersion = orig.withVersion; await R?.W.stopAll(); });
const hexOf = (n: string): string => R.W.devs[n].svc.status().deviceId;
const sleepReal = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Run `hook` just before the sweep's queued let-go step starts (once). */
const before = (hook: () => Promise<void>): void => { let fired = false; proto.withVersion = function (this: unknown, ...a: unknown[]) { const go = async (): Promise<unknown> => { if (!fired) { fired = true; await hook(); } return orig.withVersion.apply(this, a); }; return go(); }; };

describe('F1: an anchor vouches for readable BYTES, not just chain values', () => {
  it('rot on the anchor, host gone for good: the phone keeps its good copy (the anchor answers 0 lines by name)', async () => {
    R = await setup(['W', 'A', 'B'], ['B']);       // W writes and hosts; A (keep everything) only received the chat
    R.W.devs.W.carrier.setOnline(false);
    await R.age(31);
    const V = Buffer.from((await R.row('A')).versions[0].version, 'hex');
    const f = walk(R.W.dirs.A, (p) => /\/store\/versions\/.*body-\d+\.bin$/.test(p))[0]; const buf = fs.readFileSync(f); buf[40] ^= 0xff; fs.writeFileSync(f, buf);
    expect(await R.W.devs.A.svc.repVerify(V)).toBe(false);       // A is damaged and has not noticed
    const sw = await R.drive(R.W.devs.B.svc.storageSweep());
    expect(sw.letGo, 'B let go although the only anchor holds damaged bytes').toEqual([]);
    // WHY either name: the anchor A damaged its own copy a moment ago. If A's "I am repairing" announcement had already reached B, B refuses for that reason; if not yet, for the anchor's missing bytes.
    // Both keep B's good copy, which is the rule; which one is named depends only on whether the announcement has arrived.
    // WHY a third name (a full verify run on a laptop that went to sleep mid-run named it): A's repair is a request to B, so B's OWN copy of the chat can be mid-way through sending A the repair when the sweep looks, and its state is then
    // `serving`; the rule refuses a let-go whose own copy is busy, with that state in the name. It too keeps B's good copy. The names differ only in which message got to B first; what must hold, and still does, is below.
    expect(['no-anchor-holds-every-line', 'not-in-sync (peer-repairing)', 'not-in-sync (serving)']).toContain(sw.kept[CHAT]);
    expect(await R.stored('B')).toBe('here'); expect(await R.bytes('B')).toEqual(R.file);
  });
  it('the byte-range proof: an anchor whose chain values are right but whose bytes differ in the asked range does not pass (the hash mixes in the nonce)', () => {
    const n1 = Buffer.alloc(16, 1); const n2 = Buffer.alloc(16, 2); const a = [Buffer.from('x\n'), Buffer.from('y\n')];
    expect(rangeHash(n1, a).equals(rangeHash(n1, a))).toBe(true);
    expect(rangeHash(n1, a).equals(rangeHash(n2, a))).toBe(false);                       // an answer to another request never matches
    expect(rangeHash(n1, a).equals(rangeHash(n1, [Buffer.from('x\n'), Buffer.from('z\n')]))).toBe(false);
  });
});

describe('F2: only an answer to THIS sweep counts, whenever it arrives', () => {
  it('answers held by the relay during sweep 1 and released during sweep 2, with the anchor gone: nothing is let go', async () => {
    R = await setup(['A', 'B'], ['B']);
    await R.age(31);
    const held: Array<{ g: string; to: string; f: Buffer }> = []; let capture = true;
    const A = R.W.devs.A; const bHex = hexOf('B'); const aHex = hexOf('A');
    A.carrier.passFilter = (g, to, f) => { if (capture && (to === bHex || to === 'all')) { held.push({ g, to, f }); return 'drop'; } return 'deliver'; };
    const s1 = await R.drive(R.W.devs.B.svc.storageSweep());
    expect(s1.letGo).toEqual([]); expect(held.length).toBeGreaterThan(0);
    capture = false; A.carrier.passFilter = () => 'drop'; R.W.devs.B.carrier.passFilter = (_g, to) => (to === aHex || to === 'all' ? 'drop' : 'deliver');   // A is dead to B
    // the relay hands over what it held while sweep 2 is waiting for answers
    const p2 = R.W.devs.B.svc.storageSweep(); await sleepReal(100);
    let released = false; A.carrier.passFilter = null; for (const h of held) A.carrier.pass(h.g, h.to, h.f); released = true;
    const s2 = await R.drive(p2);
    expect(released).toBe(true);
    expect(s2.letGo, 'B let go on answers signed before this sweep began').toEqual([]);
    expect(await R.stored('B')).toBe('here');
  });
});

describe('F3 / F4: hosting', () => {
  it('F3: a takeover between the decision and the let-go cancels the let-go (hosted here, read inside the queued step)', async () => {
    R = await setup(['A', 'B', 'C'], ['B']); await R.age(31);
    before(async () => { await R.W.devs.B.svc.takeOver(CHAT, { reason: 'chip' }); });
    const r = await R.drive(R.W.devs.B.svc.storageSweep());
    expect(r.letGo).toEqual([]); expect(r.kept[CHAT]).toBe('hosted-here');
    expect(await R.stored('B')).toBe('here'); expect(await R.bytes('B')).toEqual(R.file);
  });
  it('F4: "Continue here" on a chat this device let go, holder offline: refused by name, B is not the host', async () => {
    R = await setup(['A', 'B'], ['B']); await R.age(31);
    { const sw = await R.drive(R.W.devs.B.svc.storageSweep()); expect(sw.letGo, `the sweep kept: ${JSON.stringify(sw.kept)} refused: ${sw.refused ?? 'no'}`).toEqual([CHAT]); } // WHY the message: a refusal is named, and a failure here should say which one
    R.W.devs.A.carrier.setOnline(false); await R.W.elapse(30_000, 2_000);
    await expect(R.drive(R.W.devs.B.svc.takeOver(CHAT, { reason: 'host-offline' }))).rejects.toThrow(/chat-body-on-no-device-that-is-on: A/);
    const row = await R.row('B');
    expect(row.hostDevice).toBe(hexOf('A')); expect(row.versions[0].stored).toBe('evicted');
  });
  it('F4: with the holder reachable, "Continue here" fetches the lines first and then B can read what it hosts', async () => {
    R = await setup(['A', 'B'], ['B']); await R.age(31);
    { const sw = await R.drive(R.W.devs.B.svc.storageSweep()); expect(sw.letGo, `the sweep kept: ${JSON.stringify(sw.kept)} refused: ${sw.refused ?? 'no'}`).toEqual([CHAT]); } // WHY the message: a refusal is named, and a failure here should say which one
    await R.drive(R.W.devs.B.svc.takeOver(CHAT, { reason: 'chip' }));
    expect(await R.stored('B')).toBe('here'); expect(await R.bytes('B')).toEqual(R.file);
  });
});

describe('F5: removing or losing the only holder', () => {
  it('strandedByRemoval names the chats whose only full holder is the device about to go; a chat held fully here is not on the list', async () => {
    R = await setup(['A', 'B'], ['B']); await R.age(31);
    { const sw = await R.drive(R.W.devs.B.svc.storageSweep()); expect(sw.letGo, `the sweep kept: ${JSON.stringify(sw.kept)} refused: ${sw.refused ?? 'no'}`).toEqual([CHAT]); } // WHY the message: a refusal is named, and a failure here should say which one
    await R.W.elapse(20_000, 2_000);
    const s = await R.drive(R.W.devs.B.svc.strandedByRemoval(hexOf('A')));
    expect(s).toEqual({ count: 1, chats: [CHAT], unknown: [] });
    expect((await R.drive(R.W.devs.A.svc.strandedByRemoval(hexOf('B')))).count).toBe(0);   // A holds it in full
  });
  it('the label: a device that holds a chat in full and nobody else is known to says so (status.heldOnlyHere)', async () => {
    R = await setup(['A', 'B'], ['B']);
    await R.W.elapse(120_000, 5_000);
    expect(R.W.devs.A.svc.status().heldOnlyHere).toBe(0);                                  // B holds it too
    await R.age(31);
    { const sw = await R.drive(R.W.devs.B.svc.storageSweep()); expect(sw.letGo, `the sweep kept: ${JSON.stringify(sw.kept)} refused: ${sw.refused ?? 'no'}`).toEqual([CHAT]); } // WHY the message: a refusal is named, and a failure here should say which one
    await R.W.elapse(120_000, 5_000);
    expect(R.W.devs.A.svc.status().heldOnlyHere).toBe(1);
  });
  it('when the device a chat was let go on is removed, the chat is listed by state and the device\'s NAME, not a hex id', async () => {
    R = await setup(['A', 'B', 'C'], ['B']); await R.age(31);
    R.W.devs.C.carrier.setOnline(false);                       // only A holds it for B
    { const sw = await R.drive(R.W.devs.B.svc.storageSweep()); expect(sw.letGo, `the sweep kept: ${JSON.stringify(sw.kept)} refused: ${sw.refused ?? 'no'}`).toEqual([CHAT]); } // WHY the message: a refusal is named, and a failure here should say which one
    await R.W.devs.B.svc.removeDevice(hexOf('A'));
    await R.W.elapse(60_000, 2_000);
    await R.W.until(() => R.W.devs.B.svc.storageStranded().length > 0, 'the stranded chat is listed', 120_000, 1_000);
    expect(R.W.devs.B.svc.storageStranded()).toEqual([{ chatId: CHAT, state: 'only-on-removed-device', names: ['A'] }]);
  });
  it('an anchor that switches to "recent": the chats let go on its word are fetched back from any device that still holds them', async () => {
    R = await setup(['W', 'A', 'B'], ['B']); await R.age(31);
    { const sw = await R.drive(R.W.devs.B.svc.storageSweep()); expect(sw.letGo, `the sweep kept: ${JSON.stringify(sw.kept)} refused: ${sw.refused ?? 'no'}`).toEqual([CHAT]); } // WHY the message: a refusal is named, and a failure here should say which one
    await R.W.devs.A.svc.setStorageMode('recent');              // A is no longer a holder B may rely on; W still holds the chat
    await R.W.until(async () => (await R.stored('B')) === 'here', 'B fetched the chat back', 300_000, 500);
    expect(await R.bytes('B')).toEqual(R.file);
  });
});

describe('a slow anchor', () => {
  it('an anchor whose answers leave after the first wait (alive, only slow) is still counted: the let-go is decided on its word, not refused for six hours', async () => {
    R = await setup(['A', 'B'], ['B']); await R.age(31);
    const held: Array<{ g: string; to: string; f: Buffer }> = []; let capture = false;
    const A = R.W.devs.A; const bHex = hexOf('B');
    A.carrier.passFilter = (g, to, f) => { if (capture && (to === bHex || to === 'all')) { held.push({ g, to, f }); return 'drop'; } return 'deliver'; };
    const passedBefore = R.W.devs.B.carrier.passed;
    const p = R.W.devs.B.svc.storageSweep();
    // WHY the sweep's own first message is waited for (a full run of the mesh tests failed here with "the filter really held back A's answers: 0"): the windows below are measured from the moment the sweep starts its first wait. The
    // sweep begins with disk reads, and on a busy machine the world's quiet check can say "nothing in flight" between two of them, so the clock had already run past the whole window when the sweep first asked anyone. The first ask leaving
    // B is the signal that the sweep is waiting on the clock; from then on virtual time is measured from it.
    await vi.waitFor(() => expect(R.W.devs.B.carrier.passed, 'the sweep sent its first ask').toBeGreaterThan(passedBefore));
    const t0 = R.W.clock.now(); const sinceAsk = (): number => R.W.clock.now() - t0;
    // WHY these times: the sweep's first wait (the "are you an anchor" answers) lasts 2 s of the world's clock and A's mode answer must get through it; from 1.9 s on, everything A sends is kept back, so the
    // ack to the solicit (sent at 2 s) misses the 2 s window that follows; it is let through at 4.4 s, 0.4 s after that window closed. The old fixed wait refused here ("no-anchor-holds-every-line").
    while (sinceAsk() < 1_900) await R.W.elapse(100, 100);
    capture = true;
    while (sinceAsk() < 4_400) await R.W.elapse(100, 100);
    expect(held.length, 'the filter really held back A\'s answers').toBeGreaterThan(0);
    capture = false; A.carrier.passFilter = null; for (const h of held) A.carrier.pass(h.g, h.to, h.f);
    const sw = await R.drive(p);
    expect(sw.letGo, `the sweep kept: ${JSON.stringify(sw.kept)} refused: ${sw.refused ?? 'no'}`).toEqual([CHAT]);
  });
});

describe('the clock guard', () => {
  for (const [name, days] of [['+60 days', 60], ['+10 years', 3650], ['-400 days', -400]] as const) {
    it(`${name}: the sweep refuses by name straight after the jump; once the clock has run normally for an hour nothing is lost`, async () => {
      R = await setup(['A', 'B'], ['B']);
      await R.jump(days);
      const r = await R.drive(R.W.devs.B.svc.storageSweep());
      expect(r.letGo).toEqual([]); expect(r.refused).toMatch(/^clock-jumped/);
      expect(await R.stored('B')).toBe('here');
      await R.W.elapse(75 * 60_000, 60_000);
      const r2 = await R.drive(R.W.devs.B.svc.storageSweep());
      if (days > 0) { expect(r2.letGo).toEqual([CHAT]); const o = await R.drive(R.W.devs.B.svc.openChat(CHAT)); expect(o.status).toBe('restored'); expect(await R.bytes('B')).toEqual(R.file); expect(await R.bytes('A')).toEqual(R.file); }
      else { expect(r2.letGo).toEqual([]); expect(await R.stored('B')).toBe('here'); }
    });
  }
  it('the guard itself: a jump of more than a day forward or an hour back stops it; an hour of normal ticks clears it', () => {
    const g = new ClockGuard(); let t = 1e12;
    g.tick(t); g.tick(t += 5_000); expect(g.verdict()).toBeNull();
    g.tick(t += 2 * DAY); expect(g.verdict()).toMatch(/forward/);
    for (let i = 0; i < CLOCK_SETTLE_MS / 60_000 - 1; i++) g.tick(t += 60_000);
    expect(g.verdict()).not.toBeNull();
    g.tick(t += 120_000); expect(g.verdict()).toBeNull();
    g.tick(t -= 3 * 3600_000); expect(g.verdict()).toMatch(/back/);
  });
  it('a second source: a peer whose clock is more than an hour away does not agree; one within it does', () => {
    expect(peersAgree([1e12 + CLOCK_PEER_TOLERANCE_MS + 1], 1e12)).toBe(false);
    expect(peersAgree([1e12 + 5 * DAY, 1e12 + 1000], 1e12)).toBe(true);
    expect(peersAgree([], 1e12)).toBe(false);
  });
});

describe('the size cap', () => {
  const ok: LetGoFacts = { mode: 'recent', keeper: false, hostedHere: false, wroteHere: false, openNow: false, state: 'in-sync', nowMs: 100 * DAY, lastUsedMs: 10 * DAY, lastLineArrivedMs: 10 * DAY, alreadyLetGo: false, headLines: 5, bodyBytes: 1000, anchorLines: 5 };
  it('a chat bigger than the fetch limit is never let go, by name', () => {
    expect(mayLetGo(ok)).toEqual({ ok: true });
    const v = mayLetGo({ ...ok, bodyBytes: MAX_FETCH_BYTES + 1 });
    expect(v.ok).toBe(false); expect(!v.ok && v.why).toMatch(/^too-big-to-fetch-back \(\d+ MiB, limit 256 MiB\)/);
  });
});
void exchange; void path;
