// The who-is-online (presence) connection the main process holds for the signed-in account: connecting,
// recovering, sleep/idle gates, renderer reloads, and hidden (incognito) mode. Real client + shared
// reconnect engine, with a fake socket and fake timers (no network).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPresenceSocket, probeHiddenPresence, wakeEvidence, SUSPEND_GRACE_MS, HUMAN_INPUT_TYPES } from '../src/main/presence-socket';
import { FakeSocket, expectBackoffLadder } from './helpers/fake-ws';

function start(opts: { token?: () => string | null; open?: boolean; hidden?: boolean } = {}) {
  const events: Array<Record<string, any>> = [];
  const sock = createPresenceSocket({ getToken: opts.token ?? (() => 'tok'), onEvent: (ev) => events.push(ev), WebSocketCtor: FakeSocket as any });
  if (opts.hidden) sock.setHidden(true);
  sock.setDesired(true);
  const ws = FakeSocket.instances[0] as FakeSocket | undefined;
  if (opts.open) ws!.emit('open');
  const types = () => events.map((e) => e.type);
  return { sock, events, ws: ws!, types };
}
const bob = { id: 'github:2', display_name: 'Bob', handle: 'bob', status: 'idle' };
const carol = { id: 'github:3', display_name: 'Carol', handle: 'carol', status: 'idle' };

describe('who-is-online connection', () => {
  beforeEach(() => { FakeSocket.instances = []; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('connects with the token, pings, retries on a capped ladder that resets after a good connection, and can be turned off mid-retry', () => {
    const { sock, ws, types } = start({ open: true });
    expect(ws.opts.headers.Authorization).toBe('Bearer tok');
    expect(types()).toEqual(['connected']);
    expect(sock.isConnected()).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(ws.sentFrames()).toEqual([{ type: 'ping' }]);

    expectBackoffLadder([1_000, 2_000], (ms) => vi.advanceTimersByTime(ms));
    vi.advanceTimersByTime(5_000); // the third retry is on the 5 s rung
    FakeSocket.instances[3].emit('open'); // a good open resets the ladder to 1 s
    FakeSocket.instances[3].emit('close', 1006, 'blip');
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.instances).toHaveLength(5);

    sock.setDesired(false); // the socket is already down and a retry is pending: cancelled
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(5);
    sock.destroy();
  });

  it('turning it off during the handshake leaves no spurious "connected", no stray ping and no retry; local off is flagged as intentional', () => {
    const { sock, ws, events, types } = start();
    sock.setDesired(false);
    expect(events).toEqual([{ type: 'disconnected', code: 1000, reason: 'local' }]); // the UI uses 'local' to skip "reconnecting"
    expect(ws.closeCalls).toHaveLength(1);
    ws.emit('open');
    ws.emit('close', 1000, 'server-ack');
    vi.advanceTimersByTime(120_000);
    expect(types()).toEqual(['disconnected']);
    expect(sock.isConnected()).toBe(false);
    expect(ws.sent).toEqual([]);
    expect(FakeSocket.instances).toHaveLength(1);
    sock.destroy();
  });

  it('without a token it stays quiet, and picks the token up when the sign-in screen asks again; sending is a no-op unless open', () => {
    let token: string | null = null;
    const { sock, events } = start({ token: () => token });
    expect(FakeSocket.instances).toHaveLength(0);
    expect(events).toEqual([]);
    expect(sock.send({ type: 'status', status: 'idle' })).toBe(false);
    token = 'tok';
    sock.setDesired(true);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(sock.send({ type: 'status', status: 'idle' })).toBe(false); // still connecting
    FakeSocket.instances[0].emit('open');
    expect(sock.send({ type: 'status', status: 'idle' })).toBe(true);
    expect(FakeSocket.instances[0].sentFrames()).toEqual([{ type: 'status', status: 'idle' }]);
    sock.destroy();
  });

  it('a reloaded window gets the current roster back, with later joins, leaves and status changes folded in', () => {
    const { sock, ws, events, types } = start({ open: true });
    ws.frame({ type: 'presence', users: [bob] });
    ws.frame({ type: 'user-joined', user: carol });
    ws.frame({ type: 'user-status', id: carol.id, status: 'in-game' });
    ws.frame({ type: 'user-left', id: bob.id });
    events.length = 0;

    sock.setDesired(true); // the renderer reloaded and asked again
    // Only 'connected' flips the page out of "Connecting..."; the roster must not resurrect Bob.
    expect(types()).toEqual(['connected', 'presence']);
    expect(events[1].users).toEqual([{ ...carol, status: 'in-game' }]);
    expect(FakeSocket.instances).toHaveLength(1);

    // Before the handshake finishes there is nothing to replay (the real open will announce it).
    const early = start();
    early.sock.setDesired(true);
    expect(early.events).toEqual([]);
    early.sock.destroy();
    sock.destroy();
  });

  it('closes cleanly when the computer sleeps or sits idle, and reconnects only when BOTH gates clear and the renderer still wants it', () => {
    const { sock, ws, events } = start({ open: true });
    sock.setSuspended(true); // closed NOW, while the network is up, so friends see "last seen just now"
    expect(ws.closeCalls).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'disconnected', reason: 'local' });
    expect(sock.isConnected()).toBe(false);
    vi.advanceTimersByTime(300_000); // a dark wake: no retries, no pings
    expect(FakeSocket.instances).toHaveLength(1);
    expect(ws.sent).toEqual([]);

    // Orders of waking that must not flash a false "Online": wake while idle, idle while asleep.
    sock.setIdle(true);
    sock.setSuspended(false);
    expect(FakeSocket.instances).toHaveLength(1);
    sock.setSuspended(true);
    sock.setIdle(false);
    expect(FakeSocket.instances).toHaveLength(1);
    sock.setSuspended(false); // both clear
    expect(FakeSocket.instances).toHaveLength(2);

    // Renderer intent wins: turned off while asleep or idle stays off; turned on while asleep waits for wake.
    sock.setDesired(false);
    sock.setSuspended(true); sock.setSuspended(false); sock.setIdle(true); sock.setIdle(false);
    expect(FakeSocket.instances).toHaveLength(2);
    sock.setSuspended(true);
    sock.setDesired(true);
    expect(FakeSocket.instances).toHaveLength(2);
    sock.setSuspended(false);
    expect(FakeSocket.instances).toHaveLength(3);
    sock.destroy();

    // Presence never asked for: sleeping, waking or going idle must not conjure a connection.
    const never = createPresenceSocket({ getToken: () => 'tok', onEvent: () => {}, WebSocketCtor: FakeSocket as any });
    const base = FakeSocket.instances.length;
    never.setSuspended(true); never.setSuspended(false); never.setIdle(true); never.setIdle(false);
    expect(FakeSocket.instances).toHaveLength(base);
    never.destroy();

    // Idleness alone closes it (an app left running on an awake machine must not read Online forever); input brings it back.
    const idler = start({ open: true });
    const seen = FakeSocket.instances.length;
    idler.sock.setIdle(true);
    expect(idler.ws.closeCalls).toHaveLength(1);
    expect(idler.sock.isConnected()).toBe(false);
    idler.sock.setIdle(false);
    expect(FakeSocket.instances).toHaveLength(seen + 1);
    idler.sock.destroy();
  });

  it('only real input to our own windows, after the grace period, proves someone woke the machine', () => {
    const t0 = 1_000_000_000;
    // A click well after the suspend counts; before it, inside the grace window, or "idle clock reset" evidence does not.
    expect(wakeEvidence({ now: t0 + 120_000, suspendedAt: t0, lastAppInputAt: t0 + 110_000 })).toBe('app-input');
    expect(wakeEvidence({ now: t0 + 120_000, suspendedAt: t0, lastAppInputAt: t0 + SUSPEND_GRACE_MS })).toBe('app-input');
    expect(wakeEvidence({ now: t0 + 120_000, suspendedAt: t0, lastAppInputAt: t0 + 10_000 })).toBeNull();
    expect(wakeEvidence({ now: t0 + 3_600_000, suspendedAt: t0, lastAppInputAt: t0 - 5_000, idleSeconds: 0, sinceLastTickMs: 3_600_000 })).toBeNull();
    expect(wakeEvidence({ now: t0 + 3_600_000, suspendedAt: t0, lastAppInputAt: null, idleSeconds: 0, sinceLastTickMs: 3_600_000 })).toBeNull();
    // A resting cursor re-entering the window is not a person.
    for (const t of ['mouseDown', 'keyDown']) expect(HUMAN_INPUT_TYPES.has(t)).toBe(true);
    for (const t of ['mouseMove', 'mouseEnter', 'mouseLeave', 'pointerMove', 'pointerRawUpdate']) expect(HUMAN_INPUT_TYPES.has(t)).toBe(false);
  });

  it('repairs a wedged connection but never a healthy, backing-off, switched-off, asleep or idle one', () => {
    let token: string | null = null;
    const { sock } = start({ token: () => token });
    expect(sock.repairIfStalled()).toBe(false); // still no token: nothing to do
    token = 'tok';
    expect(sock.repairIfStalled()).toBe(true);
    expect(FakeSocket.instances).toHaveLength(1);
    FakeSocket.instances[0].emit('open');
    const seen = FakeSocket.instances.length;
    expect(sock.repairIfStalled()).toBe(false); // healthy
    FakeSocket.instances[0].emit('close', 1006, 'drop');
    expect(sock.repairIfStalled()).toBe(false); // backing off: never cut short
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.instances).toHaveLength(seen + 1);

    // A retry that fired with no token leaves it wedged (and repairable), not "retry pending".
    FakeSocket.instances[1].emit('open');
    token = null;
    FakeSocket.instances[1].emit('close', 1006, 'drop');
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.instances).toHaveLength(2);
    token = 'tok2';
    expect(sock.repairIfStalled()).toBe(true);
    expect(FakeSocket.instances).toHaveLength(3);
    sock.destroy();

    const off = createPresenceSocket({ getToken: () => 'tok', onEvent: () => {}, WebSocketCtor: FakeSocket as any });
    expect(off.repairIfStalled()).toBe(false); // intentionally off
    off.setDesired(true);
    off.setSuspended(true);
    expect(off.repairIfStalled()).toBe(false);
    off.setSuspended(false);
    off.setIdle(true);
    expect(off.repairIfStalled()).toBe(false);
    off.destroy();
  });

  describe('hidden (incognito) mode', () => {
    it('is connected only after the server confirms it will hide us; friends still arrive, but our status and challenges never leave', () => {
      const { sock, ws, types } = start({ hidden: true });
      expect(ws.url).toContain('hidden=1');
      ws.emit('open');
      expect(types()).toEqual([]);
      expect(sock.isConnected()).toBe(false);
      ws.frame({ type: 'hello', hidden: true });
      ws.frame({ type: 'presence', users: [{ id: 'jake' }] });
      expect(types()).toEqual(['connected', 'presence']);
      expect(sock.isConnected()).toBe(true);
      expect(sock.isHiddenConfirmed()).toBe(true);

      // Status changes and challenges are blocked (and reported as not sent); other frames still go.
      for (const blocked of [{ type: 'status', status: 'in-game' }, { type: 'challenge', target: 'jake' }, { type: 'challenge-response', to: 'jake', accept: true }]) {
        expect(sock.send(blocked)).toBe(false);
      }
      expect(sock.send({ type: 'game-result', game: 'chess' })).toBe(true);
      expect(ws.sentFrames().map((m) => m.type)).toEqual(['game-result']);
      sock.destroy();
    });

    it('an older server that does not confirm is left at once, relays nothing, reports it, and is not retried', () => {
      const { sock, ws, types, events } = start({ hidden: true, open: true });
      ws.frame({ type: 'presence', users: [{ id: 'jake' }] });
      expect(ws.closeCalls).toHaveLength(1);
      expect(types()).toEqual(['disconnected', 'hidden-unsupported']);
      expect(events.some((e) => e.type === 'presence')).toBe(false);
      ws.emit('close', 1000, 'bye');
      vi.advanceTimersByTime(120_000);
      expect(FakeSocket.instances).toHaveLength(1);
      sock.destroy();
    });

    it('switching to hidden drops the visible connection and opens nothing until told to; a late frame from the old one cannot judge the new one', () => {
      const { sock, ws: visible, types } = start({ open: true });
      sock.setHidden(true);
      expect(visible.closeCalls).toHaveLength(1);
      // A wake or idle change in between cannot open the hidden socket before the server was asked.
      sock.setIdle(true); sock.setIdle(false); sock.setSuspended(true); sock.setSuspended(false);
      expect(FakeSocket.instances).toHaveLength(1);
      sock.setDesired(true); // the caller's go-ahead after the capability check said yes
      expect(FakeSocket.instances).toHaveLength(2);
      const hiddenWs = FakeSocket.instances[1];
      expect(hiddenWs.url).toContain('hidden=1');
      hiddenWs.emit('open');
      visible.frame({ type: 'user-joined', user: { id: 'jake' } });
      expect(hiddenWs.closeCalls).toHaveLength(0);
      expect(types()).not.toContain('hidden-unsupported');
      hiddenWs.frame({ type: 'hello', hidden: true });
      expect(sock.isHiddenConfirmed()).toBe(true);
      sock.destroy();
    });

    it('asks the server first: only an explicit yes opens a hidden connection, and a check that could not be made is retried, not a no', async () => {
      const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
      vi.useRealTimers();
      expect(await probeHiddenPresence(answer(200, { hidden: true }))).toBe('yes');
      expect(await probeHiddenPresence(answer(404, { error: 'not found' }))).toBe('no'); // older server
      expect(await probeHiddenPresence(answer(200, { hidden: false }))).toBe('no');
      const offline = vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch;
      expect(await probeHiddenPresence(offline)).toBe('unknown');
      expect(await probeHiddenPresence(answer(503, {}))).toBe('unknown');
      expect(await probeHiddenPresence(answer(429, {}))).toBe('unknown');
    });
  });
});
