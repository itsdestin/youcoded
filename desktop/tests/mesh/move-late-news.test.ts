// A move asked of a device whose news is behind: the chat moved away from it, and the entry saying so has not arrived yet. It used to answer "already mine" from its own stale log, start nothing, and the device that
// ran the chat ended its session: success reported, the chat running nowhere. Every case here asks one thing: the chat runs on EXACTLY one device, and a move that says it worked is true.
// Real services on a virtual clock. The stand-in for the app keeps one session list PER device (which device a call belongs to is carried through async work), so two writers cannot hide.
// Run: nice -n 15 npx vitest run tests/mesh/move-late-news.test.ts   (from desktop/)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { MemoryCarrier } from '../../src/main/mesh/carrier-memory';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { serviceWorld, Virtual } from './service-world';

const SESSION = '5c2f8a41-7b19-4d0e-9a63-1e4d7c9b2f10';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;

const who = new AsyncLocalStorage<string>();
let W: ReturnType<typeof serviceWorld>;
beforeEach(() => {
  // WHY every way INTO a service is tagged with the device it belongs to: a frame sent by one device is delivered from that device's own call chain, and would otherwise be taken for its work
  for (const k of ['onPass', 'onRing', 'onConnected', 'onPresence'] as const) {
    const real = MemoryCarrier.prototype[k] as (this: MemoryCarrier, cb: (...a: unknown[]) => void) => void;
    vi.spyOn(MemoryCarrier.prototype, k).mockImplementation(function (this: MemoryCarrier, cb: (...a: unknown[]) => void) { const dev = this.dev; real.call(this, (...a: unknown[]) => who.run(dev, () => cb(...a))); } as never);
  }
  const timer = Virtual.prototype.setTimeout;
  vi.spyOn(Virtual.prototype, 'setTimeout').mockImplementation(function (this: Virtual, fn: () => void, ms: number) { return timer.call(this, AsyncResource.bind(fn), ms); });
});
afterEach(async () => { bindMoveHost(null); await W?.stopAll(); vi.restoreAllMocks(); });

/** serviceWorld's `pair`, with each side's steps tagged as that side's own work. */
async function pair(host: Dev, joiner: Dev): Promise<void> {
  const H = <T>(fn: () => T): T => who.run(host.name, fn); const J = <T>(fn: () => T): T => who.run(joiner.name, fn);
  const { room, code } = H(() => host.svc.openPairing());
  let toHost: Buffer[] = [J(() => joiner.svc.joinStart({ room: Buffer.from(room, 'hex'), code }))];
  let decided = false;
  for (let i = 0; i < 20 && toHost.length; i++) {
    const toJoiner: Buffer[] = [];
    for (const m of toHost) toJoiner.push(...await H(() => host.svc.hostPairingMessage('c', m)));
    toHost = [];
    for (const m of toJoiner) toHost.push(...(await J(() => joiner.svc.joinMessage(m))).out);
    const p = host.svc.pairingPrompt();
    if (p && !decided) { decided = true; for (const m of await H(() => host.svc.hostPairingDecide(p.conn, true))) toHost.push(...(await J(() => joiner.svc.joinMessage(m))).out); }
    toHost.push(...(await J(async () => joiner.svc.joinDecide(true))));
  }
  if (!joiner.svc.inSet()) throw new Error('pairing did not finish');
}

/** Devices with one finished turn of a chat that A runs. */
async function world(names: string[] = ['A', 'B']) {
  W = serviceWorld(names);
  const all: Record<string, Dev> = {};
  for (const n of names) all[n] = await who.run(n, () => W.boot(n));
  await who.run('A', () => all.A.svc.createSet()); for (const n of names.slice(1)) await pair(all.A, all[n]);
  await W.until(() => Object.values(all).every((d) => d.svc.status().rosterCount >= names.length + 1), 'all know all', 60_000);
  for (const d of Object.values(all)) (d.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => Object.values(all).filter((x) => x !== d && x.carrier.online).map((x) => x.svc.status().deviceId);
  /** The devices that have a live session of the chat. */
  const running = new Set<string>(['A']);
  /** Devices whose program will not start ('false' = says no, 'throw' = fails), and every session the app was told to end. */
  const broken = new Map<string, 'false' | 'throw'>(); const ended: string[] = []; const refusing = new Set<string>();
  const here = (): string => { const d = who.getStore(); if (!d) throw new Error('a call to the app with no device'); return d; };
  bindMoveHost({
    hasSession: () => running.has(here()), replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, canStart: async () => (refusing.has(here()) ? 'project-missing' : null),
    endSession: async () => { running.delete(here()); ended.push(here()); return { windowId: 1 }; },
    startSession: async () => { const how = broken.get(here()); if (how === 'throw') throw new Error('the program did not start'); if (how) return false; running.add(here()); return true; },
  });
  const dir = path.join(all.A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('a question', { sessionId: SESSION, cwd: os.tmpdir() }), cc.block('h1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
  await who.run('A', () => all.A.svc.chatFeedPoke());
  await W.until(async () => (await Promise.all(Object.values(all).map((d) => d.svc.chats()))).every((rows) => rows.find((r) => r.chatId === CHAT)?.lines === 3), 'every device holds the chat', 30_000);
  await W.inSync(60_000);

  /** Start a move on `from`; the caller drives the clock with `finish`. */
  const start = (from: string, to: string) => {
    const s: { done: boolean; result: unknown } = { done: false, result: null };
    void who.run(from, () => all[from].svc.moveChatTo(all[to].svc.status().deviceId, CHAT)).then((r) => { s.result = r; s.done = true; });
    return s;
  };
  const finish = async (...moves: Array<{ done: boolean }>): Promise<void> => { await W.until(() => moves.every((m) => m.done), 'the moves answer', 600_000, 250); await W.elapse(15_000, 500); };   // (an asker that hears nothing keeps listening for some minutes of this clock)
  const move = async (from: string, to: string) => { const m = start(from, to); await finish(m); return m.result; };
  const hostsOn = async (on: string): Promise<string | null | undefined> => (await all[on].svc.chats()).find((r) => r.chatId === CHAT)?.hostDeviceName;
  /** These devices stop hearing control entries (who runs what) while everything else still reaches them. Returns how to let the news through. */
  const deaf = (...ns: string[]): (() => Promise<void>) => {
    const cs = ns.map((n) => all[n].carrier); const real = cs.map((c) => c.fetchAfter.bind(c));
    cs.forEach((c, i) => { c.fetchAfter = async (g, seq) => (g.startsWith('ctl.') ? { frames: [], more: false } : real[i](g, seq)); });
    for (const d of Object.values(all)) d.carrier.passFilter = (g, to) => (g.startsWith('ctl.') && cs.some((c) => c !== d.carrier && (to === c.deviceHex || to === 'all')) ? 'drop' : 'deliver');
    return async () => { cs.forEach((c, i) => { c.fetchAfter = real[i]; c.setOnline(true); }); for (const d of Object.values(all)) d.carrier.passFilter = null; await W.elapse(12_000, 500); };
  };
  /** "Continue here" pressed on `on`; the window then resumes the chat there when told to. */
  const continueHere = async (on: string) => {
    const s: { done: boolean; result: unknown } = { done: false, result: null };
    void who.run(on, () => new MeshDevicesUi(all[on].svc).continueHere({ chatId: CHAT })).then((r) => { s.result = r; s.done = true; if (r.ok) running.add(on); });
    await finish(s);
    return s.result;
  };
    /** One more finished turn, written by the app on A. */
  const more = async (tag: string): Promise<void> => {
    const rows = (await all.A.svc.chats()).find((r) => r.chatId === CHAT)!.lines;
    fs.appendFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user(`question ${tag}`, { sessionId: SESSION, cwd: os.tmpdir() }), cc.block(`h-${tag}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
    await who.run('A', () => all.A.svc.chatFeedPoke());
    await W.until(async () => (await Promise.all(Object.values(all).map((d) => d.svc.chats()))).every((r) => (r.find((x) => x.chatId === CHAT)?.lines ?? 0) === rows + 3), 'every device holds the new turn', 30_000);
    await W.inSync(60_000);
  };
  /** The main copy of the chat as `on` shows it. */
  const mainText = async (on: string): Promise<string> => { const r = (await all[on].svc.chats()).find((x) => x.chatId === CHAT)!; const v = r.versions.find((x) => x.version === r.mainVersion)!; return Buffer.concat(await all[on].svc.chatLines(v.version, 0, v.lines)).toString('utf8'); };
  return { all, refusing, more, mainText, running, broken, ended, start, finish, move, hostsOn, deaf, continueHere };
}

describe('a move asked of a device that has not heard the chat left it', () => {
  it('the news arrives late: the device waits for it, takes the chat and runs it, and only it', async () => {
    const { running, move, start, finish, hostsOn, deaf } = await world();
    const hear = deaf('A');
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect(await hostsOn('A'), 'A has not heard that B took the chat').toBe('A');
    const back = start('B', 'A');
    await W.elapse(3_000, 250);
    expect(back.done, 'still waiting, nothing answered from the old news').toBe(false);
    expect([...running]).toEqual(['B']);
    await hear();
    await finish(back);
    expect(back.result).toMatchObject({ ok: true });
    expect([...running]).toEqual(['A']);
  }, 300_000);

  it('the news never arrives: the move is refused as still checking, the chat keeps running where it was, and a later try works', async () => {
    const { running, move, hostsOn, deaf, all } = await world();
    const hear = deaf('A');
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect(await move('B', 'A')).toMatchObject({ ok: false, reason: 'chat-checking' });
    expect([...running]).toEqual(['B']);
    expect(all.B.svc.sendHeld(CHAT), 'B can still be typed into').toBeNull();
    // the news arrives after the refusal; the second try goes through
    await hear();
    expect(await hostsOn('A')).toBe('B');
    expect(await move('B', 'A')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['A']);
  }, 300_000);

  it('the asked device goes off while it waits for the news: no success, and the chat keeps running where it was', async () => {
    const { running, move, start, finish, deaf, all } = await world();
    deaf('A');
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    const back = start('B', 'A');
    await W.elapse(3_000, 250);
    all.A.carrier.setOnline(false);
    await finish(back);
    expect(back.result).toMatchObject({ ok: false });
    expect([...running]).toEqual(['B']);
  }, 300_000);

  it('a third device asks the one that is behind to take the chat from the one running it: refused until the news is there', async () => {
    const { running, move, deaf } = await world(['A', 'B', 'C']);
    const hear = deaf('A');
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect(await move('C', 'A')).toMatchObject({ ok: false, reason: 'chat-checking' });
    expect([...running]).toEqual(['B']);
    await hear();
    expect(await move('C', 'A')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['A']);
  }, 300_000);

  it('a repeat of a move that already happened answers yes only with the chat really running there', async () => {
    const { running, move } = await world();
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    running.clear();   // B's session ended (closed, or B restarted) while the chat is still B's
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['B']);
  }, 300_000);

  it('two devices ask at nearly the same moment: at most one move succeeds and the chat runs on exactly one device', async () => {
    for (const [first, second] of [[['A', 'B'], ['C', 'C']], [['A', 'B'], ['A', 'C']], [['C', 'B'], ['A', 'C']]]) {
      const { running, start, finish } = await world(['A', 'B', 'C']);
      const one = start(first[0], first[1]); const two = start(second[0], second[1]);
      await finish(one, two);
      const results = [one, two].map((m) => m.result as { ok: boolean });
      const winners = [first[1], second[1]].filter((_, i) => results[i].ok);
      expect(running.size, `${first} and ${second}: ${JSON.stringify(results)} runs on ${[...running]}`).toBe(1);
      expect(winners.length, `${first} and ${second}: ${JSON.stringify(results)}`).toBeLessThanOrEqual(1);
      if (winners.length === 1) expect([...running]).toEqual(winners);
      await W.stopAll(); bindMoveHost(null);
    }
  }, 600_000);
});

describe('the device asked to let go no longer runs the chat, and the asker has not heard where it went', () => {
  it('a move from a third device to a fourth is refused, so the chat is never run twice', async () => {
    const { running, move, deaf } = await world(['A', 'B', 'C', 'D']);
    const hear = deaf('C', 'D');
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect(await move('C', 'D')).toMatchObject({ ok: false });
    expect([...running]).toEqual(['B']);
    await hear();
    expect(await move('C', 'D')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['D']);
  }, 300_000);

  it('"Continue here" on a third device is refused until it has heard, then works', async () => {
    const { running, move, deaf, continueHere } = await world(['A', 'B', 'C']);
    const hear = deaf('C');
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect(await continueHere('C')).toMatchObject({ ok: false, failure: { reason: 'chat-checking' } });
    expect([...running]).toEqual(['B']);
    await hear();
    expect(await continueHere('C')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['C']);
  }, 300_000);

  it('the same when the device that let go has not heard either (it only knows it handed the chat on)', async () => {
    const { running, move, deaf, continueHere } = await world(['A', 'B', 'C']);
    deaf('A', 'C');
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect(await continueHere('C')).toMatchObject({ ok: false, failure: { reason: 'chat-checking' } });
    expect([...running]).toEqual(['B']);
  }, 300_000);
});

describe('the chat does not start on the device it moved to', () => {
  it.each(['false', 'throw'] as const)('the program %s: the move says it could not start, the device that had the chat keeps it, and the same move works on a later try', async (how) => {
    const { running, broken, ended, move, hostsOn } = await world();
    broken.set('B', how);
    expect(await move('A', 'B')).toMatchObject({ ok: false, reason: 'cannot-start' });
    expect(ended, 'the old holder never closed its copy').toEqual([]);
    expect([...running]).toEqual(['A']);
    for (const d of ['A', 'B']) expect(await hostsOn(d), `${d} shows the chat on the device that runs it`).toBe('A');
    broken.clear();
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['B']);
  }, 300_000);

  it.each(['false', 'throw'] as const)('asked by a third device (the program %s): the device that was running it takes it back and runs it, and a later try works', async (how) => {
    const { running, broken, move, hostsOn } = await world(['A', 'B', 'C']);
    broken.set('B', how);
    expect(await move('C', 'B')).toMatchObject({ ok: false, reason: 'cannot-start' });
    expect([...running], 'the chat does not end up running nowhere').toEqual(['A']);
    for (const d of ['A', 'B', 'C']) expect(await hostsOn(d), d).toBe('A');
    expect(await move('C', 'B'), 'not remembered: asked again, it tries again').toMatchObject({ ok: false, reason: 'cannot-start' });
    broken.clear();
    expect(await move('C', 'B')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['B']);
  }, 300_000);

  it('a chat that was closed on its device is not opened there by a failed move', async () => {
    const { running, broken, move, hostsOn } = await world(['A', 'B', 'C']);
    running.clear(); broken.set('B', 'false');
    expect(await move('C', 'B')).toMatchObject({ ok: false, reason: 'cannot-start' });
    expect([...running]).toEqual([]);
    expect(await hostsOn('C'), 'it is A\'s again, not the device that cannot start it').toBe('A');
  }, 300_000);
});

describe('a seal left by a move that failed is not used once the chat has gone on', () => {
  it.each(['closed', 'asleep'] as const)('the holder\'s chat %s: a third device\'s move brings every turn', async (how) => {
    const { all, refusing, running, more, move, mainText } = await world(['A', 'B', 'C']);
    refusing.add('B');
    expect(await move('A', 'B')).toMatchObject({ ok: false, reason: 'project-missing' });
    expect(await who.run('A', () => all.A.svc.sealOf(CHAT)), 'the failed move left a seal').not.toBeNull();
    refusing.clear();
    await more('after-the-seal');
    if (how === 'closed') running.clear(); else { all.A.carrier.setOnline(false); running.clear(); await W.elapse(5_000, 500); }
    expect(await move('C', 'B')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['B']);
    expect(await mainText('B')).toContain('question after-the-seal');
  }, 300_000);
});

describe('a hand-over to a device that is then gone does not block the chat', () => {
  it.each(['off', 'removed'] as const)('B takes the chat, nobody hears, B is %s: "Continue here" on a third device works', async (how) => {
    const { all, running, move, continueHere } = await world(['A', 'B', 'C']);
    // B's "I run it now" entry is lost: it never leaves B (B is then gone for good)
    const c = all.B.carrier; const hold = c.hold.bind(c); c.hold = async (g, ...rest) => (g.startsWith('ctl.') ? 'stored' : hold(g, ...rest)); c.passFilter = (g) => (g.startsWith('ctl.') ? 'drop' : 'deliver');
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect(await continueHere('C'), 'while B is on, its news is on the way').toMatchObject({ ok: false, failure: { reason: 'chat-checking' } });
    all.B.carrier.setOnline(false); running.delete('B');
    if (how === 'removed') await who.run('A', () => all.A.svc.removeDevice(all.B.svc.status().deviceId));
    await W.elapse(10_000, 500);
    expect(await continueHere('C')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['C']);
  }, 300_000);
});

describe('an ordinary move is not slowed by the news checks', () => {
  it('a push and a third device\u2019s move are answered within a few seconds, with no waiting for news', async () => {
    const { start } = await world(['A', 'B', 'C']);
    const took: number[] = [];
    for (const [from, to] of [['A', 'B'], ['C', 'A'], ['A', 'C']]) {
      const m = start(from, to);
      took.push(await W.until(() => m.done, 'answered', 60_000, 100));
      expect(m.result).toMatchObject({ ok: true });
      await W.elapse(15_000, 500);
    }
    process.stderr.write(`ORDINARY-MOVE virtual ms ${took.join(' ')}\n`);
    for (const ms of took) expect(ms).toBeLessThan(5_000);
  }, 300_000);
});
