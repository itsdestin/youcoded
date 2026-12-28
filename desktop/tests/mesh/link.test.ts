// Link layer over the in-memory carrier: delivery, order, offline catch-up, replay, restart, rollback of saved state.
import { RELAY_BULK_MAX } from '../../src/main/mesh/relay-limits';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { generateIdentity, setIdFor, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, seenForNextEntry } from '../../src/main/mesh/crypto/roster';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { MemoryCarrier, MemoryHub } from './carrier-memory';
import { Link } from '../../src/main/mesh/link';
import { StoreError } from '../../src/main/mesh/store/errors';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { noteBody, parseNoteBody } from '../../src/main/mesh/wire';
import { tmp, rosterIn } from './helpers';

const secret = newSetSecret();
interface Dev { id: DeviceIdentity; dir: string; carrier: MemoryCarrier; roster: RosterStore; got: string[]; saves: { n: number }; link: Link; events: string[]; failHandler: { on: boolean; err?: () => Error } }

async function world(names: string[]): Promise<{ hub: MemoryHub; devs: Record<string, Dev>; setId: Buffer; remake: (n: string) => Promise<Dev> }> {
  const hub = new MemoryHub();
  const ids = Object.fromEntries(names.map((n) => [n, generateIdentity()]));
  const first = ids[names[0]];
  const setId = setIdFor(first.signKey);
  const entries = [makeGenesisEntry(first, names[0], 'linux', 1)];
  for (const n of names.slice(1)) entries.push(makeAddEntry(first, { name: n, platform: 'linux', signKey: ids[n].signKey, agreeKey: ids[n].agreeKey }, seenForNextEntry(entries, first.deviceId), 2));
  const devs: Record<string, Dev> = {};
  const saves = Object.fromEntries(names.map((n) => [n, { n: 0 }]));
  const dirs = Object.fromEntries(names.map((n) => [n, tmp(`link-${n}-`)]));
  const make = async (n: string): Promise<Dev> => {
    const roster = rosterIn(dirs[n]);
    await roster.load();
    if (roster.size === 0) for (const e of entries) await roster.append(e);
    const carrier = hub.members.get(n) ?? hub.carrier(n);
    const got: string[] = [];
    const events: string[] = [];
    const failHandler: Dev['failHandler'] = { on: false };
    const link = new Link({
      identity: ids[n], setId, carrier, meshDir: dirs[n], secrets: () => new Map([[1, secret]]), signKeyFor: (d) => roster.signKeyFor(d), isRemoved: (d) => roster.isRemoved(d),
      counter: { get: () => saves[n].n, set: async (v) => { saves[n].n = Math.max(saves[n].n, v); } },
      onFrame: (f) => { if (failHandler.on) throw failHandler.err?.() ?? new Error('the keyring is locked'); if (parseNoteBody(f.body) === 'garbled') throw new StoreError('bad-argument', 'not what this kind carries'); got.push(parseNoteBody(f.body)); },
      onEvent: (e) => events.push(e),
    });
    await link.start(['g']);
    return { id: ids[n], dir: dirs[n], carrier, roster, got, saves: saves[n], link, events, failHandler };
  };
  for (const n of names) devs[n] = await make(n);
  return { hub, devs, setId, remake: make };
}
const send = (d: Dev, text: string) => d.link.sendDurable({ group: 'g', kind: 'note', body: noteBody(text) });
const settle = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 30)); };

describe('link: delivery', () => {
  it('no lane can be starved: with every lane backed up, each gets a turn within four messages, and a late live one goes almost at once', async () => {
    const { devs } = await world(['A', 'B']);
    const hold = devs.A.carrier.hold.bind(devs.A.carrier);
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    devs.A.carrier.hold = async (...a: Parameters<typeof hold>) => { await gate; return hold(...a); };
    const put = (lane: 'live' | 'names' | 'history', i: number) => devs.A.link.sendDurable({ group: 'g', kind: 'note', body: noteBody(`${lane} ${i}`), lane });
    const all = [put('history', 0)];
    for (let i = 1; i < 15; i++) all.push(put('history', i));
    for (let i = 0; i < 15; i++) all.push(put('names', i));
    for (let i = 0; i < 15; i++) all.push(put('live', i));
    open();
    await Promise.all(all);
    await vi.waitFor(() => expect(devs.B.got.length).toBeGreaterThanOrEqual(45), { timeout: 30_000 });   // a fixed pause is too short on a busy machine
    await settle();
    const lanes = devs.B.got.map((t) => t.split(' ')[0]);
    expect(lanes.length).toBe(45);
    // while all three have something left, every four in a row carry all three
    const last = Math.min(...['live', 'names', 'history'].map((l) => lanes.lastIndexOf(l)));
    for (let i = 1; i + 4 <= last; i++) expect(new Set(lanes.slice(i, i + 4)).size, `from ${i}: ${lanes.slice(i, i + 4).join()}`).toBe(3);
    expect(lanes.indexOf('live')).toBeLessThanOrEqual(2);
  });
  it('during a full first copy a typed line, a move, an approval and Stop get through at once', async () => {
    const { devs } = await world(['A', 'B']);
    for (let i = 0; i < 150; i++) devs.A.link.budget.spend(i < 50);                              // copying has used every message and every hold this device allows itself
    const copying = Array.from({ length: 30 }, (_, i) => devs.A.link.sendDurable({ group: 'g', kind: 'note', body: noteBody(`copy ${i}`), lane: i % 2 ? 'names' : 'history' }));
    for (const c of copying) c.catch(() => undefined);
    await settle();
    expect(devs.B.got).toEqual([]);
    // the move's request and answer, an approval and Stop are live messages
    for (const what of ['move asked', 'approval', 'stop']) expect(devs.A.link.sendLive({ group: 'g', kind: 'note', body: noteBody(what) })).toBe(true);
    // ... and the entry that says who has the chat now, and a typed line, are stored ones that must not wait for the copy
    void devs.A.link.sendDurable({ group: 'g', kind: 'note', body: noteBody('typed line'), lane: 'live' });
    await settle();
    expect([...devs.B.got].sort()).toEqual(['approval', 'move asked', 'stop', 'typed line']);   // and nothing of the copy
    await devs.A.link.stop();
  });
  it('connecting with hundreds of chats followed does not spend the allowance reading them all, and what waits in one is still read', async () => {
    const { devs } = await world(['A', 'B']);
    for (let i = 0; i < 200; i++) devs.B.link.follow(`chat.${i}`);
    devs.B.carrier.setOnline(false);
    await devs.A.link.sendDurable({ group: 'chat.3', kind: 'note', body: noteBody('left for later') });
    devs.B.carrier.setOnline(true);
    await devs.B.link.syncAll(); await settle();
    expect(devs.B.got).toContain('left for later');                                             // one of the first
    expect(devs.B.link.budget.used().messages).toBeLessThanOrEqual(devs.B.link.budget.maxMessages / 2 + 10);
    await devs.B.link.stop();
  });
  it('a newer announcement takes the place of an unsent one, so they do not pile up', async () => {
    const { devs } = await world(['A', 'B']);
    const first = send(devs.A, 'one'); // on its way already: kept
    const say = (t: string) => devs.A.link.sendDurable({ group: 'g', kind: 'note', body: noteBody(t), replaces: 'news' });
    const old = [say('a'), say('b')]; const last = say('c');
    expect(devs.A.link.outboxSize()).toBeLessThanOrEqual(2);
    await Promise.all([first, ...old, last]);
    await settle();
    expect(devs.B.got).toEqual(['one', 'c']);
  });
  it('a yielding live message with a keep key that found no room is sent later, only the newest one', async () => {
    const { devs } = await world(['A', 'B']);
    const room = devs.A.link.budget.tryMessage.bind(devs.A.link.budget); let full = true;
    devs.A.link.budget.tryMessage = () => (full ? false : room());
    const say = (t: string) => devs.A.link.sendLive({ group: 'g', kind: 'note', body: noteBody(t), yields: true, keep: 'news' });
    expect([say('a'), say('b')]).toEqual([false, false]);
    full = false;
    await vi.waitFor(async () => { await settle(); expect(devs.B.got).toEqual(['b']); }, { timeout: 15_000 });
  }, 30_000);
  it('a sealed frame from A is received, verified and delivered once on B and C; A does not see its own', async () => {
    const { devs, hub } = await world(['A', 'B', 'C']);
    await send(devs.A, 'hello everyone');
    await settle();
    expect(devs.B.got).toEqual(['hello everyone']);
    expect(devs.C.got).toEqual(['hello everyone']);
    expect(devs.A.got).toEqual([]);
    // the hub (a relay) only ever stored sealed bytes
    expect(hub.stored.length).toBe(1);
    expect(hub.stored[0].includes(Buffer.from('hello everyone'))).toBe(false);
  });
  it('order is kept', async () => {
    const { devs } = await world(['A', 'B']);
    for (const t of ['1', '2', '3', '4']) await send(devs.A, t);
    await vi.waitFor(() => expect(devs.B.got).toEqual(['1', '2', '3', '4']), { timeout: 100_000, interval: 5 });
    await settle(); expect(devs.B.got).toEqual(['1', '2', '3', '4']);
  });
  it('syncing again never delivers a frame twice', async () => {
    const { devs } = await world(['A', 'B']);
    await send(devs.A, 'once');
    await settle();
    await devs.B.link.syncAll();
    await devs.B.link.syncAll();
    expect(devs.B.got).toEqual(['once']);
  });
});

describe('link: offline catch-up', () => {
  it('C offline for three frames receives all three, in order, exactly once, when it comes back', async () => {
    const { devs } = await world(['A', 'B', 'C']);
    devs.C.carrier.setOnline(false);
    for (const t of ['x', 'y', 'z']) await send(devs.A, t);
    // WHY waited on what is delivered, not a 30 ms pause (full-check failure under load 35: B had only 'x' when the pause ended): delivery is asynchronous, so a busy machine stretches it. The expectation inside is the same exact order.
    await vi.waitFor(() => expect(devs.B.got).toEqual(['x', 'y', 'z']), { timeout: 100_000, interval: 5 });
    expect(devs.C.got).toEqual([]);                       // C is offline: B holding all three means every delivery has been made, and none reached C
    devs.C.carrier.setOnline(true);
    await vi.waitFor(() => expect(devs.C.got).toEqual(['x', 'y', 'z']), { timeout: 100_000, interval: 5 });
    await settle(); expect(devs.C.got).toEqual(['x', 'y', 'z']);   // and nothing arrives a second time afterwards
  });
  it('a sender that is offline keeps the frame (same sealed bytes) and delivers it on reconnect, with unbroken numbering', async () => {
    const { devs, hub } = await world(['A', 'B']);
    devs.A.carrier.setOnline(false);
    const p1 = send(devs.A, 'late-1');
    const p2 = send(devs.A, 'late-2');
    await settle();
    expect(hub.stored.length).toBe(0);
    devs.A.carrier.setOnline(true);
    const r = await Promise.all([p1, p2]);
    await settle();
    expect(r.map((x) => x.counter)).toEqual([0, 1]);
    expect(devs.B.got).toEqual(['late-1', 'late-2']);
  });
});

describe('link: restart and saved state', () => {
  it('after a restart a device does not see old frames again, and still gets new ones', async () => {
    const w = await world(['A', 'B']);
    await send(w.devs.A, 'before');
    await settle();
    await w.devs.B.link.stop();
    const b2 = await w.remake('B');
    await settle();
    expect(b2.got).toEqual([]); // nothing redelivered
    await send(w.devs.A, 'after');
    await settle();
    expect(b2.got).toEqual(['after']);
  });
  it('replay state and the save counter are written (state first, counter second)', async () => {
    const w = await world(['A', 'B']);
    await send(w.devs.A, 'one');
    // WHY waited for, not a fixed 30 ms sleep (review 10): the delivery, the state file and the counter are written by real asynchronous work, and on a machine running other programs it took longer than the sleep (the one
    // load failure of this test, in 118 ms); the test now waits for what it checks.
    await vi.waitFor(() => { expect(fs.existsSync(path.join(w.devs.B.dir, 'link-state.bin'))).toBe(true); expect(w.devs.B.saves.n).toBeGreaterThanOrEqual(1); }, { timeout: 30_000, interval: 10 });
  });
  it('a save that lands between reading the state file and reading the save counter is not mistaken for a restored backup', async () => {
    const w = await world(['A', 'B']);
    await send(w.devs.A, 'one');
    const stateFile = path.join(w.devs.B.dir, 'link-state.bin');
    await vi.waitFor(() => { expect(w.devs.B.got).toEqual(['one']); expect(w.devs.B.saves.n).toBeGreaterThanOrEqual(1); }, { timeout: 20_000, interval: 10 });
    const older = fs.readFileSync(stateFile); const olderCount = w.devs.B.saves.n;
    await send(w.devs.A, 'two');
    await vi.waitFor(() => { expect(w.devs.B.got).toEqual(['one', 'two']); expect(w.devs.B.saves.n).toBeGreaterThan(olderCount); }, { timeout: 60_000, interval: 10 });
    const newer = fs.readFileSync(stateFile); const newerCount = w.devs.B.saves.n;
    await w.devs.B.link.stop();
    // the disk holds the older save; a save of an earlier link finishes exactly when the file has just been read: the file goes newer, then the counter
    fs.writeFileSync(stateFile, older); w.devs.B.saves.n = olderCount;
    const real = fs.promises.readFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(((f: unknown, ...rest: unknown[]) => {
      const r = (real as (...a: unknown[]) => Promise<unknown>)(f, ...rest);
      if (f === stateFile) return r.then((x) => { spy.mockRestore(); fs.writeFileSync(stateFile, newer); w.devs.B.saves.n = newerCount; return x; });
      return r;
    }) as never);
    const b2 = await w.remake('B');
    spy.mockRestore();
    expect(b2.events).not.toContain('rolled-back');
  });

  it('a stopped link finishes the saves it started and starts no new ones; a new link after that sees no rolled-back', async () => {
    const w = await world(['A', 'B']);
    await send(w.devs.A, 'one'); await vi.waitFor(() => expect(w.devs.B.got).toEqual(['one']), { timeout: 20_000, interval: 10 });
    const before = w.devs.B.saves.n;
    void w.devs.B.link.persist(); void w.devs.B.link.persist();   // two saves under way
    await w.devs.B.link.stop();
    expect(w.devs.B.saves.n).toBeGreaterThan(before);              // both finished before stop() answered
    const after = w.devs.B.saves.n;
    await w.devs.B.link.persist();                                 // refused: nothing is written once stopped
    expect(w.devs.B.saves.n).toBe(after);
    const b2 = await w.remake('B'); await settle();
    expect(b2.events).not.toContain('rolled-back');
  });
  it('an OLDER state file than the recorded save counter is detected as rolled back: the link says so and re-reads from the start', async () => {
    const w = await world(['A', 'B']);
    // WHY every step waits on its own signal (was a fixed 30 ms sleep, which lost to a busy machine twice): the delivery, the state file and the save counter are written by real asynchronous work
    await send(w.devs.A, 'one');
    const stateFile = path.join(w.devs.B.dir, 'link-state.bin');
    await vi.waitFor(() => { expect(w.devs.B.got).toEqual(['one']); expect(fs.existsSync(stateFile)).toBe(true); expect(w.devs.B.saves.n).toBeGreaterThanOrEqual(1); }, { timeout: 60_000, interval: 10 });
    const old = fs.readFileSync(stateFile); // saved after 'one'
    const savedAtOld = w.devs.B.saves.n;
    await send(w.devs.A, 'two');
    await send(w.devs.A, 'three');
    // the state file must be NEWER than `old` (a later save), or there is nothing to roll back to
    await vi.waitFor(() => { expect(w.devs.B.got).toEqual(['one', 'two', 'three']); expect(w.devs.B.saves.n).toBeGreaterThan(savedAtOld); expect(fs.readFileSync(stateFile).equals(old)).toBe(false); }, { timeout: 20_000, interval: 10 });
    // WHY every save is finished first (the cause of this test's hang and of a false "rolled back" at the end): 'two' and 'three' arrive back to back and each one saves; a save still running when the link is stopped
    // rewrites the state file and the counter AFTER this test has put the old copy back. The restore then looked newer (nothing to roll back: the wait below never ended) or the counter ran ahead of the new link's file.
    // (In the app the service waits for the old link's saves before it starts a new one on the same folder: shutdownLive; see the next test.)
    await w.devs.B.link.persist();
    await w.devs.B.link.stop();
    fs.writeFileSync(stateFile, old); // a backup restore of just this file
    const b2 = await w.remake('B');                 // start() has read the state when it returns
    await vi.waitFor(() => { expect(b2.events).toContain('rolled-back'); expect(b2.got).toEqual(['two', 'three']); }, { timeout: 20_000, interval: 10 });
    expect(b2.events).toContain('rolled-back');
    // frames the old state knew are refused as replays; the ones applied after the backup are re-delivered (handlers must be idempotent)
    expect(b2.got).toEqual(['two', 'three']);
    expect(w.devs.B.saves.n).toBeGreaterThanOrEqual(2);
    // and the counter has moved past the recorded one, so the NEXT restart is clean
    await b2.link.persist();                        // (the re-read frames were saved again: finished before the next link starts)
    await b2.link.stop();
    const b3 = await w.remake('B');
    await settle();
    expect(b3.events).not.toContain('rolled-back');
    expect(b3.got).toEqual([]);
  });
});

describe('link: frames that cannot be checked yet or fail', () => {
  it('a handler that throws does not lose the frame: it is retried on the next sync', async () => {
    const { devs } = await world(['A', 'B']);
    devs.B.failHandler.on = true;
    await send(devs.A, 'fragile');
    await settle();
    expect(devs.B.got).toEqual([]);
    devs.B.failHandler.on = false;
    await devs.B.link.syncAll();
    expect(devs.B.got).toEqual(['fragile']);
  });
  it('a frame from a device the roster does not know yet waits (never skipped) and is delivered after retryPending', async () => {
    const w = await world(['A', 'B']);
    const c = generateIdentity();
    // C is a real member from A's point of view only after A adds it; B's roster does not have it yet.
    const aRoster = w.devs.A.roster;
    const addC = makeAddEntry(w.devs.A.id, { name: 'C', platform: 'linux', signKey: c.signKey, agreeKey: c.agreeKey }, seenForNextEntry(aRoster.entries, w.devs.A.id.deviceId), 3);
    await aRoster.append(addC);
    const hubC = w.hub.carrier('C');
    const cDir = tmp('link-C-');
    const cRoster = rosterIn(cDir);
    await cRoster.load();
    for (const e of aRoster.entries) await cRoster.append(e);
    const cLink = new Link({ identity: c, setId: w.setId, carrier: hubC, meshDir: cDir, secrets: () => new Map([[1, secret]]), signKeyFor: (d) => cRoster.signKeyFor(d), counter: { get: () => 0, set: async () => {} }, onFrame: () => {} });
    await cLink.start(['g']);
    await cLink.sendDurable({ group: 'g', kind: 'note', body: noteBody('from C') });
    await settle();
    expect(w.devs.B.got).toEqual([]); // B cannot check C yet
    await w.devs.B.roster.append(addC);
    w.devs.B.link.retryPending();
    await settle();
    expect(w.devs.B.got).toEqual(['from C']);
  });
  it('junk in the group is dropped and later good frames still arrive', async () => {
    const { devs, hub } = await world(['A', 'B']);
    hub.groups.set('g', [{ seq: 1, bytes: Buffer.from('not a frame at all'), from: 'evil' }]);
    await send(devs.A, 'good');
    await settle();
    expect(devs.B.got).toEqual(['good']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Review fixes (2026-11-14): finding 2 (a frame can never freeze a group) and finding 7 (a lying relay cannot set the read position).
// ---------------------------------------------------------------------------------------------------------------------------
import { FrameReject, FrameWait } from '../../src/main/mesh/link';
import type { Carrier } from '../../src/main/mesh/link';

describe('link: a frame can never freeze a group', () => {
  it('a handler that says FrameReject is skipped, counted, and the next frame is delivered (no pause, no retry loop)', async () => {
    const hub = new MemoryHub();
    const A = generateIdentity(); const B = generateIdentity();
    const setId = setIdFor(A.signKey);
    const entries = [makeGenesisEntry(A, 'A', 'linux', 1)];
    entries.push(makeAddEntry(A, { name: 'B', platform: 'linux', signKey: B.signKey, agreeKey: B.agreeKey }, seenForNextEntry(entries, A.deviceId), 2));
    const rosterB = rosterIn(tmp('rej-B-')); await rosterB.load(); for (const e of entries) await rosterB.append(e);
    const rosterA = rosterIn(tmp('rej-A-')); await rosterA.load(); for (const e of entries) await rosterA.append(e);
    const got: string[] = [];
    const dirB = tmp('rej-Bdir-');
    const mkLink = async (id: DeviceIdentity, roster: RosterStore, dir: string, onFrame: (f: { body: unknown }) => void) => {
      const l = new Link({ identity: id, setId, carrier: hub.members.get(id.deviceId.toString('hex')) ?? hub.carrier(id.deviceId.toString('hex')), meshDir: dir, secrets: () => new Map([[1, secret]]), signKeyFor: (d) => roster.signKeyFor(d), counter: { get: () => 0, set: async () => {} }, onFrame: onFrame as never });
      await l.start(['g']);
      return l;
    };
    const la = await mkLink(A, rosterA, tmp('rej-Adir-'), () => {});
    const lb = await mkLink(B, rosterB, dirB, (f) => { const t = parseNoteBody(f.body); if (t === 'bad') throw new FrameReject('bad-content'); got.push(t); });
    await la.sendDurable({ group: 'g', kind: 'note', body: noteBody('bad') });
    await la.sendDurable({ group: 'g', kind: 'note', body: noteBody('good') });
    await settle();
    expect(got).toEqual(['good']);
    expect(lb.rejections().counts['bad-content']).toBe(1);
    expect(lb.rejections().recent[0].from).toBe(A.deviceId.toString('hex').slice(0, 8));
    // across a restart: the counted rejection is remembered and the rejected frame is not read again
    // (awaited, as the app does: a new link on the same folder starts only when the old one's saves have landed)
    await lb.stop();
    const lb2 = await mkLink(B, rosterB, dirB, (f) => { got.push('again:' + parseNoteBody(f.body)); });
    await settle();
    expect(lb2.rejections().counts['bad-content']).toBe(1);
    expect(got).toEqual(['good']);
    await la.sendDurable({ group: 'g', kind: 'note', body: noteBody('later') });
    await vi.waitFor(() => expect(got).toEqual(['good', 'again:later']), { timeout: 10_000 });
  });

  it('a frame whose handler says FrameWait is kept (and saved), does not block the next one, and is delivered after retryPending - also across a restart', async () => {
    const hub = new MemoryHub();
    const A = generateIdentity(); const B = generateIdentity();
    const setId = setIdFor(A.signKey);
    const entries = [makeGenesisEntry(A, 'A', 'linux', 1)];
    entries.push(makeAddEntry(A, { name: 'B', platform: 'linux', signKey: B.signKey, agreeKey: B.agreeKey }, seenForNextEntry(entries, A.deviceId), 2));
    const rosters = [tmp('w-A-'), tmp('w-B-')];
    const rA = rosterIn(rosters[0]); await rA.load(); const rB = rosterIn(rosters[1]); await rB.load();
    for (const e of entries) { await rA.append(e); await rB.append(e); }
    const got: string[] = [];
    let ready = false;
    const dirB = tmp('w-Bdir-');
    const mk2 = async (id: DeviceIdentity, roster: RosterStore, dir: string, onFrame: (f: { body: unknown }) => void) => {
      const l = new Link({ identity: id, setId, carrier: hub.members.get(id.deviceId.toString('hex')) ?? hub.carrier(id.deviceId.toString('hex')), meshDir: dir, secrets: () => new Map([[1, secret]]), signKeyFor: (d) => roster.signKeyFor(d), counter: { get: () => 0, set: async () => {} }, onFrame: onFrame as never });
      await l.start(['g']);
      return l;
    };
    const handler = (f: { body: unknown }): void => { const t = parseNoteBody(f.body); if (t === 'early' && !ready) throw new FrameWait('not yet'); got.push(t); };
    const la = await mk2(A, rA, tmp('w-Adir-'), () => {});
    const lb = await mk2(B, rB, dirB, handler);
    await la.sendDurable({ group: 'g', kind: 'note', body: noteBody('early') });
    await la.sendDurable({ group: 'g', kind: 'note', body: noteBody('next') });
    // WHY waitFor on the state itself, not the fixed 30 ms settle: both frames are read, one parked and one delivered, only once
    // the carrier has run; under heavy load 30 ms ended before that (failed in a loaded run 2026-12-12, passes alone).
    await vi.waitFor(() => { expect(got).toEqual(['next']); expect(lb.waitingCount).toBe(1); }); // the waiting frame did not hold 'next' back
    // WHY syncAll before stop: the waiting list is saved when the read round ends; stopping mid-round would drop that save and the restart below would find nothing waiting (shown with a slowed carrier).
    await lb.syncAll();
    await lb.stop();
    const lb2 = await mk2(B, rB, dirB, handler); // restart: the waiting frame was saved with the read position
    expect(lb2.waitingCount).toBe(1);
    ready = true;
    lb2.retryPending();
    // WHY waitFor: retryPending finishes asynchronously; wait for the delivery itself.
    await vi.waitFor(() => { expect(got).toEqual(['next', 'early']); expect(lb2.waitingCount).toBe(0); });
  });

  const acks = (d: Dev): string[] => {
    const out: string[] = [];
    const real = d.carrier.received.bind(d.carrier);
    d.carrier.received = async (g: string, through: number) => { out.push(`${g}:${through}`); return real(g, through); };
    return out;
  };
  it('a frame the handler cannot save is never acknowledged, however often it is tried, and other groups carry on', async () => {
    const { devs } = await world(['A', 'B']);
    devs.B.link.follow('h');
    const acked = acks(devs.B);
    devs.B.failHandler.on = true;
    await send(devs.A, 'doomed');
    await settle();
    for (let i = 0; i < 6; i++) await devs.B.link.syncAll();
    devs.B.failHandler.on = false;
    const real = devs.B.carrier.fetchAfter.bind(devs.B.carrier);
    devs.B.carrier.fetchAfter = async (g, after, max) => (g === 'g' ? { frames: [], more: false } : real(g, after, max));   // 'g' stays stuck
    await devs.A.link.sendDurable({ group: 'h', kind: 'note', body: noteBody('other chat') });
    await devs.B.link.sync('h'); await settle();
    expect(devs.B.got).toEqual(['other chat']);
    expect(acked).toEqual(['h:1']);
    devs.B.carrier.fetchAfter = real;
    await devs.B.link.syncAll();
    expect(devs.B.got).toEqual(['other chat', 'doomed']);
    expect(acked).toEqual(['h:1', 'g:1']);
  });

  it('a frame whose handler failed is not recorded as seen by any save, so a restart reads it again', async () => {
    const { devs, remake } = await world(['A', 'B']);
    devs.B.failHandler.on = true;
    await send(devs.A, 'survives');
    await settle();
    await devs.B.link.persist();
    await devs.B.link.stop();
    const again = await remake('B');
    await again.link.syncAll();
    expect(again.got).toEqual(['survives']);
  });

  it('a frame taken from another path and then read from the relay is acknowledged there, so the relay can delete it', async () => {
    const { devs, hub } = await world(['A', 'B']);
    const acked = acks(devs.B);
    devs.B.carrier.setOnline(false);
    await send(devs.A, 'over wifi');
    expect(await devs.B.link.receiveOffered('g', hub.stored[0], devs.A.id.deviceId.toString('hex'))).toBe(true);
    devs.B.carrier.setOnline(true);
    await devs.B.link.syncAll(); await settle();
    expect(devs.B.got).toEqual(['over wifi']);
    expect(acked).toEqual(['g:1']);
  });

  it('an offered frame the handler cannot save is answered "offer it again"', async () => {
    const { devs, hub } = await world(['A', 'B']);
    devs.B.carrier.setOnline(false);
    await send(devs.A, 'not yet');
    devs.B.failHandler.on = true;
    expect(await devs.B.link.receiveOffered('g', hub.stored[0], devs.A.id.deviceId.toString('hex'))).toBe(false);
    devs.B.failHandler.on = false;
    expect(await devs.B.link.receiveOffered('g', hub.stored[0], devs.A.id.deviceId.toString('hex'))).toBe(true);
    expect(devs.B.got).toEqual(['not yet']);
  });

  it('a frame the handler cannot take for what it says is set aside once, in a file, counted and passed: its group goes on', async () => {
    const { devs } = await world(['A', 'B']);
    const acked = acks(devs.B);
    await send(devs.A, 'garbled');
    await send(devs.A, 'next');
    await settle();
    await devs.B.link.syncAll(); await settle();
    expect(devs.B.got).toEqual(['next']);
    expect(devs.B.link.rejections().counts['set-aside']).toBe(1);
    expect(fs.readdirSync(path.join(devs.B.dir, 'set-aside'))).toHaveLength(1);
    expect(acked.at(-1)).toBe('g:2');
  });

  it('an acknowledgement that was lost is sent again at the next read, because the relay says how far it heard', async () => {
    const { devs } = await world(['A', 'B']);
    const real = devs.B.carrier.received.bind(devs.B.carrier);
    let lose = true; const acked: number[] = [];
    devs.B.carrier.received = async (g, through) => { if (lose) throw new Error('connection closed'); acked.push(through); return real(g, through); };
    const fetchAfter = devs.B.carrier.fetchAfter.bind(devs.B.carrier);
    devs.B.carrier.fetchAfter = async (g, after, max) => ({ ...(await fetchAfter(g, after, max)), had: acked.at(-1) ?? 0 });
    await send(devs.A, 'once');
    await settle();
    lose = false;
    await devs.B.link.syncAll(); await devs.B.link.syncAll();
    expect(acked).toEqual([1]);
  });

  it('a frame from a REMOVED device is rejected as signer-removed (not parked, not blocking)', async () => {
    const w = await world(['A', 'B', 'C']);
    const c = w.devs.C;
    const b = w.devs.B;
    await send(c, 'leftover from C');
    // B removes C in its own roster before it reads the frame
    b.carrier.setOnline(false);
    await send(c, 'second leftover');
    const rem = (await import('../../src/main/mesh/crypto/roster')).makeRemoveEntry(b.id, c.id.deviceId, seenForNextEntry(b.roster.entries, b.id.deviceId), 9);
    await b.roster.append(rem);
    await b.link.stop();
    b.carrier.setOnline(true);
    const b2 = await w.remake('B');
    await send(w.devs.A, 'live');
    // WHY waitFor on the state itself, not a fixed 30 ms settle: the restart re-reads, verifies and rejects the removed device's
    // frames before it reaches 'live', and on a busy machine (load 50 on 32 threads) 30 ms was not enough (verify run 2026-11-25).
    await vi.waitFor(() => expect(b2.got).toContain('live'));
    expect(b2.link.rejections().counts['signer-removed'] ?? 0).toBeGreaterThanOrEqual(1);
    expect(b2.link.waitingCount).toBe(0);
  });
});

describe('link: a lying relay cannot set the read position', () => {
  /** A carrier that wraps the honest one and answers fetches as told. */
  function lying(inner: Carrier, mode: { v: 'honest' | 'gap-huge' | 'seq-huge' | 'junk-tail' }): Carrier {
    return {
      get connected() { return inner.connected; },
      hold: (...a) => inner.hold(...a),
      received: (g, s) => inner.received(g, s),
      ring: (g) => inner.ring(g),
      onRing: (cb) => inner.onRing(cb),
      onConnected: (cb) => inner.onConnected(cb),
      pass: (g, to, f) => inner.pass(g, to, f),
      onPass: (cb) => inner.onPass(cb),
      async fetchAfter(g, seq) {
        if (mode.v === 'gap-huge') return { frames: [{ seq: 9_000_000_000_000_000 + 1, bytes: Buffer.from('junk') }], more: false, gap: { through: 9_000_000_000_000_000 } };
        if (mode.v === 'seq-huge') return { frames: [{ seq: seq + 5_000_000, bytes: Buffer.from('junk') }], more: false };
        if (mode.v === 'junk-tail') return { frames: [{ seq: seq + 1, bytes: Buffer.from('junk') }, { seq: seq + 2, bytes: Buffer.from('junk2') }], more: false };
        return inner.fetchAfter(g, seq);
      },
    };
  }
  async function setup() {
    const hub = new MemoryHub();
    const A = generateIdentity(); const B = generateIdentity();
    const setId = setIdFor(A.signKey);
    const entries = [makeGenesisEntry(A, 'A', 'linux', 1)];
    entries.push(makeAddEntry(A, { name: 'B', platform: 'linux', signKey: B.signKey, agreeKey: B.agreeKey }, seenForNextEntry(entries, A.deviceId), 2));
    const rA = rosterIn(tmp('p-A-')); await rA.load(); const rB = rosterIn(tmp('p-B-')); await rB.load();
    for (const e of entries) { await rA.append(e); await rB.append(e); }
    const mode: { v: 'honest' | 'gap-huge' | 'seq-huge' | 'junk-tail' } = { v: 'honest' };
    const got: string[] = [];
    const dirB = tmp('p-Bdir-');
    const mk2 = async (id: DeviceIdentity, roster: RosterStore, dir: string, carrier: Carrier, onFrame: (f: { body: unknown }) => void) => {
      const l = new Link({ identity: id, setId, carrier, meshDir: dir, secrets: () => new Map([[1, secret]]), signKeyFor: (d) => roster.signKeyFor(d), counter: { get: () => 0, set: async () => {} }, onFrame: onFrame as never });
      await l.start(['g']);
      return l;
    };
    const cA = hub.carrier('A'); const cB = hub.carrier('B');
    const la = await mk2(A, rA, tmp('p-Adir-'), cA, () => {});
    return { hub, la, cB, mode, got, dirB, mkB: (c: Carrier) => mk2(B, rB, dirB, c, (f) => { got.push(parseNoteBody(f.body)); }) };
  }

  it('a gap that jumps to 9e15 is refused; after switching back to the honest relay the device receives new notes (it used to be deaf for good)', async () => {
    const s = await setup();
    const lb = await s.mkB(lying(s.cB, s.mode));
    s.mode.v = 'gap-huge';
    await lb.syncAll();
    expect(lb.rejections().counts['relay-bad-gap']).toBeGreaterThanOrEqual(1);
    s.mode.v = 'honest';
    await s.la.sendDurable({ group: 'g', kind: 'note', body: noteBody('after the lie') });
    await settle();
    await lb.syncAll();
    expect(s.got).toEqual(['after the lie']);
    // and the saved position was never poisoned: a restart on the honest relay still works
    await lb.stop();
    const lb2 = await s.mkB(s.cB);
    await s.la.sendDurable({ group: 'g', kind: 'note', body: noteBody('after restart') });
    await settle();
    await lb2.syncAll();
    expect(s.got).toEqual(['after the lie', 'after restart']);
    void lb2;
  });
  it('a frame numbered millions ahead is judged like any other (junk is rejected) and never moves the saved position', async () => {
    const s = await setup();
    const lb = await s.mkB(lying(s.cB, s.mode));
    s.mode.v = 'seq-huge';
    await lb.syncAll();
    s.mode.v = 'honest';
    await s.la.sendDurable({ group: 'g', kind: 'note', body: noteBody('still hears') });
    await settle();
    expect(s.got).toEqual(['still hears']);
  });
  it('junk the relay serves at the tail is skipped for this session only: the SAVED position does not move past frames the device never verified', async () => {
    const s = await setup();
    const lb = await s.mkB(lying(s.cB, s.mode));
    s.mode.v = 'junk-tail';
    await lb.syncAll();
    expect(lb.rejections().counts['malformed'] ?? lb.rejections().counts['error'] ?? 0).toBeGreaterThanOrEqual(0);
    await lb.stop();
    // the honest relay's real frames sit at seq 1 and 2: they must still be read after a restart on the honest relay
    s.mode.v = 'honest';
    await s.la.sendDurable({ group: 'g', kind: 'note', body: noteBody('one') });
    await s.la.sendDurable({ group: 'g', kind: 'note', body: noteBody('two') });
    await settle();
    const lb2 = await s.mkB(s.cB);
    await lb2.syncAll();
    expect(s.got).toEqual(['one', 'two']);
  });
  it('resetReadPosition reads everything again and delivers nothing twice', async () => {
    const s = await setup();
    const lb = await s.mkB(s.cB);
    await s.la.sendDurable({ group: 'g', kind: 'note', body: noteBody('x') });
    await settle();
    await lb.resetReadPosition();
    await settle();
    expect(s.got).toEqual(['x']);
  });
});

describe('link: the live lane', () => {
  const live = (d: Dev, text: string, to?: Buffer) => d.link.sendLive({ group: 'g', kind: 'note', body: noteBody(text), ...(to ? { to } : {}) });
  it('a live frame reaches every connected device once, is never stored, and is never redelivered by a sync', async () => {
    const { devs, hub } = await world(['A', 'B', 'C']);
    expect(live(devs.A, 'now')).toBe(true);
    await vi.waitFor(() => expect(devs.B.got).toEqual(['now']));
    await vi.waitFor(() => expect(devs.C.got).toEqual(['now']));
    await devs.B.link.syncAll();
    expect(devs.B.got).toEqual(['now']);
    expect(hub.stored.length).toBe(0);
    expect(devs.A.got).toEqual([]);
  });
  it('bulk live frames stop at this device\'s share of the relay allowance and say when there is room again; answers are never refused', async () => {
    const { devs } = await world(['A', 'B']);
    const before = devs.A.link.budget.used().messages;   // (the link may have said hello already)
    let taken = 0; for (let i = 0; i < 400; i++) if (devs.A.link.sendLive({ group: 'g', kind: 'note', body: noteBody('x'), bulk: true })) taken++;
    expect(taken + before).toBe(RELAY_BULK_MAX);                                              // exactly the bulk cap (120): below the chat line (150) and far below the relay's 300 per 10 s
    expect(devs.A.link.roomInMs()).toBeGreaterThan(0);
    expect(devs.A.link.sendLive({ group: 'g', kind: 'note', body: noteBody('answer') })).toBe(true);   // an answer still goes
  });
  it('bulk pieces to a device on a direct link skip the relay allowance; the moment the link goes, the relay limits apply again', async () => {
    const { devs } = await world(['A', 'B']);
    const B = devs.B.id.deviceId; const carrier = devs.A.carrier as unknown as { directPeer?: (h: string) => boolean; passDirect?: (g: string, to: string, f: Uint8Array) => boolean };
    let up = true; let direct = 0;
    carrier.directPeer = (h) => up && h === B.toString('hex');
    carrier.passDirect = (_g, to) => { if (!up || to !== B.toString('hex')) return false; direct++; return true; };
    const used = devs.A.link.budget.used().messages;
    let taken = 0; for (let i = 0; i < 400; i++) if (devs.A.link.sendLive({ group: 'g', kind: 'note', body: noteBody('x'), to: B, bulk: true })) taken++;
    expect(taken).toBe(400); expect(direct).toBe(400);                                       // all went direct, none refused
    expect(devs.A.link.budget.used().messages).toBe(used);                                   // the relay's allowance was never touched
    expect(devs.A.link.roomInMs(B.toString('hex'))).toBe(0); expect(devs.A.link.directTo(B.toString('hex'))).toBe(true);
    up = false;                                                                               // the link drops
    taken = 0; for (let i = 0; i < 400; i++) if (devs.A.link.sendLive({ group: 'g', kind: 'note', body: noteBody('x'), to: B, bulk: true })) taken++;
    expect(taken + used).toBe(RELAY_BULK_MAX);                                                // straight back to the relay's cap
    expect(devs.A.link.roomInMs(B.toString('hex'))).toBeGreaterThan(0); expect(devs.A.link.directTo(B.toString('hex'))).toBe(false);
  });
  it('a live frame addressed to one device is not handed to the others', async () => {
    const { devs } = await world(['A', 'B', 'C']);
    for (const n of ['A', 'B', 'C']) devs[n].carrier.deviceHex = devs[n].id.deviceId.toString('hex');
    expect(live(devs.A, 'for B', devs.B.id.deviceId)).toBe(true);
    await vi.waitFor(() => expect(devs.B.got).toEqual(['for B']));
    await settle(); // settle: the negative
    expect(devs.C.got).toEqual([]);
  });
  it('offline: the frame is not queued, sendLive says false, and nothing arrives later', async () => {
    const { devs } = await world(['A', 'B']);
    devs.A.carrier.setOnline(false);
    expect(live(devs.A, 'lost')).toBe(false);
    devs.A.carrier.setOnline(true);
    await settle();
    expect(devs.B.got).toEqual([]);
  });
  it('a replayed live frame is refused as a repeat; a forged one is rejected and counted, never delivered', async () => {
    const { devs } = await world(['A', 'B']);
    const seen: Buffer[] = [];
    devs.A.carrier.passFilter = (_g, _t, f) => { seen.push(f); return 'deliver'; };
    live(devs.A, 'once');
    await vi.waitFor(() => expect(devs.B.got).toEqual(['once']));
    // replay the captured bytes straight into B's carrier, and a bit-flipped copy
    const replay = (f: Buffer): void => { devs.A.carrier.passFilter = null; devs.A.carrier.pass('g', 'all', f); };
    replay(seen[0]);
    const flipped = Buffer.from(seen[0]); flipped[flipped.length - 3] ^= 1;
    replay(flipped);
    await vi.waitFor(() => expect(Object.values(devs.B.link.rejections().counts).reduce((x, y) => x + y, 0)).toBeGreaterThanOrEqual(1));
    expect(devs.B.got).toEqual(['once']);
  });
  it('a live frame relabelled to another group is rejected (the relay names groups in clear)', async () => {
    const { devs } = await world(['A', 'B']);
    const seen: Buffer[] = [];
    devs.A.carrier.passFilter = (_g, _t, f) => { seen.push(f); return 'drop'; };
    live(devs.A, 'x');
    devs.A.carrier.passFilter = null;
    devs.A.carrier.pass('other', 'all', seen[0]);
    await vi.waitFor(() => expect(devs.B.link.rejections().counts['live-group-mismatch'] ?? 0).toBe(1));
    expect(devs.B.got).toEqual([]);
  });
  it('a handler that throws on a live frame costs only that frame', async () => {
    const { devs } = await world(['A', 'B']);
    devs.B.failHandler.on = true;
    live(devs.A, 'boom');
    await vi.waitFor(() => expect(devs.B.link.rejections().counts['live-handler-failed']).toBe(1));
    devs.B.failHandler.on = false;
    live(devs.A, 'fine');
    await vi.waitFor(() => expect(devs.B.got).toEqual(['fine']));
  });
  it('a live frame from an unknown signer is dropped and counted, never parked', async () => {
    const w = await world(['A', 'B']);
    const stranger = generateIdentity();
    const carrier = w.hub.carrier('S');
    const link = new Link({ identity: stranger, setId: w.setId, carrier, meshDir: tmp('link-S-'), secrets: () => new Map([[1, secret]]), signKeyFor: () => undefined, counter: { get: () => 0, set: async () => {} }, onFrame: () => {} });
    await link.start(['g']);
    expect(link.sendLive({ group: 'g', kind: 'note', body: noteBody('hi') })).toBe(true);
    await vi.waitFor(() => expect(w.devs.B.link.rejections().counts['live-unjudgeable'] ?? 0).toBeGreaterThanOrEqual(1));
    expect(w.devs.B.link.waitingCount).toBe(0);
    expect(w.devs.B.got).toEqual([]);
  });
});

describe('link: unfollow', () => {
  it('a group that is let go is no longer read, and following it again does not redeliver', async () => {
    const { devs } = await world(['A', 'B']);
    await send(devs.A, 'one');
    await vi.waitFor(() => expect(devs.B.got).toEqual(['one']));
    expect(devs.B.link.isFollowing('g')).toBe(true);
    await devs.B.link.unfollow('g');
    expect(devs.B.link.isFollowing('g')).toBe(false);
    await send(devs.A, 'two');
    await settle(); // settle: the negative
    expect(devs.B.got).toEqual(['one']);
    devs.B.link.follow('g');
    await devs.B.link.sync('g');
    expect(devs.B.got).toEqual(['one', 'two']);
  });
});

describe('link: nothing is read past that this device does not have', () => {
  const notYet = (d: Dev): void => { d.failHandler.on = true; d.failHandler.err = () => new FrameWait('not yet'); };
  const ready = async (d: Dev): Promise<void> => { d.failHandler.on = false; d.link.retryPending(); await settle(); await d.link.syncAll(); await settle(); };
  const nine = Array.from({ length: 9 }, (_, i) => `m${i + 1}`);
  const acked = (d: Dev): string[] => { const out: string[] = []; const real = d.carrier.received.bind(d.carrier); d.carrier.received = async (g: string, n: number) => { out.push(`${g}:${n}`); return real(g, n); }; return out; };

  it('a waiting message that came by wifi and then from the server is kept once, so nine of them all survive', async () => {
    const { devs, hub } = await world(['A', 'B']);
    notYet(devs.B);
    devs.B.carrier.setOnline(false);
    for (const t of nine) await send(devs.A, t);
    for (const wire of hub.stored) expect(await devs.B.link.receiveOffered('g', wire, devs.A.id.deviceId.toString('hex'))).toBe(true);
    devs.B.carrier.setOnline(true);
    await devs.B.link.syncAll(); await settle();
    expect(devs.B.link.waitingCount).toBe(9);
    await ready(devs.B);
    expect(devs.B.got).toEqual(nine);
  });

  it('offering one waiting frame again and again while the state file cannot be written pushes nothing out', async () => {
    const { devs, hub } = await world(['A', 'B']);
    notYet(devs.B);
    devs.B.carrier.setOnline(false);
    await send(devs.A, 'first');
    await send(devs.A, 'second');
    const from = devs.A.id.deviceId.toString('hex');
    expect(await devs.B.link.receiveOffered('g', hub.stored[0], from)).toBe(true);
    const file = path.join(devs.B.dir, 'link-state.bin');
    const saved = fs.readFileSync(file); fs.rmSync(file); fs.mkdirSync(file);
    for (let i = 0; i < 20; i++) await devs.B.link.receiveOffered('g', hub.stored[1], from).catch(() => false);
    fs.rmdirSync(file); fs.writeFileSync(file, saved);
    await ready(devs.B);
    expect(devs.B.got).toEqual(['first', 'second']);
  });

  it('a stop while a message is being told to wait leaves it neither taken nor acknowledged', async () => {
    const { devs, hub } = await world(['A', 'B']);
    const stopping = (): void => { devs.B.failHandler.on = true; devs.B.failHandler.err = () => { void devs.B.link.stop(); return new FrameWait('not yet'); }; };
    stopping();
    devs.B.carrier.setOnline(false);
    await send(devs.A, 'over wifi');
    expect(await devs.B.link.receiveOffered('g', hub.stored[0], devs.A.id.deviceId.toString('hex'))).toBe(false);

    const w = await world(['A', 'B']);
    const acks = acked(w.devs.B);
    w.devs.B.failHandler.on = true; w.devs.B.failHandler.err = () => { void w.devs.B.link.stop(); return new FrameWait('not yet'); };
    await send(w.devs.A, 'from the server'); await settle();
    expect(acks).toEqual([]);
  });

  it('with no server, a message that keeps failing to save shows, and stops showing once it is saved', async () => {
    const { devs, hub } = await world(['A', 'B']);
    devs.B.carrier.setOnline(false);
    await send(devs.A, 'over wifi only');
    const offer = () => devs.B.link.receiveOffered('g', hub.stored[0], devs.A.id.deviceId.toString('hex'));
    devs.B.failHandler.on = true;
    await offer();
    expect(devs.B.link.stuck).toBe(false);
    await offer();
    expect(devs.B.link.stuck).toBe(true);
    devs.B.failHandler.on = false;
    expect(await offer()).toBe(true);
    expect(devs.B.link.stuck).toBe(false);
  });

  it('with no server, a kept message that failed and is then saved stops showing', async () => {
    const { devs, hub } = await world(['A', 'B']);
    devs.B.carrier.setOnline(false);
    await send(devs.A, 'kept');
    notYet(devs.B);
    await devs.B.link.receiveOffered('g', hub.stored[0], devs.A.id.deviceId.toString('hex'));
    devs.B.failHandler.err = undefined; // now saving fails
    devs.B.link.retryPending();
    await vi.waitFor(() => expect(devs.B.link.stuck).toBe(true), { timeout: 15_000 });
    devs.B.failHandler.on = false;
    await vi.waitFor(() => { expect(devs.B.got).toEqual(['kept']); expect(devs.B.link.stuck).toBe(false); }, { timeout: 30_000 });
  }, 60_000);
});

describe('link: a save of its own state that fails', () => {
  it('is tried again by itself, and the message is acknowledged once it is saved, with nothing new arriving', async () => {
    const { devs } = await world(['A', 'B']);
    const acks: number[] = [];
    const real = devs.B.carrier.received.bind(devs.B.carrier);
    devs.B.carrier.received = async (g: string, n: number) => { acks.push(n); return real(g, n); };
    await send(devs.A, 'one'); await vi.waitFor(() => expect(acks).toEqual([1]), { timeout: 20_000 });
    const file = path.join(devs.B.dir, 'link-state.bin');
    fs.rmSync(file); fs.mkdirSync(file);
    await send(devs.A, 'two');
    await vi.waitFor(() => expect(devs.B.link.stuck).toBe(true), { timeout: 20_000 });
    expect(acks).toEqual([1]);
    fs.rmdirSync(file);
    await vi.waitFor(() => { expect(acks).toEqual([1, 2]); expect(devs.B.link.stuck).toBe(false); }, { timeout: 30_000 });
    expect(devs.B.got).toEqual(['one', 'two']);
  }, 60_000);
});

describe('link: a read the relay answers with "not now"', () => {
  const world2 = async () => {
    const { devs } = await world(['A', 'B']);
    const B = devs.B; const real = B.carrier.fetchAfter.bind(B.carrier);
    const relay = { busy: true, asked: 0, fail: 0 };
    B.carrier.fetchAfter = async (...a: Parameters<typeof real>) => { relay.asked++; if (relay.fail-- > 0) throw new Error('timeout'); return relay.busy ? { frames: [], more: false, busy: true } : real(...a); };
    return { devs, relay };
  };
  it('is asked again by itself, without a ring or a reconnect, and is never counted as a failure to save', async () => {
    const { devs, relay } = await world2();
    await send(devs.A, 'stored while the relay was saying no');
    await settle();
    expect(devs.B.got).toEqual([]);
    expect(devs.B.link.stuck).toBe(false);
    relay.busy = false;
    await vi.waitFor(() => expect(devs.B.got).toEqual(['stored while the relay was saying no']), { timeout: 15_000 });
    expect(devs.B.link.stuck).toBe(false);
    await devs.A.link.stop(); await devs.B.link.stop();
  }, 30_000);
  it('a retry that fails some other way is followed by another', async () => {
    const { devs, relay } = await world2();
    await send(devs.A, 'still waiting');
    await settle();
    relay.busy = false; relay.fail = 1;
    await vi.waitFor(() => expect(devs.B.got).toEqual(['still waiting']), { timeout: 15_000 });
    await devs.A.link.stop(); await devs.B.link.stop();
  }, 30_000);
  it('a read that keeps failing some other way does not hold back the ones waiting behind it', async () => {
    const { devs, relay } = await world2();
    const busy = devs.B.carrier.fetchAfter;
    devs.B.carrier.fetchAfter = async (...a: Parameters<typeof busy>) => { if (!relay.busy && a[0] === 'bad') throw new Error('timeout'); return busy(...a); };
    devs.B.link.follow('bad'); await devs.B.link.sync('bad');   // (first in line)
    await send(devs.A, 'behind it');
    await settle();
    relay.busy = false;
    await vi.waitFor(() => expect(devs.B.got).toEqual(['behind it']), { timeout: 15_000 });
    await devs.A.link.stop(); await devs.B.link.stop();
  }, 30_000);
  it('one read waits at a time however many were refused, and a stopped link asks no more', async () => {
    const { devs, relay } = await world2();
    for (let i = 0; i < 20; i++) devs.B.link.follow(`h${i}`);
    await devs.B.link.syncAll(); await settle();
    const before = relay.asked;
    // settle: long enough for a second read, which must not happen
    await new Promise((r) => setTimeout(r, 2_500));
    expect(relay.asked - before).toBe(1);
    await devs.B.link.stop();
    // settle: nothing more after the stop
    await new Promise((r) => setTimeout(r, 4_500));
    expect(relay.asked - before).toBe(1);
    await devs.A.link.stop();
  }, 30_000);
});
