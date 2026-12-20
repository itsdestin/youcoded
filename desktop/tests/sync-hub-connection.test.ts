// The sync hub connection the main process holds: how it connects, recovers, relays other devices'
// signals, and carries session-lease requests. Real client + shared reconnect engine, with a fake
// socket and fake timers (no network).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createSyncHubSocket } from '../src/main/sync-hub-socket';
import { FakeSocket, expectBackoffLadder } from './helpers/fake-ws';

const NONCE = '3db07e20-1244-4a1b-85bf-bde2db925e41';

function start(opts: { token?: () => string | null; deviceId?: string; open?: boolean } = {}) {
  const events: Array<Record<string, any>> = [];
  const first = FakeSocket.instances.length;
  const sock = createSyncHubSocket({
    getToken: opts.token ?? (() => 'tok'), deviceName: 'my-laptop', deviceId: opts.deviceId,
    onEvent: (ev) => events.push(ev), WebSocketCtor: FakeSocket as any,
  });
  sock.setDesired(true);
  const ws = FakeSocket.instances[first] as FakeSocket | undefined;
  if (opts.open) ws!.emit('open');
  const types = () => events.map((e) => e.type);
  return { sock, events, ws: ws!, types };
}

describe('sync hub connection', () => {
  beforeEach(() => { FakeSocket.instances = []; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('connects with the account token and device identity, and only counts as connected after the handshake', () => {
    const { sock, ws, events, types } = start({ deviceId: 'machine-123' });
    expect(ws.url).toContain('/sync/hub?device=my-laptop');
    expect(ws.url).toContain('&deviceId=machine-123');
    expect(ws.opts.headers.Authorization).toBe('Bearer tok');
    expect(sock.isConnected()).toBe(false);
    expect(events).toEqual([]);
    ws.emit('open');
    expect(types()).toEqual(['connected']);
    expect(sock.isConnected()).toBe(true);
    sock.destroy();

    // The machine id is URL-encoded, and a missing or blank one is left out (never send a blank id).
    for (const [id, expected] of [['a b/c', `&deviceId=${encodeURIComponent('a b/c')}`], [undefined, null], ['', null]] as const) {
      FakeSocket.instances = [];
      const s = start({ deviceId: id });
      if (expected) expect(s.ws.url).toContain(expected); else expect(s.ws.url).not.toContain('deviceId=');
      s.sock.destroy();
    }
  });

  it('keeps polling for a sign-in when there is no token, then connects the moment one appears', () => {
    let token: string | null = null;
    const { sock, events } = start({ token: () => token });
    expect(FakeSocket.instances).toHaveLength(0);
    // Not an error, and it keeps retrying (sync has no window to nudge it) rather than trying once.
    vi.advanceTimersByTime(29_999);
    expect(FakeSocket.instances).toHaveLength(0);
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(30_000);
    expect(FakeSocket.instances).toHaveLength(0);
    token = 'tok';
    vi.advanceTimersByTime(30_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(FakeSocket.instances[0].opts.headers.Authorization).toBe('Bearer tok');
    expect(events).toEqual([]);
    sock.destroy();
  });

  it('pings while open, and reconnects after a drop on a capped ladder that resets once a connection succeeds', () => {
    const { sock, ws, types } = start({ open: true });
    vi.advanceTimersByTime(60_000);
    expect(ws.sentFrames()).toEqual([{ type: 'ping' }, { type: 'ping' }]);

    expectBackoffLadder([1_000, 2_000, 5_000, 10_000, 30_000, 30_000], (ms) => vi.advanceTimersByTime(ms));
    expect(types().filter((t) => t === 'connected')).toHaveLength(1); // the later sockets never finished a handshake
    // A good open resets the ladder: the next drop retries after 1 s again, not 30.
    const n = FakeSocket.instances.length;
    FakeSocket.instances[n - 1].emit('close', 1006, 'blip');
    vi.advanceTimersByTime(30_000);
    FakeSocket.instances[n].emit('open');
    FakeSocket.instances[n].emit('close', 1006, 'blip');
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.instances).toHaveLength(n + 2);
    sock.destroy();
  });

  it('turning sync off closes politely, stops retrying, and leaves no stray timers or late "connected"', () => {
    const { sock, ws, types } = start({ open: true });
    sock.setDesired(false);
    expect(ws.closeCalls).toEqual([{ code: 1000, reason: expect.any(String) }]);
    expect(types()).toEqual(['connected', 'disconnected']);
    ws.emit('close', 1000, 'server-ack'); // its own late close event is inert
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(types()).toEqual(['connected', 'disconnected']);

    // Off while a retry is pending cancels it, with no extra disconnect event.
    const again = start({ open: true });
    again.ws.emit('close', 1006, 'blip');
    again.sock.setDesired(false);
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(again.types()).toEqual(['connected', 'disconnected']);

    // Off during the handshake: the late open neither announces "connected" nor starts a ping.
    const early = start();
    early.sock.setDesired(false);
    early.ws.emit('open');
    vi.advanceTimersByTime(120_000);
    expect(early.types()).toEqual(['disconnected']);
    expect(early.sock.isConnected()).toBe(false);
    expect(early.ws.sent).toEqual([]);
    sock.destroy(); again.sock.destroy(); early.sock.destroy();
  });

  it('turns other devices\' signals into plain "something changed" events, live or replayed, whatever an older server sends', () => {
    const { sock, ws, events } = start({ open: true });
    // The server's device-name label is ignored; the server timestamp and durable machine id ride along.
    ws.frame({ type: 'signal', kind: 'space-updated', spaceKey: 'k', device: 'label', deviceId: 'machine-9', at: 1_720_000_000_000 });
    ws.frame({ type: 'signal', kind: 'space-updated', spaceKey: 'k', device: 'other', at: 123 });
    ws.frame({ type: 'signal', kind: 'space-updated', spaceKey: 'k' }); // older server: no at / deviceId
    expect(events.slice(1)).toEqual([
      { type: 'signal', kind: 'space-updated', spaceKey: 'k', deviceId: 'machine-9', at: 1_720_000_000_000 },
      { type: 'signal', kind: 'space-updated', spaceKey: 'k', at: 123 },
      { type: 'signal', kind: 'space-updated', spaceKey: 'k' },
    ]);
    expect(events.every((e) => !('device' in e))).toBe(true);

    // The greeting replays missed signals one by one (a bad entry must not strand the rest) and
    // seeds the per-device "last synced" map when the server sends one.
    events.length = 0;
    const map = { 'machine-1': 111, 'machine-2': 222 };
    ws.frame({ type: 'hello', lastSyncByDevice: map, replay: [
      { kind: 'space-updated', spaceKey: 'a', device: 'd1', at: 1 }, null, { kind: 'space-updated' },
      { kind: 'space-updated', spaceKey: 'b', at: 2 },
    ] });
    expect(events).toEqual([
      { type: 'sync-map', map },
      { type: 'signal', kind: 'space-updated', spaceKey: 'a', at: 1 },
      { type: 'signal', kind: 'space-updated', spaceKey: 'b', at: 2 },
    ]);
    events.length = 0;
    ws.frame({ type: 'hello', replay: [] }); // older server: no map, nothing to replay
    ws.frame({ type: 'signal', kind: 'space-updated' }); // missing key: dropped
    ws.emit('message', 'not json');
    expect(events).toEqual([]);
    sock.destroy();
  });

  it('sends our own change signal only on an open connection', () => {
    const { sock, ws } = start();
    expect(sock.sendSignal('space-updated', 'k')).toBe(false); // still connecting
    expect(ws.sent).toEqual([]);
    ws.emit('open');
    expect(sock.sendSignal('space-updated', 'k')).toBe(true);
    expect(ws.sentFrames()).toEqual([{ type: 'signal', kind: 'space-updated', spaceKey: 'k' }]);
    ws.emit('close', 1006, 'blip');
    expect(sock.sendSignal('space-updated', 'k')).toBe(false);
    sock.destroy();
  });

  it('lease requests match their reply by id, and never leave the caller hanging', async () => {
    const { sock, ws } = start({ open: true });
    const lastFrame = () => ws.sentFrames().at(-1);

    const p = sock.request('acquire', 'sess-1', 'dev-1');
    expect(lastFrame()).toMatchObject({ type: 'lease', op: 'acquire', sessionId: 'sess-1', deviceId: 'dev-1' });
    let settled: unknown = 'PENDING';
    void p.then((v) => { settled = v; });
    ws.frame({ type: 'lease-result', reqId: 'r-nope', op: 'acquire', sessionId: 'sess-1', ok: true, holder: null }); // someone else's reply
    await Promise.resolve();
    expect(settled).toBe('PENDING');
    const holder = { deviceId: 'dev-2', device: 'Other', expiresAt: 999 };
    ws.frame({ type: 'lease-result', reqId: lastFrame().reqId, op: 'acquire', sessionId: 'sess-1', ok: false, holder });
    await expect(p).resolves.toEqual({ ok: false, op: 'acquire', sessionId: 'sess-1', holder });

    // No reply in 5 s: null. Connection lost or turned off while waiting: null.
    const slow = sock.request('release', 's', 'd');
    vi.advanceTimersByTime(5_000);
    await expect(slow).resolves.toBeNull();
    const lost = sock.request('release', 's', 'd');
    ws.emit('close', 1006, 'blip');
    await expect(lost).resolves.toBeNull();
    sock.destroy();

    // Not connected (never opened, or still connecting): null at once, nothing sent.
    FakeSocket.instances = [];
    const idle = start();
    await expect(idle.sock.request('acquire', 's', 'd')).resolves.toBeNull();
    expect(idle.ws.sent).toEqual([]);
    idle.ws.emit('open');
    const off = idle.sock.request('acquire', 's', 'd');
    idle.sock.setDesired(false);
    await expect(off).resolves.toBeNull();
    idle.sock.destroy();
  });

  it('takeover requests carry a transfer id and force requests carry the expected holder; malformed ones are refused, not downgraded', async () => {
    const { sock, ws, events } = start({ open: true });
    const reply = async (op: string, ok = true, holder?: unknown) => ws.frame({ type: 'lease-result', reqId: ws.sentFrames().at(-1).reqId, ok, op, sessionId: 's', holder });

    const takeover = sock.request('takeover', 's', 'requester', NONCE);
    const frame = ws.sentFrames().at(-1);
    expect(frame.transferNonce).toBe(NONCE);
    expect(frame.reqId).not.toBe(NONCE);
    await reply('takeover');
    await takeover;
    // Plain takeover: the id is not invented.
    const legacy = sock.request('takeover', 's', 'requester');
    expect(ws.sentFrames().at(-1)).not.toHaveProperty('transferNonce');
    await reply('takeover');
    await legacy;

    const force = sock.request('force-acquire-if-holder', 's', 'requester', undefined, 'original');
    expect(ws.sentFrames().at(-1)).toMatchObject({ op: 'force-acquire-if-holder', expectedHolderId: 'original' });
    expect(ws.sentFrames().at(-1)).not.toHaveProperty('transferNonce');
    await reply('force-acquire-if-holder', true, { deviceId: 'requester' });
    await expect(force).resolves.toMatchObject({ ok: true, holder: { deviceId: 'requester' } });

    // Refused with null and NOTHING sent, so a bad force can never fall back to an unguarded one.
    const before = ws.sent.length;
    const refused: Array<[string, string | undefined, string | undefined]> = [
      ['force-acquire-if-holder', undefined, undefined], // no expected holder
      ['force-acquire-if-holder', undefined, '../bad'],
      ['force-acquire-if-holder', undefined, 'requester'], // expecting ourselves
      ['force-acquire-if-holder', NONCE, 'original'], // force never carries a transfer id
      ['takeover', 'not-a-uuid', undefined],
      ['acquire', NONCE, undefined], // a transfer id only belongs on a takeover
      ['acquire', undefined, 'original'], // expected holder only belongs on a force
    ];
    for (const [op, nonce, holder] of refused) expect(await sock.request(op, 's', 'requester', nonce, holder)).toBeNull();
    expect(ws.sent).toHaveLength(before);

    // Unsolicited pushes: relayed, with the transfer id and sender only when both are well-formed.
    events.length = 0;
    ws.frame({ type: 'lease-event', kind: 'released', sessionId: 's', device: 'D' });
    ws.frame({ type: 'lease-event', kind: 'takeover-request', sessionId: 's2', from: { deviceId: 'dev-2', device: 'Other' } });
    ws.frame({ type: 'lease-event', kind: 'takeover-request', sessionId: 's', from: { deviceId: 'requester', device: 'L' }, senderDeviceId: 'holder-1', transferNonce: NONCE });
    ws.frame({ type: 'lease-event', kind: 'takeover-request', sessionId: 's', transferNonce: 'not-a-uuid', senderDeviceId: 'holder-1' });
    ws.frame({ type: 'lease-event', kind: 'released' }); // no session: dropped
    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({ type: 'lease-event', kind: 'released', sessionId: 's', device: 'D' });
    expect(events[1]).toMatchObject({ kind: 'takeover-request', sessionId: 's2', from: { deviceId: 'dev-2' } });
    expect(events[2]).toMatchObject({ transferNonce: NONCE, senderDeviceId: 'holder-1' });
    expect(events[3]).not.toHaveProperty('transferNonce');
    expect(events[3]).not.toHaveProperty('senderDeviceId');
    sock.destroy();
  });
});
