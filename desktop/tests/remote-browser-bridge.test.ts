// The phone/browser side of remote access (src/renderer/remote-shim.ts): what the page sends, holds back and re-asks,
// what it tells the screen about the computer's answers, terminal and conversation state. Fake WebSocket, no jsdom.
// Signing in and noticing a dead connection live in remote-browser-connection.test.ts.
import { describe, expect, it, afterEach, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { isolateGlobals } from './helpers/remote-shim-rig';
import { openPage, closePage, type Page } from './helpers/remote-browser-rig';
import { responseOutcome, REJECT_ON_NOT_OK, MESSAGE_KIND } from '../src/renderer/remote-shim';
import { readSource } from './helpers/guard-scope';

isolateGlobals();
afterEach(closePage);

const src = (rel: string) => readSource(fileURLToPath(new URL(rel, import.meta.url)));
const claude = () => (globalThis as any).claude;

describe('what the page tells a person about the computer\'s answers', () => {
  it('a refused change or a failed refresh reaches the caller as a failure, while reading stays a value', () => {
    // Without this the phone showed a success tick for a password change the host refused, and the Unpair row
    // vanished while the device kept full access.
    for (const ch of ['remote:set-password', 'remote:set-config', 'remote:devices:rename', 'remote:devices:unpair', 'provider:refresh-catalog']) {
      expect(REJECT_ON_NOT_OK.has(ch)).toBe(true);
      expect(responseOutcome(ch, { ok: false, error: 'x' })).toBe('failure');
    }
    expect(responseOutcome('remote:get-config', { enabled: true })).toBe('value');
    expect(responseOutcome('provider:refresh-catalog', { added: 0, failed: [] })).toBe('value');
  });

  it('every fire-and-forget channel is classified, so nothing silently queues for replay', () => {
    const shim = src('../src/renderer/remote-shim.ts');
    const fired = [...shim.matchAll(/\bfire(?:OrSay)?\('([^']+)'/g)].map((m) => m[1]);
    expect(fired).toContain('session:input');       // the scan finds real channels, so an empty result cannot pass
    expect(fired.filter((c) => !MESSAGE_KIND[c])).toEqual([]);
    for (const c of ['session:input', 'native:retry', 'native:interrupt', 'ui:action', 'handoff:begin', 'handoff:force']) {
      expect(MESSAGE_KIND[c]).toBe('user-action');
    }
    // Both bridges answer "can I send?", so the composer never has to know which one it holds.
    expect(src('../src/renderer/components/InputBar.tsx')).toContain('window.claude.session.canSend?.() === false');
    expect(src('../src/main/preload.ts')).toContain('canSend: () => true');
  });
});

describe('messages sent before the page is signed in', () => {
  it('actions wait for no one: they fail at once and are never replayed, while reads queue until sign-in', async () => {
    const page = await openPage({ fake: ['setTimeout', 'clearTimeout'] });
    const connecting = page.shim.connect('pw', false);
    const ws = page.latest();
    expect(claude().session.canSend()).toBe(false);
    const timers = vi.getTimerCount();
    const tok = { checkoutId: 'x', sessionId: 's', draftRevision: 1 };
    const offline = [
      claude().session.handoff.force('attempt', true, 'original'),
      ...[{ kind: 'identity' }, { kind: 'remove', itemId: 'r' }, { kind: 'send-now', itemId: 'r' }, { kind: 'checkout', itemId: 'r', token: tok },
        { kind: 'ack', token: tok }, { kind: 'cancel', token: tok }, { kind: 'stop' }, { kind: 'clear' }].map((a) => claude().session.queue.action('s', a)),
    ];
    for (const p of offline) await expect(p).rejects.toThrow(/connection|offline|unavailable/i);
    claude().session.sendInput('s', 'typed while offline\r');
    expect(vi.getTimerCount()).toBe(timers);        // a rejected action keeps no request timeout alive
    const read = claude().skills.list();
    expect(ws.sent).toEqual([]);
    ws.open();
    // The sign-in bypasses the queue; a browser page also asks for the session list with it.
    expect(ws.types()).toEqual(['auth', 'session:list']);
    ws.receive({ type: 'auth:ok', token: 'tok', platform: 'browser' });
    await connecting;
    expect(claude().session.canSend()).toBe(true);
    const flushed = ws.types();
    expect(flushed).toContain('skills:list');
    for (const t of ['handoff:force', 'session:queue-action', 'session:input']) expect(flushed).not.toContain(t);
    page.answer(ws, 'skills:list', []);
    await expect(read).resolves.toEqual([]);
  });

  it('a phone waits for a compaction as long as it may take, instead of calling it failed after 30 seconds', async () => {
    const page = await openPage({ fake: ['setTimeout', 'clearTimeout'] });
    const ws = await page.signIn();
    const answer = claude().native.compact('s');
    const failed = vi.fn();
    answer.catch(failed);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(failed).not.toHaveBeenCalled();
    page.answer(ws, 'native:compact', { ok: true });
    await expect(answer).resolves.toEqual({ ok: true });
  });

  it('says so when Stop, Retry or Keep going is pressed while disconnected', async () => {
    await openPage({ events: 'visible' });
    const notices: string[] = [];
    (globalThis as any).addEventListener('youcoded:notice', (e: CustomEvent<{ message: string }>) => notices.push(e.detail.message));
    for (const press of ['interrupt', 'retry', 'continueTurn']) claude().native[press]('s');
    expect(notices).toHaveLength(3);
    expect(new Set(notices).size).toBe(1);
    expect(notices[0]).toMatch(/not connected/i);
  });

  it('a queued request whose caller was already told it failed is dropped at replay', async () => {
    // Otherwise an action you were told did not happen could happen minutes later, when the phone reconnected.
    const page = await openPage({ fake: ['Date'] });
    page.shim.connect('pw', false);
    const ws = page.latest();
    claude().skills.list().catch(() => {});
    vi.setSystemTime(Date.now() + 31_000);          // past the 30 s request timeout
    claude().commands.list().catch(() => {});
    ws.open();
    ws.receive({ type: 'auth:ok', token: 'tok', platform: 'browser' });
    await Promise.resolve();
    const types = ws.types();
    expect(types).toContain('commands:list');
    expect(types).not.toContain('skills:list');
  });

  it('holds at most the newest 256, oldest dropped with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = await openPage();
    page.shim.connect('pw', false);
    const ws = page.latest();
    for (let i = 0; i < 300; i++) claude().skills.list();
    ws.open();
    ws.receive({ type: 'auth:ok', token: 't', platform: 'browser' });
    await vi.waitFor(() => expect(ws.sentOf('skills:list')).toHaveLength(256));
    // The counter is the third part of the id; a random per-page tag follows it, so the last part is not the counter.
    const n = (m: any) => Number(String(m.id).split(':')[2]);
    const ids = ws.sentOf('skills:list').map(n);
    expect(ids.every((id, i) => i === 0 || id === ids[i - 1] + 1)).toBe(true);   // in order, none skipped
    expect(ids.at(-1)).toBe(n(ws.sentOf('session:list').at(-1)) - 1);             // the newest survived (ids are handed out in call order)
    expect(warn).toHaveBeenCalled();
  });

  it('a failed attempt on a remote computer does not leak its queue into the fallback connection', async () => {
    const page = await openPage();
    const remote = page.shim.connectToHost('100.64.1.100', 9900, 'remote-pw');
    await vi.waitFor(() => expect(page.Sock.instances.length).toBeGreaterThan(0));
    const remoteWs = page.latest();
    remoteWs.open();
    claude().skills.list().catch(() => {});
    claude().skills.list().catch(() => {});
    const count = page.Sock.instances.length;
    remoteWs.receive({ type: 'auth:failed', reason: 'bad-password' });
    await remote.catch(() => {});
    await vi.waitFor(() => expect(page.Sock.instances.length).toBeGreaterThan(count));
    const fallback = page.latest();
    fallback.open();
    fallback.receive({ type: 'auth:ok', token: 'local-tok', platform: 'browser' });
    await vi.waitFor(() => expect(fallback.types()).toContain('auth'));
    expect(fallback.types()).toEqual(['auth', 'session:list']);
  });
});

describe('what a request puts on the wire', () => {
  it('new-session size, send outcomes and permission answers carry the right values', async () => {
    const page = await openPage({ globals: { innerWidth: 360, innerHeight: 780 } });
    const ws = await page.signIn({ platform: 'browser' });
    const { saveProgramSize } = await import('../src/renderer/components/terminal-hidden-size');

    // A new session starts at the size this screen's terminals last had, unless the window changed or the caller chose.
    const create = (extra = {}) => {
      claude().session.create({ name: 'n', cwd: '/x', skipPermissions: false, ...extra }).catch(() => {});
      return ws.sentOf('session:create').at(-1).payload;
    };
    saveProgramSize(47, 41);
    expect(create()).toMatchObject({ cols: 47, rows: 41 });
    expect(create({ cols: 100, rows: 30 })).toMatchObject({ cols: 100, rows: 30 });
    (globalThis as any).innerHeight = 360;                                   // the phone was turned
    const turned = create();
    expect([turned.cols, turned.rows]).toEqual([undefined, undefined]);

    // The device that answers a permission must not be told "answered on the computer" about its own answer.
    const seen: string[] = [];
    claude().on.hookEvent((e: any) => seen.push(e.payload._requestId));
    const resolved = (id: string) => ({ type: 'hook:event', payload: { type: 'PermissionResolved', sessionId: 's1', payload: { _requestId: id }, timestamp: 1 } });
    const answer = claude().session.respondToPermission('mine', { decision: { behavior: 'allow' } });
    ws.receive(resolved('mine')); ws.receive(resolved('theirs'));
    expect(seen).toEqual(['theirs']);
    page.answer(ws, 'permission:respond', true);
    await expect(answer).resolves.toBe(true);
    ws.receive(resolved('mine'));                                            // a later copy (a replay) is no longer ours to hide
    expect(seen).toEqual(['theirs', 'mine']);
  });

  it('pushes from the computer reach subscribers, and a theme change made here goes out', async () => {
    const page = await openPage();
    const ws = await page.signIn();
    const themes: any[] = [], lives: any[] = [], modes: any[] = [], late: any[] = [], first: any[] = [];
    const off = claude().appearance.onSync((p: any) => themes.push(p));
    ws.receive({ type: 'appearance:sync', payload: { theme: 'meadow-mist' } });
    off();
    ws.receive({ type: 'appearance:sync', payload: { theme: 'midnight' } });
    expect(themes).toEqual([{ theme: 'meadow-mist' }]);
    claude().appearance.broadcast({ theme: 'golden' });
    expect(ws.sentOf('appearance:broadcast').map((m) => m.payload)).toEqual([{ theme: 'golden' }]);

    claude().on.sessionSummary((p: any) => first.push(p));
    ws.receive({ type: 'session:summary', payload: { summaries: { s1: { working: true } } } });
    claude().on.sessionSummary((p: any) => late.push(p));
    expect([first.length, late.length]).toEqual([1, 1]);                     // a late subscriber is told the latest at once

    const offLive = claude().on.sessionLive((l: any) => lives.push(String(l?.kind)));
    claude().on.sessionPermissionMode((sid: string, m: string) => modes.push([sid, m]));
    ws.receive({ type: 'session:live', payload: { sessionId: 's1', kind: 'queue', queue: [] } });
    ws.receive({ type: 'session:permission-mode', payload: { sessionId: 's1', mode: 'plan' } });
    ws.receive({ type: 'session:live', payload: null });                     // malformed: ignored, not thrown
    offLive();
    ws.receive({ type: 'session:live', payload: { sessionId: 's1', kind: 'model', model: 'x' } });
    expect(lives).toEqual(['queue']);
    expect(modes).toEqual([['s1', 'plan']]);
  });
});

describe('the terminal on the phone', () => {
  const output = (ws: any, sessionId: string, data: string, offset: number, epoch = 'e1') =>
    ws.receive({ type: 'pty:output', payload: { sessionId, data, epoch, offset } });
  const listen = (sessionId: string, withReset = false) => {
    const seen: string[] = [];
    if (withReset) claude().on.ptyResetForSession(sessionId, () => seen.push('<RESET>'));
    claude().on.ptyOutputForSession(sessionId, (d: string) => seen.push(d));
    return seen;
  };
  /** What App does for each conversation: ask the computer to fill it; the answer lets live terminal frames through. */
  async function openIt(page: Page, ws: any, sessionId: string, answer: Record<string, unknown> = {}, req: object = {}) {
    const pending = claude().session.open({ sessionId, ...req });
    const ask = ws.sentOf('session:open').at(-1);
    ws.receive({ type: 'session:open:response', id: ask.id, payload: { ok: true, epoch: 'E', headSeq: 0, resume: 'page', before: [], page: null, after: [], facts: { working: false }, ...answer } });
    await pending;
    return ask;
  }
  const boot = async () => { const page = await openPage({ fake: ['setTimeout', 'clearTimeout'] }); return { page, ws: await page.signIn() }; };

  it('keeps early frames in order per conversation, draws overlaps once, resets on a new buffer, and forgets a closed conversation', async () => {
    const { page, ws } = await boot();
    const early = listen('s9');
    output(ws, 's9', 'too early', 0);                                        // not opened on this connection: dropped
    await openIt(page, ws, 's9');
    output(ws, 's9', 'now', 0);
    expect(early).toEqual(['now']);
    await openIt(page, ws, 's1'); await openIt(page, ws, 's2');
    output(ws, 's1', 'old ', 0);
    ws.receive({ type: 'pty:reset', payload: { sessionId: 's1', epoch: 'e2' } });
    output(ws, 's1', 'fresh', 0, 'e2');
    output(ws, 's2', 'two', 0);
    const s1: string[] = [];
    claude().on.ptyResetForSession('s1', () => s1.push('<RESET>'));
    expect(s1).toEqual([]);                                                  // the reset listener alone does not drain
    claude().on.ptyOutputForSession('s1', (d: string) => s1.push(d));
    expect(s1).toEqual(['old ', '<RESET>', 'fresh']);
    expect(listen('s2')).toEqual(['two']);                                   // per conversation
    output(ws, 's1', 'new buffer', 0, 'e3');                                 // a frame from another epoch resets first
    expect(s1.slice(3)).toEqual(['<RESET>', 'new buffer']);

    const s3 = listen('s3');
    await openIt(page, ws, 's3', { pty: { epoch: 'E', offset: 0, data: 'hello world', reset: false } });
    output(ws, 's3', 'o world!!', 4, 'E'); output(ws, 's3', 'hello', 0, 'E');   // only the new "!!" is drawn
    expect(s3).toEqual(['hello world', '!!']);

    await openIt(page, ws, 's4');
    output(ws, 's4', 'abc', 0);                                              // waiting for a listener when the conversation is closed
    ws.receive({ type: 'session:destroyed', payload: { sessionId: 's4', exitCode: 0 } });
    output(ws, 's4', 'ghost', 3);
    expect(listen('s4')).toEqual([]);
  });

  it('the answer to an open carries the screen so far; the early terminal-only answer draws before the chat has loaded', async () => {
    const { page, ws } = await boot();
    const a = listen('a', true);
    await openIt(page, ws, 'a', { pty: { epoch: 'E', offset: 0, data: 'screen so far', reset: true } });
    output(ws, 'a', ' + live', 13, 'E');
    expect(a).toEqual(['<RESET>', 'screen so far', ' + live']);

    // Destin: "terminal view doesn't work until loading finishes": a small ptyOnly ask is answered first.
    const b = listen('b', true);
    const opening = claude().session.open({ sessionId: 'b' });
    const asks = ws.sentOf('session:open').slice(-2);
    const early = asks.find((m: any) => m.payload.ptyOnly === true), full = asks.find((m: any) => !m.payload.ptyOnly);
    ws.receive({ type: 'session:open:response', id: early.id, payload: { ok: true, ptyOnly: true, epoch: 'E', pty: { epoch: 'E', offset: 0, data: 'screen so far', reset: true } } });
    await vi.waitFor(() => expect(b).toEqual(['<RESET>', 'screen so far']));
    output(ws, 'b', ' + live', 13, 'E');
    ws.receive({ type: 'session:open:response', id: full.id, payload: { ok: true, epoch: 'E', headSeq: 0, resume: 'page', before: [], page: null, after: [], facts: {}, pty: { epoch: 'E', offset: 0, data: 'screen so far + live', reset: true } } });
    await opening;
    expect(b).toEqual(['<RESET>', 'screen so far', ' + live']);              // the later copy is never redrawn as a reset

    // Early answer lost or late: the open alone still draws, and a late early answer changes nothing.
    const c = listen('c');
    const opening2 = claude().session.open({ sessionId: 'c' });
    const [early2, full2] = [ws.sentOf('session:open').at(-2), ws.sentOf('session:open').at(-1)].sort((x: any) => (x.payload.ptyOnly ? -1 : 1));
    ws.receive({ type: 'session:open:response', id: full2.id, payload: { ok: true, epoch: 'E', headSeq: 0, resume: 'page', before: [], page: null, after: [], facts: {}, pty: { epoch: 'E', offset: 0, data: 'from the open', reset: false } } });
    await opening2;
    ws.receive({ type: 'session:open:response', id: early2.id, payload: { ok: true, ptyOnly: true, epoch: 'E', pty: { epoch: 'E', offset: 0, data: 'from the open', reset: false } } });
    expect(c).toEqual(['from the open']);
  });

  it('caps the waiting backlog at 256 KB, cutting the oldest at a line break (and keeping a tail with no line break)', async () => {
    const { page, ws } = await boot();
    await openIt(page, ws, 's1'); await openIt(page, ws, 's2');
    const replay = 'old-line\n'.repeat(40 * 1024);
    output(ws, 's1', replay, 0); output(ws, 's1', 'live', replay.length);
    const seen = listen('s1');
    expect(seen.reduce((n, d) => n + d.length, 0)).toBeLessThanOrEqual(256 * 1024);
    expect(seen.at(-1)).toBe('live');
    expect(seen[0].startsWith('old-line\n')).toBe(true);
    expect(replay.endsWith(seen[0])).toBe(true);                             // the TAIL of the replay survived
    output(ws, 's2', 'x'.repeat(300 * 1024) + '\n' + 'y'.repeat(10), 0);     // no nearby line break
    const total = listen('s2').reduce((n, d) => n + d.length, 0);
    expect(total).toBeGreaterThan(250 * 1024);
    expect(total).toBeLessThanOrEqual(256 * 1024);
  });

  it('a reconnect says how far each terminal drew, and where each conversation stood; unwatching and Refresh forget what they should', async () => {
    const { page, ws } = await boot();
    await openIt(page, ws, 's1', { epoch: 'E', headSeq: 7 }); await openIt(page, ws, 's2', { epoch: 'E', headSeq: 9 });
    claude().session.sendInput('s1', 'hi\r', undefined, 'send-1');
    output(ws, 's1', 'abc', 0); output(ws, 's1', 'de', 3); output(ws, 's2', 'zzzz', 0, 'e9');
    ws.receive({ type: 'pty:reset', payload: { sessionId: 's2', epoch: 'e10' } });

    // Unwatching tells the computer, drops frames still on the wire, and keeps the place for next time.
    const seen = listen('s1');
    const done = claude().session.unwatch('s1');
    expect(ws.sentOf('session:unwatch').at(-1).payload).toEqual({ sessionId: 's1' });
    page.answer(ws, 'session:unwatch', { ok: true });
    await expect(done).resolves.toEqual({ ok: true });
    output(ws, 's1', 'late', 5);
    expect(seen).toEqual(['abc', 'de']);

    // A later refill under another epoch must not change which epoch an earlier send is asked about.
    await openIt(page, ws, 's1', { epoch: 'NEW', headSeq: 7 });
    const asked = claude().session.sendOutcomes('s1', ['send-1', 'other']);
    await vi.waitFor(() => expect(ws.sentOf('session:send-outcomes')).toHaveLength(2));
    const reqs = ws.sentOf('session:send-outcomes');
    expect(reqs.map((r: any) => r.payload)).toEqual([{ sessionId: 's1', ids: ['send-1'], epoch: 'E' }, { sessionId: 's1', ids: ['other'] }]);
    for (const r of reqs) ws.receive({ type: 'session:send-outcomes:response', id: r.id, payload: { epoch: 'NEW', outcomes: Object.fromEntries(r.payload.ids.map((i: string) => [i, 'unknown'])) } });
    await expect(asked).resolves.toMatchObject({ outcomes: { 'send-1': 'unknown', other: 'unknown' } });

    const ws2 = await page.reconnect(ws);
    const r1 = await openIt(page, ws2, 's1'), r2 = await openIt(page, ws2, 's2');
    expect(r1.payload.have).toEqual({ epoch: 'NEW', seq: 7 });
    expect(r1.payload.pty).toEqual({ epoch: 'e1', units: 5 });
    expect(r2.payload.pty).toEqual({ epoch: 'e10', units: 0 });              // 0 after a reset

    // Refresh: every conversation, watched or not, takes a fresh page next time.
    const unw = claude().session.unwatch('s2');
    page.answer(ws2, 'session:unwatch', { ok: true });
    await unw;
    await claude().remote.rehydrate();
    expect((await openIt(page, ws2, 's1', {}, { fresh: true })).payload.have).toBeUndefined();
    expect((await openIt(page, ws2, 's2')).payload.have).toBeUndefined();
  });

  it('an old host that sends no epoch leaves offsets unreported, and pairing to another host forgets every position', async () => {
    const { page, ws } = await boot();
    await openIt(page, ws, 's1');
    ws.receive({ type: 'pty:output', payload: { sessionId: 's1', data: 'abc' } });
    expect(listen('s1')).toEqual(['abc']);
    const ws2 = await page.reconnect(ws);
    expect((await openIt(page, ws2, 's1')).payload.pty).toEqual({});

    await openIt(page, ws2, 's1');
    output(ws2, 's1', 'abc', 0);
    page.g.location.host = 'other-desktop:9900';
    const p = page.shim.connect('pw', false);
    const ws3 = page.latest();
    ws3.open();
    ws3.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
    await p;
    expect((await openIt(page, ws3, 's1')).payload.pty).toEqual({});
  });
});

describe('what the phone says about the conversation and the computer it is paired to', () => {
  const statusPage = () => openPage({ host: 'desk:9900', fake: ['setTimeout', 'clearTimeout'], events: 'visible' });
  /** What App does: subscribe late (after auth:ok), then report how each round of fills went. */
  function mountApp(phases: string[]) {
    const off = claude().on.remoteConversationStatus((s: { phase: string }) => phases.push(s.phase));
    claude().on.sessionCreated(() => {});
    return off;
  }

  it('walks restoring, complete, reconnecting across a drop, and tells the page to refill', async () => {
    const page = await statusPage();
    const ws1 = await page.signIn();
    const phases: string[] = [];
    mountApp(phases);
    expect(phases).toEqual(['restoring']);
    claude().remote.reportFill({ failed: 0 });
    const heard: number[] = [];
    window.addEventListener('youcoded:remote-reconnected', () => heard.push(1));
    ws1.close();
    expect(phases.at(-1)).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1000);
    page.latest().open();
    page.latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
    await Promise.resolve();
    expect(phases.at(-1)).toBe('restoring');
    claude().remote.reportFill({ failed: 0 });
    expect(phases).toEqual(['restoring', 'complete', 'reconnecting', 'restoring', 'complete']);
    expect(heard).toHaveLength(1);
  });

  it('a failed fill, a silent ten seconds, a stale report and an unsubscribe each end up where a person would expect', async () => {
    const page = await statusPage();
    await page.signIn();
    const phases: string[] = [];
    const off = mountApp(phases);
    claude().remote.reportFill({ failed: 1 });
    expect(phases.at(-1)).toBe('incomplete');
    off();
    claude().remote.reportFill({ failed: 0 });
    expect(phases).toEqual(['restoring', 'incomplete']);

    const quiet = await statusPage();
    await quiet.signIn();
    const q: string[] = [];
    mountApp(q);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(q).toEqual(['restoring']);
    await vi.advanceTimersByTimeAsync(1);
    expect(q).toEqual(['restoring', 'incomplete']);
  });

  it('Refresh refills from a fresh page without asking the computer; offline it does nothing', async () => {
    const page = await statusPage();
    const ws = await page.signIn();
    const phases: string[] = [];
    mountApp(phases);
    claude().remote.reportFill({ failed: 1 });
    const asked: number[] = [];
    window.addEventListener('youcoded:remote-refresh', () => asked.push(1));
    await expect(claude().remote.rehydrate()).resolves.toEqual({ ok: true });
    expect(asked).toHaveLength(1);
    expect(phases.at(-1)).toBe('restoring');
    expect(ws.sentOf('remote:rehydrate')).toEqual([]);
    claude().remote.reportFill({ round: 1, failed: 0 });                     // an older round's report changes nothing
    expect(phases.at(-1)).toBe('restoring');
    claude().remote.reportFill({ failed: 0 });
    expect(phases.at(-1)).toBe('complete');
    ws.close();
    const before = [...phases];
    await expect(claude().remote.rehydrate()).resolves.toEqual({ ok: false });
    expect(phases).toEqual(before);
  });

  it('a device the computer refuses for good, or a computer the phone leaves, is never shown as reconnecting', async () => {
    const page = await statusPage();
    const ws = await page.signIn();
    const phases: string[] = [];
    mountApp(phases);
    claude().remote.reportFill({ failed: 0 });
    ws.close(4003);
    expect(phases).not.toContain('reconnecting');

    const leave = await statusPage();
    await leave.signIn();
    const p: string[] = [];
    mountApp(p);
    claude().remote.reportFill({ failed: 0 });
    void leave.shim.disconnectFromHost().catch(() => {});
    await vi.waitFor(() => expect(leave.Sock.instances.length).toBe(2));
    expect(p).not.toContain('reconnecting');
    const late: string[] = [];
    claude().on.remoteConversationStatus((s: { phase: string }) => late.push(s.phase));
    expect(late).toEqual([]);                                                // no stale phase replayed to a new subscriber
  });

  it('keeps the host\'s focus from sign-in and passes the desktop\'s focus to session:destroyed listeners', async () => {
    const page = await statusPage();
    const ws = await page.signIn({ focus: { sessionId: 's7' } });
    expect(claude().remote.focus()).toBe('s7');
    const got: any[] = [];
    claude().on.sessionDestroyed((...a: any[]) => got.push(a));
    ws.receive({ type: 'session:destroyed', payload: { sessionId: 's1', exitCode: 0, focus: { sessionId: 's2' } } });
    ws.receive({ type: 'session:destroyed', payload: { sessionId: 's3', exitCode: 1 } });
    // A crashed chat carries what a phone needs to resume it.
    const resume = { claudeSessionId: 'c1', projectSlug: '-p', projectPath: '/p' };
    ws.receive({ type: 'session:destroyed', payload: { sessionId: 's4', exitCode: 1, resume } });
    expect(got.slice(0, 2)).toEqual([['s1', 0, 's2'], ['s3', 1, null]]);
    expect(got[2]).toEqual(['s4', 1, null, resume]);
  });

  it('the Android app\'s own bridge: watches through its backend, stays Android on its https address, never says out of date', async () => {
    const file = await openPage({ protocol: 'file:', host: '', search: '?bridgeToken=t&bridgePort=9901', fake: ['setTimeout', 'clearTimeout'] });
    const seen: string[] = [];
    claude().on.remoteConversationStatus((s: { phase: string }) => seen.push(s.phase));
    const ws = await file.signIn({ platform: 'android', deviceId: undefined, secret: undefined }, false, 'android-local');
    void claude().session.open({ sessionId: 's1' }).catch(() => {});
    void Promise.resolve(claude().session.unwatch('s1')).catch(() => {});
    expect(ws.sentOf('session:open').some((m: any) => m.payload?.sessionId === 's1')).toBe(true);
    expect(ws.sentOf('session:unwatch').some((m: any) => m.payload?.sessionId === 's1')).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(seen).toEqual([]);                                                // no computer copy, no fill round to report
    closePage();

    // The phone app's page moved from file: to https; a test of only file: let "stay Android" quietly break.
    const https = await openPage({ protocol: 'https:', host: 'appassets.androidplatform.net', origin: 'https://appassets.androidplatform.net', search: '?bridgeToken=t&bridgePort=9901' });
    expect((globalThis as any).__PLATFORM__).toBe('android');
    await https.signIn({ platform: 'linux' }, false, 'android-local');
    expect((globalThis as any).__PLATFORM__).toBe('android');
  });
});
