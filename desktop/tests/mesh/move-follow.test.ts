// What a device does when a chat it RUNS has moved away, and how a chat that is its own gets started (move follow-ups, Destin 2026-12-07).
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { HandOver, ensureRunning, withOnDemandStart } from '../../src/main/mesh/move-follow';
import type { MoveHostApp } from '../../src/main/mesh/move-bridge';
import { startWatching, K, type HostSessionPort } from '../../src/main/mesh/watch';
import { settle, watchWorld } from './watch-world';
import { tmp } from './helpers';
import { makeMoveHost } from '../../src/main/mesh-move-host';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';

const CHAT = 'claude-code:abc';
function app(o: { session?: boolean; endFails?: boolean } = {}) {
  const st = { session: o.session ?? true, endFails: o.endFails ?? false, ended: 0, order: [] as string[] };
  const a: MoveHostApp = {
    hasSession: () => st.session,
    replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    endSession: async () => { if (st.endFails) { st.endFails = false; throw new Error('killed'); } st.order.push('end'); st.session = false; st.ended++; return { windowId: 7 }; },
    canStart: async () => null, startSession: async () => true,
  };
  return { a, st };
}
function handOver(dir: string, a: MoveHostApp, o: { initiated?: boolean; opens?: Array<[string, number | null]>; st?: { order: string[] } } = {}) {
  const holds: string[] = []; const releases: string[] = [];
  const h = new HandOver({
    dir, app: () => a, initiated: () => o.initiated ?? false,
    hold: (c) => { holds.push(c); o.st?.order.push('hold'); }, release: (c) => { releases.push(c); },
    openWatch: async (c, w) => { o.opens?.push([c, w]); return true; },
  });
  return { h, holds, releases };
}

describe('a device whose chat moved to another device stops running it', () => {
  it('says the app ended the session of a chat that left, and only when there was one', async () => {
    const told: string[] = [];
    for (const session of [true, false]) {
      const { a } = app({ session });
      const h = new HandOver({ dir: tmp('handover-'), app: () => a, initiated: () => false, hold: () => undefined, release: () => undefined, openWatch: async () => true, ended: () => told.push(String(session)) });
      await h.learned(CHAT, 'bb'.repeat(16));
    }
    expect(told).toEqual(['true']);
  });

  it('a move by a third device (or Continue here elsewhere while this one is on): new messages are refused, the session ends, and the window that showed it watches the chat on its new device', async () => {
    const { a, st } = app(); const opens: Array<[string, number | null]> = [];
    const { h, holds, releases } = handOver(tmp('handover-'), a, { opens, st });
    await h.learned(CHAT, 'bb'.repeat(16));
    expect(st.order).toEqual(['hold', 'end']);                 // no new input can reach the old session once the move is known
    expect(holds).toEqual([CHAT]); expect(releases).toEqual([CHAT]);
    expect(opens).toEqual([[CHAT, 7]]);                        // the same window, in place
  });
  it('the note it wrote first is gone when it is done', async () => {
    const dir = tmp('handover-'); const { a } = app();
    await handOver(dir, a).h.learned(CHAT, 'bb'.repeat(16));
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
  });
  it('H1: a move this device\'s own window made ends the session too (a closed popup or a failed open must never leave it running); the window opens the other device\'s copy itself', async () => {
    const { a, st } = app(); const opens: Array<[string, number | null]> = [];
    await handOver(tmp('handover-'), a, { initiated: true, opens }).h.learned(CHAT, 'bb'.repeat(16));
    expect(st.ended).toBe(1); expect(opens).toEqual([]);
  });
  it('H1: the hold is kept until the session is really gone, and let go after', async () => {
    const { a, st } = app(); const order: string[] = [];
    const h = new HandOver({ dir: tmp('handover-'), app: () => a, initiated: () => false, hold: () => order.push('hold'), release: () => order.push(st.session ? 'release-too-early' : 'release'), openWatch: async () => true });
    await h.learned(CHAT, 'bb'.repeat(16));
    expect(order).toEqual(['hold', 'release']);
  });
  it('H1: a window that cannot open the other device\'s copy leaves the session ended and the note gone', async () => {
    const dir = tmp('handover-'); const { a, st } = app();
    const h = new HandOver({ dir, app: () => a, initiated: () => false, hold: () => undefined, release: () => undefined, openWatch: async () => false });
    await h.learned(CHAT, 'bb'.repeat(16));
    expect(st.ended).toBe(1); expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('a chat with no live session here needs nothing ended (and no window is touched)', async () => {
    const { a, st } = app({ session: false }); const opens: Array<[string, number | null]> = [];
    await handOver(tmp('handover-'), a, { opens }).h.learned(CHAT, 'bb'.repeat(16));
    expect(st.ended).toBe(0); expect(opens).toEqual([]);
  });
  it('a device that was OFF when the chat moved does the same when it learns of it later', async () => {
    const { a, st } = app();
    const h = handOver(tmp('handover-'), a).h;
    // (it learns when it comes back online and reads the control log: the same call)
    await h.learned(CHAT, 'bb'.repeat(16));
    expect(st.ended).toBe(1);
  });
  it('killed after the end failed: the note is kept and the next start finishes it', async () => {
    const dir = tmp('handover-'); const first = app({ endFails: true });
    const firstRun = handOver(dir, first.a).h;
    await firstRun.learned(CHAT, 'bb'.repeat(16)); firstRun.close();
    expect(fs.readdirSync(dir)).toHaveLength(1);               // the note survived the kill
    // a new run of the app: its session is still around (or restored), and the note is finished
    const opens: Array<[string, number | null]> = [];
    const second = app();
    await handOver(dir, second.a, { opens }).h.resume();
    expect(second.st.ended).toBe(1); expect(opens).toEqual([[CHAT, 7]]); expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('a damaged note is dropped, never trusted', async () => {
    const dir = tmp('handover-'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(`${dir}/${'a'.repeat(40)}.json`, 'not json');
    const { a, st } = app();
    await handOver(dir, a).h.resume();
    expect(st.ended).toBe(0); expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('starting a chat that is this device\'s', () => {
  const deps = (a: MoveHostApp) => ({ app: () => a, factsOf: async () => ({ cwd: '/p', runtime: 'claude-code' as const, model: null, provider: null }), sessionIdOf: () => 'abc', stillMine: async () => true });
  it('starts it once even when asked twice at the same time, and does nothing when it already runs', async () => {
    const start = vi.fn(async () => true); const { a, st } = app({ session: false });
    a.startSession = async () => { st.session = true; return start(); };
    const d = deps(a);
    await Promise.all([ensureRunning(d, CHAT), ensureRunning(d, CHAT)]);
    expect(start).toHaveBeenCalledTimes(1);
    await ensureRunning(d, CHAT); expect(start).toHaveBeenCalledTimes(1);
  });
  it('says no when the app cannot start it', async () => {
    const { a } = app({ session: false }); a.startSession = async () => false;
    expect(await ensureRunning(deps(a), CHAT)).toBe(false);
  });
});

describe('after a move, a first message from another device just works', () => {
  it('the device that opens the chat on the target starts it there, and its message is delivered once', async () => {
    const w = await watchWorld(['target', 'asker']);
    const V = 'chat-1'; const host = w.devs.target.chat;
    // the chat is the target's by the control log (its claim) but nothing runs yet
    let running = false; let starts = 0;
    const base = { hostEntryOf: () => (running ? 'claim-1' : null), open: (v: string) => host.open(v), call: (p: never, v: string, c: string, pl: unknown) => host.call(p, v, c, pl), note: host.note.bind(host) } as unknown as HostSessionPort;
    const port = withOnDemandStart(base, { chatOf: () => CHAT, hosted: () => 'claim-1', ensure: async () => { if (!running) { starts++; running = true; } return 'run' as const; } });
    w.devs.target.watching = startWatching({ link: w.devs.target.link, port, isMember: () => true, nameOf: () => 'asker', clock: w.clock, bootId: 'boot-target-2', appVersion: '1.0.0', beatMs: 1000 });
    const p = w.devs.asker.watching.client.watch(w.devs.target.hex, V);
    await settle();
    expect(p.state).toBe('live'); expect(starts).toBe(1);        // opening the chat started it; no "no longer has this chat open"
    const sent = await p.sendText('hello', 'send-1');
    expect(sent.state).toBe('sent');
    await settle();
    expect(host.calls.filter((c) => c.channel === 'session:claude-control')).toHaveLength(1);   // delivered once
    expect(starts).toBe(1);
  });
  it('a person opening a chat whose last start failed starts it again; a view only looking does not', async () => {
    const asked: string[] = [];
    const base = { hostEntryOf: () => 'e', open: async () => ({ ok: true as const, reply: null }), call: async () => null };
    const port = withOnDemandStart(base, { chatOf: () => CHAT, hosted: () => 'claim-1', failed: () => true, ensure: async (_c, by) => { asked.push(by.act); return 'run' as const; } });
    await (port.open as (v: string, wake?: boolean) => Promise<unknown>)('v', false);
    expect(asked).toEqual([]);
    await (port.open as (v: string, wake?: boolean) => Promise<unknown>)('v', true);
    expect(asked).toEqual(['open']);
  });
  it('when the target cannot start it the watcher is told the chat is gone, not left waiting', async () => {
    const w = await watchWorld(['target', 'asker']);
    const host = w.devs.target.chat;
    const base = { hostEntryOf: () => null, open: (v: string) => host.open(v), call: (p: never, v: string, c: string, pl: unknown) => host.call(p, v, c, pl) } as unknown as HostSessionPort;
    const port = withOnDemandStart(base, { chatOf: () => CHAT, hosted: () => 'claim-1', ensure: async () => 'down' as const });
    w.devs.target.watching = startWatching({ link: w.devs.target.link, port, isMember: () => true, nameOf: () => 'asker', clock: w.clock, bootId: 'boot-target-3', appVersion: '1.0.0', beatMs: 1000 });
    const p = w.devs.asker.watching.client.watch(w.devs.target.hex, 'chat-1');
    await settle();
    expect(p.state).not.toBe('live'); expect(host.openCalls).toBe(0);
    void K;
  });
});

describe('H2: a start that is under way when the move is learned never leaves a session behind', () => {
  const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
  // a build from before "only a person starts a chat" (watch protocol 2) never starts one, and is told why instead of being left with "not sent"
  it('an older build is told to update when its ask would have needed a start', async () => {
    const w = await watchWorld(['target', 'asker']);
    const host = w.devs.target.chat;
    const base = { hostEntryOf: () => null, open: (v: string) => host.open(v), call: (p: never, v: string, c: string, pl: unknown) => host.call(p, v, c, pl) } as unknown as HostSessionPort;
    const asked: boolean[] = [];
    const port = withOnDemandStart(base, { chatOf: () => CHAT, hosted: () => 'claim-1', ensure: async (_c, by) => { asked.push(!!by.old); return by.old ? 'too-old' as const : 'down' as const; } });
    w.devs.target.watching = startWatching({ link: w.devs.target.link, port, isMember: () => true, nameOf: () => 'asker', clock: w.clock, bootId: 'boot-target-4', appVersion: '1.0.0', beatMs: 1000 });
    w.devs.asker.watching.client.options.proto = 2;
    const p = w.devs.asker.watching.client.watch(w.devs.target.hex, 'chat-1');
    await settle();
    expect(asked).toEqual([true]);
    expect(p.state).toBe('update-needed');
  });

  it('the hand-over waits for the start, then ends what it brought up', async () => {
    const { a, st } = app({ session: false }); const g = gate(); let mine = true;
    a.startSession = async () => { await g.p; st.session = true; return true; };
    const run = ensureRunning({ app: () => a, factsOf: async () => ({ cwd: '/p', runtime: 'claude-code' as const, model: null, provider: null }), sessionIdOf: () => 'abc', stillMine: async () => mine }, CHAT);
    await new Promise((r) => setTimeout(r, 5));
    mine = false;                                                      // the log now names another device
    const done = handOver(tmp('handover-'), a).h.learned(CHAT, 'bb'.repeat(16));
    await new Promise((r) => setTimeout(r, 5)); g.open();
    await done; await run;
    expect(st.session).toBe(false); expect(st.ended).toBeGreaterThanOrEqual(1);
  });
  it('a start that finds the log no longer names this device after the session came up ends it at once', async () => {
    const { a, st } = app({ session: false }); let calls = 0;
    a.startSession = async () => { st.session = true; return true; };
    const ok = await ensureRunning({ app: () => a, factsOf: async () => ({ cwd: '/p', runtime: 'claude-code' as const, model: null, provider: null }), sessionIdOf: () => 'abc', stillMine: async () => (++calls < 2) }, CHAT);
    expect(ok).toBe(false); expect(st.session).toBe(false);
  });
  it('the loser of two moves (the log names the other device before the start) never starts', async () => {
    const { a } = app({ session: false }); const start = vi.fn(async () => true); a.startSession = start;
    expect(await ensureRunning({ app: () => a, factsOf: async () => ({ cwd: '/p', runtime: 'claude-code' as const, model: null, provider: null }), sessionIdOf: () => 'abc', stillMine: async () => false }, CHAT)).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });
  it('an on-demand start runs the same checks as a move and refuses by name (project, sign-in, model)', async () => {
    for (const why of ['project-missing', 'signed-out', 'model-missing'] as const) {
      const { a } = app({ session: false }); const start = vi.fn(async () => true); a.startSession = start; a.canStart = async () => why;
      expect(await ensureRunning({ app: () => a, factsOf: async () => ({ cwd: '/p', runtime: 'claude-code' as const, model: null, provider: null }), sessionIdOf: () => 'abc', stillMine: async () => true }, CHAT)).toBe(false);
      expect(start).not.toHaveBeenCalled();
    }
  });
});

describe('a session that is ended for a move', () => {
  const end = async (holdWaiting: (id: string) => Promise<void>) => {
    const did: string[] = [];
    bindMeshHost({ sessionIdForChat: () => 's', chatIdForSession: () => null } as never);
    const app = makeMoveHost({ busy: () => ({ reply: false, waiting: false }), providerOf: () => null, ownerOf: () => 7,
      holdWaiting: async (id: string) => { await holdWaiting(id); did.push(`kept ${id}`); }, destroySession: async (id: string) => { did.push(`ended ${id}`); return true; } } as never);
    const r = await app.endSession('claude-code:c').then(() => 'ok', () => 'failed');
    return { r, did };
  };
  it('has its waiting messages kept before the session they live in goes', async () => {
    expect(await end(async () => undefined)).toEqual({ r: 'ok', did: ['kept s', 'ended s'] });
  });
  it('is not ended when they cannot be kept', async () => {
    expect(await end(async () => { throw new Error('disk'); })).toEqual({ r: 'failed', did: [] });
  });
});
