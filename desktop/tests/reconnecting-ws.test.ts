// Pins the shared reconnecting-WebSocket engine contract (backoff, no-token policy, supersede guard, intentional teardown) because presence and sync sockets both rely on it never silently dying or reconnecting after a deliberate close.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createReconnectingWs, type ReconnectingWsHooks } from '../src/main/reconnecting-ws';

class FakeWs {
  static instances: FakeWs[] = [];
  readyState = 0;
  handlers: Record<string, (...a: any[]) => void> = {};
  sent: string[] = [];
  closeCalls: any[][] = [];
  constructor(public url: string, public opts: any) { FakeWs.instances.push(this); }
  on(e: string, l: (...a: any[]) => void) { this.handlers[e] = l; }
  send(d: string) { this.sent.push(d); }
  close(...a: any[]) { this.closeCalls.push(a); }
  open() { this.readyState = 1; this.handlers.open?.(); }
  emit(e: string, ...a: any[]) { this.handlers[e]?.(...a); }
}

function setup(over: Partial<ReconnectingWsHooks> = {}) {
  const hooks = {
    Ctor: FakeWs as any,
    getUrl: () => 'wss://x/y',
    getToken: () => 'tok',
    noToken: 'wait',
    closeReason: 'bye',
    onMessage: vi.fn(),
    onConnected: vi.fn(),
    onDisconnected: vi.fn(),
    onError: vi.fn(),
    onReplay: vi.fn(),
    onTeardown: vi.fn(),
    ...over,
  } as ReconnectingWsHooks & Record<string, any>;
  return { hooks, ws: createReconnectingWs(hooks) };
}

describe('reconnecting-ws', () => {
  beforeEach(() => { vi.useFakeTimers(); FakeWs.instances = []; });
  afterEach(() => { vi.useRealTimers(); });

  it('connects with bearer header and reports open state', () => {
    const { ws, hooks } = setup();
    ws.setDesired(true);
    const s = FakeWs.instances[0];
    expect(s.url).toBe('wss://x/y');
    expect(s.opts.headers.Authorization).toBe('Bearer tok');
    expect(ws.isOpen()).toBe(false);
    expect(ws.send('a')).toBe(false);
    s.open();
    expect(hooks.onConnected).toHaveBeenCalledOnce();
    expect(ws.isOpen()).toBe(true);
    expect(ws.send('a')).toBe(true);
    expect(s.sent).toContain('a');
  });

  it('send returns false when the socket throws', () => {
    const { ws } = setup();
    ws.setDesired(true);
    const s = FakeWs.instances[0];
    s.open();
    s.send = () => { throw new Error('x'); };
    expect(ws.send('a')).toBe(false);
  });

  it('pings every 30s while open', () => {
    const { ws } = setup();
    ws.setDesired(true);
    const s = FakeWs.instances[0];
    s.open();
    vi.advanceTimersByTime(30_000);
    expect(s.sent).toEqual([JSON.stringify({ type: 'ping' })]);
  });

  // A network change can leave the socket "open" with nothing coming back; only silence shows it.
  it('drops a socket that stops answering, and keeps one that answers', () => {
    const { ws } = setup();
    ws.setDesired(true);
    const s = FakeWs.instances[0];
    const terminate = vi.fn(() => s.emit('close', 1006, undefined));
    (s as any).terminate = terminate;
    s.open();
    for (let i = 0; i < 4; i++) { vi.advanceTimersByTime(30_000); s.emit('message', '{"type":"pong"}'); }
    expect(terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(90_000);
    expect(terminate).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(FakeWs.instances.length).toBe(2);
  });

  it('gives up on a handshake that never finishes', () => {
    const { ws } = setup();
    ws.setDesired(true);
    expect(FakeWs.instances[0].opts.handshakeTimeout).toBe(30_000);
  });

  it('reconnects with capped backoff and resets after a successful open', () => {
    const { ws, hooks } = setup();
    ws.setDesired(true);
    const delays = [1000, 2000, 5000, 10000, 30000, 30000];
    for (let i = 0; i < delays.length; i++) {
      const s = FakeWs.instances[i];
      s.emit('close', 1006, undefined);
      expect(ws.isStalled()).toBe(false);
      vi.advanceTimersByTime(delays[i] - 1);
      expect(FakeWs.instances.length).toBe(i + 1);
      vi.advanceTimersByTime(1);
      expect(FakeWs.instances.length).toBe(i + 2);
    }
    FakeWs.instances[6].open();
    FakeWs.instances[6].emit('close', 1006, undefined);
    vi.advanceTimersByTime(1000);
    expect(FakeWs.instances.length).toBe(8);
    expect(hooks.onDisconnected).toHaveBeenCalledWith({ code: 1006, reason: undefined });
  });

  it('stringifies close reason and fires teardown before disconnect', () => {
    const order: string[] = [];
    const { ws, hooks } = setup({ onTeardown: () => order.push('t'), onDisconnected: () => order.push('d') });
    ws.setDesired(true);
    FakeWs.instances[0].emit('close', 4001, Buffer.from('nope'));
    expect(order).toEqual(['t', 'd']);
    expect(hooks.onMessage).not.toHaveBeenCalled();
  });

  it('error surfaces to hook and closes the socket; no onError hook is tolerated', () => {
    const { ws, hooks } = setup();
    ws.setDesired(true);
    const err = new Error('boom');
    FakeWs.instances[0].emit('error', err);
    expect(hooks.onError).toHaveBeenCalledWith(err);
    expect(FakeWs.instances[0].closeCalls.length).toBe(1);

    const b = setup({ onError: undefined });
    b.ws.setDesired(true);
    const s = FakeWs.instances[FakeWs.instances.length - 1];
    expect(() => s.emit('error', err)).not.toThrow();
    expect(s.closeCalls.length).toBe(1);
  });

  it('intentional teardown closes with reason, emits once, and never reconnects', () => {
    const { ws, hooks } = setup();
    ws.setDesired(true);
    const s = FakeWs.instances[0];
    s.open();
    ws.setDesired(false);
    expect(s.closeCalls[0]).toEqual([1000, 'bye']);
    expect(hooks.onDisconnected).toHaveBeenCalledWith({ code: 1000, intentional: true });
    s.emit('close', 1000, 'bye'); // late async close is ignored
    vi.advanceTimersByTime(60_000);
    expect(FakeWs.instances.length).toBe(1);
    expect(hooks.onDisconnected).toHaveBeenCalledTimes(1);
    expect(ws.isStalled()).toBe(false);
    expect(ws.isOpen()).toBe(false);
  });

  it('turning off while backing off cancels the retry', () => {
    const { ws, hooks } = setup();
    ws.setDesired(true);
    FakeWs.instances[0].emit('close', 1006, undefined);
    ws.setDesired(false);
    vi.advanceTimersByTime(60_000);
    expect(FakeWs.instances.length).toBe(1);
    expect(hooks.onDisconnected).toHaveBeenCalledTimes(1);
  });

  it('frames and events from a superseded socket are ignored', () => {
    const { ws, hooks } = setup();
    ws.setDesired(true);
    const old = FakeWs.instances[0];
    ws.setDesired(false);
    ws.setDesired(true);
    const fresh = FakeWs.instances[1];
    old.open();
    old.emit('message', 'late');
    old.emit('close', 1006, undefined);
    expect(hooks.onConnected).not.toHaveBeenCalled();
    expect(hooks.onMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(FakeWs.instances.length).toBe(2);
    fresh.open();
    fresh.emit('message', 'hi');
    expect(hooks.onMessage).toHaveBeenCalledWith('hi');
  });

  it('setDesired(true) is idempotent: replay only on an OPEN socket, no second socket', () => {
    const { ws, hooks } = setup();
    ws.setDesired(true);
    ws.setDesired(true);
    expect(hooks.onReplay).not.toHaveBeenCalled(); // still connecting
    FakeWs.instances[0].open();
    ws.setDesired(true);
    expect(hooks.onReplay).toHaveBeenCalledOnce();
    expect(FakeWs.instances.length).toBe(1);
  });

  it('setDesired(false) when already off does nothing', () => {
    const { ws, hooks } = setup();
    ws.setDesired(false);
    expect(hooks.onTeardown).not.toHaveBeenCalled();
    expect(hooks.onDisconnected).not.toHaveBeenCalled();
  });

  it("noToken 'wait' stays quiet and reads as stalled", () => {
    const { ws } = setup({ getToken: () => null });
    ws.setDesired(true);
    vi.advanceTimersByTime(120_000);
    expect(FakeWs.instances.length).toBe(0);
    expect(ws.isStalled()).toBe(true);
  });

  it("noToken 'poll' re-checks every 30s indefinitely and connects once a token appears", () => {
    let token: string | null = null;
    const { ws } = setup({ noToken: 'poll', getToken: () => token });
    ws.setDesired(true);
    expect(ws.isStalled()).toBe(false);
    vi.advanceTimersByTime(30_000 * 3);
    expect(FakeWs.instances.length).toBe(0);
    expect(ws.isStalled()).toBe(false); // still polling after several fired retries
    token = 'late';
    vi.advanceTimersByTime(30_000);
    expect(FakeWs.instances.length).toBe(1);
    expect(FakeWs.instances[0].opts.headers.Authorization).toBe('Bearer late');
  });

  it('re-calling setDesired(true) after a token appears connects (wait policy)', () => {
    let token: string | null = null;
    const { ws } = setup({ getToken: () => token });
    ws.setDesired(true);
    token = 't';
    ws.setDesired(true);
    expect(FakeWs.instances.length).toBe(1);
  });

  it('destroy stops everything, runs teardown, closes socket', () => {
    const { ws, hooks } = setup();
    ws.setDesired(true);
    const s = FakeWs.instances[0];
    s.open();
    ws.destroy();
    expect(hooks.onTeardown).toHaveBeenCalled();
    expect(s.closeCalls.length).toBe(1);
    expect(ws.isOpen()).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(s.sent).toEqual([]); // ping timer cleared
    expect(ws.isStalled()).toBe(false);
  });

  it('destroy cancels a pending retry', () => {
    const { ws } = setup();
    ws.setDesired(true);
    FakeWs.instances[0].emit('close', 1006, undefined);
    ws.destroy();
    vi.advanceTimersByTime(60_000);
    expect(FakeWs.instances.length).toBe(1);
  });
});
