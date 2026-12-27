import { randomBytes } from 'node:crypto';
// The relay refusing to keep a group's frames (its storage share for one group is 32 MiB, and a held frame is freed only when EVERY device has acknowledged it): third live run.
// The relay double here has the same rule (MemoryHub.groupQuotaBytes). Shown: the sender acknowledges its own device-to-device frames so the share frees (the wedge cannot last);
// a refused group never holds up another group's frames (the chat feed); a refusal is given up on after a bounded number of tries and reported once, and clears when sends work again;
// a live message over the relay's frame limit is refused loudly; and the sealed size of the biggest piece either lane sends fits the limit.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const reported: string[] = [];
vi.mock('../../src/main/report-failure', () => ({ reportFailure: (r: { what: string }) => { reported.push(r.what); } }));
import { RELAY_MAX_MESSAGES } from '../../src/main/mesh/relay-limits';
import { MAX_FRAME_BYTES } from '../../src/shared/mesh-protocol';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, seenForNextEntry } from '../../src/main/mesh/crypto/roster';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { FrameSender } from '../../src/main/mesh/crypto/frames';
import { MemoryHub } from './carrier-memory';
import { HoldRefused, Link, RateRefused } from '../../src/main/mesh/link';
import { CHUNK_BYTES } from '../../src/main/mesh/files/wire';
import { FETCH_CHUNK_MAX } from '../../src/main/mesh/files/fetch-wire';
import { tmp, rosterIn } from './helpers';

const secret = newSetSecret();
const GROUP = 'ctl.bigstuff'; const CHAT = 'chat.room1';
const QUOTA = 1_100_000;   // (a random 300 KB body seals to about 305 KB, a 600 KB one to about 610 KB: three small ones fill most of it, two big ones cannot both fit)
beforeEach(() => { vi.useFakeTimers(); reported.length = 0; });
afterEach(() => { vi.useRealTimers(); });

async function rig() {
  const hub = new MemoryHub(); hub.groupQuotaBytes = QUOTA;
  const ids = { A: generateIdentity(), B: generateIdentity() };
  const setId = setIdFor(ids.A.signKey);
  const entries = [makeGenesisEntry(ids.A, 'A', 'linux', 1)];
  entries.push(makeAddEntry(ids.A, { name: 'B', platform: 'linux', signKey: ids.B.signKey, agreeKey: ids.B.agreeKey }, seenForNextEntry(entries, ids.A.deviceId), 2));
  const got = { A: [] as string[], B: [] as string[] };
  const links = {} as Record<'A' | 'B', Link>; const carriers = {} as Record<'A' | 'B', ReturnType<MemoryHub['carrier']>>;
  for (const n of ['A', 'B'] as const) {
    const dir = tmp(`lq-${n}-`); const roster = rosterIn(dir); await roster.load(); for (const e of entries) await roster.append(e);
    const self = ids[n]; const mine = hub.carrier(n); mine.deviceHex = self.deviceId.toString('hex'); carriers[n] = mine;
    let saved = 0;
    links[n] = new Link({
      identity: self, setId, carrier: mine, meshDir: dir, secrets: () => new Map([[1, secret]]), signKeyFor: (d) => roster.signKeyFor(d), isRemoved: (d) => roster.isRemoved(d),
      counter: { get: () => saved, set: async (v) => { saved = Math.max(saved, v); } },
      onFrame: async (f) => { got[n].push(`${f.group}:${f.header.kind}`); },
    });
    await links[n].start([GROUP, CHAT]);
  }
  return { hub, ids, links, carriers, got, bHex: ids.B.deviceId };
}
const groupBytes = (hub: MemoryHub, g: string): number => (hub.groups.get(g) ?? []).reduce((n, f) => n + f.bytes.length, 0);
/** Wait for a promise on the virtual clock (the link paces its sends with timers, which only move when told to). */
async function done<T>(p: Promise<T>): Promise<T> {
  let fin = false; const q = p.then((v) => { fin = true; return v; }, (e) => { fin = true; throw e; });
  q.catch(() => undefined /* benign: the caller awaits q and sees the same failure */);
  for (let i = 0; i < 400 && !fin; i++) await vi.advanceTimersByTimeAsync(250);
  return q;
}
const chunk = (n: number) => ({ b: randomBytes(n) });   // (random: the sizes here are sizes on the wire, and frames are packed before sealing)

describe('a group the relay will not keep frames for', () => {
  it('the device list goes out within seconds however many chats are being refused', async () => {
    const r = await rig();
    const real = r.carriers.A.hold.bind(r.carriers.A);
    let rosterAt = 0;
    r.carriers.A.hold = async (group, ...rest) => { if (group !== 'roster') throw new RateRefused(); rosterAt ||= Date.now(); return real(group, ...rest); };
    for (let i = 0; i < 200; i++) void r.links.A.sendDurable({ group: `chat.r${i}`, kind: 'test.chat', body: { text: 'x' }, line: true }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(120_000);
    const asked = Date.now();
    await done(r.links.A.sendDurable({ group: 'roster', kind: 'roster', body: chunk(100), to: r.bHex }));
    expect(rosterAt - asked).toBeLessThan(15_000);
  });
  it('a rate-limited frame waits on its own: another group goes out, and it is never given up on', async () => {
    const r = await rig();
    const real = r.carriers.A.hold.bind(r.carriers.A);
    let limited = true;
    r.carriers.A.hold = async (group, ...rest) => { if (limited && group === CHAT) throw new RateRefused(); return real(group, ...rest); };
    let sent = false;
    const chat = r.links.A.sendDurable({ group: CHAT, kind: 'test.chat', body: { text: 'hello' }, line: true }).then(() => { sent = true; });
    await expect(done(r.links.A.sendDurable({ group: GROUP, kind: 'test.data', body: chunk(1000), to: r.bHex }))).resolves.toBeTruthy();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toBe(false);
    limited = false;
    await done(chat);
  });

  it('the sender acknowledges its own frames addressed to another device, so the relay frees them (the wedge cannot last)', async () => {
    const r = await rig();
    // fill the group to its share with frames addressed to B
    let sent = 0;
    for (let i = 0; i < 3; i++) { await done(r.links.A.sendDurable({ group: GROUP, kind: 'test.data', body: chunk(300_000), to: r.bHex })); sent++; }
    expect(groupBytes(r.hub, GROUP)).toBeGreaterThan(850_000);
    // B reads and acknowledges; the relay still waits for A (a held frame goes only when EVERY device has acknowledged it)
    await done(r.links.B.syncAll());
    expect(r.got.B.length).toBe(sent);
    expect(groupBytes(r.hub, GROUP)).toBeGreaterThan(850_000);
    // A reads its own frames back (they are not addressed to it) and now acknowledges them too
    await done(r.links.A.syncAll());
    expect(groupBytes(r.hub, GROUP)).toBe(0);
    // and a new frame fits again
    await expect(done(r.links.A.sendDurable({ group: GROUP, kind: 'test.data', body: chunk(300_000), to: r.bHex }))).resolves.toBeTruthy();
  });

  it('a refused group never holds up the chat group; its frames are given up on after a bounded number of tries and reported once', async () => {
    const r = await rig();
    // first fill the share (nobody acknowledges), then ask for more: each of these is refused
    await done(r.links.A.sendDurable({ group: GROUP, kind: 'test.data', body: chunk(600_000), to: r.bHex }));
    const refused = [1, 2, 3].map(() => r.links.A.sendDurable({ group: GROUP, kind: 'test.data', body: chunk(600_000), to: r.bHex }).then(() => 'sent', (e) => (e instanceof HoldRefused ? `refused:${e.why}` : 'other')));
    // a chat line goes out behind them (a line group is exempt from the share) and must arrive at once
    const chatSent = r.links.A.sendDurable({ group: CHAT, kind: 'test.chat', body: { text: 'hello' }, line: true });
    await vi.advanceTimersByTimeAsync(200);
    await expect(done(chatSent)).resolves.toBeTruthy();
    await done(r.links.B.syncAll());
    expect(r.got.B.filter((x) => x.startsWith(`${CHAT}:`))).toHaveLength(1);
    // time passes: the refusals are offered a bounded number of times, then every one of them is rejected by name
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await Promise.all(refused)).toEqual(['refused:group', 'refused:group', 'refused:group']);
    expect(reported.filter((x) => x.includes('store 3 message'))).toHaveLength(1);                   // loud, once
    // chat keeps flowing afterwards, and once the share is freed the same group works again with the report cleared
    await expect(done(r.links.A.sendDurable({ group: CHAT, kind: 'test.chat', body: { text: 'again' }, line: true }))).resolves.toBeTruthy();
    await done(r.links.B.syncAll()); await done(r.links.A.syncAll());
    expect(groupBytes(r.hub, GROUP)).toBe(0);
    await expect(done(r.links.A.sendDurable({ group: GROUP, kind: 'test.data', body: chunk(600_000), to: r.bHex }))).resolves.toBeTruthy();
    const second = r.links.A.sendDurable({ group: GROUP, kind: 'test.data', body: chunk(600_000), to: r.bHex }).then(() => 'sent', () => 'refused');
    await vi.advanceTimersByTimeAsync(120_000); expect(await second).toBe('refused');
    expect(reported.filter((x) => x.includes('store 1 message'))).toHaveLength(1);                   // reported again after the recovery
  });

  it('a live message over the relay frame limit is refused and reported, never silently lost', async () => {
    const r = await rig();
    expect(r.links.A.sendLive({ group: GROUP, kind: 'test.live', body: chunk(MAX_FRAME_BYTES + 10), to: r.bHex })).toBe(false);
    expect(reported.some((x) => x.includes('over the relay'))).toBe(true);
    expect(r.links.A.sendLive({ group: GROUP, kind: 'test.live', body: chunk(1000), to: r.bHex })).toBe(true);
  });
});

describe('frame sizes against the relay limit', () => {
  it('the biggest piece either lane sends seals to less than the relay limit (with the header the relay adds)', () => {
    const ids = generateIdentity(); const sender = new FrameSender({ identity: ids, setId: setIdFor(ids.signKey), padding: 'buckets' });
    const seal = (n: number): number => sender.seal({ secret, gen: 1, group: 'project:abc', kind: 'files.bundle-chunk', body: { project: 'abc', bundle: Buffer.alloc(16), index: 1, of: 9, total: 9 * n, sha: Buffer.alloc(32), newTip: 'a'.repeat(40), baseTip: 'b'.repeat(40), bytes: randomBytes(n) }, to: Buffer.alloc(16) }).length;
    const sizes = { continuous: seal(CHUNK_BYTES), copy: seal(FETCH_CHUNK_MAX) };
    expect(sizes.continuous).toBeLessThan(MAX_FRAME_BYTES - 8 * 1024);
    // WHY the copy lane's bar is not 8 KiB: a 768 KiB piece is padded by at most about 3% (`paddedSize`), so it stays a quarter megabyte inside the limit
    expect(sizes.copy).toBeLessThan(MAX_FRAME_BYTES);
    expect(sizes.copy).toBeLessThan(FETCH_CHUNK_MAX * 1.035);
    expect(FETCH_CHUNK_MAX).toBeLessThanOrEqual(768 * 1024);
    // the continuous piece stays about its own size
    expect(sizes.continuous).toBeLessThan(270_000);
  });
});

describe('bulk pieces and the relay\'s message allowance', () => {
  it('a 400 MB-sized stream of pieces (1,600) flat out, an answer per third piece coming back and chat holds beside it: the relay closes nothing and chat gets a hold every second', async () => {
    const r = await rig();
    for (const n of ['A', 'B'] as const) r.carriers[n].rules = { now: () => Date.now(), timer: (fn, ms) => { setTimeout(fn, ms); } };
    const t0 = Date.now(); let sent = 0; let peak = 0; let nextChat = 0; let chatTries = 0; let chatTaken = 0;
    const PIECES = 1600;
    while (sent < PIECES) {
      if (r.links.A.sendLive({ group: GROUP, kind: 'test.live', body: chunk(1000), to: r.bHex, bulk: true })) {
        sent++;
        if (sent % 3 === 0) r.links.B.sendLive({ group: GROUP, kind: 'test.live', body: chunk(10), to: r.ids.A.deviceId });   // the answer for every third piece: never refused
        if (sent % 3 === 0) r.links.A.sendLive({ group: GROUP, kind: 'test.live', body: chunk(10), to: r.bHex });             // and A answers a stream of the same size coming the other way
      }
      // a chat that is busy once a second: one hold and one batch message, each asking for room as the real senders do
      if (Date.now() - t0 >= nextChat) { nextChat += 1000; chatTries += 2; if (r.links.A.budget.tryHold()) chatTaken++; if (r.links.A.budget.tryMessage()) chatTaken++; }
      peak = Math.max(peak, r.links.A.budget.used().messages);
      await vi.advanceTimersByTimeAsync(Math.max(20, r.links.A.roomInMs()));
    }
    const seconds = (Date.now() - t0) / 1000;
    expect(r.carriers.A.relayStats.closes).toBe(0); expect(r.carriers.B.relayStats.closes).toBe(0);
    expect(peak).toBeLessThanOrEqual(RELAY_MAX_MESSAGES);
    // chat was never starved: every ask for room, in every second of the copy, was met
    expect(chatTaken).toBe(chatTries); expect(chatTries).toBeGreaterThan(200);
    // alone, 1,600 pieces at 120 per 10 s would take 133 s (about 3 MB/s at 256 KiB pieces); here the answers (about 40 per 10 s) and chat (20) use room below the same 120, so bulk gets what is left: still moving, never faster than its cap
    expect(seconds).toBeGreaterThanOrEqual(133); expect(seconds).toBeLessThan(270);
  });
});

const realTurn = globalThis.setTimeout;   // (taken before the clock is faked: each acknowledgement waits for a real disk write)
const disk = (): Promise<void> => new Promise((r) => { realTurn(r, 2); });

describe('after a time away', () => {
  it('a line waiting at the relay in one of 300 chats is read at once on reconnect, not when that chat\'s turn comes', async () => {
    const r = await rig();
    for (const n of ['A', 'B'] as const) r.carriers[n].rules = { now: () => Date.now(), timer: (fn, ms) => { setTimeout(fn, ms); } };
    const groups = Array.from({ length: 300 }, (_, i) => `chat.r${i}`);
    let acks = 0; const rc = r.carriers.B.received.bind(r.carriers.B); r.carriers.B.received = async (g, q) => { acks++; return rc(g, q); };
    for (const g of groups) { r.links.A.follow(g); r.links.B.follow(g); }
    for (const g of groups) await done(r.links.A.sendDurable({ group: g, kind: 'test.chat', body: { n: 1 }, line: true }));
    for (let i = 0; i < 100 && r.got.B.length < groups.length; i++) await done(r.links.B.syncAll().then(() => vi.advanceTimersByTimeAsync(5_000)));
    expect(r.got.B.length).toBe(groups.length);
    for (let i = 0; i < 3000 && acks < groups.length; i++) { await vi.advanceTimersByTimeAsync(100); await disk(); }   // and the acknowledgements have gone
    expect(acks).toBe(groups.length);
    r.carriers.B.setOnline(false);
    await done(r.links.A.sendDurable({ group: 'chat.r299', kind: 'test.chat', body: { n: 2 }, line: true }));
    await vi.advanceTimersByTimeAsync(30_000);
    r.carriers.B.setOnline(true);
    for (let i = 0; i < 30 && r.got.B.length === groups.length; i++) { await vi.advanceTimersByTimeAsync(100); await disk(); }   // three seconds
    expect(r.got.B.length).toBe(groups.length + 1);
  });
});
