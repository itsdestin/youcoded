// What the one-chat simulator (random-moves-sim.ts) cannot see: SEVERAL chats moving at once between the same devices, a file attached to a message around a move, a program slow to come up,
// a device that lacks the model, and a chat started on another device and moved before and after its first message. REAL services; the stand-in keeps one app per device.
//   MOVE_SEEDS=50 npx vitest run tests/mesh/move-together.test.ts      (from desktop/) for more rounds
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost, type MoveHostApp } from '../../src/main/mesh/move-bridge';
import { deviceNow, onDevice, tagDevices } from './random-moves-sim';
import { serviceWorld, type SDev } from './service-world';

/** How long (on the test's clock) a file beside a chat takes to be received and written here. Given up on, like the real fetch, when its caller stops waiting. */
const disk = vi.hoisted(() => ({ ms: 0 }));
vi.mock('../../src/main/mesh/side-files/transfer', async (orig) => {
  const real = await orig<typeof import('../../src/main/mesh/side-files/transfer')>();
  return { ...real, fetchBundle: async (a: Parameters<typeof real.fetchBundle>[0]) => {
    if (disk.ms && a.want) {
      const gave = await new Promise<boolean>((done) => { W.clock.setTimeout(() => done(false), disk.ms); a.signal?.addEventListener('abort', () => done(true), { once: true }); });
      if (gave) return { ok: false as const, reason: 'cancelled' as const };
    }
    return real.fetchBundle(a);
  } };
});

const NAMES = ['A', 'B', 'C'];
/** A move stops waiting for a chat's files this long after the first press (service.ts): only then may it start without one. */
const GAVE_UP_MS = 4 * 60_000;
let W: ReturnType<typeof serviceWorld>;
beforeEach(() => { tagDevices(); });
afterEach(async () => { bindMeshHost(null); bindMoveHost(null); await W?.stopAll(); vi.restoreAllMocks(); });

const rng = (seed: number): ((n: number) => number) => { let a = seed >>> 0; return (n) => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n); }; };

interface World {
  dev: Record<string, SDev>; run: Record<string, Set<string>>; id: (d: string) => string; file: (d: string, chat: string) => string;
  /** chats a device refuses for lack of their model; how long a device's next start of a chat takes; attachments a chat must have when it starts */
  lacks: Record<string, Set<string>>; slow: Map<string, number>; needs: Map<string, Map<string, Buffer>>; missing: string[];
  wait: <T>(d: string, p: () => Promise<T>) => Promise<T>; newChat?: string; pressed: Map<string, number>;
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
  const w: World = {
    dev, id, run: { A: new Set(), B: new Set(), C: new Set() }, lacks: { A: new Set(), B: new Set(), C: new Set() }, slow: new Map(), needs: new Map(), missing: [], pressed: new Map(),
    // where the chat's file is on that device (the engine places it under the project's folder); a chat not there yet is written where the fixtures write
    file: (d, chat) => {
      const there = (fs.readdirSync(dev[d].claudeDir, { recursive: true, encoding: 'utf8' }) as string[]).find((f) => f.endsWith(`${sidOf(chat)}.jsonl`)); if (there) return path.join(dev[d].claudeDir, there);
      const dir = path.join(dev[d].claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${sidOf(chat)}.jsonl`);
    },
    wait: async (d, p) => { let done = false; const q = onDevice(d, p).finally(() => { done = true; }); await W.until(() => done, 'the call answers', 400_000, 500); return q; },
  };
  const running = (): Set<string> => w.run[deviceNow()];
  bindMeshHost({ sessionIdForChat: (c: string) => (running().has(c) ? `app-${c}` : null), chatIdForSession: (s: string) => (running().has(s.slice(4)) ? s.slice(4) : null), instanceOf: () => null,
    open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined } as never);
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

describe('several chats moving at once between the same devices', () => {
  const seeds = Array.from({ length: Number(process.env.MOVE_SEEDS ?? 2) }, (_, i) => Number(process.env.MOVE_FROM ?? 1) + i);
  it.each(seeds)('seed %i: every chat ends where its own move put it, whole, and runs exactly once', async (seed) => {
    const r = rng(seed); const w = await world();
    // (its own dice: which files are slow to arrive does not change what a seed does)
    const slowDisk = rng(seed + 7_000_003);
    const chats = Array.from({ length: 4 }, () => `claude-code:${randomUUID()}`);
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
      // as the screen does: "still arriving" is asked again, and until the move goes through the chat runs where it was
      const press = async (p: (typeof plans)[number]) => {
        w.pressed.set(p.c, W.clock.now());
        for (let i = 0; ; i++) {
          const a = await w.wait(p.by, () => w.dev[p.by].svc.moveChatTo(w.id(p.to), p.c));
          if (a.ok || a.reason !== 'chat-arriving' || i >= 60) return a;
          expect(NAMES.filter((x) => w.run[x].has(p.c)), `${trail.join('\n')}\n${p.c.slice(-4)} ${p.from}->${p.to} "still arriving"`).toEqual([p.from]);
          await W.elapse(10_000, 1_000);
        }
      };
      const answers = await Promise.all(plans.map(press));
      plans.forEach((p, i) => trail.push(`round ${round}: ${p.c.slice(-4)} ${p.from}->${p.to} asked on ${p.by}${p.lacks ? ' (lacks model)' : ''} ${JSON.stringify(answers[i])}`));
      for (const p of plans) { w.lacks[p.to].delete(p.c); w.slow.delete(p.c); }
      disk.ms = 0;
      await W.elapse(20_000, 1_000); await W.inSync(60_000);
      await W.until(() => plans.every((p, i) => !(answers[i] as { ok: boolean }).ok || w.run[p.to].has(p.c)), `every moved chat starts\n${trail.join('\n')}`, 900_000, 5_000);
      for (const [i, p] of plans.entries()) {
        const a = answers[i] as { ok: boolean; reason?: string };
        expect(a.ok, `${trail.join('\n')}\n${p.c.slice(-4)}: ${JSON.stringify(a)}`).toBe(!p.lacks);
        if (a.ok) host.set(p.c, p.to);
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
  afterEach(async () => { disk.ms = 0; await W.elapse(400_000, 5_000); });
  const moveWithFile = async (ms: number) => {
    const w = await world(); const c = `claude-code:${randomUUID()}`; w.run.A.add(c);
    await say(w, 'A', c, '«1»');
    await W.until(async () => (await hostsSeen(w, c)).every((h) => h === 'A'), 'listed as A\'s', 60_000);
    const up = path.join(w.dev.A.dir, 'upload'); fs.mkdirSync(up, { recursive: true }); const at = path.join(up, 'shot.png'); const bytes = Buffer.from([1, 2, 3, 4]); fs.writeFileSync(at, bytes);
    disk.ms = ms;   // before anything is attached, so B's own fetch in the background has not got it first
    await onDevice('A', () => w.dev.A.svc.keepAttachments(c, [at]));
    w.needs.set(c, new Map([[at, bytes]])); await say(w, 'A', c, '«2»', at); fs.rmSync(up, { recursive: true });
    await W.inSync(60_000);
        return { w, c, move: () => w.wait('A', () => w.dev.A.svc.moveChatTo(w.id('B'), c)) };
  };
  it('a short wait: one press moves it, and it starts with the file attached to it', async () => {
    const { w, c, move } = await moveWithFile(20_000);
    expect(await move()).toEqual({ ok: true });
    expect([NAMES.filter((x) => w.run[x].has(c)), w.missing]).toEqual([['B'], []]);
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
    // every "still arriving" leaves the chat where it was
    while (!answer.ok && presses < 40) { expect([answer.reason, NAMES.filter((x) => w.run[x].has(c))]).toEqual(['chat-arriving', ['A']]); await W.elapse(10_000, 1_000); answer = await move(); presses++; }
    expect(answer).toEqual({ ok: true });
    // no second press (this stand-in's start looks for the file, so it takes a moment more)
    await W.until(() => w.run.B.has(c), 'it runs on B', 120_000, 1_000);
    expect(NAMES.filter((x) => w.run[x].has(c))).toEqual(['B']);
    const [at, bytes] = [...w.needs.get(c)!][0];
    disk.ms = 0;
    await W.until(async () => { const got = (await w.dev.B.svc.attachmentCopy(at, { chats: [c] }))?.copy; return !!got && fs.readFileSync(got).equals(bytes); }, 'the file arrives', 900_000, 5_000);
  }, 600_000);
});

describe('a slow disk on the device a chat moves to', () => {
  // (a write still waiting on the test's clock is let finish before the services stop)
  afterEach(async () => { disk.ms = 0; await W.elapse(400_000, 5_000); });
  const moveWithFile = async (ms: number) => {
    const w = await world(); const c = `claude-code:${randomUUID()}`; w.run.A.add(c);
    await say(w, 'A', c, '«1»');
    await W.until(async () => (await hostsSeen(w, c)).every((h) => h === 'A'), 'listed as A\'s', 60_000);
    const up = path.join(w.dev.A.dir, 'upload'); fs.mkdirSync(up, { recursive: true }); const at = path.join(up, 'shot.png'); const bytes = Buffer.from([1, 2, 3, 4]); fs.writeFileSync(at, bytes);
    disk.ms = ms;   // before anything is attached, so B's own fetch in the background has not got it first
    await onDevice('A', () => w.dev.A.svc.keepAttachments(c, [at]));
    w.needs.set(c, new Map([[at, bytes]])); await say(w, 'A', c, '«2»', at); fs.rmSync(up, { recursive: true });
    await W.inSync(60_000);
        return { w, c, move: () => w.wait('A', () => w.dev.A.svc.moveChatTo(w.id('B'), c)) };
  };
  it('a short wait: one press moves it, and it starts with the file attached to it', async () => {
    const { w, c, move } = await moveWithFile(20_000);
    expect(await move()).toEqual({ ok: true });
    expect([NAMES.filter((x) => w.run[x].has(c)), w.missing]).toEqual([['B'], []]);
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
    // every "still arriving" leaves the chat where it was
    while (!answer.ok && presses < 40) { expect([answer.reason, NAMES.filter((x) => w.run[x].has(c))]).toEqual(['chat-arriving', ['A']]); await W.elapse(10_000, 1_000); answer = await move(); presses++; }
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
