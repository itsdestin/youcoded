// A chat moves to ONE device, never runs on two, and nobody is told "moved" when it did not move (the running device grants one move at a time, a session that will not end
// keeps refusing messages, a hung start is given up, a hand-over is remembered until the log shows it).
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatMover, GROUP_MOVE, type MoveRefusal, type MoveTargetPort } from '../../src/main/mesh/move-chat';
import { HandOver, ensureRunning } from '../../src/main/mesh/move-follow';
import type { MoveHostApp } from '../../src/main/mesh/move-bridge';
import { makeHostPort } from '../../src/main/mesh/watch/host-port';
import { tmp } from './helpers';

const A = 'aa'.repeat(16); const B = 'bb'.repeat(16); const C = 'cc'.repeat(16); const D = 'dd'.repeat(16);
const CHAT = 'claude-code:abc';
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const run = async <T>(p: Promise<T>, ms = 60_000): Promise<T> => { const r = p.then((v) => v, (e) => e); await vi.advanceTimersByTimeAsync(ms); return r; };

class World {
  host = A; members = new Set([A, B, C, D]); movers = new Map<string, ChatMover>();
  drop: Array<(kind: string, to: string, from: string) => boolean> = [];
  takeOvers: string[] = []; runs = new Set<string>();
  add(me: string, mutate: Partial<MoveTargetPort> = {}, opts: { tries?: number; waitMs?: number } = {}): ChatMover {
    const port: MoveTargetPort = {
      runsHere: () => this.runs.has(me), replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, hostNow: async () => this.host, alwaysAllow: async () => false,
      takeOver: async () => { this.takeOvers.push(me); this.host = me; return { ok: true }; },
      precheck: async () => null, notes: async () => [], ...mutate,
    };
    const m = new ChatMover({
      self: me, port, nameOf: () => 'Dev', isMember: (h) => this.members.has(h), waitMs: opts.waitMs ?? 6000, tries: opts.tries ?? 3, hostOf: async () => this.host,
      setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; },
      link: { sendLive: ({ kind, body, to }) => {
        const dest = (to as Buffer).toString('hex');
        if (!this.movers.has(dest)) return false;
        if (this.drop.some((d) => d(kind, dest, me))) return true;
        queueMicrotask(() => { void this.movers.get(dest)!.onFrame({ group: GROUP_MOVE, header: { kind, from: Buffer.from(me, 'hex') }, body } as never).catch(() => undefined); });
        return true;
      } },
    });
    this.movers.set(me, m); return m;
  }
}
const ask = (o: { id: string; role: 'take' | 'hold' | 'release' | 'cancel'; from?: string; ref?: string }) => ({ chat: CHAT, check: false, from: A, at: Date.now(), prov: '-', ref: '-', ...o });

describe('two moves of one chat at the same time', () => {
  it('the running device grants one move at a time, so the second asker is refused busy and only one is told moved', async () => {
    const w = new World(); w.runs.add(A); const a = w.add(A); const d = w.add(D); w.add(B); w.add(C, { hostNow: async () => A });
    const [r1, r2] = await run(Promise.all([a.move(B, CHAT), d.move(C, CHAT)])) as Array<{ ok: boolean; reason?: string }>;
    expect([r1.ok, r2.ok].filter(Boolean)).toHaveLength(1);
    expect(w.takeOvers).toEqual([B]);
  });
  it('a target whose take-over lost to another entry in the log answers stale, never ok', async () => {
    const w = new World(); const sent: unknown[] = [];
    const lone = new ChatMover({ self: B, port: { runsHere: () => false, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, hostNow: async () => w.host, alwaysAllow: async () => false, takeOver: async () => { w.host = C; return { ok: true }; }, precheck: async () => null, notes: async () => [] },
      isMember: () => true, setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, link: { sendLive: ({ body }) => { sent.push(body); return true; } } });
    await lone.serve(A, ask({ id: 'req10001', role: 'take', from: A }));
    expect(sent).toEqual([expect.objectContaining({ ok: false, reason: 'stale' })]);
  });
});

describe('the hold on new messages during a move', () => {
  it('is renewed for as long as the asker waits, including while it waits for a cancel to be answered', async () => {
    const w = new World(); w.runs.add(A); const a = w.add(A);
    w.add(B, { takeOver: () => new Promise(() => undefined) });
    w.drop.push((kind, to) => kind === 'move.answer' && to === A);
    const p = a.move(B, CHAT); void p.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(a.sendHeld(CHAT)).not.toBeNull();
  });
});

describe('a replayed request', () => {
  it('that named no running device is refused stale when the chat is now another device\'s', async () => {
    const w = new World(); const b = w.add(B); w.host = C;
    await b.serve(A, ask({ id: 'req00004', role: 'take', from: '-' }));
    expect(w.takeOvers).toEqual([]); expect(w.host).toBe(C);
  });
});

function app() {
  const st = { session: true, endFails: 0, ended: 0 };
  const a: MoveHostApp = { hasSession: () => st.session, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, canStart: async () => null, alwaysAllow: async () => false,
    endSession: async () => { if (st.endFails > 0) { st.endFails--; throw new Error('teardown failed'); } st.session = false; st.ended++; return { windowId: 1 }; }, startSession: async () => { st.session = true; return true; } };
  return { a, st };
}
const timers = () => { const q: Array<{ fn: () => void; ms: number; live: boolean }> = []; return { q, setTimeout: (fn: () => void, ms: number) => { const t = { fn, ms, live: true }; q.push(t); return { cancel: () => { t.live = false; } }; } }; };

describe('a session that will not end after the chat moved', () => {
  it('keeps refusing messages for the chat, and ends the session on a later try, only then letting the hold go', async () => {
    const { a, st } = app(); st.endFails = 2; const tm = timers(); const calls: string[] = [];
    const h = new HandOver({ dir: tmp('handover-'), app: () => a, initiated: () => false, hold: () => calls.push('hold'), release: () => calls.push('release'), openWatch: async () => true, setTimeout: tm.setTimeout });
    await h.learned(CHAT, B);
    expect(st.session).toBe(true); expect(calls).toEqual(['hold']);          // still refusing, never released
    expect(tm.q.filter((t) => t.live)).toHaveLength(1);
    tm.q.shift()!.fn(); await vi.advanceTimersByTimeAsync(0);
    expect(st.session).toBe(true); expect(calls).toEqual(['hold', 'hold']);  // held again (renewed)
    tm.q.shift()!.fn(); await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(calls).toEqual(['hold', 'hold', 'hold', 'release']));
    expect(st.session).toBe(false);
  });
  it('waits longer between tries, up to ten seconds', async () => {
    const { a, st } = app(); st.endFails = 99; const tm = timers();
    const h = new HandOver({ dir: tmp('handover-'), app: () => a, initiated: () => false, hold: () => undefined, release: () => undefined, openWatch: async () => true, setTimeout: tm.setTimeout });
    await h.learned(CHAT, B);
    for (let i = 0; i < 6; i++) { tm.q.shift()!.fn(); await vi.advanceTimersByTimeAsync(0); }
    expect(tm.q.map((t) => t.ms)).toEqual([10_000]);
    h.close(); expect(tm.q[0].live).toBe(false);
  });
});

describe('a chat handed to another device', () => {
  const deps = (a: MoveHostApp, h: HandOver) => ({ app: () => a, factsOf: async () => ({ cwd: '/p', runtime: 'claude', model: null, provider: null }), sessionIdOf: () => 'x', stillMine: async () => !h.handedTo(CHAT) });
  it('is not started again here while this device\'s own copy of the log still names it, and the memory survives a restart', async () => {
    const { a, st } = app(); const dir = tmp('handover-');
    const h = new HandOver({ dir, app: () => a, initiated: () => true, hold: () => undefined, release: () => undefined, openWatch: async () => true });
    await h.learned(CHAT, B, { record: true });
    expect(h.handedTo(CHAT)).toBe(B);
    expect(await ensureRunning(deps(a, h), CHAT)).toBe(false); expect(st.session).toBe(false);
    const again = new HandOver({ dir, app: () => a, initiated: () => true, hold: () => undefined, release: () => undefined, openWatch: async () => true });
    await again.resume();
    expect(again.handedTo(CHAT)).toBe(B);
    await again.forgetHanded(CHAT);
    expect(again.handedTo(CHAT)).toBeNull(); expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('a start that never finishes', () => {
  it('is given up after the limit, reported failed, and a later start is not stuck behind it', async () => {
    const { a, st } = app(); st.session = false;
    const hung = ensureRunning({ app: () => a, factsOf: () => new Promise(() => undefined), sessionIdOf: () => 'x', stillMine: async () => true, limitMs: 5000 }, CHAT);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await hung).toBe(false);
    const later = ensureRunning({ app: () => a, factsOf: async () => ({ cwd: '/p', runtime: 'claude', model: null, provider: null }), sessionIdOf: () => 'x', stillMine: async () => true, limitMs: 5000 }, CHAT);
    expect(await later).toBe(true); expect(st.session).toBe(true);
  });
  it('ends a session that comes up late for a chat that is no longer this device\'s', async () => {
    const { a, st } = app(); st.session = false; let mine = true; let release!: () => void;
    a.startSession = () => new Promise((r) => { release = () => { st.session = true; r(true); }; });
    const first = ensureRunning({ app: () => a, factsOf: async () => ({ cwd: '/p', runtime: 'claude', model: null, provider: null }), sessionIdOf: () => 'x', stillMine: async () => mine, limitMs: 5000 }, CHAT);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await first).toBe(false);
    mine = false; release(); await vi.advanceTimersByTimeAsync(0);
    expect(st.session).toBe(false);
  });
});

describe('an @-mention in typed text from a watching device', () => {
  it('is checked like the other sends: a file outside what the chat may read delivers nothing', async () => {
    const calls: unknown[] = []; const outside = tmp('outside-'); fs.writeFileSync(`${outside}/secret.txt`, 'x');
    const port = makeHostPort({ app: () => ({ sessionIdForChat: () => 'host-1', chatIdForSession: () => 'claude-code:c', open: async () => ({ ok: true }), projectDir: () => tmp('proj-'), attachmentRoots: () => [], call: async (_p: unknown, channel: string, payload: unknown) => { calls.push({ channel, payload }); return { status: 'done' }; } }) as never, chatOfVersion: () => 'claude-code:c', hostEntryOfChat: () => 'claim' });
    await expect(port.call({ deviceId: 'd', name: 'P' } as never, 'v1', 'session:claude-control', { kind: 'send-text', text: `read @${outside}/secret.txt`, sendId: 's1' })).rejects.toBeTruthy();
    expect(calls).toEqual([]);
  });
});
