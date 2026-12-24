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
import { Link } from '../../src/main/mesh/link';
import { GROUP_MOVE } from '../../src/main/mesh/move-chat';
import { serviceWorld, Virtual } from './service-world';

const SESSION = '5c2f8a41-7b19-4d0e-9a63-1e4d7c9b2f10';
const CHAT = `claude-code:${SESSION}`;
/** How long the receiving device sleeps between two looks while it waits for news (service.ts). */
const NEWS_STEP_MS = 250;
/** Such looks-again taken since the counter was last cleared. */
let newsWaits = 0;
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
  vi.spyOn(Virtual.prototype, 'setTimeout').mockImplementation(function (this: Virtual, fn: () => void, ms: number) { if (ms === NEWS_STEP_MS) newsWaits++; return timer.call(this, AsyncResource.bind(fn), ms); });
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
  const broken = new Map<string, 'false' | 'throw'>(); const ended: string[] = []; const refusing = new Set<string>(); const asked: unknown[] = [];
  const here = (): string => { const d = who.getStore(); if (!d) throw new Error('a call to the app with no device'); return d; };
  bindMoveHost({
    hasSession: () => running.has(here()), replyRunning: () => false, messageWaiting: () => false, providerOf: (c: string) => (c.startsWith('native:') && here() === 'A' ? 'pretend' : null), canStart: async (a: unknown) => { asked.push(a); return refusing.has(here()) ? 'project-missing' : null; },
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
  return { asked, all, refusing, more, mainText, running, broken, ended, start, finish, move, hostsOn, deaf, continueHere };
}

describe('a device that has not heard the chat left the one it knows', () => {
  it('asking it gets no second copy running: the old owner says no, and the chat stays on exactly its new device', async () => {
    const { move, deaf, running, hostsOn } = await world(['A', 'B', 'C']);
    const hear = deaf('C');
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect(await hostsOn('C'), 'C has not heard').toBe('A');
    expect(await move('C', 'C')).toMatchObject({ ok: false });
    expect([...running]).toEqual(['B']);
    await hear();
    expect(await move('C', 'C')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['C']);
  }, 300_000);
});

describe('a target that has not read the hand-over', () => {
  // the screen waits on "still arriving" by asking for the same move again, so the repeat must be safe
  it('the move answers "still arriving", and asking again once it has read it answers done', async () => {
    const { move, deaf, running, hostsOn } = await world(['A', 'B', 'C']);
    const hear = deaf('B');
    expect(await move('A', 'B')).toMatchObject({ ok: false, reason: 'chat-arriving' });
    await hear();
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect(await hostsOn('B')).toBe('B');
    expect([...running]).toEqual(['B']);
  }, 300_000);
});

describe('the chat does not start on the device it moved to', () => {
  it.each(['false', 'throw'] as const)('the program %s: the move says it could not start with the cause, the chat stays there, nothing runs twice, and the same move works on a later try', async (how) => {
    const { all, move, broken, running, hostsOn } = await world();
    broken.set('B', how);
    expect(await move('A', 'B')).toMatchObject({ ok: false, reason: 'cannot-start' });
    expect(await hostsOn('B')).toBe('B');
    expect([...running], 'nothing moves back by itself').toEqual([]);
    const facts = async () => who.run('B', () => new MeshDevicesUi(all.B.svc).chatFacts());
    expect((await facts())?.[0].startFailed, 'the screen on B can say why and where to send it back').toMatchObject({ detail: how === 'throw' ? 'the program did not start' : expect.any(String), from: { id: all.A.svc.status().deviceId } });
    broken.clear();
    expect(await move('B', 'B')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['B']);
    expect((await facts())?.[0].startFailed).toBeUndefined();
  }, 300_000);
});

describe('a hand-over to a device that is then gone does not block the chat', () => {
  it.each(['off', 'removed'] as const)('B takes the chat, nobody hears, B is %s: "Continue here" on a third device works', async (how) => {
    const { all, running, move, continueHere } = await world(['A', 'B', 'C']);
    // B's "I run it now" entry is lost: it never leaves B (B is then gone for good)
    const c = all.B.carrier; const hold = c.hold.bind(c); c.hold = async (g, ...rest) => (g.startsWith('ctl.') ? 'stored' : hold(g, ...rest)); c.passFilter = (g) => (g.startsWith('ctl.') ? 'drop' : 'deliver');
    expect(await move('A', 'B')).toMatchObject({ ok: true });
    expect(await continueHere('C'), 'while B is on, its news is on the way').toMatchObject({ ok: false, failure: { reason: 'chat-arriving' } });
    all.B.carrier.setOnline(false); running.delete('B');
    if (how === 'removed') await who.run('A', () => all.A.svc.removeDevice(all.B.svc.status().deviceId));
    await W.elapse(10_000, 500);
    expect(await continueHere('C')).toMatchObject({ ok: true });
    expect([...running]).toEqual(['C']);
  }, 300_000);
});

describe('an ordinary move is not slowed by the news checks', () => {
  // Counted, not timed: the test's clock runs on while real disk work is slow, so a time limit here failed on a loaded computer
  it('a push and a third device\u2019s move take one question per step, and never stop to wait for news', async () => {
    const { start } = await world(['A', 'B', 'C']);
    const asked = new Map<string, string>(); newsWaits = 0;
    const send = Link.prototype.sendLive;
    vi.spyOn(Link.prototype, 'sendLive').mockImplementation(function (this: Link, a: Parameters<typeof send>[0]) {
      const body = a.body as { id?: string; role?: string };
      if (a.group === GROUP_MOVE && body.role) asked.set(body.id!, body.role);   // (a question sent again keeps its id)
      return send.call(this, a);
    });
    const steps: string[][] = [];
    for (const [from, to] of [['A', 'B'], ['C', 'A'], ['A', 'C']]) {
      asked.clear();
      const m = start(from, to);
      await W.until(() => m.done, 'answered', 600_000, 250);
      expect(m.result).toMatchObject({ ok: true });
      steps.push([...asked.values()]);
      await W.elapse(15_000, 500);
    }
    // a second "can you" or "it is yours" would be a not-yet answer, or a file or news wait passed back to the asker
    expect(steps).toEqual([['prepare', 'ready', 'yours'], ['press', 'prepare', 'give', 'ready', 'give', 'ready', 'yours'], ['prepare', 'ready', 'yours']]);
    expect(newsWaits).toBe(0);
  }, 300_000);
});

describe('an assistant chat', () => {
  it('is moved with the model its own file names and the provider it runs on here', async () => {
    const { all, asked } = await world();
    const dir = path.join(all.A.nativeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    const line = (o: object): string => `${JSON.stringify(o)}\n`;
    fs.writeFileSync(path.join(dir, 'n1.jsonl'), line({ v: 1, sessionId: 'n1', cwd: os.tmpdir(), binding: { providerId: 'pretend', modelId: 'pretend-1' } })
      + line({ type: 'user-message', sessionId: 'n1', data: { text: 'hi' } }) + line({ type: 'turn-complete', sessionId: 'n1', data: { model: 'pretend-2' } }));
    await who.run('A', () => all.A.svc.chatFeedPoke());
    await W.until(async () => (await all.B.svc.chats()).some((r) => r.chatId === 'native:n1' && r.lines === 3 && r.model === 'pretend-2'), 'B knows the model', 30_000);
    await W.inSync(60_000);
    const m = { done: false, result: null as unknown };
    void who.run('A', () => all.A.svc.moveChatTo(all.B.svc.status().deviceId, 'native:n1')).then((r) => { m.result = r; m.done = true; });
    await W.until(() => m.done, 'the move answers', 600_000, 250);
    expect(m.result).toEqual({ ok: true });
    expect(asked).toContainEqual(expect.objectContaining({ chat: 'native:n1', model: 'pretend-2', provider: 'pretend' }));
  }, 300_000);
});
