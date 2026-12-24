// The remote shim (src/renderer/remote-shim.ts) — its connection: signing in with a saved key,
// the device row it names, client:ready, noticing a silent or dead socket, and the order of
// events around a close. Run in node with fake WebSockets; see remote-shim.test.ts for the rest.
import { describe, it, expect, beforeEach, afterEach, vi, beforeAll, afterAll } from 'vitest';

// Each section starts with isolateGlobals(): they install fakes on globalThis and do not all remove
// them, so globals are restored and the loaded shim dropped after each.
const ISOLATED_GLOBALS = ['WebSocket', 'window', 'location', 'localStorage', 'document', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'claude'];
function isolateGlobals() {
  let saved: [string, PropertyDescriptor | undefined][] = [];
  beforeAll(() => { saved = ISOLATED_GLOBALS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]); });
  afterAll(() => {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
    vi.resetModules();
  });
}

// The password screen is not drawn while a saved key is signing in, and only the computer REFUSING the
// key may forget it (not a phone with no network or a restarting computer).
describe('remote-shim — saved-key sign-in', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeWebSocket.instances.push(this); }
    send(data: string) { if (this.readyState !== FakeWebSocket.OPEN) throw new Error('not open'); this.sent.push(data); }
    close(code = 1000, reason = '') { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code, reason }); }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    sentOf(type: string) { return this.sent.map((s) => JSON.parse(s)).filter((m) => m.type === type); }
  }

  const KEY = 'youcoded-remote-token';

  describe('signing in with the saved key when the page loads', () => {
    let shim: typeof import('../src/renderer/remote-shim');
    let store: Record<string, string>;
    let events: any[];
    const latest = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

    beforeEach(async () => {
      vi.resetModules();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      FakeWebSocket.instances = [];
      (globalThis as any).WebSocket = FakeWebSocket;
      (globalThis as any).window = globalThis;
      (globalThis as any).location = { protocol: 'http:', host: 'desk:9900', search: '' };
      store = {};
      (globalThis as any).localStorage = {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => { store[k] = v; },
        removeItem: (k: string) => { delete store[k]; },
      };
      shim = await import('../src/renderer/remote-shim');
      shim.installShim();
      events = [];
    });
    afterEach(() => { vi.useRealTimers(); delete (globalThis as any).WebSocket; });

    const start = () => shim.startSavedKeySignIn((e) => events.push(e));

    it('a visiting browser opens an outside link at once, inside the click, without asking the computer first', () => {
      const open = vi.fn();
      (globalThis as any).open = open;
      try {
        void (globalThis as any).claude.shell.openExternal('https://example.com');
        expect(open).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
      } finally { delete (globalThis as any).open; }
    });

    it('does nothing without a saved key', () => {
      expect(start()).toBe(false);
      expect(FakeWebSocket.instances).toHaveLength(0);
    });

    it('a computer it cannot reach keeps the key, says so, and tries again', async () => {
      store[KEY] = 'dev-1:secret';
      expect(start()).toBe(true);
      latest().close(1006);                              // never opened: no network yet
      await Promise.resolve();
      expect(store[KEY]).toBe('dev-1:secret');
      expect(events).toEqual([{ type: 'failed', kind: 'unreachable' }]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(FakeWebSocket.instances).toHaveLength(2);   // the next attempt, with the same key
      latest().open();
      // readyHandshake: the host waits for this page's client:ready instead of its 5 s guess.
      expect(latest().sentOf('auth')[0]).toMatchObject({ deviceId: 'dev-1', secret: 'secret', readyHandshake: true });
    });

    it('a computer that closes the connection during sign-in is not "unreachable", and the key stays', async () => {
      store[KEY] = 'dev-1:secret';
      start();
      latest().open();
      latest().close(4000, 'Auth timeout');
      await Promise.resolve();
      expect(events).toEqual([{ type: 'failed', kind: 'closed' }]);
      expect(store[KEY]).toBe('dev-1:secret');
    });

    it.each(['revoked', 'unknown', 'invalid-credentials'])('a key the computer refuses (%s) is forgotten, and nothing retries', async (reason) => {
      store[KEY] = 'dev-1:secret';
      start();
      latest().open();
      latest().receive({ type: 'auth:failed', reason });
      await Promise.resolve();
      expect(store[KEY]).toBeUndefined();
      expect(events).toEqual([{ type: 'refused', reason }]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('a computer with no password yet refuses without costing the key', async () => {
      store[KEY] = 'dev-1:secret';
      start();
      latest().open();
      latest().receive({ type: 'auth:failed', reason: 'no-password-configured' });
      await Promise.resolve();
      expect(store[KEY]).toBe('dev-1:secret');
      expect(events).toEqual([{ type: 'refused', reason: 'no-password-configured' }]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('"Enter password instead" stops the retries; "Try now" does not wait for the backoff', async () => {
      store[KEY] = 'dev-1:secret';
      start();
      latest().close(1006);
      await Promise.resolve();
      shim.retrySavedKeyNow();
      expect(FakeWebSocket.instances).toHaveLength(2);
      latest().close(1006);
      await Promise.resolve();
      shim.stopSavedKeySignIn();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(store[KEY]).toBe('dev-1:secret');
    });

    it('a successful sign-in stops reporting', async () => {
      store[KEY] = 'dev-1:secret';
      start();
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
      await Promise.resolve();
      expect(events).toEqual([]);
      expect(store[KEY]).toBe('dev-1:secret');
    });

    it('takes the computer\'s protocol version and capabilities from auth:ok, and starts from conservative defaults before it', async () => {
      const claude = () => (globalThis as any).claude;
      expect(claude().protocolVersion).toBe(0);
      expect(claude().capabilities).toMatchObject({ nativeWindows: false, openInOs: false, nativeSessions: false });
      store[KEY] = 'dev-1:secret';
      start();
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', protocolVersion: 1,
        capabilities: { openInOs: true, liveHandoff: false } });
      await Promise.resolve();
      expect(claude().protocolVersion).toBe(1);
      expect(claude().capabilities).toMatchObject({ openInOs: true, liveHandoff: false, nativeWindows: false });
    });

    it('native.supported follows the computer\'s nativeSessions answer: false before it and on an older computer, true from a current one', async () => {
      const claude = () => (globalThis as any).claude;
      expect(claude().native.supported).toBe(false);
      store[KEY] = 'dev-1:secret';
      start();
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', protocolVersion: 1, capabilities: { nativeSessions: true } });
      await Promise.resolve();
      expect(claude().native.supported).toBe(true);
      latest().close(1006);
      await vi.advanceTimersByTimeAsync(1000);
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' }); // an older computer
      await Promise.resolve();
      expect(claude().native.supported).toBe(false);
    });

    it.each([true, false])('exposes ChatGPT account status independently of local sign-in (openExternal=%s)', async (openExternal) => {
      const api = (globalThis as any).claude;
      expect(api.chatgpt.supported).toBe(false);
      store[KEY] = 'dev-1:secret';
      start();
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', protocolVersion: 1,
        capabilities: { nativeSessions: true, chatgptAccount: true, openExternal } });
      await Promise.resolve();
      expect(api.chatgpt.supported).toBe(true);
      latest().close(1006);
      await vi.advanceTimersByTimeAsync(1000);
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', protocolVersion: 1,
        capabilities: { nativeSessions: true, chatgptAccount: false, openExternal } });
      await Promise.resolve();
      expect(api.chatgpt.supported).toBe(false);
    });

    it('an older computer that sends no capabilities leaves the screen on the conservative set', async () => {
      store[KEY] = 'dev-1:secret';
      start();
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
      await Promise.resolve();
      expect((globalThis as any).claude.protocolVersion).toBe(0);
      expect((globalThis as any).claude.capabilities).toMatchObject({ nativeWindows: false, openInOs: false, git: false, nativeSessions: false, projectWrites: false });
    });

    it('a reconnect to a different host replaces what the first one said', async () => {
      store[KEY] = 'dev-1:secret';
      start();
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', protocolVersion: 1, capabilities: { openInOs: true } });
      await Promise.resolve();
      latest().close(1006);
      await vi.advanceTimersByTimeAsync(1000);
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
      await Promise.resolve();
      expect((globalThis as any).claude.capabilities.openInOs).toBe(false);
    });

    it('a reconnect after a drop whose key is then refused stops instead of retrying forever', async () => {
      store[KEY] = 'dev-1:secret';
      start();
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
      await Promise.resolve();
      latest().close(1006);                              // a drop
      await vi.advanceTimersByTimeAsync(1000);
      expect(FakeWebSocket.instances).toHaveLength(2);
      latest().open();
      latest().receive({ type: 'auth:failed', reason: 'revoked' });
      latest().close(4003, 'Device unpaired');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(store[KEY]).toBeUndefined();
    });
  });
});

// The browser remembers its device row per computer, separately from its key, and names it on password
// sign-in, so losing the key adds no row. One computer is never told another's row id.
describe('remote-shim — device row', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeWebSocket.instances.push(this); }
    send(data: string) { if (this.readyState !== FakeWebSocket.OPEN) throw new Error('not open'); this.sent.push(data); }
    close() { this.readyState = 3; }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    sentOf(type: string) { return this.sent.map((s) => JSON.parse(s)).filter((m) => m.type === type); }
  }

  const g = globalThis as any;
  let store: Record<string, string>;
  const latest = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

  async function freshPage(host = 'desk:9900') {
    vi.resetModules();
    g.location = { protocol: 'http:', host, search: '' };
    const shim = await import('../src/renderer/remote-shim');
    shim.installShim();
    return shim;
  }

  async function passwordSignIn(shim: typeof import('../src/renderer/remote-shim'), deviceId: string) {
    const p = shim.connect('correct-horse', false);
    const ws = latest();
    ws.open();
    const auth = ws.sentOf('auth')[0];
    ws.receive({ type: 'auth:ok', deviceId, secret: `secret-${deviceId}`, platform: 'desktop' });
    await p;
    return auth;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    FakeWebSocket.instances = [];
    g.WebSocket = FakeWebSocket;
    g.window = globalThis;
    store = {};
    g.localStorage = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    };
  });
  afterEach(() => { vi.useRealTimers(); delete g.WebSocket; });

  describe('one row per browser on each computer', () => {
    it('the first sign-in names no row', async () => {
      const shim = await freshPage();
      const auth = await passwordSignIn(shim, 'dev-1');
      expect(auth.previousDeviceId).toBeUndefined();
    });

    it('after the key is lost, the password sign-in names the row this browser already has', async () => {
      await passwordSignIn(await freshPage(), 'dev-1');
      delete store['youcoded-remote-token'];            // the key is gone (refused, cleared, …)
      const auth = await passwordSignIn(await freshPage(), 'dev-1');
      expect(auth.previousDeviceId).toBe('dev-1');
    });

    it('another computer is never told this one\'s row', async () => {
      await passwordSignIn(await freshPage('desk:9900'), 'dev-1');
      const auth = await passwordSignIn(await freshPage('laptop:9900'), 'dev-9');
      expect(auth.previousDeviceId).toBeUndefined();
    });
  });
});

// The shim sends `client:ready` once per connection generation, with a seq that never restarts, and
// drops frames from a socket that is no longer current.
describe('remote-shim — client:ready', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    protocol = '';
    constructor(public url: string, public protocols?: string[]) { FakeWebSocket.instances.push(this); }
    send(data: string) {
      if (this.readyState !== FakeWebSocket.OPEN) throw new Error('WebSocket is not OPEN');
      this.sent.push(data);
    }
    close() { this.readyState = 3; this.onclose?.({ code: 1000, reason: '' }); }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    sentOf(type: string) { return this.sent.map((s) => JSON.parse(s)).filter((m) => m.type === type); }
  }

  describe('remote-shim client:ready', () => {
    let shim: typeof import('../src/renderer/remote-shim');
    beforeEach(async () => {
      vi.resetModules();
      FakeWebSocket.instances = [];
      (globalThis as any).WebSocket = FakeWebSocket;
      (globalThis as any).window = globalThis;
      (globalThis as any).location = { protocol: 'http:', host: 'localhost', search: '' };
      (globalThis as any).localStorage = {
        _s: {} as Record<string, string>,
        getItem(k: string) { return this._s[k] ?? null; },
        setItem(k: string, v: string) { this._s[k] = v; },
        removeItem(k: string) { delete this._s[k]; },
      };
      shim = await import('../src/renderer/remote-shim');
      shim.installShim();
    });
    afterEach(() => { vi.useRealTimers(); delete (globalThis as any).WebSocket; });

    async function authenticate(ws: FakeWebSocket, connectPromise: Promise<string>) {
      ws.open();
      ws.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await connectPromise;
    }

    it('is sent the first time the session:created listener is added after auth:ok — not before', async () => {
      const p = shim.connect('pw', false);
      const ws = FakeWebSocket.instances[0];
      await authenticate(ws, p);
      expect(ws.sentOf('client:ready')).toEqual([]);          // App has not mounted its listener yet

      (window as any).claude.on.sessionCreated(() => {});
      const readies = ws.sentOf('client:ready');
      expect(readies).toHaveLength(1);
      expect(readies[0].payload).toEqual({ reconnect: false, protocolVersion: 2 });
      expect(readies[0].id).toBeUndefined();                    // no reply expected
    });

    it('a listener added while the socket is still authenticating sends one client:ready at auth:ok, reconnect:false', async () => {
      const p = shim.connect('pw', false);
      const ws = FakeWebSocket.instances[0];
      (window as any).claude.on.sessionCreated(() => {});           // App mounted before auth finished
      ws.open();
      expect(ws.sentOf('client:ready')).toEqual([]);
      ws.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await p;
      const readies = ws.sentOf('client:ready');
      expect(readies).toHaveLength(1);
      expect(readies[0].payload).toMatchObject({ reconnect: false });
    });

    it('a first connect to a DIFFERENT host is not a reconnect, however many times the old one was reached', async () => {
      const p1 = shim.connect('pw', false);
      const ws1 = FakeWebSocket.instances[0];
      await authenticate(ws1, p1);
      (window as any).claude.on.sessionCreated(() => {});
      expect(ws1.sentOf('client:ready')[0].payload.reconnect).toBe(false);

      (globalThis as any).location.host = 'other-desktop:9900';   // the page now points at another host
      const p2 = shim.connect('pw', false);
      const ws2 = FakeWebSocket.instances[1];
      await authenticate(ws2, p2);
      expect(ws2.sentOf('client:ready')[0].payload).toMatchObject({ reconnect: false });

      const p3 = shim.connect('pw', false);                         // the same host again: now a reconnect
      const ws3 = FakeWebSocket.instances[2];
      await authenticate(ws3, p3);
      expect(ws3.sentOf('client:ready')[0].payload).toMatchObject({ reconnect: true });
    });

    it('a second listener add (an effect re-run, a StrictMode double mount) sends no second client:ready', async () => {
      const p = shim.connect('pw', false);
      const ws = FakeWebSocket.instances[0];
      await authenticate(ws, p);
      const h = (window as any).claude.on.sessionCreated(() => {});
      (window as any).claude.off('session:created', h);
      (window as any).claude.on.sessionCreated(() => {});
      (window as any).claude.on.sessionCreated(() => {});
      expect(ws.sentOf('client:ready')).toHaveLength(1);
    });

    it('on a reconnect the listener is still registered, so client:ready goes out on auth:ok with reconnect:true', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const p = shim.connect('pw', false);
      const ws1 = FakeWebSocket.instances[0];
      await authenticate(ws1, p);
      (window as any).claude.on.sessionCreated(() => {});
      expect(ws1.sentOf('client:ready')).toHaveLength(1);
      const checkVersion = vi.fn();                             // index.html's "is this page still current?"
      (globalThis as any).__ycCheckPageVersion = checkVersion;

      ws1.close();                                              // the connection drops
      vi.advanceTimersByTime(1000);                             // the shim's first reconnect delay
      const ws2 = FakeWebSocket.instances[1];
      expect(ws2).toBeDefined();
      ws2.open();
      ws2.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
      await Promise.resolve();

      const readies = ws2.sentOf('client:ready');
      expect(readies).toHaveLength(1);
      expect(readies[0].payload.reconnect).toBe(true);
      expect(checkVersion).toHaveBeenCalledTimes(1);            // the computer may have updated while away

      // A reload would lose unsaved edits, so it is not asked for while there are any.
      const release = (await import('../src/renderer/state/unsaved-editors')).holdUnsavedEditor({ name: 'a.txt', discard: () => {} });
      ws2.close();
      vi.advanceTimersByTime(1000);
      const ws3 = FakeWebSocket.instances[2];
      ws3.open();
      ws3.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
      await Promise.resolve();
      expect(ws3.sentOf('client:ready')).toHaveLength(1);
      expect(checkVersion).toHaveBeenCalledTimes(1);
      release();
      delete (globalThis as any).__ycCheckPageVersion;
    });

    // A phone whose network is still waking opens its kept page before it can ask the computer anything.
    it.each([[undefined, 1], [true, 0]])('on a first connection the page version is asked only if the page got no answer (answered: %s)', async (answered, times) => {
      const checkVersion = Object.assign(vi.fn(), { answered });
      (globalThis as any).__ycCheckPageVersion = checkVersion;
      try {
        const p = shim.connect('dev-1:secret', true);
        FakeWebSocket.instances[0].open();
        FakeWebSocket.instances[0].receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
        await p;
        expect(checkVersion).toHaveBeenCalledTimes(times);
      } finally { delete (globalThis as any).__ycCheckPageVersion; }
    });

    // A computer that said `pipelined` gets the list and conversation requests with the sign-in, saving
    // round trips on reopen.
    it('a browser page asks for the list and its last conversation with the sign-in, and the app reuses the answers', async () => {
      // The page came from the computer it talks to, so that computer holds early requests (remote-server: pipelined).
      const place = new Map<string, string>([['youcoded-remote-place:localhost', 's1']]);
      (globalThis as any).sessionStorage = { getItem: (k: string) => place.get(k) ?? null, setItem: (k: string, v: string) => { place.set(k, v); } };
      try {
        const p = shim.connect('dev-1:secret', true);
        const ws = FakeWebSocket.instances[0];
        ws.open();
        // Before the sign-in is answered: the sign-in, the list, and the conversation (terminal first, then the chat).
        expect(ws.sent.map((d) => JSON.parse(d).type)).toEqual(['auth', 'session:list', 'session:open', 'session:open']);
        const list = ws.sentOf('session:list')[0];
        const [ptyOpen, chatOpen] = ws.sentOf('session:open');
        expect(chatOpen.payload.fresh).toBe(true);                   // a new page: a whole first page, not a catch-up
        ws.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', pipelined: true });
        await p;

        ws.receive({ type: 'session:list:response', id: list.id, payload: [{ id: 's1' }] });
        ws.receive({ type: 'session:open:response', id: ptyOpen.id, payload: { ok: true, ptyOnly: true } });
        ws.receive({ type: 'session:open:response', id: chatOpen.id, payload: { ok: true, epoch: 'e', headSeq: 1 } });
        // A live message for that conversation, arriving before the app has applied its page, waits for it.
        const live: string[] = [];
        (window as any).claude.on.transcriptEvent((e: any) => live.push(e.uuid));
        await new Promise((r) => setTimeout(r, 0));
        ws.receive({ type: 'transcript:event', payload: { sessionId: 's1', uuid: 'u2', type: 'assistant-text' }, epoch: 'e', seq: 2 });
        expect(live).toEqual([]);

        // The app's own calls are answered from those, with nothing asked again.
        await expect((window as any).claude.session.list()).resolves.toEqual([{ id: 's1' }]);
        const reply = await (window as any).claude.session.open({ sessionId: 's1', fresh: true });
        expect(reply).toMatchObject({ ok: true, epoch: 'e' });
        expect(live).toEqual([]);                                     // the app applies the page in this continuation
        await vi.waitFor(() => expect(live).toEqual(['u2']));         // then the held message follows
        expect(ws.sentOf('session:list')).toHaveLength(1);
        expect(ws.sentOf('session:open')).toHaveLength(2);
      } finally { delete (globalThis as any).sessionStorage; }
    });

    it('a saved sign-in and the early requests ride the opening request; a computer that takes them is sent nothing more', async () => {
      // One round trip less: the computer answers them with its "connected" (shared/first-frames.ts).
      const { readFirstFrames, TOOK_FRAMES_PROTOCOL } = await import('../src/shared/first-frames');
      const place = new Map<string, string>([['youcoded-remote-place:localhost', 's1']]);
      (globalThis as any).sessionStorage = { getItem: (k: string) => place.get(k) ?? null, setItem: (k: string, v: string) => { place.set(k, v); } };
      try {
        const p = shim.connect('dev-1:secret', true);
        const ws = FakeWebSocket.instances[0];
        const frames = readFirstFrames(ws.protocols ?? [])!.map((f) => JSON.parse(f));
        expect(frames.map((m) => m.type)).toEqual(['auth', 'session:list', 'session:open', 'session:open']);
        expect(frames[0]).toMatchObject({ deviceId: 'dev-1', secret: 'secret' });
        ws.protocol = TOOK_FRAMES_PROTOCOL;
        ws.open();
        expect(ws.sent).toEqual([]);
        ws.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', pipelined: true });
        await p;
        ws.receive({ type: 'session:list:response', id: frames[1].id, payload: [{ id: 's1' }] });
        await expect((window as any).claude.session.list()).resolves.toEqual([{ id: 's1' }]);
        expect(ws.sentOf('session:list')).toHaveLength(0);
      } finally { delete (globalThis as any).sessionStorage; }
    });

    it('a password sign-in is never put in the opening request', async () => {
      const p = shim.connect('pw', false);
      const ws = FakeWebSocket.instances[0];
      expect(ws.protocols).toBeUndefined();
      ws.open();
      expect(ws.sentOf('auth')[0].password).toBe('pw');
      ws.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await p;
    });

    it('is in remote mode the moment it is signed in, before the app mounts', async () => {
      // The platform switch must not land after mount: its listener would flush and refill everything.
      const platform = await import('../src/renderer/platform');
      const p = shim.connect('pw', false);
      const ws = FakeWebSocket.instances[0];
      ws.open();
      ws.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      expect(platform.isRemoteMode()).toBe(true);
      await p;
    });

    it('drops a frame from a socket that is no longer the current one', async () => {
      const p1 = shim.connect('pw', false);
      const ws1 = FakeWebSocket.instances[0];
      await authenticate(ws1, p1);
      const seen: any[] = [];
      (window as any).claude.on.sessionCreated((s: any) => seen.push(s));

      const p2 = shim.connect('pw', false);                     // a new generation replaces ws1
      const ws2 = FakeWebSocket.instances[1];
      await authenticate(ws2, p2);

      ws1.receive({ type: 'session:created', payload: { id: 'ghost' } });
      ws2.receive({ type: 'session:created', payload: { id: 'real' } });
      expect(seen.map((s) => s.id)).toEqual(['real']);
    });

    // A large answer arrives in pieces (one huge frame over a slow relay looks like a dead computer).
    it('says it can take a large answer in pieces, and puts the pieces back together into the one message', async () => {
      const p = shim.connect('pw', false);
      const ws = FakeWebSocket.instances[0];
      ws.open();
      expect(ws.sentOf('auth')[0].pieces).toBe(true);
      ws.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await p;
      const seen: any[] = [];
      (window as any).claude.on.sessionCreated((s: any) => seen.push(s));
      const whole = JSON.stringify({ type: 'session:created', payload: { id: 'big', name: 'x'.repeat(50) + '😀' } });
      const cut = whole.indexOf('😀') + 1;                       // between the emoji's two halves
      const parts = [whole.slice(0, 20), whole.slice(20, cut), whole.slice(cut)];
      parts.forEach((data, i) => ws.receive({ type: 'remote:piece', payload: { id: 7, i, n: parts.length, data } }));
      expect(seen.map((s) => s.name)).toEqual(['x'.repeat(50) + '😀']);
    });
  });
});

// A page in front watches for silence itself (a dead socket otherwise surfaces only as a 30 s request
// timeout), and one away longer than the computer waits reconnects on sight.
describe('remote-shim — heartbeat', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeWebSocket.instances.push(this); }
    send(data: string) { if (this.readyState !== FakeWebSocket.OPEN) throw new Error('not open'); this.sent.push(data); }
    close(code = 1000, reason = '') { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code, reason }); }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    sentOf(type: string) { return this.sent.map((s) => JSON.parse(s)).filter((m) => m.type === type); }
  }

  describe('the page watches its own connection while it is in front', () => {
    let shim: typeof import('../src/renderer/remote-shim');
    let store: Record<string, string>;
    let doc: EventTarget & { visibilityState: string };
    const latest = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

    async function setup(protocol = 'http:') {
      vi.resetModules();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
      FakeWebSocket.instances = [];
      (globalThis as any).WebSocket = FakeWebSocket;
      (globalThis as any).window = globalThis;
      (globalThis as any).location = { protocol, host: 'desk:9900', search: '' };
      doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
      (globalThis as any).document = doc;
      // The window's own events ('offline'), as a browser has them.
      const win = new EventTarget();
      (globalThis as any).addEventListener = win.addEventListener.bind(win);
      (globalThis as any).removeEventListener = win.removeEventListener.bind(win);
      (globalThis as any).dispatchEvent = win.dispatchEvent.bind(win);
      store = { 'youcoded-remote-token': 'dev-1:secret' };
      (globalThis as any).localStorage = {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => { store[k] = v; },
        removeItem: (k: string) => { delete store[k]; },
      };
      shim = await import('../src/renderer/remote-shim');
      shim.installShim();
    }

    async function signedIn() {
      const p = shim.connect('dev-1:secret', true);
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
      await p;
      return latest();
    }

    const hide = () => { doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange')); };
    const show = () => { doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange')); };

    beforeEach(async () => { await setup(); });
    afterEach(() => { vi.useRealTimers(); delete (globalThis as any).WebSocket; delete (globalThis as any).document; });

    it('asks nothing while the computer is still talking', async () => {
      const ws = await signedIn();
      await vi.advanceTimersByTimeAsync(10_000);
      ws.receive({ type: 'pty:output', payload: { sessionId: 's1', data: 'x' } });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ws.sentOf('remote:ping')).toHaveLength(0);
    });

    it('asks once the computer has gone quiet, and keeps a connection that answers', async () => {
      const ws = await signedIn();
      await vi.advanceTimersByTimeAsync(20_000);
      const ping = ws.sentOf('remote:ping')[0];
      expect(ping).toBeTruthy();
      ws.receive({ type: 'remote:ping:response', id: ping.id, payload: { ok: true } });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('replaces a connection that does not answer, without waiting out a request timeout', async () => {
      const ws = await signedIn();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(ws.sentOf('remote:ping')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
      latest().open();
      expect(latest().sentOf('auth')[0]).toMatchObject({ deviceId: 'dev-1', secret: 'secret' });
    });

    it('waits out a computer that freezes for half a minute, saying so, and keeps the connection', async () => {
      // The laptop's app freezes 10–50 s at a time; a 5 s wait turned each freeze over ~17 s into a reconnect.
      const statuses: any[] = [];
      (globalThis as any).claude.on.remoteConversationStatus((s: any) => statuses.push(s));
      const ws = await signedIn();
      await vi.advanceTimersByTimeAsync(20_000);                   // quiet: the question goes out
      const ping = ws.sentOf('remote:ping')[0];
      await vi.advanceTimersByTimeAsync(6_000);
      expect(statuses.at(-1)).toMatchObject({ slow: true });       // "Waiting for your computer…"
      await vi.advanceTimersByTimeAsync(10_000);                   // the computer thaws ~36 s after it went quiet
      ws.receive({ type: 'remote:ping:response', id: ping.id, payload: { ok: true } });
      expect(statuses.at(-1)).toMatchObject({ slow: false });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('a phone that reports going offline says "reconnecting" at once instead of waiting', async () => {
      const statuses: any[] = [];
      (globalThis as any).claude.on.remoteConversationStatus((s: any) => statuses.push(s));
      await signedIn();
      (globalThis as any).dispatchEvent(new Event('offline'));
      expect(statuses.at(-1)).toMatchObject({ phase: 'reconnecting' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(FakeWebSocket.instances).toHaveLength(2);             // and keeps trying
    });

    it('leaves a hidden page alone — the browser freezes it anyway', async () => {
      const ws = await signedIn();
      hide();
      await vi.advanceTimersByTimeAsync(40_000);
      expect(ws.sentOf('remote:ping')).toHaveLength(0);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('coming back to a connection that died during a short absence replaces it once the question goes unanswered', async () => {
      const ws = await signedIn();
      hide();
      await vi.advanceTimersByTimeAsync(20_000);
      show();
      expect(ws.sentOf('remote:ping')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it('a short absence still asks rather than dropping a good connection, and waits the full check', async () => {
      const ws = await signedIn();
      hide();
      await vi.advanceTimersByTimeAsync(5_000);
      show();
      expect(ws.sentOf('remote:ping')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('after minutes away the connection is replaced at once, without waiting for an answer', async () => {
      // Back after a long absence: reconnect right away.
      const ws = await signedIn();
      hide();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      show();
      expect(ws.sentOf('remote:ping')).toHaveLength(0);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it('after minutes away an attempt that was still connecting is started over instead of waiting for its timeout', async () => {
      const ws = await signedIn();
      ws.close(1006);                                    // dropped; the retry starts and then the page is hidden
      await vi.advanceTimersByTimeAsync(1000);
      expect(FakeWebSocket.instances).toHaveLength(2);   // still connecting
      hide();
      vi.setSystemTime(Date.now() + 5 * 60_000);         // the browser froze the page: the clock moved, its timers did not
      show();
      expect(FakeWebSocket.instances).toHaveLength(3);
    });

    it('does not run on the Android app’s own bridge', async () => {
      await setup('file:');
      const p = shim.connect('android-local', false);
      latest().open();
      latest().receive({ type: 'auth:ok', platform: 'android' });
      await p;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(latest().sentOf('remote:ping')).toHaveLength(0);
    });

    it('stops watching once the connection is gone', async () => {
      const ws = await signedIn();
      ws.close(1006);
      await vi.advanceTimersByTimeAsync(60_000);
      // Only reconnect attempts, never a question sent into a socket that is not connected.
      for (const inst of FakeWebSocket.instances) expect(inst.sentOf('remote:ping')).toHaveLength(0);
    });
  });
});

// On wake: reconnect at once if down; if it looks up, ask one quick question and replace the connection
// if nothing answers, since a sleeping phone can hold a dead one.
describe('remote-shim — wake check', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeWebSocket.instances.push(this); }
    send(data: string) { if (this.readyState !== FakeWebSocket.OPEN) throw new Error('not open'); this.sent.push(data); }
    close(code = 1000, reason = '') { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code, reason }); }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    sentOf(type: string) { return this.sent.map((s) => JSON.parse(s)).filter((m) => m.type === type); }
  }

  describe('checking the connection when the phone wakes', () => {
    let shim: typeof import('../src/renderer/remote-shim');
    let store: Record<string, string>;
    let doc: EventTarget & { visibilityState: string };
    const latest = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

    async function setup(protocol = 'http:') {
      vi.resetModules();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      FakeWebSocket.instances = [];
      (globalThis as any).WebSocket = FakeWebSocket;
      (globalThis as any).window = globalThis;
      (globalThis as any).location = { protocol, host: 'desk:9900', search: '' };
      doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
      (globalThis as any).document = doc;
      store = { 'youcoded-remote-token': 'dev-1:secret' };
      (globalThis as any).localStorage = {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => { store[k] = v; },
        removeItem: (k: string) => { delete store[k]; },
      };
      shim = await import('../src/renderer/remote-shim');
      shim.installShim();
    }

    async function signedIn() {
      const p = shim.connect('dev-1:secret', true);
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
      await p;
      return latest();
    }

    const wake = () => { doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange')); };

    beforeEach(async () => { await setup(); });
    afterEach(() => { vi.useRealTimers(); delete (globalThis as any).WebSocket; delete (globalThis as any).document; });

    it('a live connection answers the check and is kept', async () => {
      const ws = await signedIn();
      wake();
      const ping = ws.sentOf('remote:ping')[0];
      expect(ping).toBeTruthy();
      ws.receive({ type: 'remote:ping:response', id: ping.id, payload: { ok: true } });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('a connection that does not answer is replaced at once, with the saved key', async () => {
      const ws = await signedIn();
      wake();
      expect(ws.sentOf('remote:ping')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
      latest().open();
      expect(latest().sentOf('auth')[0]).toMatchObject({ deviceId: 'dev-1', secret: 'secret' });
      // The old socket's late frames can no longer reach the page or close the new one.
      ws.receive({ type: 'remote:ping:response', id: ws.sentOf('remote:ping')[0].id, payload: { ok: true } });
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it('an older computer that does not know the check still proves the connection is alive', async () => {
      const ws = await signedIn();
      wake();
      const ping = ws.sentOf('remote:ping')[0];
      ws.receive({ type: 'remote:ping:response', id: ping.id, payload: { ok: false, unsupported: true } });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('waking during a reconnect backoff reconnects now instead of waiting it out', async () => {
      const ws = await signedIn();
      ws.close(1006);                                    // dropped; first retry scheduled 1 s out
      await vi.advanceTimersByTimeAsync(1000);
      latest().close(1006);                              // that retry failed too; the next waits 2 s
      await Promise.resolve();
      const before = FakeWebSocket.instances.length;
      wake();
      expect(FakeWebSocket.instances.length).toBe(before + 1);
    });

    it('coming back online counts as waking', async () => {
      const ws = await signedIn();
      shim.checkConnectionAfterWake();
      expect(ws.sentOf('remote:ping')).toHaveLength(1);
    });

    it('one check at a time: repeated wake events send one question', async () => {
      const ws = await signedIn();
      wake(); wake(); wake();
      expect(ws.sentOf('remote:ping')).toHaveLength(1);
    });

    it('does nothing before the first sign-in: that screen owns the first connection', async () => {
      wake();
      expect(FakeWebSocket.instances).toHaveLength(0);
    });

    it('does nothing on the Android app\'s own bridge', async () => {
      await setup('file:');
      const p = shim.connect('android-local', false);
      latest().open();
      latest().receive({ type: 'auth:ok', platform: 'android' });
      await p;
      wake();
      expect(latest().sentOf('remote:ping')).toHaveLength(0);
    });
  });
});

// A browser's close() only STARTS closing and the close event arrives later; these fakes keep that
// order, where the bugs live.
describe('remote-shim — overlapping connections', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeWebSocket.instances.push(this); }
    send(data: string) { if (this.readyState !== FakeWebSocket.OPEN) throw new Error('not open'); this.sent.push(data); }
    close() { if (this.readyState === 3) return; this.readyState = 2; }
    fireClose(code = 1006) { this.readyState = 3; this.onclose?.({ code, reason: '' }); }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    sentOf(type: string) { return this.sent.map((s) => JSON.parse(s)).filter((m) => m.type === type); }
  }

  const g = globalThis as any;
  let shim: typeof import('../src/renderer/remote-shim');
  let store: Record<string, string>;
  let doc: EventTarget & { visibilityState: string };
  const latest = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  const claude = () => g.claude;
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

  async function setup(opts: { protocol?: string; search?: string } = {}) {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    FakeWebSocket.instances = [];
    const target = new EventTarget();
    g.WebSocket = FakeWebSocket;
    g.window = globalThis;
    g.addEventListener = target.addEventListener.bind(target);
    g.removeEventListener = target.removeEventListener.bind(target);
    g.dispatchEvent = target.dispatchEvent.bind(target);
    g.location = { protocol: opts.protocol ?? 'http:', host: 'desk:9900', search: opts.search ?? '' };
    doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    g.document = doc;
    store = {};
    g.localStorage = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    };
    await import('../src/renderer/platform');
    shim = await import('../src/renderer/remote-shim');
    shim.installShim();
  }

  async function signedIn() {
    store['youcoded-remote-token'] = 'dev-1:secret';
    const p = shim.connect('dev-1:secret', true);
    latest().open();
    latest().receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
    await p;
    return latest();
  }

  afterEach(() => {
    vi.useRealTimers();
    for (const k of ['WebSocket', 'document', 'addEventListener', 'removeEventListener', 'dispatchEvent']) delete g[k];
  });

  describe('what a request that fails is called', () => {
    it('says it in words, never the internal request name', async () => {
      await setup();
      await signedIn();
      const created = claude().session.create({ cwd: '/tmp' }).then(() => 'ok', (e: Error) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      const err = await created;
      expect(err.message).toBe("Your computer didn't answer in time, so this may or may not have happened.");
      expect(err.outcomeUnknown).toBe(true);
    });
  });

  describe('a sign-in reply that never arrives', () => {
    it('gives up after a minute and tries again with the saved key', async () => {
      await setup();
      store['youcoded-remote-token'] = 'dev-1:secret';
      const events: any[] = [];
      shim.startSavedKeySignIn((e) => events.push(e));
      latest().open();                                  // opened, then silence
      await vi.advanceTimersByTimeAsync(59_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events).toEqual([{ type: 'failed', kind: 'no-answer' }]);
      expect(FakeWebSocket.instances.length).toBeGreaterThan(1);
      // The words on screen must not claim the computer hung up: it was the phone that gave up.
      const { signInFailureText } = await import('../src/renderer/saved-computer-notices');
      expect(signInFailureText(events[0])).toBe("Your computer didn't answer the sign-in.");
    });
  });

  describe('an Android app paired to a computer that refuses it', () => {
    async function pairThenReconnectRefused(reason: string) {
      await setup({ protocol: 'file:', search: '?bridgeToken=bt&bridgePort=9901' });
      const pairing = shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw');
      for (let i = 0; i < 200 && FakeWebSocket.instances.length === 0; i++) await new Promise((r) => setImmediate(r));
      const first = latest();
      expect(first.url).toBe('ws://desk.tail1234.ts.net:9900/ws');
      first.open();
      first.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await pairing;
      first.fireClose(1006);                          // the computer went away
      await vi.advanceTimersByTimeAsync(1000);        // the app comes back with its key
      const retry = latest();
      expect(retry.url).toBe('ws://desk.tail1234.ts.net:9900/ws');
      retry.open();
      retry.receive({ type: 'auth:failed', reason });
      await settle();
      return retry;
    }

    it('ends up with ONE connection to its own runtime, even when the refused close arrives late', async () => {
      const refused = await pairThenReconnectRefused('revoked');
      refused.fireClose(4003);                        // the refused socket's close event, after the fallback began
      await vi.advanceTimersByTimeAsync(10_000);
      expect(FakeWebSocket.instances.filter((s) => s.url.startsWith('ws://localhost:'))).toHaveLength(1);
    });

    it('goes back to local mode only once its own runtime has answered, so the mode and the capabilities change together', async () => {
      await pairThenReconnectRefused('revoked');
      const { isRemoteMode } = await import('../src/renderer/platform');
      expect(isRemoteMode()).toBe(true);              // the fallback has started, nothing has answered yet
      const own = FakeWebSocket.instances.find((w) => w.url.startsWith('ws://localhost:'))!;
      own.open();
      own.receive({ type: 'auth:ok', platform: 'android', protocolVersion: 1, capabilities: { } });
      await settle();
      expect(isRemoteMode()).toBe(false);
      expect(claude().capabilities).toMatchObject({ });
    });

    const noticesSeen = () => {
      const seen: any[] = [];
      g.addEventListener('youcoded:notice', (e: any) => seen.push(e.detail));
      return seen;
    };

    it('says why the phone is back on its own chats when a reconnect is refused', async () => {
      const seen: any[] = [];
      const off = (e: any) => seen.push(e.detail);
      await setup({ protocol: 'file:', search: '?bridgeToken=bt&bridgePort=9901' });
      g.addEventListener('youcoded:notice', off);
      const pairing = shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw');
      for (let i = 0; i < 200 && FakeWebSocket.instances.length === 0; i++) await new Promise((r) => setImmediate(r));
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await pairing;
      latest().fireClose(1006);
      await vi.advanceTimersByTimeAsync(1000);
      latest().open();
      latest().receive({ type: 'auth:failed', reason: 'revoked' });
      await settle();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ untilClosed: true });
      expect(seen[0].message).toContain('removed or signed out this phone');
    });

    // Removed on the computer WHILE connected: the socket is closed, no sign-in is refused.
    it.each([
      [4003, 'removed or signed out this phone'],
      [4006, 'without use'],
      [4005, 'Update YouCoded on this phone'],
    ])('a close with %i while connected returns the phone to its own runtime and says why', async (code, words) => {
      await setup({ protocol: 'file:', search: '?bridgeToken=bt&bridgePort=9901' });
      const seen = noticesSeen();
      const pairing = shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw');
      for (let i = 0; i < 200 && FakeWebSocket.instances.length === 0; i++) await new Promise((r) => setImmediate(r));
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await pairing;
      latest().fireClose(code as number);
      await settle();
      expect(latest().url).toMatch(/^ws:\/\/localhost:/);
      expect(store['youcoded-last-computer']).toBeUndefined();
      expect(seen.map((n) => n.message).join()).toContain(words);
    });

    it('keeps its computer through a long outage instead of falling back to its own runtime', async () => {
      // A laptop asleep a long time must not lose its pairing.
      await setup({ protocol: 'file:', search: '?bridgeToken=bt&bridgePort=9901' });
      const pairing = shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw');
      for (let i = 0; i < 200 && FakeWebSocket.instances.length === 0; i++) await new Promise((r) => setImmediate(r));
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await pairing;
      expect(JSON.parse(store['youcoded-last-computer'])).toEqual({ host: 'desk.tail1234.ts.net', port: 9900 });
      latest().fireClose(1006);
      for (let i = 0; i < 25; i++) {                   // far past the old limit of ten
        await vi.advanceTimersByTimeAsync(60_000);
        latest().fireClose(1006);
      }
      expect(FakeWebSocket.instances.filter((s) => s.url.startsWith('ws://localhost:'))).toHaveLength(0);
      expect(latest().url).toBe('ws://desk.tail1234.ts.net:9900/ws');
      expect(store['youcoded-remote-target']).toBe('ws://desk.tail1234.ts.net:9900/ws');
      expect(store['youcoded-remote-token']).toBe('dev-1:s');
    });

    it('forgets the computer to come back to once it refuses the key', async () => {
      await pairThenReconnectRefused('revoked');
      expect(store['youcoded-last-computer']).toBeUndefined();
    });

    it('keeps the pairing when the computer only switched remote access off', async () => {
      await pairThenReconnectRefused('no-password-configured');
      expect(store['youcoded-remote-target']).toBe('ws://desk.tail1234.ts.net:9900/ws');
      expect(store['youcoded-remote-token']).toBe('dev-1:s');
      expect(FakeWebSocket.instances.filter((s) => s.url.startsWith('ws://localhost:'))).toHaveLength(0);
    });
  });

  // The Android app's saved computers live in its own runtime, but while it is paired its one
  // connection talks to the computer, which has no such list. Removing a computer then answered
  // "done" and changed nothing: the pairing (address and password) stayed on the phone.
  describe('an Android app paired to a computer edits the saved computers on the phone', () => {
    async function paired() {
      await setup({ protocol: 'file:', search: '?bridgeToken=bt&bridgePort=9901' });
      const pairing = shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw');
      for (let i = 0; i < 200 && FakeWebSocket.instances.length === 0; i++) await new Promise((r) => setImmediate(r));
      const desk = latest();
      desk.open();
      desk.receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await pairing;
      return desk;
    }

    // The saved computers are the Android app's own, so they go through the host object its WebView
    // injects, never a socket.
    const calls: Array<{ id: string; type: string; payload: unknown; token?: string }> = [];
    beforeEach(() => {
      calls.length = 0;
      (globalThis as any).YouCodedHost = { invoke: (id: string, type: string, json: string, token: string) => calls.push({ id, type, payload: JSON.parse(json), token }) };
    });
    afterEach(() => { delete (globalThis as any).YouCodedHost; });
    const reply = (i: number, value: unknown, error?: string) => (globalThis as any).__youcodedHost.reply(calls[i].id, JSON.stringify(value), error);

    it('removing a computer goes to the Android app, which answers it', async () => {
      const desk = await paired();
      const sockets = FakeWebSocket.instances.length;
      const removing = claude().android.removePairedDevice('desk.tail1234.ts.net', 9900);
      expect(calls.map(({ type, payload }) => ({ type, payload }))).toEqual([{ type: 'android:remove-paired-device', payload: { host: 'desk.tail1234.ts.net', port: 9900 } }]);
      // The app answers only calls carrying this run's page token (it hands its object to every frame).
      expect(calls[0].token).toBe('bt');
      reply(0, true);
      await expect(removing).resolves.toBe(true);
      expect(FakeWebSocket.instances.length).toBe(sockets);       // no side connection
      expect(desk.sentOf('android:remove-paired-device')).toHaveLength(0);
      expect(claude().session.canSend()).toBe(true);             // the computer connection is untouched
    });

    it('the list and a save reach the app too', async () => {
      await paired();
      const listing = claude().android.getPairedDevices();
      reply(0, { devices: [{ host: 'desk.tail1234.ts.net', port: 9900 }] });
      await expect(listing).resolves.toEqual({ devices: [{ host: 'desk.tail1234.ts.net', port: 9900 }] });
      const saving = claude().android.savePairedDevice({ name: 'Desk', host: 'desk.tail1234.ts.net', port: 9900, password: 'pw' });
      expect(calls[1]).toMatchObject({ type: 'android:save-paired-device', payload: { name: 'Desk', host: 'desk.tail1234.ts.net', port: 9900, password: 'pw' } });
      reply(1, true);
      await expect(saving).resolves.toBe(true);
    });

    it('an app that refuses fails the call instead of pretending it worked', async () => {
      await paired();
      const removing = claude().android.removePairedDevice('desk.tail1234.ts.net', 9900);
      reply(0, null, 'The phone could not remove it.');
      await expect(removing).rejects.toThrow('The phone could not remove it.');
    });
  });

  // The computer tells every client `platform: 'desktop'`, but the DEVICE decides for a touch screen, or a
  // phone browser types through xterm's hidden box.
  describe('the platform a browser reports after signing in', () => {
    async function signInWithPointer(coarse: boolean) {
      await setup();
      g.matchMedia = (q: string) => ({ matches: coarse && q === '(pointer: coarse)' });
      delete g.__PLATFORM__;
      const p = shim.connect('pw', false);
      latest().open();
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await p;
    }
    afterEach(() => { delete g.matchMedia; delete g.__PLATFORM__; });

    it('a phone (touch first) is a touch browser, not the computer it talks to', async () => {
      await signInWithPointer(true);
      expect(g.__PLATFORM__).toBe('browser');
    });

    it('a mouse-first browser keeps what the computer said', async () => {
      await signInWithPointer(false);
      expect(g.__PLATFORM__).toBe('desktop');
    });
  });

  describe('an older connection attempt cannot disturb a newer one', () => {
    it('"Enter password instead", then the old attempt gets through: still connected, still able to send', async () => {
      await setup();
      store['youcoded-remote-token'] = 'dev-1:secret';
      shim.startSavedKeySignIn(() => {});
      const stale = latest();                         // no network yet: stuck connecting
      shim.stopSavedKeySignIn();
      const login = shim.connect('pw', false);
      const fresh = latest();
      fresh.open();
      fresh.receive({ type: 'auth:ok', deviceId: 'dev-2', secret: 's2', platform: 'desktop' });
      await login;
      stale.open();                                   // the old attempt finally opens
      stale.fireClose(4000);                          // and the host's auth timeout closes it
      await vi.advanceTimersByTimeAsync(20_000);      // past its own 15 s connect timeout
      expect(claude().session.canSend()).toBe(true);
      expect(fresh.sentOf('auth')).toHaveLength(1);
    });
  });

  describe('the wake check does not replace a connection that is working', () => {
    it('anything arriving from the computer after the check counts as an answer', async () => {
      await setup();
      const ws = await signedIn();
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(ws.sentOf('remote:ping')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3_000);
      ws.receive({ type: 'status:data', payload: {} }); // a catch-up in progress, arriving ahead of the reply
      await vi.advanceTimersByTimeAsync(10_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('waits 10 s of silence, not 5, before replacing it', async () => {
      await setup();
      await signedIn();
      doc.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });
  });

  describe('requests cut off by a drop', () => {
    it('fail at once, and the reconnect asks the computer whether they ran', async () => {
      await setup();
      const ws = await signedIn();
      let outcome = 'pending';
      claude().skills.list().then(() => { outcome = 'resolved'; }, (e: Error) => { outcome = e.message; });
      const req = ws.sentOf('skills:list')[0];
      ws.fireClose(1006);
      await settle();
      expect(outcome).toBe('Lost the connection before the computer answered.');
      await vi.advanceTimersByTimeAsync(1000);
      const back = latest();
      back.open();
      back.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
      await settle();
      expect(back.sentOf('remote:request-outcome')[0]?.payload.ids).toContain(req.id);
    });
  });

  describe('the network coming back', () => {
    it('before the first sign-in, tries the saved key at once instead of waiting out the retry', async () => {
      await setup();
      store['youcoded-remote-token'] = 'dev-1:secret';
      shim.startSavedKeySignIn(() => {});
      latest().fireClose(1006);                       // no network
      await settle();
      expect(FakeWebSocket.instances).toHaveLength(1);
      g.dispatchEvent(new Event('online'));
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it('the real online and pageshow events run the check; a normal page load does not', async () => {
      await setup();
      const ws = await signedIn();
      g.dispatchEvent(new Event('online'));
      const first = ws.sentOf('remote:ping');
      expect(first).toHaveLength(1);
      ws.receive({ type: 'remote:ping:response', id: first[0].id, payload: { ok: true } });
      g.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
      expect(ws.sentOf('remote:ping')).toHaveLength(1);
      g.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      expect(ws.sentOf('remote:ping')).toHaveLength(2);
    });
  });

  describe('a computer that stops accepting this device after it connected', () => {
    it('says so when the reconnect is refused', async () => {
      await setup();
      const refusals: string[] = [];
      shim.onCredentialRefused((r) => refusals.push(r));
      const ws = await signedIn();
      ws.fireClose(1006);
      await vi.advanceTimersByTimeAsync(1000);
      latest().open();
      latest().receive({ type: 'auth:failed', reason: 'revoked' });
      await settle();
      expect(refusals).toEqual(['revoked']);
    });

    it('says so when it unpairs the device while connected', async () => {
      await setup();
      const refusals: string[] = [];
      shim.onCredentialRefused((r) => refusals.push(r));
      const ws = await signedIn();
      ws.fireClose(4003);
      expect(refusals).toEqual(['revoked']);
    });

    it('a tab another tab took over stops, keeps the key, and does not take it back', async () => {
      await setup();
      const refusals: string[] = [];
      shim.onCredentialRefused((r) => refusals.push(r));
      const ws = await signedIn();
      ws.fireClose(4011);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(refusals).toEqual(['replaced']);
      expect(FakeWebSocket.instances).toHaveLength(1);      // no reconnect that would kick the other tab
      expect(store['youcoded-remote-token']).toBe('dev-1:secret');
      // Neither the network coming back nor the tab being shown again takes it back; only Reload does.
      shim.checkConnectionAfterWake();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('the Android app whose old connection was replaced just reconnects', async () => {
      await setup({ protocol: 'file:', search: '?bridgeToken=bt&bridgePort=9901' });
      const pairing = shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw');
      for (let i = 0; i < 200 && FakeWebSocket.instances.length === 0; i++) await new Promise((r) => setImmediate(r));
      latest().open();
      // The app's own page is not the computer's: nothing is sent ahead of the sign-in until that computer has said it may.
      expect(latest().sent.map((d) => JSON.parse(d).type)).toEqual(['auth']);
      latest().receive({ type: 'auth:ok', deviceId: 'dev-1', secret: 's', platform: 'desktop' });
      await pairing;
      latest().fireClose(4011);
      await vi.advanceTimersByTimeAsync(1000);
      expect(latest().url).toBe('ws://desk.tail1234.ts.net:9900/ws');
      expect(FakeWebSocket.instances).toHaveLength(2);
    });
  });
});

// "Update your computer" only when it answers a plain web request; "unable to reach" otherwise.
describe('remote-shim — telling an out-of-date computer from an unreachable one', () => {
  isolateGlobals();
  const g = globalThis as any;
  let savedFetch: unknown;
  beforeEach(() => { savedFetch = g.fetch; vi.resetModules(); g.location = { protocol: 'http:', host: 'desk:9900', search: '' }; });
  afterEach(() => { g.fetch = savedFetch; });

  it('asks the computer\'s web address (not the socket path) and reports that it answered', async () => {
    const seen: string[] = [];
    g.fetch = vi.fn(async (u: string) => { seen.push(u); return {}; });
    const { computerAnswers } = await import('../src/renderer/computer-answers');
    expect(await computerAnswers('ws://desk.tail1234.ts.net:9900/ws?x=1')).toBe(true);
    expect(seen).toEqual(['http://desk.tail1234.ts.net:9900/']);
  });

  it('reports no answer when the request fails or the address is not one', async () => {
    g.fetch = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    const { computerAnswers } = await import('../src/renderer/computer-answers');
    expect(await computerAnswers('ws://100.64.0.5:9900/ws')).toBe(false);
    expect(await computerAnswers('not a url')).toBe(false);
  });

  it('gives up after its time limit when nothing answers', async () => {
    g.fetch = vi.fn((_u: string, init: { signal?: AbortSignal }) => new Promise((_r, rej) => {
      init.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    }));
    const { computerAnswers } = await import('../src/renderer/computer-answers');
    expect(await computerAnswers('ws://100.64.0.5:9900/ws', 20)).toBe(false);
  });
});

// The phone's OWN backend dropping: keep trying, retry at once on wake, and say "reconnecting".
describe('remote-shim — the phone\'s own backend dropping', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeWebSocket.instances.push(this); }
    send(data: string) { if (this.readyState !== FakeWebSocket.OPEN) throw new Error('not open'); this.sent.push(data); }
    close(code = 1000, reason = '') { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code, reason }); }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  }

  let shim: typeof import('../src/renderer/remote-shim');
  let doc: EventTarget & { visibilityState: string };
  let phases: string[];
  const latest = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    FakeWebSocket.instances = [];
    const g = globalThis as any;
    const target = new EventTarget();
    g.WebSocket = FakeWebSocket;
    g.window = globalThis;
    g.addEventListener = target.addEventListener.bind(target);
    g.removeEventListener = target.removeEventListener.bind(target);
    g.dispatchEvent = target.dispatchEvent.bind(target);
    g.location = { protocol: 'file:', host: '', search: '?bridgeToken=tok' };
    doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    g.document = doc;
    const store: Record<string, string> = {};
    g.localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } };
    shim = await import('../src/renderer/remote-shim');
    shim.installShim();
    phases = [];
    (globalThis as any).claude.on.remoteConversationStatus((s: any) => phases.push(s.phase));
    const p = shim.connect('android-local', false);
    latest().open();
    latest().receive({ type: 'auth:ok', platform: 'ios' });
    await p;
  });
  afterEach(() => { vi.useRealTimers(); delete (globalThis as any).WebSocket; delete (globalThis as any).document; });

  it('keeps retrying well past the old 16 s limit and recovers when the backend returns', async () => {
    latest().close(1006);
    // Every attempt fails to connect for two minutes.
    for (let i = 0; i < 12; i++) { await vi.advanceTimersByTimeAsync(15_000); latest().close(1006); }
    const before = FakeWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(FakeWebSocket.instances.length).toBeGreaterThan(before);   // still trying
    latest().open();
    latest().receive({ type: 'auth:ok', platform: 'ios' });
    await Promise.resolve();
    expect(FakeWebSocket.instances.length).toBeGreaterThan(5);
  });

  it('waking or coming online retries at once instead of waiting out the backoff', async () => {
    latest().close(1006);
    await vi.advanceTimersByTimeAsync(0);
    const before = FakeWebSocket.instances.length;
    shim.checkConnectionAfterWake();
    expect(FakeWebSocket.instances.length).toBe(before + 1);
  });

  it('says "reconnecting" while it is down and clears it when it is back', async () => {
    latest().close(1006);
    expect(phases).toContain('reconnecting');
    await vi.advanceTimersByTimeAsync(600);
    latest().open();
    latest().receive({ type: 'auth:ok', platform: 'ios' });
    await Promise.resolve();
    expect(phases[phases.length - 1]).toBe('complete');
    // Never the computer-copy phases.
    expect(phases).not.toContain('restoring');
  });
});
