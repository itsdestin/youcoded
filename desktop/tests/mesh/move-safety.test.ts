// What happens to the old device's session once a chat is another device's: it is ended, not started again, and a start that hangs is given up.
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HandOver, ensureRunning } from '../../src/main/mesh/move-follow';
import type { MoveHostApp } from '../../src/main/mesh/move-bridge';
import { makeHostPort } from '../../src/main/mesh/watch/host-port';
import { tmp } from './helpers';

const B = 'bb'.repeat(16);
const CHAT = 'claude-code:abc';
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function app() {
  const st = { session: true, endFails: 0, ended: 0 };
  const a: MoveHostApp = { hasSession: () => st.session, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, canStart: async () => null,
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
  const deps = (a: MoveHostApp, h: HandOver) => ({ app: () => a, factsOf: async () => ({ cwd: '/p', runtime: 'claude-code' as const, model: null, provider: null }), sessionIdOf: () => 'x', stillMine: async () => !h.handedTo(CHAT) });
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
  const facts = async () => ({ cwd: '/p', runtime: 'claude-code' as const, model: null, provider: null });
  it('is given up after the limit and reported failed, and a later caller is not stuck behind it either', async () => {
    const { a, st } = app(); st.session = false; const ch = 'claude-code:hung1';
    const hung = ensureRunning({ app: () => a, factsOf: () => new Promise(() => undefined), sessionIdOf: () => 'x', stillMine: async () => true, limitMs: 5000 }, ch);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await hung).toBe(false);
    const later = ensureRunning({ app: () => a, factsOf: facts, sessionIdOf: () => 'x', stillMine: async () => true, limitMs: 5000 }, ch);   // joins the same start, with its own limit
    await vi.advanceTimersByTimeAsync(5001);
    expect(await later).toBe(false); expect(st.session).toBe(false);
  });
  it('ends a session that comes up late for a chat that is no longer this device\'s', async () => {
    const { a, st } = app(); st.session = false; let mine = true; let release!: () => void; const ch = 'claude-code:late1';
    a.startSession = () => new Promise((r) => { release = () => { st.session = true; r(true); }; });
    const first = ensureRunning({ app: () => a, factsOf: facts, sessionIdOf: () => 'x', stillMine: async () => mine, limitMs: 5000 }, ch);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await first).toBe(false);
    mine = false; release(); await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(st.session).toBe(false));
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

describe('a second open while a slow start is still under way', () => {
  it('joins the start that is running (after the first caller gave up waiting) instead of starting the chat again', async () => {
    const { a, st } = app(); st.session = false; let starts = 0;
    a.startSession = async () => { starts++; await new Promise((r) => setTimeout(r, 150)); st.session = true; return true; };
    const d = { app: () => a, factsOf: async () => ({ cwd: '/p', runtime: 'claude-code' as const, model: null, provider: null }), sessionIdOf: () => 'x', stillMine: async () => true, limitMs: 30 };
    const first = ensureRunning(d, 'claude-code:h12');
    await vi.advanceTimersByTimeAsync(40);
    expect(await first).toBe(false);                          // the first caller waited its limit
    const second = ensureRunning({ ...d, limitMs: 1000 }, 'claude-code:h12');   // joins the running start, with a limit of its own
    await vi.advanceTimersByTimeAsync(300);
    expect(starts).toBe(1); expect(await second).toBe(true);
  });
});

describe('a retry of a hand-over whose end failed', () => {
  it('looks at the log again and does not end the session when the chat is this device\'s again', async () => {
    const { a, st } = app(); st.endFails = 1; const tm = timers(); const dir = tmp('handover-'); const calls: string[] = []; let hostHere = false;
    const h = new HandOver({ dir, app: () => a, initiated: () => true, hold: () => calls.push('hold'), release: () => calls.push('release'), openWatch: async () => true, setTimeout: tm.setTimeout, hostIsHere: async () => hostHere });
    await h.learned(CHAT, B, { record: true });
    expect(st.session).toBe(true);
    hostHere = true;                                           // the chat came back while the end kept failing
    await h.forgetHanded(CHAT);                                // ...because this device deliberately took it back (takeOver clears the memory)
    tm.q.shift()!.fn();
    await vi.waitFor(() => expect(calls).toContain('release'));
    expect(st.session).toBe(true); expect(st.ended).toBe(0);
    expect(fs.readdirSync(dir).filter((n) => !n.startsWith('handed-'))).toEqual([]);   // the note is gone
  });
});

describe('a hand-over while this device\'s own copy of the log still names it', () => {
  it('ends the session and keeps the memory, because a lagging log is not the chat coming back', async () => {
    const { a, st } = app(); st.endFails = 1; const tm = timers(); const dir = tmp('handover-'); const calls: string[] = [];
    const h = new HandOver({ dir, app: () => a, initiated: () => true, hold: () => calls.push('hold'), release: () => calls.push('release'), openWatch: async () => true, setTimeout: tm.setTimeout, hostIsHere: async () => true /* the log has not received the other device's entry */ });
    await h.learned(CHAT, B, { record: true });
    tm.q.shift()!.fn();
    await vi.waitFor(() => expect(calls).toContain('release'));
    expect(st.session).toBe(false); expect(st.ended).toBe(1); expect(h.handedTo(CHAT)).toBe(B);
  });
  it('also ends it at the next start, with the memory file read before the note is finished', async () => {
    const { a, st } = app(); const dir = tmp('handover-');
    const first = new HandOver({ dir, app: () => a, initiated: () => true, hold: () => undefined, release: () => undefined, openWatch: async () => true, hostIsHere: async () => true });
    st.endFails = 1; await first.learned(CHAT, B, { record: true }); first.close();
    const next = new HandOver({ dir, app: () => a, initiated: () => true, hold: () => undefined, release: () => undefined, openWatch: async () => true, hostIsHere: async () => true });
    await next.resume();
    expect(st.session).toBe(false); expect(next.handedTo(CHAT)).toBe(B);
  });
});

// run 10 (draft carry): the window that did not press Move must learn the id of the new watch tab, so its old tab's typed text can go there.
describe('the window that lost the chat is told the old tab and the new tab', () => {
  it('the hand-over passes the id of the session it ended to the watch opener', async () => {
    const { a } = app(); const ended: string[] = []; const asked: Array<[number | null, string | undefined]> = [];
    const withId: MoveHostApp = { ...a, endSession: async () => { await a.endSession(CHAT); return { windowId: 1, sessionId: 'old-tab' }; } };
    const h = new HandOver({ dir: tmp('handover-'), app: () => withId, initiated: () => false, hold: () => undefined, release: () => undefined, openWatch: async (_c, w, s) => { asked.push([w, s]); return true; } });
    await h.learned(CHAT, B); void ended;
    expect(asked).toEqual([[1, 'old-tab']]);
  });
});
