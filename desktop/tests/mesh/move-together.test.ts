// What the one-chat simulator (random-moves-sim.ts) cannot see: SEVERAL chats moving at once between the same devices, a file attached to a message around a move, a program slow to come up,
// a device that lacks the model, and a chat started on another device and moved before and after its first message. REAL services; the stand-in keeps one app per device.
//   MOVE_SEEDS=50 npx vitest run tests/mesh/move-together.test.ts      (from desktop/) for more rounds
import { SideFiles } from '../../src/main/mesh/side-files/sync';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { disk, resetDisk } from './support/slow-disk';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { ChatMover } from '../../src/main/mesh/move-chat';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost, type MoveHostApp } from '../../src/main/mesh/move-bridge';
import { createSessionOpens, type OpenRecord } from '../../src/main/session-opens';
import { deviceNow, onDevice, tagDevices } from './random-moves-sim';
import { serviceWorld, type SDev } from './service-world';

vi.mock('../../src/main/mesh/side-files/transfer', async (orig) => (await import('./support/slow-disk')).slowTransfer(await orig()));

const NAMES = ['A', 'B', 'C'];
/** A move stops waiting for a chat's files this long after the first press (service.ts): only then may it start without one. */
const GAVE_UP_MS = 4 * 60_000;
let W: ReturnType<typeof serviceWorld>;
disk.timer = (fn, ms) => W.clock.setTimeout(fn, ms);
beforeEach(() => { tagDevices(); });
// (stopping can wait on the world's clock, so time moves while it does; a clean-up cut short leaves the spies stacked for the next seed)
afterEach(async () => { resetDisk(); bindMeshHost(null); bindMoveHost(null); if (W) {
    let stopped = false; const all = W.stopAll().finally(() => { stopped = true; });
    // (paced by real time: the disk needs real seconds, and the hook's own limit ends a stop that never comes)
    while (!stopped) { await new Promise((r) => setTimeout(r, 50)); if (!stopped) await W.elapse(1_000, 1_000); }
    await all;
  } vi.restoreAllMocks(); }, 180_000);

const rng = (seed: number): ((n: number) => number) => { let a = seed >>> 0; return (n) => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n); }; };

interface World {
  dev: Record<string, SDev>; run: Record<string, Set<string>>; id: (d: string) => string; file: (d: string, chat: string) => string;
  /** chats a device refuses for lack of their model; how long a device's next start of a chat takes; attachments a chat must have when it starts */
  lacks: Record<string, Set<string>>; slow: Map<string, number>; needs: Map<string, Map<string, Buffer>>; missing: string[];
  wait: <T>(d: string, p: () => Promise<T>) => Promise<T>; newChat?: string; pressed: Map<string, number>;
  /** each computer's record of the opens it runs, as the app keeps it */
  opens: Record<string, ReturnType<typeof createSessionOpens>>;
}
/** The chats a computer runs: starting one is an open, ending one ends it (session-opens.ts). */
class Running extends Set<string> {
  constructor(private readonly opens: () => ReturnType<typeof createSessionOpens>) { super(); }
  override add(c: string): this { super.add(c); this.opens().instanceOf(`app-${c}`); return this; }
  override delete(c: string): boolean { if (this.has(c)) this.opens().ended(`app-${c}`); return super.delete(c); }
}
const sidOf = (chat: string): string => chat.slice(chat.indexOf(':') + 1);

/** serviceWorld's own pairing, with each step run as the device that takes it (so that what it starts is asked of that device's app). */
async function pair(dev: Record<string, SDev>, host: string, joiner: string): Promise<void> {
  const h = <T>(f: () => T): T => onDevice(host, f); const j = <T>(f: () => T): T => onDevice(joiner, f);
  const { room, code } = h(() => dev[host].svc.openPairing());
  let toHost: Buffer[] = [j(() => dev[joiner].svc.joinStart({ room: Buffer.from(room, 'hex'), code }))];
  let decided = false;
  for (let i = 0; i < 20 && toHost.length; i++) {
    const toJoiner: Buffer[] = [];
    for (const m of toHost) toJoiner.push(...await h(() => dev[host].svc.hostPairingMessage('c', m)));
    toHost = [];
    for (const m of toJoiner) toHost.push(...(await j(() => dev[joiner].svc.joinMessage(m))).out);
    const p = dev[host].svc.pairingPrompt();
    if (p && !decided) { decided = true; for (const m of await h(() => dev[host].svc.hostPairingDecide(p.conn, true))) toHost.push(...(await j(() => dev[joiner].svc.joinMessage(m))).out); }
    toHost.push(...await j(async () => dev[joiner].svc.joinDecide(true)));
  }
}

async function world(): Promise<World> {
  W = serviceWorld(NAMES);
  const dev: Record<string, SDev> = {};
  for (const n of NAMES) dev[n] = await onDevice(n, () => W.boot(n));
  const id = (d: string): string => dev[d].svc.status().deviceId;
  const opens = Object.fromEntries(NAMES.map((n) => { const kept = new Map<string, OpenRecord>(); return [n, createSessionOpens((s) => s.slice(4), { get: (c) => kept.get(c), set: (c, o) => { kept.set(c, o); }, delete: (c) => { kept.delete(c); } }, () => W.clock.now())]; }));
  const w: World = {
    dev, id, opens, run: { A: new Running(() => opens.A), B: new Running(() => opens.B), C: new Running(() => opens.C) }, lacks: { A: new Set(), B: new Set(), C: new Set() }, slow: new Map(), needs: new Map(), missing: [], pressed: new Map(),
    // where the chat's file is on that device (the engine places it under the project's folder); a chat not there yet is written where the fixtures write
    file: (d, chat) => {
      const there = (fs.readdirSync(dev[d].claudeDir, { recursive: true, encoding: 'utf8' }) as string[]).find((f) => f.endsWith(`${sidOf(chat)}.jsonl`)); if (there) return path.join(dev[d].claudeDir, there);
      const dir = path.join(dev[d].claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${sidOf(chat)}.jsonl`);
    },
    wait: async (d, p) => { let done = false; const q = onDevice(d, p).finally(() => { done = true; }); await W.until(() => done, 'the call answers', 400_000, 500); return q; },
  };
  const running = (): Set<string> => w.run[deviceNow()];
  const mine = () => opens[deviceNow()];
  bindMeshHost({ takingOver: (c: string, act: number | null) => mine().takingOver(c, act), seenClose: (c: string, at: number) => mine().seenClose(c, at), outlived: (c: string, at: number[]) => mine().outlived(c, at),
    latestOpen: (c: string) => mine().latest(c), saidOf: (s: string) => mine().saidIn(s), usedSince: (c: string, open: string, n: number, by: string) => mine().usedSince(c, open, n, by), sessionIdForChat: (c: string) => (running().has(c) ? `app-${c}` : null), chatIdForSession: (s: string) => (running().has(s.slice(4)) ? s.slice(4) : null), instanceOf: (s: string) => mine().instanceOf(s),
    open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async (c: string, named: string[]) => { const open = mine().peek(`app-${c}`); if (open && named.includes(open)) running().delete(c); } } as never);
  bindMoveHost({
    hasSession: (c) => running().has(c), replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    endSession: async (c) => { running().delete(c); return { windowId: 1, sessionId: `app-${c}` }; },
    canStart: async (a) => (w.lacks[deviceNow()].has(a.chat) ? 'model-missing' : null),
    startSession: async (a) => {
      const d = deviceNow(); const ms = w.slow.get(a.chat) ?? 0; w.slow.delete(a.chat);
      if (ms) await new Promise<void>((done) => { W.clock.setTimeout(done, ms); });
      // a chat started elsewhere has no file before its first message
      if (a.chat !== w.newChat && !fs.existsSync(w.file(d, a.chat))) return false;
      for (const [at, bytes] of w.needs.get(a.chat) ?? []) { const got = (await dev[d].svc.attachmentCopy(at, { chats: [a.chat] }))?.copy; if ((!got || !fs.readFileSync(got).equals(bytes)) && W.clock.now() - (w.pressed.get(a.chat) ?? 0) < GAVE_UP_MS) w.missing.push(`${d} started ${a.chat.slice(-4)} without ${path.basename(at)}`); }
      running().add(a.chat); return true;
    },
    startNewChat: async () => { running().add(w.newChat!); return { ok: true, chat: w.newChat! }; },
  } as MoveHostApp);
  await onDevice('A', () => dev.A.svc.createSet()); await pair(dev, 'A', 'B'); await pair(dev, 'A', 'C');
  await W.until(() => NAMES.every((n) => dev[n].svc.status().rosterCount >= 4), 'all know all', 90_000);
  for (const n of NAMES) (dev[n].svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => NAMES.filter((x) => x !== n).map(id);
  return w;
}

const hostsSeen = async (w: World, chat: string): Promise<string[]> => Promise.all(NAMES.map(async (n) => (await w.dev[n].svc.chats()).find((r) => r.chatId === chat)?.hostDeviceName ?? '-'));
const say = async (w: World, d: string, chat: string, mark: string, extra = ''): Promise<void> => {
  fs.appendFileSync(w.file(d, chat), Buffer.concat([cc.user(`${mark} please ${extra}`, { sessionId: sidOf(chat), cwd: os.tmpdir() }), cc.block(`r-${mark}`, 'end_turn', 'text', { sessionId: sidOf(chat) }), cc.turnDuration()]));
  await onDevice(d, () => w.dev[d].svc.chatFeedPoke());
};

describe('two presses for one destination', () => {
  // "Move to B" on the computer that runs the chat, "Continue here" on B: one move, started once, both answered when it runs
  const gaps = [0, 1_000, 2_000, 5_000, 10_000];
  it.each(gaps.flatMap((gap) => [[gap, 'push'], [gap, 'pull']] as const))('%i ms apart, %s first', async (gap, first) => {
    const w = await world(); const c = `claude-code:${randomUUID()}`; w.run.A.add(c);
    await say(w, 'A', c, '«1»');
    await W.until(async () => (await hostsSeen(w, c)).every((h) => h === 'A'), 'listed as A\'s', 60_000);
    await W.inSync(60_000);
    // B is slow to answer the hand-over's own question, so the other press lands while the first move still holds the chat (two-computer run: 14 s)
    const serve = ChatMover.prototype.serve;
    vi.spyOn(ChatMover.prototype, 'serve').mockImplementation(async function (this: ChatMover, from, a) {
      if (a.role === 'ready' && a.press === 'pull' && !a.check) await new Promise<void>((d) => { W.clock.setTimeout(d, 12_000); });
      return serve.call(this, from, a);
    });
    let starts = 0;
    const real = w.run.B.add.bind(w.run.B); w.run.B.add = (x: string) => { if (!w.run.B.has(x)) starts++; return real(x); };
    /** what each press was told, and whether B was running the chat then */
    const told: Array<[string, boolean, boolean]> = [];
    const arriving = (why: string): boolean => why === 'chat-arriving' || why === 'chat-checking';
    const wait = (ms: number): Promise<void> => new Promise<void>((d) => { W.clock.setTimeout(d, ms); });
    const push = async (): Promise<void> => {
      for (;;) {
        const r = await onDevice('A', () => w.dev.A.svc.moveChatTo(w.id('B'), c, false, undefined, { press: 'push' }));
        if (r.ok || !arriving(r.reason)) { told.push(['push', r.ok, w.run.B.has(c)]); return; }
        await wait(2_000);
      }
    };
    const ui = new MeshDevicesUi(w.dev.B.svc);
    const pull = async (): Promise<void> => {
      for (;;) {
        const r = await onDevice('B', () => ui.continueHere({ chatId: c, press: 'pull' } as never));
        if (r.ok || !arriving(r.failure.reason)) {
          // the window's own resume: of a chat already running, the same session (main/conversations/resume-admission.ts)
          if (r.ok && !r.started) w.run.B.add(c);
          told.push(['pull', r.ok, w.run.B.has(c)]); return;
        }
        await wait(2_000);
      }
    };
    const later = async (p: () => Promise<void>): Promise<void> => { await wait(gap); await p(); };
    const both = first === 'push' ? [push(), later(pull)] : [later(push), pull()];
    let done = false; const all = Promise.all(both).finally(() => { done = true; });
    await W.until(() => done, 'both answered', 400_000, 500); await all;
    await W.elapse(10_000, 500);
    expect(told.sort()).toEqual([['pull', true, true], ['push', true, true]]);
    expect([NAMES.filter((x) => w.run[x].has(c)), starts]).toEqual([['B'], 1]);
  }, 300_000);
});

// "Move to B" on A and "Continue here" on B again, held at B's answer while somebody presses Cancel
describe('two presses for one destination, one withdrawn', () => {
  async function held(first: 'push' | 'pull') {
    const w = await world(); const c = `claude-code:${randomUUID()}`; w.run.A.add(c);
    await say(w, 'A', c, '«1»');
    await W.until(async () => (await hostsSeen(w, c)).every((h) => h === 'A'), 'listed as A\'s', 60_000);
    await W.inSync(60_000);
    const serve = ChatMover.prototype.serve;
    vi.spyOn(ChatMover.prototype, 'serve').mockImplementation(async function (this: ChatMover, from, a) {
      if (a.role === 'ready' && !a.check) await new Promise<void>((d) => { W.clock.setTimeout(d, 12_000); });
      return serve.call(this, from, a);
    });
    let starts = 0;
    const real = w.run.B.add.bind(w.run.B); w.run.B.add = (x: string) => { if (!w.run.B.has(x)) starts++; return real(x); };
    const ui = new MeshDevicesUi(w.dev.B.svc);
    const told: Partial<Record<'push' | 'pull', string>> = {};
    const press = {
      push: () => onDevice('A', () => w.dev.A.svc.moveChatTo(w.id('B'), c, false, undefined, { press: 'push' })).then((r) => { told.push = r.ok ? 'ok' : r.reason; }),
      pull: () => onDevice('B', () => ui.continueHere({ chatId: c, press: 'pull' } as never)).then((r) => { told.pull = r.ok ? 'ok' : r.failure.reason; }),
    };
    const cancel = (who: 'push' | 'pull') => onDevice(who === 'push' ? 'A' : 'B', async () => { if (who === 'push') w.dev.A.svc.cancelMove(c, 'push'); else await ui.cancelMove({ chatId: c, press: 'pull' }); });
    const all = [press[first]()];
    await W.elapse(1_000, 100);
    all.push(press[first === 'push' ? 'pull' : 'push']());
    await W.elapse(4_000, 100);
    const settle = async (): Promise<void> => { let done = false; const q = Promise.all(all).finally(() => { done = true; }); await W.until(() => done, 'both answered', 400_000, 500); await q; await W.elapse(10_000, 500); };
    return { w, c, told, cancel, settle, starts: () => starts, runningOn: () => NAMES.filter((x) => w.run[x].has(c)) };
  }
  const cases = (['push', 'pull'] as const).flatMap((first) => (['push', 'pull'] as const).map((who) => [first, who] as const));

  it.each(cases)('%s first, %s cancelled: told at once, and the other press still moves the chat', async (first, who) => {
    const h = await held(first);
    await h.cancel(who);
    await W.elapse(3_000, 100);
    const other = who === 'push' ? 'pull' : 'push';
    expect([h.told[who], h.told[other]]).toEqual(['cancelled', undefined]);
    await h.settle();
    expect([h.told[other], h.runningOn(), h.starts()]).toEqual(['ok', ['B'], 1]);
  }, 300_000);

  it.each(['push', 'pull'] as const)('%s first, both cancelled: the chat stays where it was', async (first) => {
    const h = await held(first);
    await h.cancel('push'); await h.cancel('pull');
    await h.settle();
    expect([h.told, h.runningOn(), h.starts()]).toEqual([{ push: 'cancelled', pull: 'cancelled' }, ['A'], 0]);
    expect((await hostsSeen(h.w, h.c)).every((x) => x === 'A')).toBe(true);
  }, 300_000);
});

// The computer the chat goes to lacks its model. "Move to" picked none (or a missing one); "Continue here" picked one that is there.
describe('two presses with different model choices', () => {
  it.each([undefined, 'gone'])('the first choice %s: the second press\'s model is used, and both are answered yes', async (firstModel) => {
    const w = await world(); const c = `claude-code:${randomUUID()}`; w.run.A.add(c);
    await say(w, 'A', c, '«1»');
    await W.until(async () => (await hostsSeen(w, c)).every((h) => h === 'A'), 'listed as A\'s', 60_000);
    await W.inSync(60_000);
    const serve = ChatMover.prototype.serve;
    const models: string[] = [];
    vi.spyOn(ChatMover.prototype, 'serve').mockImplementation(async function (this: ChatMover, from, a) {
      if (a.role === 'ready' && !a.check) {
        await new Promise<void>((d) => { W.clock.setTimeout(d, 5_000); });
        models.push(a.mdl);
      }
      if (a.role === 'ready' && a.mdl !== 'haiku' && !a.check) { (this as unknown as { reply(to: string, x: object): void }).reply(from, { id: a.id, ok: false, reason: 'model-missing' }); return; }
      return serve.call(this, from, a);
    });
    const told: string[] = [];
    const move = (press: string, model?: string) => onDevice('A', () => w.dev.A.svc.moveChatTo(w.id('B'), c, false, model, { press })).then((r) => { told.push(r.ok ? 'ok' : r.reason); });
    const all = [move('one', firstModel)];
    await W.elapse(1_000, 100);
    all.push(move('two', 'haiku'));
    let done = false; const q = Promise.all(all).finally(() => { done = true; });
    await W.until(() => done, 'both answered', 400_000, 500); await q; await W.elapse(10_000, 500);
    expect([told, models.at(-1), NAMES.filter((x) => w.run[x].has(c))]).toEqual([['ok', 'ok'], 'haiku', ['B']]);
  }, 300_000);
});

describe('two presses waiting for one fetch of the chat\'s files', () => {
  it('goes on while one of them still wants it, and stops when neither does', async () => {
    const w = await world(); const c = `claude-code:${randomUUID()}`; w.run.A.add(c);
    await say(w, 'A', c, '«1»');
    await W.until(async () => (await hostsSeen(w, c)).every((h) => h === 'A'), 'listed as A\'s', 60_000);
    await W.inSync(60_000);
    const fetches: AbortSignal[] = [];
    vi.spyOn(SideFiles.prototype, 'prefetchSideFiles').mockImplementation((_chat: string, _from: string, stop?: AbortSignal) => {
      fetches.push(stop!);
      return new Promise((done) => { stop!.addEventListener('abort', () => done({ ok: false, reason: 'stopped' } as never), { once: true }); });
    });
    const ui = new MeshDevicesUi(w.dev.B.svc);
    const push = onDevice('A', () => w.dev.A.svc.moveChatTo(w.id('B'), c, false, undefined, { press: 'push' }));
    await W.elapse(1_000, 100);
    const pull = onDevice('B', () => ui.continueHere({ chatId: c, press: 'pull' } as never));
    await W.elapse(3_000, 100);
    // (the press that asked last is cancelled first)
    await onDevice('B', async () => { await ui.cancelMove({ chatId: c, press: 'pull' }); });
    await W.elapse(1_000, 100);
    expect(fetches.map((f) => f.aborted)).toEqual([false]);
    await onDevice('A', async () => { w.dev.A.svc.cancelMove(c, 'push'); });
    await W.elapse(1_000, 100);
    expect(fetches.map((f) => f.aborted)).toEqual([true]);
    let done = false; const all = Promise.all([push, pull]).finally(() => { done = true; });
    await W.until(() => done, 'both answered', 400_000, 500); await all;
  }, 300_000);
});

describe('"Move to" whose start request is lost on the link', () => {
  async function moving(lost: { requestsFor?: number; answersFor?: number }) {
    const w = await world(); const c = `claude-code:${randomUUID()}`; w.run.A.add(c);
    await say(w, 'A', c, '«1»');
    await W.until(async () => (await hostsSeen(w, c)).every((h) => h === 'A'), 'listed as A\'s', 60_000);
    await W.inSync(60_000);
    let from: number | null = null;
    const asked = new Set<string>();
    const during = (ms: number | undefined): boolean => ms !== undefined && from !== null && W.clock.now() - from < ms;
    const serve = ChatMover.prototype.serve;
    vi.spyOn(ChatMover.prototype, 'serve').mockImplementation(async function (this: ChatMover, by, a) {
      if (a.role === 'yours') { from ??= W.clock.now(); asked.add(a.id); if (during(lost.requestsFor)) return; }
      return serve.call(this, by, a);
    });
    const proto = ChatMover.prototype as unknown as { reply(to: string, a: { id: string }): void };
    const reply = proto.reply;
    vi.spyOn(proto, 'reply').mockImplementation(function (this: ChatMover, to, a) { if (!(asked.has(a.id) && during(lost.answersFor))) reply.call(this, to, a); });
    let starts = 0;
    const real = w.run.B.add.bind(w.run.B); w.run.B.add = (x: string) => { if (!w.run.B.has(x)) starts++; return real(x); };
    let told: unknown;
    const q = onDevice('A', () => w.dev.A.svc.moveChatTo(w.id('B'), c, false, undefined, { press: 'push' })).then((r) => { told = r.ok ? 'ok' : r.reason; });
    await W.until(() => told !== undefined, 'answered', 400_000, 500); await q;
    await W.elapse(10_000, 500);
    return { told, starts, ids: asked.size, running: NAMES.filter((x) => w.run[x].has(c)) };
  }

  it('is asked again until the other computer has it, and starts the chat once', async () => {
    const m = await moving({ requestsFor: 40_000 });
    expect([m.told, m.running, m.starts, m.ids]).toEqual(['ok', ['B'], 1, 1]);
  }, 300_000);
  it('whose answers are lost: the same request again, so the chat still starts once', async () => {
    const m = await moving({ answersFor: 40_000 });
    expect([m.told, m.running, m.starts, m.ids]).toEqual(['ok', ['B'], 1, 1]);
  }, 300_000);
  it('that never arrives ends as "could not start" there', async () => {
    const m = await moving({ requestsFor: 10 * 60_000 });
    expect([m.told, m.running]).toEqual(['cannot-start', []]);
  }, 300_000);
});

describe('several chats moving at once between the same devices', () => {
  const seeds = Array.from({ length: Number(process.env.MOVE_SEEDS ?? 2) }, (_, i) => Number(process.env.MOVE_FROM ?? 1) + i);
  it.each(seeds)('seed %i: every chat ends where its own move put it, whole, and runs exactly once', async (seed) => {
    const r = rng(seed); const w = await world();
    // (its own dice: which files are slow to arrive, which fetches break off and who presses Cancel when do not change what else a seed does)
    const slowDisk = rng(seed + 7_000_003); const cut = rng(seed + 9_000_011); const cancel = rng(seed + 11_000_027); const shut = rng(seed + 13_000_049);
    const chats = Array.from({ length: 4 }, () => `claude-code:${randomUUID()}`);
    const typed = new Set<string>();
    const host = new Map<string, string>(); const said = new Map<string, string[]>(); const trail: string[] = [];
    let n = 0;
    for (const c of chats) { host.set(c, 'A'); w.run.A.add(c); said.set(c, [`«${++n}»`]); await say(w, 'A', c, `«${n}»`); }
    await W.until(async () => { for (const c of chats) if ((await hostsSeen(w, c)).some((h) => h !== 'A')) return false; return true; }, 'all list all', 60_000);
    for (let round = 0; round < 4; round++) {
      // something is said in every chat, sometimes with a file attached
      for (const c of chats) {
        const at = host.get(c)!; const mark = `«${++n}»`; let extra = '';
        if (r(3) === 0) {
          const up = path.join(w.dev[at].dir, `upload-${n}`); fs.mkdirSync(up, { recursive: true }); extra = path.join(up, `${n}-shot.png`); const bytes = Buffer.from([1, 2, 3, n % 250]); fs.writeFileSync(extra, bytes);
          await onDevice(at, () => w.dev[at].svc.keepAttachments(c, [extra]));
          (w.needs.get(c) ?? w.needs.set(c, new Map()).get(c)!).set(extra, bytes);
        }
        said.get(c)!.push(mark); await say(w, at, c, mark, extra);
        if (extra) fs.rmSync(path.dirname(extra), { recursive: true });
      }
      await W.inSync(60_000);
      // some rounds receive slowly: a little, about as long as one press waits, or past every limit
      disk.ms = [0, 0, 0, 5_000, 45_000, 100_000, 400_000][slowDisk(7)];
      // two to four chats move at the same moment, asked on the computer that runs them, the one they go to, or a third
      const moving = chats.filter(() => r(4) !== 0); const plans = moving.map((c) => {
        const from = host.get(c)!; const to = NAMES.filter((x) => x !== from)[r(2)]; const by = NAMES[r(3)];
        const lacks = r(6) === 0; if (lacks) w.lacks[to].add(c); if (r(4) === 0) w.slow.set(c, 30_000);
        return { c, from, to, by, lacks };
      });
      // some fetches break off halfway (made again by itself: never more than two in a row for one chat)
      for (const p of plans) if (cut(5) === 0) disk.fail.set(p.c, 1 + cut(2));
      // and Cancel is pressed at a random moment of some moves; `binding`: the program was still running where it was, so nothing was handed over yet
      const cancels = new Map<string, { after: number; at?: number; binding?: boolean }>(plans.filter(() => cancel(4) === 0).map((p) => [p.c, { after: [200, 1_000, 4_000, 12_000, 40_000, 130_000, 260_000][cancel(7)] }]));
      // and some chats are closed by their person at a random moment of their move, on any of the three computers
      const closes = new Map<string, { after: number; on: string; at?: number }>(plans.filter((p) => !cancels.has(p.c) && !p.lacks && shut(4) === 0).map((p) => [p.c, { after: [200, 1_000, 4_000, 6_000, 12_000, 40_000, 130_000, 260_000][shut(8)], on: NAMES[shut(3)] }]));
      // typing where the chat runs, while its files are on their way, is taken
      disk.during = async (c) => {
        const p = plans.find((x) => x.c === c); if (!p || !w.run[p.from].has(c) || !w.pressed.has(c) || typed.has(`${round} ${c}`)) return;
        typed.add(`${round} ${c}`);
        expect(w.dev[p.from].svc.sendHeld(c), `${trail.join('\n')}\n${c.slice(-4)} takes a message on ${p.from} while its files come`).toBeNull();
        const mark = `«${++n}»`; said.get(c)!.push(mark); await say(w, p.from, c, mark);
      };
      // as the screen does: "still arriving" is asked again, and until the move goes through the chat runs where it was
      const press = async (p: (typeof plans)[number]) => {
        w.pressed.set(p.c, W.clock.now());
        const x = cancels.get(p.c); let over = false; const id = `press-${++n}`;
        // (the screen says it again while the call is out: continue-wait.ts)
        const tell = (): void => { if (!over) { void onDevice(p.by, async () => w.dev[p.by].svc.cancelMove(p.c, id)); W.clock.setTimeout(tell, 200); } };
        const z = closes.get(p.c);
        // (what the app's close does: the program ends where it runs, and the close is noted for the other computers)
        if (z) W.clock.setTimeout(() => { if (over) return; z.at = W.clock.now(); const at = NAMES.find((d) => w.run[d].has(p.c)) ?? p.from; const open = w.opens[at].peek(`app-${p.c}`) ?? `open-${++n}`; for (const d of NAMES) w.run[d].delete(p.c); void onDevice(z.on, () => w.dev[z.on].svc.userClosedChat(p.c, open)); }, z.after);
        if (x) W.clock.setTimeout(() => { if (over) return; x.at = W.clock.now(); x.binding = w.run[p.from].has(p.c); tell(); }, x.after);
        try {
          for (let i = 0; ; i++) {
            const a = await w.wait(p.by, () => w.dev[p.by].svc.moveChatTo(w.id(p.to), p.c, false, undefined, { press: id }));
            if (a.ok || a.reason !== 'chat-arriving' || i >= 60 || x?.at !== undefined || z?.at !== undefined) return a;
            // (where the files could not all be had beforehand, after giving up or when the old computer lacks one itself, it may be handed over and not started yet)
            const on = NAMES.filter((d) => w.run[d].has(p.c)); const gaveUp = W.clock.now() - w.pressed.get(p.c)! >= GAVE_UP_MS || disk.ms >= 45_000;
            expect(on, `${trail.join('\n')}\n${p.c.slice(-4)} ${p.from}->${p.to} "still arriving"`).toEqual(gaveUp && !on.includes(p.from) ? on.filter((d) => d === p.to) : [p.from]);
            await W.elapse(10_000, 1_000);
          }
        } finally { over = true; }
      };
      const answers = await Promise.all(plans.map(press));
      plans.forEach((p, i) => trail.push(`round ${round}: ${p.c.slice(-4)} ${p.from}->${p.to} asked on ${p.by}${p.lacks ? ' (lacks model)' : ''} ${JSON.stringify(answers[i])}`));
      for (const p of plans) { w.lacks[p.to].delete(p.c); w.slow.delete(p.c); }
      disk.ms = 0; disk.fail.clear(); disk.during = null; w.pressed.clear();
      await W.elapse(20_000, 1_000); await W.inSync(60_000);
      // a chat closed while it moved runs nowhere until a person opens it; then they open it where it now is
      for (const p of plans) {
        if (closes.get(p.c)?.at === undefined) continue;
        expect(NAMES.filter((d) => w.run[d].has(p.c)), `${trail.join('\n')}\n${p.c.slice(-4)} closed ${JSON.stringify(closes.get(p.c))} runs nowhere`).toEqual([]);
        const at = (await hostsSeen(w, p.c))[0]; expect([p.from, p.to], trail.join('\n')).toContain(at);
        await w.wait(at, () => w.dev[at].svc.startChatHere(p.c)); host.set(p.c, at);
      }
      await W.until(() => plans.every((p, i) => closes.get(p.c)?.at !== undefined || !(answers[i] as { ok: boolean }).ok || w.run[p.to].has(p.c)), `every moved chat starts\n${trail.join('\n')}`, 900_000, 5_000);
      for (const [i, p] of plans.entries()) {
        const a = answers[i] as { ok: boolean; reason?: string };
        const x = cancels.get(p.c); const why = `${trail.join('\n')}\n${p.c.slice(-4)}: ${JSON.stringify(a)} ${JSON.stringify(x ?? {})}`;
        if (closes.get(p.c)?.at !== undefined) continue;
        if (x?.at === undefined) expect(a.ok, why).toBe(!p.lacks);
        else if (x.binding) expect(a.ok, `${why} cancelled while it still ran where it was`).toBe(false);
        if (a.ok) host.set(p.c, p.to);
        // handed over before the Cancel arrived: it has moved, and starts when it is opened
        else if (x && !x.binding && (await hostsSeen(w, p.c))[0] === p.to) { await w.wait(p.to, () => w.dev[p.to].svc.startChatHere(p.c)); host.set(p.c, p.to); }
      }
      for (const c of chats) {
        const at = host.get(c)!; const why = `${trail.join('\n')}\n${c.slice(-4)} should be on ${at}`;
        expect(await hostsSeen(w, c), why).toEqual([at, at, at]);
        expect(NAMES.filter((x) => w.run[x].has(c)), why).toEqual([at]);
        const text = fs.readFileSync(w.file(at, c), 'utf8'); const marks = [...new Set(text.match(/«\d+»/g) ?? [])];
        expect(marks, why).toEqual(said.get(c));
      }
      expect(w.missing, trail.join('\n')).toEqual([]);
      // and what a start went on without has arrived since
      for (const p of plans) for (const [at, bytes] of w.needs.get(p.c) ?? []) await W.until(async () => { const got = (await w.dev[host.get(p.c)!].svc.attachmentCopy(at, { chats: [p.c] }))?.copy; return !!got && fs.readFileSync(got).equals(bytes); }, `${path.basename(at)} arrives\n${trail.join('\n')}`, 900_000, 5_000);
    }
  }, 1_800_000);
});

describe('a slow disk on the device a chat moves to', () => {
  // (a write still waiting on the test's clock is let finish before the services stop)
  afterEach(async () => { resetDisk(); await W.elapse(400_000, 5_000); });
  const moveWithFile = async (ms: number) => {
    const w = await world(); const c = `claude-code:${randomUUID()}`; w.run.A.add(c);
    await say(w, 'A', c, '«1»');
    await W.until(async () => (await hostsSeen(w, c)).every((h) => h === 'A'), 'listed as A\'s', 60_000);
    const up = path.join(w.dev.A.dir, 'upload'); fs.mkdirSync(up, { recursive: true }); const at = path.join(up, 'shot.png'); const bytes = Buffer.from([1, 2, 3, 4]); fs.writeFileSync(at, bytes);
    disk.ms = ms;   // before anything is attached, so B's own fetch in the background has not got it first
    await onDevice('A', () => w.dev.A.svc.keepAttachments(c, [at]));
    w.needs.set(c, new Map([[at, bytes]])); await say(w, 'A', c, '«2»', at); fs.rmSync(up, { recursive: true });
    await W.inSync(60_000);
        return { w, c, move: () => w.wait('A', () => w.dev.A.svc.moveChatTo(w.id('B'), c, false, undefined, { press: 'one-press' })) };
  };
  it('a short wait: one press moves it, and it starts with the file attached to it', async () => {
    const { w, c, move } = await moveWithFile(20_000);
    expect(await move()).toEqual({ ok: true });
    expect([NAMES.filter((x) => w.run[x].has(c)), w.missing]).toEqual([['B'], []]);
  }, 300_000);
  it('a chat opened there just before, whose request was never answered, does not keep it "still arriving"', async () => {
    const { w, c, move } = await moveWithFile(0);
    disk.silent = c;
    const version = (await w.dev.B.svc.chats()).find((r) => r.chatId === c)!.mainVersion;
    onDevice('B', () => w.dev.B.svc.watchChat(w.id('A'), version!));
    await W.elapse(5_000, 1_000);
    expect(disk.silent, 'the opened chat asked').toBeNull();
    expect(await move()).toEqual({ ok: true });
    expect([NAMES.filter((x) => w.run[x].has(c)), w.missing]).toEqual([['B'], []]);
  }, 300_000);
  it.each(['A', 'B', 'C'])('closed on %s while its file is fetched: nothing moves and nothing starts', async (on) => {
    const { w, c } = await moveWithFile(20_000);
    let answer: unknown;
    const moving = onDevice('A', () => w.dev.A.svc.moveChatTo(w.id('B'), c)).then((r) => { answer = r; });
    await W.elapse(5_000, 500);
    for (const d of NAMES) w.run[d].delete(c);
    await onDevice(on, () => w.dev[on].svc.userClosedChat(c, 'open-1'));
    await W.until(() => answer !== undefined, 'answered', 600_000, 1_000); await moving;
    await W.elapse(120_000, 2_000);
    // closed on the pressing computer: the person's own act needs no words. Closed elsewhere: the press says it did not work
    expect([answer, NAMES.filter((x) => w.run[x].has(c))]).toEqual([{ ok: false, reason: on === 'A' ? 'cancelled' : 'error' }, []]);
    expect(await hostsSeen(w, c)).toEqual(['A', 'A', 'A']);
  }, 300_000);
  it('a long one: "still arriving" with the chat left where it was, and it moves once the file is there', async () => {
    const { w, c, move } = await moveWithFile(90_000);
    expect(await move()).toEqual({ ok: false, reason: 'chat-arriving' });
    // nothing has changed yet: A still runs it, and giving up here would cancel the move
    expect([NAMES.filter((x) => w.run[x].has(c)), await hostsSeen(w, c)]).toEqual([['A'], ['A', 'A', 'A']]);
    await W.elapse(90_000, 1_000);
    expect(await move()).toEqual({ ok: true });
    expect([NAMES.filter((x) => w.run[x].has(c)), w.missing]).toEqual([['B'], []]);
  }, 400_000);
  it('a very long one: after a few minutes one press moves AND starts it, and the file arrives afterwards', async () => {
    const { w, c, move } = await moveWithFile(400_000);
    let answer = await move(); let presses = 1;
    // "still arriving" leaves the chat where it was until the files are given up on; then it is handed over and waited for there
    while (!answer.ok && presses < 40) { expect(answer.reason).toBe('chat-arriving'); expect(NAMES.filter((x) => w.run[x].has(c) && x !== 'A')).toEqual([]); await W.elapse(10_000, 1_000); answer = await move(); presses++; }
    expect(answer).toEqual({ ok: true });
    // no second press (this stand-in's start looks for the file, so it takes a moment more)
    await W.until(() => w.run.B.has(c), 'it runs on B', 120_000, 1_000);
    expect(NAMES.filter((x) => w.run[x].has(c))).toEqual(['B']);
    const [at, bytes] = [...w.needs.get(c)!][0];
    disk.ms = 0;
    await W.until(async () => { const got = (await w.dev.B.svc.attachmentCopy(at, { chats: [c] }))?.copy; return !!got && fs.readFileSync(got).equals(bytes); }, 'the file arrives', 900_000, 5_000);
  }, 600_000);
});

describe('a chat started on another device, then moved', () => {
  const start = async (w: World): Promise<string> => {
    w.newChat = `claude-code:${randomUUID()}`;
    const folder = path.join(w.dev.A.dir, 'notes'); fs.mkdirSync(folder, { recursive: true });
    const r = await w.wait('B', () => w.dev.B.svc.newChats!.start(w.id('A'), 'request0000000001', { kind: 'claude-code', project: null, model: 'sonnet', provider: null, preset: null, effort: 'high', fast: false, mode: 'plan' }));
    expect(r).toMatchObject({ ok: true, chatId: w.newChat });
    await W.elapse(10_000, 500);
    return w.newChat;
  };
  it('after its first message: it arrives whole where it is sent', async () => {
    const w = await world(); const c = await start(w);
    await say(w, 'A', c, '«1»'); await W.inSync(60_000);
    await W.until(async () => (await hostsSeen(w, c)).every((h) => h === 'A'), 'listed as A\'s', 60_000);
    // the last thing said is still only in the file when the move is asked for
    fs.appendFileSync(w.file('A', c), Buffer.concat([cc.user('«2» please', { sessionId: sidOf(c), cwd: os.tmpdir() }), cc.block('r-2', 'end_turn', 'text', { sessionId: sidOf(c) }), cc.turnDuration()]));
    expect(await w.wait('B', () => w.dev.B.svc.moveChatTo(w.id('B'), c))).toEqual({ ok: true });
    expect(NAMES.filter((x) => w.run[x].has(c))).toEqual(['B']);
    expect(fs.readFileSync(w.file('B', c), 'utf8')).toContain('«1»');
    expect(fs.readFileSync(w.file('B', c), 'utf8')).toContain('«2»');
  }, 300_000);
  it('before its first message: refused, and it goes on running where it is', async () => {
    const w = await world(); const c = await start(w);
    expect(await w.wait('B', () => w.dev.B.svc.moveChatTo(w.id('B'), c))).toEqual({ ok: false, reason: 'error' });
    await W.elapse(20_000, 1_000);
    expect(NAMES.filter((x) => w.run[x].has(c))).toEqual(['A']);
    expect(await hostsSeen(w, c)).toEqual(['A', 'A', 'A']);
    // and once something is said, it moves like any other
    await say(w, 'A', c, '«1»'); await W.inSync(60_000);
    expect(await w.wait('B', () => w.dev.B.svc.moveChatTo(w.id('B'), c))).toEqual({ ok: true });
    expect(fs.readFileSync(w.file('B', c), 'utf8')).toContain('«1»');
  }, 300_000);
});
