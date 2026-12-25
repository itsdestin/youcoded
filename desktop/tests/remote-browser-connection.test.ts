// The phone/browser's connection to the computer (src/renderer/remote-shim.ts): signing in with a saved key, the device row,
// the "I'm ready" handshake, noticing a silent or dead socket, and the order of events around a close. Fake sockets, no jsdom.
// What the page sends and shows once connected lives in remote-browser-bridge.test.ts.
import { describe, expect, it, afterEach, vi } from 'vitest';
import { isolateGlobals } from './helpers/remote-shim-rig';
import { openPage, closePage, type Page } from './helpers/remote-browser-rig';

isolateGlobals();
afterEach(closePage);

const KEY = 'youcoded-remote-token';
const claude = () => (globalThis as any).claude;
const TIMERS = ['setTimeout', 'clearTimeout'];

describe('signing in with the saved key when the page loads', () => {
  const savedPage = async () => {
    const page = await openPage({ token: 'dev-1:secret', fake: TIMERS, close: 'fire-once' });
    const events: any[] = [];
    return { page, events, start: () => page.shim.startSavedKeySignIn((e) => events.push(e)) };
  };

  it('does nothing without a saved key', async () => {
    const page = await openPage({ fake: TIMERS });
    expect(page.shim.startSavedKeySignIn(() => {})).toBe(false);
    expect(page.Sock.instances).toHaveLength(0);
  });

  it('a computer it cannot reach keeps the key and tries again; one that closes during sign-in is "closed", not unreachable', async () => {
    // Destin: the password screen flickered, and any failed sign-in (a phone just woken, a computer restarting) deleted the key.
    const { page, events, start } = await savedPage();
    expect(start()).toBe(true);
    page.latest().close(1006);                                // never opened: no network yet
    await Promise.resolve();
    expect(events).toEqual([{ type: 'failed', kind: 'unreachable' }]);
    expect(page.store[KEY]).toBe('dev-1:secret');
    await vi.advanceTimersByTimeAsync(1000);
    expect(page.Sock.instances).toHaveLength(2);              // the next attempt, with the same key
    page.latest().open();
    // readyHandshake: the host waits for this page's client:ready instead of its 5 s guess.
    expect(page.latest().sentOf('auth')[0]).toMatchObject({ deviceId: 'dev-1', secret: 'secret', readyHandshake: true });
    page.latest().close(4000, 'Auth timeout');
    await Promise.resolve();
    expect(events.at(-1)).toEqual({ type: 'failed', kind: 'closed' });
    expect(page.store[KEY]).toBe('dev-1:secret');
  });

  it.each([['revoked', false], ['unknown', false], ['invalid-credentials', false], ['no-password-configured', true]])(
    'a computer that refuses the key (%s) is reported and never retried; the key is kept only if it was not the key\'s fault (%s)', async (reason, keeps) => {
      const { page, events, start } = await savedPage();
      start();
      page.latest().open();
      page.latest().receive({ type: 'auth:failed', reason });
      await Promise.resolve();
      expect(events).toEqual([{ type: 'refused', reason }]);
      expect(page.store[KEY]).toBe(keeps ? 'dev-1:secret' : undefined);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(page.Sock.instances).toHaveLength(1);
    });

  it('"Try now" skips the backoff, "Enter password instead" stops retries, a good sign-in stops reporting, and a refused reconnect stops for good', async () => {
    const { page, start } = await savedPage();
    start();
    page.latest().close(1006);
    await Promise.resolve();
    page.shim.retrySavedKeyNow();
    expect(page.Sock.instances).toHaveLength(2);
    page.latest().close(1006);
    await Promise.resolve();
    page.shim.stopSavedKeySignIn();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(page.Sock.instances).toHaveLength(2);
    expect(page.store[KEY]).toBe('dev-1:secret');

    const ok = await savedPage();
    ok.start();
    ok.page.latest().open();
    ok.page.latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
    await Promise.resolve();
    expect(ok.events).toEqual([]);
    ok.page.latest().close(1006);                             // a drop; then the key is refused on reconnect
    await vi.advanceTimersByTimeAsync(1000);
    expect(ok.page.Sock.instances).toHaveLength(2);
    ok.page.latest().open();
    ok.page.latest().receive({ type: 'auth:failed', reason: 'revoked' });
    ok.page.latest().close(4003, 'Device unpaired');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ok.page.Sock.instances).toHaveLength(2);
    expect(ok.page.store[KEY]).toBeUndefined();
  });

  it('takes the computer\'s version, capabilities, native-session and ChatGPT answers from each sign-in, starting from conservative defaults', async () => {
    const { page, start } = await savedPage();
    expect(claude().protocolVersion).toBe(0);
    expect(claude().capabilities).toMatchObject({ nativeWindows: false, openInOs: false, git: false, nativeSessions: false, projectWrites: false });
    expect([claude().native.supported, claude().chatgpt.supported]).toEqual([false, false]);
    start();
    page.latest().open();
    page.latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', protocolVersion: 1,
      capabilities: { openInOs: true, liveHandoff: false, nativeSessions: true, chatgptAccount: true } });
    await Promise.resolve();
    expect(claude().protocolVersion).toBe(1);
    expect(claude().capabilities).toMatchObject({ openInOs: true, liveHandoff: false, nativeWindows: false });
    expect([claude().native.supported, claude().chatgpt.supported]).toEqual([true, true]);
    // A reconnect to an older computer (no capabilities at all) replaces everything the first one said.
    page.latest().close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    page.latest().open();
    page.latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
    await Promise.resolve();
    expect(claude().protocolVersion).toBe(0);
    expect(claude().capabilities).toMatchObject({ openInOs: false, nativeSessions: false });
    expect([claude().native.supported, claude().chatgpt.supported]).toEqual([false, false]);
  });
});

describe('what a person is told when something on the way to the computer fails', () => {
  it('a visiting browser opens an outside link at once, inside the click, without asking the computer first', async () => {
    const open = vi.fn();
    await openPage({ globals: { open } });
    void claude().shell.openExternal('https://example.com');
    expect(open).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
    delete (globalThis as any).open;
  });

  it('a request the computer never answered is said in words, never by its internal name, and marked "may have happened"', async () => {
    const page = await openPage({ fake: TIMERS });
    await page.signIn();
    const created = claude().session.create({ cwd: '/tmp' }).then(() => 'ok', (e: Error) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    const err: any = await created;
    expect(err.message).not.toContain('session:create');
    expect(err.outcomeUnknown).toBe(true);
  });

  it('a sign-in reply that never arrives gives up after a minute and tries again with the saved key', async () => {
    const page = await openPage({ token: 'dev-1:secret', fake: TIMERS, close: 'fire-once' });
    const events: any[] = [];
    page.shim.startSavedKeySignIn((e: unknown) => events.push(e));
    page.latest().open();                                  // opened, then silence
    await vi.advanceTimersByTimeAsync(59_000);
    expect(page.Sock.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(events).toEqual([{ type: 'failed', kind: 'no-answer' }]);
    expect(page.Sock.instances.length).toBeGreaterThan(1);
    const { signInFailureText } = await import('../src/renderer/saved-computer-notices');
    // Giving up waiting is not the computer closing the connection, so it must not say so.
    expect(signInFailureText(events[0])).toBeTruthy();
    expect(signInFailureText(events[0])).not.toBe(signInFailureText({ kind: 'closed' }));
  });
});

describe('one device row per browser on each computer', () => {
  it('the first sign-in names no row, a lost key names the row it had, another computer is never told it', async () => {
    // Destin: "each sign in seems to create a new device entry in the remote access menu".
    const reload = async (host: string, store: Record<string, string>, deviceId: string) => {
      const page = await openPage({ host, store, fake: TIMERS, close: 'silent' });
      const auth = await (async () => { const p = page.shim.connect('correct-horse', false); const ws = page.latest(); ws.open(); const a = ws.sentOf('auth')[0];
        ws.receive({ type: 'auth:ok', deviceId, secret: `secret-${deviceId}`, platform: 'desktop' }); await p; return a; })();
      closePage();
      return auth;
    };
    const store: Record<string, string> = {};
    expect((await reload('desk:9900', store, 'dev-1')).previousDeviceId).toBeUndefined();
    delete store[KEY];                                         // the key is gone (refused, cleared, ...)
    expect((await reload('desk:9900', store, 'dev-1')).previousDeviceId).toBe('dev-1');
    expect((await reload('laptop:9900', store, 'dev-9')).previousDeviceId).toBeUndefined();
  });
});

describe('the handshake after signing in', () => {
  const ready = (ws: any) => ws.sentOf('client:ready');

  it('client:ready goes out once when App starts listening, whether that is before or after sign-in, and never twice', async () => {
    const early = await openPage();
    const p = early.shim.connect('pw', false);
    const ews = early.latest();
    claude().on.sessionCreated(() => {});                      // App mounted before auth finished
    ews.open();
    expect(ready(ews)).toEqual([]);
    ews.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
    await p;
    expect(ready(ews)).toHaveLength(1);
    expect(ready(ews)[0].payload).toMatchObject({ reconnect: false });
    closePage();

    const page = await openPage();
    const ws = await page.signIn();
    expect(ready(ws)).toEqual([]);                             // App has not mounted its listener yet
    const h = claude().on.sessionCreated(() => {});
    expect(ready(ws)).toHaveLength(1);
    expect(ready(ws)[0].payload).toEqual({ reconnect: false, protocolVersion: 2 });
    expect(ready(ws)[0].id).toBeUndefined();                   // no reply expected
    claude().off('session:created', h);                        // an effect re-run or a double mount
    claude().on.sessionCreated(() => {});
    claude().on.sessionCreated(() => {});
    expect(ready(ws)).toHaveLength(1);
  });

  it('a drop and reconnect says reconnect:true; a first connect to a different computer does not', async () => {
    const page = await openPage({ fake: TIMERS });
    const ws1 = await page.signIn();
    claude().on.sessionCreated(() => {});
    const checkVersion = vi.fn();                             // index.html's "is this page still current?"
    page.g.__ycCheckPageVersion = checkVersion;
    const ws2 = await page.reconnect(ws1);
    expect(ready(ws2)).toHaveLength(1);
    expect(ready(ws2)[0].payload.reconnect).toBe(true);
    expect(checkVersion).toHaveBeenCalledTimes(1);             // the computer may have updated while away
    // Not while a file has unsaved edits: the check may reload the page.
    const release = (await import('../src/renderer/state/unsaved-editors')).holdUnsavedEditor({ name: 'a.txt', discard: () => {} });
    const held = await page.reconnect(ws2);
    expect(ready(held)).toHaveLength(1);
    expect(checkVersion).toHaveBeenCalledTimes(1);
    release();
    delete page.g.__ycCheckPageVersion;

    page.g.location.host = 'other-desktop:9900';
    const ws3 = await page.signIn();
    expect(ready(ws3)[0].payload.reconnect).toBe(false);       // however many times the old computer was reached
    const ws4 = await page.signIn();                           // the same computer again
    expect(ready(ws4)[0].payload.reconnect).toBe(true);
  });

  // A phone whose network is still waking opens its kept page before it can ask the computer anything.
  it.each([[undefined, 1], [true, 0]])('on a first connection the page version is asked only if the page got no answer (answered: %s)', async (answered, times) => {
    const page = await openPage();
    const checkVersion = Object.assign(vi.fn(), { answered });
    page.g.__ycCheckPageVersion = checkVersion;
    try {
      await page.signIn();
      expect(checkVersion).toHaveBeenCalledTimes(times);
    } finally { delete page.g.__ycCheckPageVersion; }
  });

  it('is in remote mode the moment it is signed in, ignores frames from a replaced socket, and puts big answers back together', async () => {
    const page = await openPage();
    const platform = await import('../src/renderer/platform');
    const p = page.shim.connect('pw', false);
    const first = page.latest();
    expect(first.protocols).toBeUndefined();                    // a password sign-in is never put in the opening request
    first.open();
    expect(first.sentOf('auth')[0]).toMatchObject({ password: 'pw', pieces: true });   // "pieces": it can take a large answer in parts
    first.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
    expect(platform.isRemoteMode()).toBe(true);                // before the app mounts: no local-to-remote flush and refill
    await p;
    const seen: any[] = [];
    claude().on.sessionCreated((s: any) => seen.push(s.name ?? s.id));
    const ws2 = await page.signIn();                           // a new generation replaces the first socket
    first.receive({ type: 'session:created', payload: { id: 'ghost' } });
    ws2.receive({ type: 'session:created', payload: { id: 'real' } });
    // A multi-MB answer over a slow relay once looked like a dead computer; it now arrives in pieces (here cut inside an emoji).
    const whole = JSON.stringify({ type: 'session:created', payload: { id: 'big', name: 'x'.repeat(50) + '😀' } });
    const cut = whole.indexOf('😀') + 1;
    const parts = [whole.slice(0, 20), whole.slice(20, cut), whole.slice(cut)];
    parts.forEach((data, i) => ws2.receive({ type: 'remote:piece', payload: { id: 7, i, n: parts.length, data } }));
    expect(seen).toEqual(['real', 'x'.repeat(50) + '😀']);
  });

  it('a browser page asks for the list and its last conversation with the sign-in, and the app reuses the answers instead of asking again', async () => {
    // A reopen waited for four answers in a row (~470 ms on a phone); a computer that said `pipelined` holds the early requests.
    const place = new Map<string, string>([['youcoded-remote-place:desk:9900', 's1']]);
    const page = await openPage({ globals: { sessionStorage: { getItem: (k: string) => place.get(k) ?? null, setItem: (k: string, v: string) => { place.set(k, v); } } } });
    const p = page.shim.connect('dev-1:secret', true);
    const ws = page.latest();
    ws.open();
    expect(ws.types()).toEqual(['auth', 'session:list', 'session:open', 'session:open']);   // terminal first, then the chat
    const list = ws.sentOf('session:list')[0];
    const [ptyOpen, chatOpen] = ws.sentOf('session:open');
    expect(chatOpen.payload.fresh).toBe(true);                 // a new page: a whole first page, not a catch-up
    ws.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', pipelined: true });
    await p;
    ws.receive({ type: 'session:list:response', id: list.id, payload: [{ id: 's1' }] });
    ws.receive({ type: 'session:open:response', id: ptyOpen.id, payload: { ok: true, ptyOnly: true } });
    ws.receive({ type: 'session:open:response', id: chatOpen.id, payload: { ok: true, epoch: 'e', headSeq: 1 } });
    const live: string[] = [];
    claude().on.transcriptEvent((e: any) => live.push(e.uuid));
    // settle: let the app's own continuation run before the held message would be allowed through
    await new Promise((r) => setTimeout(r, 0));
    ws.receive({ type: 'transcript:event', payload: { sessionId: 's1', uuid: 'u2', type: 'assistant-text' }, epoch: 'e', seq: 2 });
    expect(live).toEqual([]);                                  // waits for the page to be applied
    await expect(claude().session.list()).resolves.toEqual([{ id: 's1' }]);
    await expect(claude().session.open({ sessionId: 's1', fresh: true })).resolves.toMatchObject({ ok: true, epoch: 'e' });
    await vi.waitFor(() => expect(live).toEqual(['u2']));      // then the held message follows
    expect(ws.sentOf('session:list')).toHaveLength(1);
    expect(ws.sentOf('session:open')).toHaveLength(2);
  });

  it('a saved sign-in rides the opening request, and a computer that takes it is sent nothing more', async () => {
    // One round trip less: the computer answers them with its "connected" (shared/first-frames.ts).
    const { readFirstFrames, TOOK_FRAMES_PROTOCOL } = await import('../src/shared/first-frames');
    const place = new Map<string, string>([['youcoded-remote-place:desk:9900', 's1']]);
    const page = await openPage({ globals: { sessionStorage: { getItem: (k: string) => place.get(k) ?? null, setItem: (k: string, v: string) => { place.set(k, v); } } } });
    const p = page.shim.connect('dev-1:secret', true);
    const ws = page.latest();
    const frames = readFirstFrames(ws.protocols ?? [])!.map((f) => JSON.parse(f));
    expect(frames.map((m) => m.type)).toEqual(['auth', 'session:list', 'session:open', 'session:open']);
    expect(frames[0]).toMatchObject({ deviceId: 'dev-1', secret: 'secret' });
    ws.protocol = TOOK_FRAMES_PROTOCOL;
    ws.open();
    expect(ws.sent).toEqual([]);
    ws.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', pipelined: true });
    await p;
    ws.receive({ type: 'session:list:response', id: frames[1].id, payload: [{ id: 's1' }] });
    await expect(claude().session.list()).resolves.toEqual([{ id: 's1' }]);
    expect(ws.sentOf('session:list')).toHaveLength(0);
  });
});

describe('noticing a silent or dead connection', () => {
  const FAKE = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'];
  const watched = async (protocol = 'http:', fake = FAKE, events: 'visible' | 'hidden' = 'visible') => {
    const page = await openPage({ protocol, token: 'dev-1:secret', fake, events, close: 'fire-once' });
    const toggle = (state: string) => { page.doc!.visibilityState = state; page.doc!.dispatchEvent(new Event('visibilitychange')); };
    const ws = protocol === 'file:' ? undefined : await page.signIn({}, true);
    return { page, ws: ws!, hide: () => toggle('hidden'), show: () => toggle('visible') };
  };
  const pings = (ws: any) => ws.sentOf('remote:ping');
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('asks nothing while the computer talks; asks once it goes quiet, keeping a connection that answers and replacing one that does not', async () => {
    const talking = await watched();
    await advance(10_000);
    talking.ws.receive({ type: 'pty:output', payload: { sessionId: 's1', data: 'x' } });
    await advance(10_000);
    expect(pings(talking.ws)).toHaveLength(0);
    await advance(10_000);
    const ping = pings(talking.ws)[0];
    expect(ping).toBeTruthy();
    talking.ws.receive({ type: 'remote:ping:response', id: ping.id, payload: { ok: true } });
    await advance(5_000);
    expect(talking.page.Sock.instances).toHaveLength(1);
    closePage();

    const dead = await watched();
    await advance(20_000);
    expect(pings(dead.ws)).toHaveLength(1);
    await advance(20_000);                                     // no waiting out a 30 s request timeout
    expect(dead.page.Sock.instances).toHaveLength(2);
    dead.page.latest().open();
    expect(dead.page.latest().sentOf('auth')[0]).toMatchObject({ deviceId: 'dev-1', secret: 'secret' });
  });

  it('waits out a computer that freezes for half a minute, saying so, and keeps the connection', async () => {
    // The laptop's app freezes 10-50 s at a time; a 5 s wait turned each freeze over ~17 s into a reconnect.
    const { page, ws } = await watched();
    const statuses: any[] = [];
    claude().on.remoteConversationStatus((s: any) => statuses.push(s));
    await advance(20_000);
    const ping = pings(ws)[0];
    await advance(6_000);
    expect(statuses.at(-1)).toMatchObject({ slow: true });
    await advance(10_000);
    ws.receive({ type: 'remote:ping:response', id: ping.id, payload: { ok: true } });
    expect(statuses.at(-1)).toMatchObject({ slow: false });
    await advance(30_000);
    expect(page.Sock.instances).toHaveLength(1);
  });

  it('going offline says "reconnecting" at once; a hidden page is left alone; the Android app\'s own bridge is never watched', async () => {
    const off = await watched();
    const statuses: any[] = [];
    claude().on.remoteConversationStatus((s: any) => statuses.push(s));
    off.page.g.dispatchEvent(new Event('offline'));
    expect(statuses.at(-1)).toMatchObject({ phase: 'reconnecting' });
    await advance(1_000);
    expect(off.page.Sock.instances).toHaveLength(2);
    closePage();

    const hidden = await watched();
    hidden.hide();
    await advance(40_000);
    expect(pings(hidden.ws)).toHaveLength(0);
    expect(hidden.page.Sock.instances).toHaveLength(1);
    closePage();

    const local = await openPage({ protocol: 'file:', token: 'dev-1:secret', fake: FAKE, events: 'visible', close: 'fire-once' });
    await local.signIn({ platform: 'android', deviceId: undefined, secret: undefined }, false, 'android-local');
    await advance(60_000);
    expect(pings(local.latest())).toHaveLength(0);
  });

  it('coming back after an absence: short asks first, a long one replaces at once, and a half-made attempt starts over', async () => {
    const short = await watched();
    short.hide();
    await advance(5_000);
    short.show();
    expect(pings(short.ws)).toHaveLength(1);                   // still asks rather than dropping a good connection
    await advance(5_000);
    expect(short.page.Sock.instances).toHaveLength(1);
    closePage();

    const mid = await watched();
    mid.hide();
    await advance(20_000);
    mid.show();
    expect(pings(mid.ws)).toHaveLength(1);
    await advance(10_000);
    expect(mid.page.Sock.instances).toHaveLength(2);           // a connection that died meanwhile is replaced
    closePage();

    const long = await watched();
    long.hide();
    await advance(5 * 60_000);
    long.show();
    expect(pings(long.ws)).toHaveLength(0);                    // Destin chose reconnecting right away over a slow question
    expect(long.page.Sock.instances).toHaveLength(2);
    closePage();

    const half = await watched();
    half.ws.close(1006);
    await advance(1000);
    expect(half.page.Sock.instances).toHaveLength(2);          // still connecting
    half.hide();
    vi.setSystemTime(Date.now() + 5 * 60_000);                 // the browser froze the page: the clock moved, its timers did not
    half.show();
    expect(half.page.Sock.instances).toHaveLength(3);
  });

  it('stops watching once the connection is gone', async () => {
    const { page, ws } = await watched();
    ws.close(1006);
    await advance(60_000);
    for (const inst of page.Sock.instances) expect(pings(inst)).toHaveLength(0);
  });
});

describe('checking the connection when the phone wakes', () => {
  const woken = async () => {
    const page = await openPage({ token: 'dev-1:secret', fake: TIMERS, events: 'hidden', close: 'fire-once' });
    const wake = () => { page.doc!.visibilityState = 'visible'; page.doc!.dispatchEvent(new Event('visibilitychange')); };
    return { page, wake };
  };
  const pings = (ws: any) => ws.sentOf('remote:ping');

  it('a live connection answers and is kept (even an older computer that does not know the check); one wake sends one question', async () => {
    const { page, wake } = await woken();
    const ws = await page.signIn({}, true);
    wake(); wake(); wake();
    expect(pings(ws)).toHaveLength(1);
    ws.receive({ type: 'remote:ping:response', id: pings(ws)[0].id, payload: { ok: false, unsupported: true } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.Sock.instances).toHaveLength(1);
    page.shim.checkConnectionAfterWake();                      // coming back online counts as waking
    expect(pings(ws)).toHaveLength(2);
  });

  it('a connection that does not answer is replaced with the saved key, and the old socket\'s late frames cannot touch the new one', async () => {
    const { page, wake } = await woken();
    const ws = await page.signIn({}, true);
    wake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.Sock.instances).toHaveLength(2);
    page.latest().open();
    expect(page.latest().sentOf('auth')[0]).toMatchObject({ deviceId: 'dev-1', secret: 'secret' });
    ws.receive({ type: 'remote:ping:response', id: pings(ws)[0].id, payload: { ok: true } });
    expect(page.Sock.instances).toHaveLength(2);
  });

  it('waking during a reconnect backoff reconnects now; before the first sign-in or on the Android bridge it does nothing', async () => {
    const { page, wake } = await woken();
    wake();
    expect(page.Sock.instances).toHaveLength(0);               // that screen owns the first connection
    const ws = await page.signIn({}, true);
    ws.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    page.latest().close(1006);                                 // that retry failed too; the next waits 2 s
    await Promise.resolve();
    const before = page.Sock.instances.length;
    wake();
    expect(page.Sock.instances.length).toBe(before + 1);
    closePage();

    const local = await openPage({ protocol: 'file:', host: '', search: '?bridgeToken=t&bridgePort=9901', fake: TIMERS, events: 'hidden' });
    await local.signIn({ platform: 'android', deviceId: undefined, secret: undefined }, false, 'android-local');
    local.doc!.visibilityState = 'visible'; local.doc!.dispatchEvent(new Event('visibilitychange'));
    expect(pings(local.latest())).toHaveLength(0);
  });
});

describe('a close that arrives late, and connections that overlap', () => {
  const FILE = { protocol: 'file:', search: '?bridgeToken=bt&bridgePort=9901' };
  const open = (o: Record<string, unknown> = {}) => openPage({ fake: TIMERS, events: 'visible', close: 'closing', ...o });
  const ownRuntime = (p: Page) => p.Sock.instances.filter((s) => s.url.startsWith('ws://localhost:'));
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  async function pairToDesk(page: Page) {
    const pairing = page.shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw');
    await vi.waitFor(() => expect(page.Sock.instances.length).toBeGreaterThan(0));
    const desk = page.latest();
    expect(desk.url).toBe('ws://desk.tail1234.ts.net:9900/ws');
    desk.open();
    // The app's own page is not the computer's: nothing goes ahead of the sign-in until that computer has said it may.
    expect(desk.types()).toEqual(['auth']);
    desk.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
    await pairing;
    return desk;
  }
  async function refusedOnReconnect(page: Page, reason: string) {
    const first = await pairToDesk(page);
    first.fireClose(1006);                                     // the computer went away
    await vi.advanceTimersByTimeAsync(1000);
    const retry = page.latest();
    expect(retry.url).toBe('ws://desk.tail1234.ts.net:9900/ws');
    retry.open();
    retry.receive({ type: 'auth:failed', reason });
    await settle();
    return retry;
  }

  it('an Android app whose computer refuses it falls back to ONE connection of its own, switching mode only once its runtime answers', async () => {
    const page = await open(FILE);
    const refused = await refusedOnReconnect(page, 'revoked');
    refused.fireClose(4003);                                   // the refused socket's close arrives after the fallback began
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ownRuntime(page)).toHaveLength(1);
    expect(page.store['youcoded-last-computer']).toBeUndefined();
    const { isRemoteMode } = await import('../src/renderer/platform');
    expect(isRemoteMode()).toBe(true);                         // nothing has answered yet
    const own = ownRuntime(page)[0];
    own.open();
    own.receive({ type: 'auth:ok', platform: 'android', protocolVersion: 1, capabilities: { openInOs: true } });
    await settle();
    expect(isRemoteMode()).toBe(false);                        // mode and capabilities change together
    expect(claude().capabilities).toMatchObject({ openInOs: true });
  });

  const noticesSeen = () => {
    const seen: any[] = [];
    (globalThis as any).addEventListener('youcoded:notice', (e: any) => seen.push(e.detail));
    return seen;
  };

  it('says why the phone is back on its own chats when a reconnect is refused, and keeps saying it', async () => {
    const page = await open(FILE);
    const seen = noticesSeen();
    await refusedOnReconnect(page, 'revoked');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ untilClosed: true });
    expect(seen[0].message).toMatch(/removed or signed out/i);
  });

  it('a removed, timed-out or outdated close while connected returns the phone to its own runtime, each with its own reason', async () => {
    for (const [code, why] of [[4003, /removed/], [4006, /without use/], [4005, /Update YouCoded/]] as const) {
      const page = await open(FILE);
      const seen = noticesSeen();
      const desk = await pairToDesk(page);
      desk.fireClose(code);
      await settle();
      expect(page.latest().url, String(code)).toMatch(/^ws:\/\/localhost:/);
      expect(page.store['youcoded-last-computer'], String(code)).toBeUndefined();
      expect(seen.map((n) => n.message).join(), String(code)).toMatch(why);
    }
  });

  it('retries the phone\'s own assistant when the first sign-in after a failed pairing gets nowhere', async () => {
    const page = await open(FILE);
    const pairing = page.shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw').catch(() => 'refused');
    await vi.waitFor(() => expect(page.Sock.instances.length).toBeGreaterThan(0));
    page.latest().fireClose(1006);
    await pairing;
    await vi.waitFor(() => expect(ownRuntime(page)).toHaveLength(1));
    const local = page.latest();
    local.open();
    local.fireClose(1006);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ownRuntime(page).length).toBeGreaterThan(1);
  });

  it('keeps its computer through a long outage, and through a computer that only switched remote access off', async () => {
    // A laptop asleep for 20 minutes used to cost the pairing after ten tries.
    const page = await open(FILE);
    await pairToDesk(page);
    expect(JSON.parse(page.store['youcoded-last-computer'])).toEqual({ host: 'desk.tail1234.ts.net', port: 9900 });
    page.latest().fireClose(1006);
    for (let i = 0; i < 25; i++) { await vi.advanceTimersByTimeAsync(60_000); page.latest().fireClose(1006); }
    expect(ownRuntime(page)).toHaveLength(0);
    expect(page.latest().url).toBe('ws://desk.tail1234.ts.net:9900/ws');
    expect(page.store['youcoded-remote-target']).toBe('ws://desk.tail1234.ts.net:9900/ws');
    expect(page.store[KEY]).toBe('dev-1:s');
    closePage();

    const off = await open(FILE);
    await refusedOnReconnect(off, 'no-password-configured');
    expect(off.store['youcoded-remote-target']).toBe('ws://desk.tail1234.ts.net:9900/ws');
    expect(off.store[KEY]).toBe('dev-1:s');
    expect(ownRuntime(off)).toHaveLength(0);
  });

  it('saved computers are edited through the Android app, never over the computer connection; a refusal fails the call', async () => {
    // The list is the app's own; while paired its one socket talks to a computer that has no such list.
    const calls: Array<{ id: string; type: string; payload: any; token?: string }> = [];
    const page = await open({ ...FILE, globals: { YouCodedHost: { invoke: (id: string, type: string, json: string, token: string) => calls.push({ id, type, payload: JSON.parse(json), token }) } } });
    const desk = await pairToDesk(page);
    const reply = (i: number, value: unknown, error?: string) => (globalThis as any).__youcodedHost.reply(calls[i].id, JSON.stringify(value), error);
    const sockets = page.Sock.instances.length;
    const removing = claude().android.removePairedDevice('desk.tail1234.ts.net', 9900);
    expect(calls[0]).toMatchObject({ type: 'android:remove-paired-device', payload: { host: 'desk.tail1234.ts.net', port: 9900 }, token: 'bt' });
    reply(0, true);
    await expect(removing).resolves.toBe(true);
    expect(page.Sock.instances.length).toBe(sockets);
    expect(desk.sentOf('android:remove-paired-device')).toHaveLength(0);
    expect(claude().session.canSend()).toBe(true);             // the computer connection is untouched
    const listing = claude().android.getPairedDevices();
    reply(1, { devices: [{ host: 'h', port: 1 }] });
    await expect(listing).resolves.toEqual({ devices: [{ host: 'h', port: 1 }] });
    const saving = claude().android.savePairedDevice({ name: 'Desk', host: 'h', port: 1, password: 'pw' });
    expect(calls[2]).toMatchObject({ type: 'android:save-paired-device', payload: { name: 'Desk', host: 'h', port: 1, password: 'pw' } });
    reply(2, true);
    await expect(saving).resolves.toBe(true);
    const failing = claude().android.removePairedDevice('h', 1);
    reply(3, null, 'refused by the phone');
    await expect(failing).rejects.toThrow('refused by the phone');
  });

  it.each([[true, 'browser'], [false, 'desktop']])('a browser with a touch-first screen (%s) reports %s after signing in', async (coarse, expected) => {
    // The computer says "desktop" to everyone; a phone must not adopt it or its terminal misbehaves with the soft keyboard.
    const page = await open({ globals: { matchMedia: (q: string) => ({ matches: coarse && q === '(pointer: coarse)' }) } });
    await page.signIn();
    expect((globalThis as any).__PLATFORM__).toBe(expected);
  });

  it('an older attempt cannot disturb a newer one, and a request cut off by a drop fails at once and is looked up after reconnect', async () => {
    const page = await open({ token: 'dev-1:secret' });
    page.shim.startSavedKeySignIn(() => {});
    const stale = page.latest();                               // no network yet: stuck connecting
    page.shim.stopSavedKeySignIn();
    const login = page.shim.connect('pw', false);
    const fresh = page.latest();
    fresh.open();
    fresh.receive({ type: 'auth:ok', deviceId: 'dev-2', secret: 's2', platform: 'desktop' });
    await login;
    stale.open();
    stale.fireClose(4000);                                     // the host's auth timeout closes the old attempt
    await vi.advanceTimersByTimeAsync(20_000);
    expect(claude().session.canSend()).toBe(true);
    expect(fresh.sentOf('auth')).toHaveLength(1);

    let outcome = 'pending'; let unknown: unknown;
    claude().skills.list().then(() => { outcome = 'resolved'; }, (e: Error) => { outcome = e.message; unknown = (e as any).outcomeUnknown; });
    const req = fresh.sentOf('skills:list')[0];
    fresh.fireClose(1006);
    await settle();
    expect(unknown).toBe(true);                                // the flag is what callers act on ("may have run")
    expect(outcome).toMatch(/connection/i);
    await vi.advanceTimersByTimeAsync(1000);
    page.latest().open();
    page.latest().receive({ type: 'auth:ok', deviceId: 'dev-2', platform: 'desktop' });
    await settle();
    expect(page.latest().sentOf('remote:request-outcome')[0]?.payload.ids).toContain(req.id);
  });

  it('the wake check keeps a connection that is working (anything heard counts, 10 s not 5), and the network coming back acts at once', async () => {
    const page = await open({ token: 'dev-1:secret' });
    const ws = await page.signIn({}, true);
    page.doc!.dispatchEvent(new Event('visibilitychange'));
    expect(ws.sentOf('remote:ping')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000);
    ws.receive({ type: 'status:data', payload: {} });          // a catch-up arriving ahead of the reply
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.Sock.instances).toHaveLength(1);
    closePage();

    const quiet = await open({ token: 'dev-1:secret' });
    await quiet.signIn({}, true);
    quiet.doc!.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(quiet.Sock.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(quiet.Sock.instances).toHaveLength(2);
    closePage();

    const net = await open({ token: 'dev-1:secret' });
    net.shim.startSavedKeySignIn(() => {});
    net.latest().fireClose(1006);                              // no network before the first sign-in
    await settle();
    expect(net.Sock.instances).toHaveLength(1);
    net.g.dispatchEvent(new Event('online'));
    expect(net.Sock.instances).toHaveLength(2);                // tries the saved key at once
    net.latest().open();
    net.latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
    await settle();
    const live = net.latest();
    net.g.dispatchEvent(new Event('online'));
    expect(live.sentOf('remote:ping')).toHaveLength(1);
    live.receive({ type: 'remote:ping:response', id: live.sentOf('remote:ping')[0].id, payload: { ok: true } });
    net.g.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));   // a normal page load is not a wake
    expect(live.sentOf('remote:ping')).toHaveLength(1);
    net.g.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(live.sentOf('remote:ping')).toHaveLength(2);
  });

  it('says so when the computer stops accepting this device; a tab another tab took over stops and keeps its key', async () => {
    const refusedBy = async (how: (page: Page, ws: any) => Promise<void> | void) => {
      const page = await open({ token: 'dev-1:secret' });
      const refusals: string[] = [];
      page.shim.onCredentialRefused((r) => refusals.push(r));
      const ws = await page.signIn({}, true);
      await how(page, ws);
      return { page, refusals };
    };
    const reconnectRefused = await refusedBy(async (page, ws) => {
      ws.fireClose(1006);
      await vi.advanceTimersByTimeAsync(1000);
      page.latest().open();
      page.latest().receive({ type: 'auth:failed', reason: 'revoked' });
      await settle();
    });
    expect(reconnectRefused.refusals).toEqual(['revoked']);
    closePage();
    expect((await refusedBy((_p, ws) => ws.fireClose(4003))).refusals).toEqual(['revoked']);
    closePage();

    const taken = await refusedBy((_p, ws) => ws.fireClose(4011));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(taken.refusals).toEqual(['replaced']);
    expect(taken.page.Sock.instances).toHaveLength(1);         // no reconnect that would kick the other tab
    expect(taken.page.store[KEY]).toBe('dev-1:secret');
    taken.page.shim.checkConnectionAfterWake();                // only Reload takes it back
    await vi.advanceTimersByTimeAsync(2_000);
    expect(taken.page.Sock.instances).toHaveLength(1);
    closePage();

    const android = await open(FILE);                          // the Android app whose old connection was replaced just reconnects
    await pairToDesk(android);
    android.latest().fireClose(4011);
    await vi.advanceTimersByTimeAsync(1000);
    expect(android.latest().url).toBe('ws://desk.tail1234.ts.net:9900/ws');
    expect(android.Sock.instances).toHaveLength(2);
  });
});

describe('telling an out-of-date computer from an unreachable one', () => {
  it('asks the computer\'s web address (not the socket path); a failure, a bad address or a silence all mean "no answer"', async () => {
    // The phone app says "update your computer" only when the computer answers a plain web request.
    const g = globalThis as any;
    const saved = g.fetch;
    try {
      await openPage({});
      const seen: string[] = [];
      g.fetch = vi.fn(async (u: string) => { seen.push(u); return {}; });
      const { computerAnswers } = await import('../src/renderer/computer-answers');
      expect(await computerAnswers('ws://desk.tail1234.ts.net:9900/ws?x=1')).toBe(true);
      expect(seen).toEqual(['http://desk.tail1234.ts.net:9900/']);
      g.fetch = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
      expect(await computerAnswers('ws://100.64.0.5:9900/ws')).toBe(false);
      expect(await computerAnswers('not a url')).toBe(false);
      g.fetch = vi.fn((_u: string, init: { signal?: AbortSignal }) => new Promise((_r, rej) => { init.signal?.addEventListener('abort', () => rej(new Error('aborted'))); }));
      expect(await computerAnswers('ws://100.64.0.5:9900/ws', 20)).toBe(false);
    } finally { g.fetch = saved; }
  });
});

// iPhone lifecycle fix (backend F-2): the phone's OWN backend. After ~16 s of it being unreachable the page used to give up for
// good, with no banner; wake and online were skipped for it. Now it keeps trying, retries at once on wake, and says "reconnecting".
describe('the phone\'s own backend dropping', () => {
  const ownBackend = async () => {
    const page = await openPage({ protocol: 'file:', host: '', search: '?bridgeToken=tok', fake: TIMERS, events: 'visible' });
    const phases: string[] = [];
    claude().on.remoteConversationStatus((s: any) => phases.push(s.phase));
    const ws = await page.signIn({ platform: 'ios', deviceId: undefined, secret: undefined }, false, 'android-local');
    return { page, ws, phases };
  };

  it('keeps retrying well past the old 16 s limit and recovers when the backend returns', async () => {
    const { page, ws } = await ownBackend();
    ws.close(1006);
    // Every attempt fails to connect for two minutes.
    for (let i = 0; i < 12; i++) { await vi.advanceTimersByTimeAsync(15_000); page.latest().close(1006); }
    const before = page.Sock.instances.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(page.Sock.instances.length).toBeGreaterThan(before);   // still trying
    page.latest().open();
    page.latest().receive({ type: 'auth:ok', platform: 'ios' });
    await Promise.resolve();
    expect(page.Sock.instances.length).toBeGreaterThan(5);
  });

  it('waking or coming online retries at once instead of waiting out the backoff', async () => {
    const { page, ws } = await ownBackend();
    ws.close(1006);
    await vi.advanceTimersByTimeAsync(0);
    const before = page.Sock.instances.length;
    page.shim.checkConnectionAfterWake();
    expect(page.Sock.instances.length).toBe(before + 1);
  });

  it('says "reconnecting" while it is down and clears it when it is back, never showing the computer-copy phases', async () => {
    const { page, ws, phases } = await ownBackend();
    ws.close(1006);
    expect(phases).toContain('reconnecting');
    await vi.advanceTimersByTimeAsync(600);
    page.latest().open();
    page.latest().receive({ type: 'auth:ok', platform: 'ios' });
    await Promise.resolve();
    expect(phases[phases.length - 1]).toBe('complete');
    expect(phases).not.toContain('restoring');
  });
});
