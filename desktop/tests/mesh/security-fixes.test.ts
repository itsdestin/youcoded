// Fixes for the white-hat review of the device layer (docs/active/reviews/2026-12-04-mesh-device-relay-security-review-whitehat.md).
// Each test below is the reviewer's attack, copied in; it FAILED on the code before the fix.
import { describe, expect, it, vi } from 'vitest';
import { FrameReceiver, FrameSender } from '../../src/main/mesh/crypto/frames';
import { generateIdentity, setIdFor, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { makeAddEntry, makeGenesisEntry, makeHelloEntry, makeRemoveEntry, seenForNextEntry, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { MemoryHub } from '../../src/main/mesh/carrier-memory';
import { Link } from '../../src/main/mesh/link';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { RelayClient } from '../../src/main/mesh/relay-client';
import { noteBody, parseNoteBody } from '../../src/main/mesh/wire';
import { FakeRelay, putRoster } from './fake-relay';
import { tmp } from './helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function threeDevices() {
  const A = generateIdentity(), B = generateIdentity(), C = generateIdentity();
  const info = (d: DeviceIdentity, n: string) => ({ name: n, platform: 'linux', signKey: d.signKey, agreeKey: d.agreeKey });
  const log: SignedEntry[] = [makeGenesisEntry(A, 'A', 'linux', 1)];
  log.push(makeAddEntry(A, info(B, 'B'), seenForNextEntry(log, A.deviceId), 2));
  log.push(makeAddEntry(A, info(C, 'C'), seenForNextEntry(log, A.deviceId), 3));
  for (const d of [B, C]) log.push(makeHelloEntry(d, seenForNextEntry(log, d.deviceId), 4));
  return { A, B, C, log };
}
const activeHex = (s: RosterStore) => s.activeDevices().map((d) => d.deviceId.toString('hex'));

// ---------------------------------------------------------------------------------------------- S1
describe('S1: a removed device cannot remove the device that removed it (first-come: no time window, one removal stands)', () => {
  it('a "remove A" signed by B and handed over at ANY time after A removed B has no effect; A stays (no clock involved)', async () => {
    const { A, B, C, log } = threeDevices();
    let t = 1_000_000;
    const s = new RosterStore(tmp('s1-'), () => t);
    await s.load();
    for (const e of log) await s.append(e);
    // B's forgery: made with only what B knew before it was removed (it does not cite the removal)
    const forged = makeRemoveEntry(B, A.deviceId, seenForNextEntry(log, B.deviceId), 5);
    await s.append(makeRemoveEntry(A, B.deviceId, seenForNextEntry(log, A.deviceId), 10));
    for (const later of [0, 1_000, 10 * 60_000 + 1, 30 * 24 * 3_600_000]) {
      t += later;
      await s.append(forged, { remote: true, from: C.deviceId.toString('hex') });
      expect(activeHex(s)).toContain(A.deviceId.toString('hex'));
      expect(activeHex(s)).toContain(C.deviceId.toString('hex'));
      expect(activeHex(s)).not.toContain(B.deviceId.toString('hex'));
    }
  });
  it('the same forgery after a restart (the removal\'s arrival time is unknown) has no effect either', async () => {
    const { A, B, log } = threeDevices();
    const dir = tmp('s1r-');
    const s = new RosterStore(dir);
    await s.load();
    for (const e of log) await s.append(e);
    const forged = makeRemoveEntry(B, A.deviceId, seenForNextEntry(log, B.deviceId), 5);
    await s.append(makeRemoveEntry(A, B.deviceId, seenForNextEntry(log, A.deviceId), 10));
    const again = new RosterStore(dir);
    await again.load();
    await again.append(forged);
    expect(activeHex(again)).toContain(A.deviceId.toString('hex'));
    expect(activeHex(again)).not.toContain(B.deviceId.toString('hex'));
  });
  it('a two-device set never empties: the removed device cannot take the other one with it', async () => {
    const A = generateIdentity(), B = generateIdentity();
    const g = makeGenesisEntry(A, 'A', 'linux', 1);
    const add = makeAddEntry(A, { name: 'B', platform: 'linux', signKey: B.signKey, agreeKey: B.agreeKey }, [g.id], 2);
    const log = [g, add, makeHelloEntry(B, seenForNextEntry([g, add], B.deviceId), 3)];
    const forged = makeRemoveEntry(B, A.deviceId, seenForNextEntry(log, B.deviceId), 4);
    const real = makeRemoveEntry(A, B.deviceId, seenForNextEntry(log, A.deviceId), 6);
    for (const order of [[real, forged], [forged, real]]) {
      const s = new RosterStore(tmp('s1b-'));
      await s.load();
      for (const e of [...log, ...order]) await s.append(e);
      expect(activeHex(s)).toEqual([A.deviceId.toString('hex')]);
    }
  });
  it('SIMULTANEOUS mutual removal (A removes B while B removes A) leaves exactly one of them, the same one on three devices in every delivery order', async () => {
    const { A, B, C, log } = threeDevices();
    const rA = makeRemoveEntry(A, B.deviceId, seenForNextEntry(log, A.deviceId), 10);
    const rB = makeRemoveEntry(B, A.deviceId, seenForNextEntry(log, B.deviceId), 10);
    const outcomes = new Set<string>();
    for (const order of [[rA, rB], [rB, rA]]) for (let device = 0; device < 3; device++) {
      const s = new RosterStore(tmp('s1m-'));
      await s.load();
      for (const e of log) await s.append(e);
      for (const e of order) await s.append(e, { remote: true, from: C.deviceId.toString('hex') });
      outcomes.add(activeHex(s).sort().join(','));
    }
    // the rule: the earlier-admitted device (A, the creator) stands; B is out; C is untouched
    expect([...outcomes]).toEqual([[A, C].map((d) => d.deviceId.toString('hex')).sort().join(',')]);
  });
  it('mutual removal between two later devices: the earlier-admitted of the two stands, whatever the order', async () => {
    const { B, C, log } = threeDevices();
    const rBC = makeRemoveEntry(B, C.deviceId, seenForNextEntry(log, B.deviceId), 10);
    const rCB = makeRemoveEntry(C, B.deviceId, seenForNextEntry(log, C.deviceId), 10);
    for (const order of [[rBC, rCB], [rCB, rBC]]) {
      const s = new RosterStore(tmp('s1n-'));
      await s.load();
      for (const e of [...log, ...order]) await s.append(e);
      expect(activeHex(s)).not.toContain(C.deviceId.toString('hex'));
      expect(activeHex(s)).toContain(B.deviceId.toString('hex'));
    }
  });
});

// ---------------------------------------------------------------------------------------------- S2
describe('S2: a stored frame fetched from one group must have been sealed for that group', () => {
  it('the relay serving chat-1\'s frame in chat-2\'s mailbox delivers nothing', async () => {
    const ids = { A: generateIdentity(), B: generateIdentity() };
    const setId = setIdFor(ids.A.signKey);
    const entries: SignedEntry[] = [makeGenesisEntry(ids.A, 'A', 'linux', 1)];
    entries.push(makeAddEntry(ids.A, { name: 'B', platform: 'linux', signKey: ids.B.signKey, agreeKey: ids.B.agreeKey }, seenForNextEntry(entries, ids.A.deviceId), 2));
    const secret = newSetSecret();
    const hub = new MemoryHub();
    const seen: Array<{ group: string; text: string }> = [];
    const mk = async (n: 'A' | 'B', follow: string[]) => {
      const dir = tmp('s2-');
      const roster = new RosterStore(dir); await roster.load();
      for (const e of entries) await roster.append(e);
      const link = new Link({
        identity: ids[n], setId, carrier: hub.carrier(n), meshDir: dir, secrets: () => new Map([[1, secret]]),
        signKeyFor: (d) => roster.signKeyFor(d), isRemoved: (d) => roster.isRemoved(d),
        counter: { get: () => 0, set: async () => {} },
        onFrame: (f) => { seen.push({ group: f.group, text: parseNoteBody(f.body) }); },
      });
      await link.start(follow);
      return link;
    };
    const a = await mk('A', ['chat-1']);
    const b = await mk('B', ['chat-2']);
    await a.sendDurable({ group: 'chat-1', kind: 'note', body: noteBody('line for chat 1') });
    hub.groups.set('chat-2', (hub.groups.get('chat-1') ?? []).map((f) => ({ ...f })));
    hub.members.get('A')!.ring('chat-2');
    await sleep(80);
    expect(seen).toEqual([]);
    expect(b.rejections().counts['group-mismatch']).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------- S4
describe('S4: a relay "removed" close on a device its own roster still lists is loud and retried', () => {
  it('the device names the refusal, does not report itself removed, and keeps retrying with backoff', async () => {
    const relay = await new FakeRelay().ready();
    const a = generateIdentity(), b = generateIdentity();
    const room = setIdFor(a.signKey);
    const ca = new RelayClient({ url: relay.url, setId: room, identity: a, createSet: true, baseDelayMs: 10, maxDelayMs: 40, random: () => 0.5 });
    const logs: string[] = [];
    const cb = new RelayClient({ url: relay.url, setId: room, identity: b, baseDelayMs: 10, maxDelayMs: 40, random: () => 0.5, rosterListsMe: () => true, log: (e) => logs.push(e) });
    try {
      ca.start();
      await vi_waitReady(ca);
      expect(await putRoster(ca, a, room, 'add', b)).toBe('ok');
      cb.start();
      await vi_waitReady(cb);
      let removed = false; let named = 0;
      cb.on('removed', () => { removed = true; });
      cb.on('refused-while-listed', () => { named++; });
      expect(await putRoster(ca, a, room, 'remove', b)).toBe('ok'); // a member evicts it at the relay; its own roster says nothing of the sort
      await vi.waitFor(() => expect(named).toBeGreaterThanOrEqual(2)); // it kept trying (the proof that the refusal arrived, and was named, more than once)
      expect(removed).toBe(false);
      expect(cb.state).not.toBe('removed');
      expect(logs).toContain('refused-while-listed');
    } finally { ca.stop(); cb.stop(); await relay.close(); }
  });
});
async function vi_waitReady(c: RelayClient): Promise<void> {
  const until = performance.now() + 4000;
  while (c.state !== 'ready' && performance.now() < until) await sleep(10);
  expect(c.state).toBe('ready');
}

// ---------------------------------------------------------------------------------------------- S6
describe('S6: a member opening many sessions cannot flush an honest sender\'s replay memory', () => {
  it('after 60 junk sessions from M (limit 50) an old frame from A is still refused as a replay', () => {
    const ids = { A: generateIdentity(), M: generateIdentity(), B: generateIdentity() };
    const setId = setIdFor(ids.A.signKey);
    const secret = newSetSecret();
    const all = Object.values(ids);
    const r = new FrameReceiver({ setId, selfDeviceId: ids.B.deviceId, secretFor: (g) => (g === 1 ? secret : undefined), signKeyFor: (d) => all.find((i) => i.deviceId.equals(d))?.signKey, maxSessions: 50 });
    const old = new FrameSender({ identity: ids.A, setId }).seal({ secret, gen: 1, group: 'g', kind: 'note', body: noteBody('old') });
    r.open(old);
    for (let i = 0; i < 60; i++) r.open(new FrameSender({ identity: ids.M, setId }).seal({ secret, gen: 1, group: 'g', kind: 'note', body: noteBody('junk') }));
    expect(() => r.open(old)).toThrow(/replay/);
  });
});

// ---------------------------------------------------------------------------------------------- F-4 (standards review)
describe('F-4: genuine frames are never refused for good during a catch-up over many chats', () => {
  it('the reviewer\'s proof (3 groups, 15,000 interleaved frames delivered group by group) refuses NONE', () => {
    const id = generateIdentity();
    const setId = setIdFor(id.signKey);
    const secret = newSetSecret();
    const sender = new FrameSender({ identity: id, setId, padding: 'none' });
    const byGroup: Buffer[][] = [[], [], []];
    for (let i = 0; i < 15_000; i++) byGroup[i % 3].push(sender.seal({ secret, gen: 1, group: 'g' + (i % 3), kind: 'x', body: { i } }));
    const rx = new FrameReceiver({ setId, secretFor: () => secret, signKeyFor: () => id.signKey });
    const outcome: Record<string, number> = {};
    for (const g of byGroup) for (const w of g) {
      try { rx.open(w); outcome.ok = (outcome.ok ?? 0) + 1; } catch (e) { const c = (e as { code?: string }).code ?? 'other'; outcome[c] = (outcome[c] ?? 0) + 1; }
    }
    expect(outcome).toEqual({ ok: 15_000 });
  });
  it('when the window DOES run out, the link counts and names it (out-of-window) instead of treating it as quiet traffic', async () => {
    const ids = { A: generateIdentity(), B: generateIdentity() };
    const setId = setIdFor(ids.A.signKey);
    const entries: SignedEntry[] = [makeGenesisEntry(ids.A, 'A', 'linux', 1)];
    entries.push(makeAddEntry(ids.A, { name: 'B', platform: 'linux', signKey: ids.B.signKey, agreeKey: ids.B.agreeKey }, seenForNextEntry(entries, ids.A.deviceId), 2));
    const secret = newSetSecret();
    const hub = new MemoryHub();
    const mk = async (n: 'A' | 'B', follow: string[], extra: object = {}) => {
      const dir = tmp('f4-');
      const roster = new RosterStore(dir); await roster.load();
      for (const e of entries) await roster.append(e);
      const link = new Link({ identity: ids[n], setId, carrier: hub.carrier(n), meshDir: dir, secrets: () => new Map([[1, secret]]),
        signKeyFor: (d) => roster.signKeyFor(d), isRemoved: (d) => roster.isRemoved(d), counter: { get: () => 0, set: async () => {} }, onFrame: () => undefined, ...extra });
      await link.start(follow);
      return link;
    };
    const a = await mk('A', ['g0', 'g1']);
    // interleave two groups so B (catching up g1 first, a tiny window of 2 intervals) sees sparse counters
    for (let i = 0; i < 12; i++) await a.sendDurable({ group: i % 2 ? 'g1' : 'g0', kind: 'note', body: noteBody('m' + i) });
    const b = await mk('B', [], { maxRangesPerSession: 2 });
    b.follow('g1'); await b.sync('g1'); // one chat at a time, as a device catching up does
    b.follow('g0'); await b.sync('g0');
    expect(b.rejections().counts['out-of-window'] ?? 0).toBeGreaterThan(0);
  });
});
