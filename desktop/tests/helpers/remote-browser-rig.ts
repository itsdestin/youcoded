// One-call "open the phone's page" for the remote-shim tests: installs the browser globals the shim reads
// (fake WebSocket, location, localStorage, optional document / window events), loads a FRESH copy of the shim
// and hands back the pieces a test needs. Pair with isolateGlobals() from ./remote-shim-rig at file top and
// closePage() in afterEach.
import { vi } from 'vitest';
import { makeFakeWebSocket, type FakeSocket, type FakeSocketOptions } from './remote-shim-rig';

export interface PageOptions {
  protocol?: string;
  host?: string;
  search?: string;
  origin?: string;
  /** How the fake socket answers close(); see makeFakeWebSocket. */
  close?: FakeSocketOptions['close'];
  /** Which clocks to fake (none by default: real timers). */
  fake?: string[];
  /** Give the page a `document` (visibilitychange) and window events (online/offline/pageshow). */
  events?: 'visible' | 'hidden';
  /** A key already saved in localStorage. */
  token?: string;
  /** Reuse this localStorage content (a page reload on the same browser). */
  store?: Record<string, string>;
  /** Extra globals, e.g. innerWidth. */
  globals?: Record<string, unknown>;
  /** Call installShim() (default true). */
  install?: boolean;
}

const EXTRA = ['document', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'sessionStorage', 'matchMedia',
  '__PLATFORM__', 'innerWidth', 'innerHeight', 'YouCodedHost'];

export async function openPage(o: PageOptions = {}) {
  const g = globalThis as any;
  vi.resetModules();
  if (o.fake) vi.useFakeTimers({ toFake: o.fake as any });
  const Sock = makeFakeWebSocket({ close: o.close ?? 'fire' });
  g.WebSocket = Sock;
  g.window = globalThis;
  delete g.claude;
  delete g.__PLATFORM__;
  g.location = { protocol: o.protocol ?? 'http:', host: o.host ?? 'desk:9900', search: o.search ?? '', origin: o.origin };
  const store: Record<string, string> = o.store ?? (o.token ? { 'youcoded-remote-token': o.token } : {});
  g.localStorage = {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => { store[k] = v; },
    removeItem: (k: string) => { delete store[k]; },
  };
  let doc: (EventTarget & { visibilityState: string }) | undefined;
  if (o.events) {
    const bus = new EventTarget();
    g.addEventListener = bus.addEventListener.bind(bus);
    g.removeEventListener = bus.removeEventListener.bind(bus);
    g.dispatchEvent = bus.dispatchEvent.bind(bus);
    doc = Object.assign(new EventTarget(), { visibilityState: o.events });
    g.document = doc;
  }
  Object.assign(g, o.globals);
  const shim = await import('../../src/renderer/remote-shim');
  if (o.install !== false) shim.installShim();
  const latest = (): FakeSocket => Sock.instances[Sock.instances.length - 1];
  /** The page signs in with the password (or, `saved`, with its saved key) and the computer says yes. */
  async function signIn(authOk: Record<string, unknown> = {}, saved = false, password = 'pw') {
    const p = saved ? shim.connect('dev-1:secret', true) : shim.connect(password, false);
    const ws = latest();
    ws.open();
    ws.receive({ type: 'auth:ok', deviceId: 'dev-1', ...(saved ? {} : { secret: 's' }), platform: 'desktop', ...authOk });
    await p;
    return ws;
  }
  /** The socket dropped, the shim's first backoff passes, and the retry is accepted. Needs fake setTimeout. */
  async function reconnect(ws: FakeSocket, authOk: Record<string, unknown> = {}) {
    ws.close();
    await vi.advanceTimersByTimeAsync(1000);
    const next = latest();
    next.open();
    next.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', ...authOk });
    await Promise.resolve();
    return next;
  }
  return {
    g, shim, Sock, store, doc, latest, signIn, reconnect,
    claude: () => g.claude,
    types: (ws: FakeSocket) => ws.types(),
    /** A request the page just made is answered with `payload`. */
    answer(ws: FakeSocket, type: string, payload: unknown, which = -1) {
      const req = ws.sentOf(type).at(which);
      ws.receive({ type: `${type}:response`, id: req.id, payload });
      return req;
    },
  };
}

export type Page = Awaited<ReturnType<typeof openPage>>;

export function closePage() {
  const g = globalThis as any;
  vi.useRealTimers();
  for (const k of ['WebSocket', ...EXTRA]) delete g[k];
}
