// A page's LIVE connection to its home device, main side. Two kinds of test:
//   · a real `ws` server plays the device (greeting, key hiding, the refused-key and too-big endings);
//   · a scripted fake socket under FAKE timers for everything about time (reconnects, give-up, lease,
//     flood window, races), so nothing waits in real time.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import net, { type AddressInfo } from 'node:net';
import { PageRateGate, REDACTED } from '../src/main/pages/page-fetch';
import type { DeviceSocketAccess } from '../src/main/pages/page-socket';
import { LIVE_LIMITS, PageLiveSockets, defaultConnect, type SocketOwner } from '../src/main/pages/page-live-socket';
import type { PageSocketEvent } from '../src/shared/pages-types';
import { KEY, URL_HA, device, fakeConnect, okAccess, refused, startDevice } from './helpers/page-live-rig';

type StateEvent = Extract<PageSocketEvent, { kind: 'state' }>;
const call = { page: 'personal:home', frame: 'frame-1' };
const stateOf = (events: PageSocketEvent[]) => events.filter((e): e is StateEvent => e.kind === 'state').at(-1);
const textsOf = (events: PageSocketEvent[]) => events.flatMap((e) => (e.kind === 'messages' ? e.texts : []));

describe('a live connection on a real wire', () => {
  let dev: Awaited<ReturnType<typeof startDevice>> | undefined;
  afterEach(async () => { await dev?.close(); dev = undefined; });

  function wire(connect: (url: string, headers: Record<string, string>) => ReturnType<typeof defaultConnect>) {
    const events: PageSocketEvent[] = [];
    const sockets = new PageLiveSockets({ access: async () => okAccess(), gate: new PageRateGate(), connect });
    const owner: SocketOwner = { key: 'window:1', push: (e) => { events.push(e); return 'sent'; } };
    return { sockets, events, owner, state: () => stateOf(events)?.state };
  }

  it('greets with the key, refuses what must not be sent, and hides the key in what comes back', async () => {
    dev = await startDevice((ws) => { ws.send(`you said ${KEY}`); ws.send(JSON.stringify({ type: 'result', echoed: `Bearer ${KEY}`, enc: encodeURIComponent(KEY) })); });
    const w = wire(dev.connect);
    const res = await w.sockets.open(w.owner, { ...call, url: URL_HA });
    if (!res.ok) throw new Error(res.message);
    await vi.waitFor(() => expect(w.state()).toBe('open'));
    await vi.waitFor(() => expect(dev!.received).toHaveLength(1));
    expect(JSON.parse(dev.received[0])).toEqual({ type: 'auth', access_token: KEY });
    const send = (text: string) => w.sockets.send('window:1', { ...call, socket: res.socket, text }).ok;
    expect(send('{"id":2,"type":"auth/long_lived_access_token"}')).toBe(false);
    expect(send('{"id":3,"type":"config/core/update"}')).toBe(false);
    expect(send('{"id":4,"type":"ping"}')).toBe(true);
    await vi.waitFor(() => expect(dev!.received.map((r) => JSON.parse(r).type)).toEqual(['auth', 'ping']));
    await vi.waitFor(() => expect(textsOf(w.events).length).toBeGreaterThanOrEqual(2));
    const all = textsOf(w.events).join('\n');
    expect(all).not.toContain(KEY);
    expect(all).toContain(REDACTED);
    w.sockets.closeAll();
  });

  // WHY real ws for the 1 MB case: ws closes with 1009 AND emits an error first; reading only the close
  // left the error to be treated as an ordinary drop, so it reconnected and re-downloaded the same message.
  it.each([
    ['the device refuses the saved key', (ws: { send(d: string): void }) => ws.send(JSON.stringify({ type: 'auth_invalid', message: `bad ${KEY}` })), /refused the saved key/],
    ['the device sends a message over 1 MB', (ws: { send(d: string): void }) => ws.send('x'.repeat(LIVE_LIMITS.inMessageBytes + 100_000)), /larger than the app will pass/],
  ])('ends for good, with no second connection, when %s', async (_n, onConn, why) => {
    let connections = 0;
    dev = await startDevice((ws) => { connections++; onConn(ws); });
    const w = wire(dev.connect);
    await w.sockets.open(w.owner, { ...call, url: URL_HA });
    await vi.waitFor(() => expect(['closed', 'reconnecting']).toContain(w.state()));
    expect(stateOf(w.events)).toMatchObject({ state: 'closed', why: expect.stringMatching(why) });
    expect(connections).toBe(1);
    expect(w.sockets.count).toBe(0);
    expect(textsOf(w.events).join('')).not.toContain(KEY);
    expect(textsOf(w.events).join('')).not.toContain('xxxx'); // the oversized message never reaches the page
  });

  it('closes a first attempt that is refused outright (nothing listening) with a plain reason, not a retry loop', async () => {
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', () => r()));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const w = wire((url, headers) => defaultConnect(`ws://127.0.0.1:${deadPort}${new URL(url).pathname}`, headers));
    await w.sockets.open(w.owner, { ...call, url: URL_HA });
    await vi.waitFor(() => expect(['closed', 'reconnecting']).toContain(w.state()));
    expect(w.state()).toBe('closed');
    expect(w.sockets.count).toBe(0);
  });

  it('closes a first attempt that never opens after the app\'s own 10 s, and the real client adds no timer of its own', async () => {
    const held: net.Socket[] = [];
    const silent = net.createServer((sock) => { held.push(sock); sock.on('error', () => {}); });
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
    const silentPort = (silent.address() as AddressInfo).port;
    // WHY fake timers on the real client: ws's own handshake timer and ours are both setTimeouts, so one fake clock decides which fires first.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const w = wire((url, headers) => defaultConnect(`ws://127.0.0.1:${silentPort}${new URL(url).pathname}`, headers));
      await w.sockets.open(w.owner, { ...call, url: URL_HA });
      await vi.advanceTimersByTimeAsync(LIVE_LIMITS.openWaitMs);
      expect(stateOf(w.events)).toMatchObject({ state: 'closed', why: expect.stringContaining('10 seconds') });
      expect(w.sockets.count).toBe(0);
      // ws's own timer (also 10 s) fired first once and turned a plain reason into a reconnect loop.
      const raw = defaultConnect(`ws://127.0.0.1:${silentPort}/api/websocket`, {}) as unknown as { _req?: { timeout?: number }; terminate(): void; on(e: string, cb: () => void): void };
      raw.on('error', () => {});
      try { expect(raw._req).toBeDefined(); expect(raw._req?.timeout).toBeUndefined(); } finally { raw.terminate(); }
    } finally {
      vi.useRealTimers();
      held.splice(0).forEach((s) => s.destroy());
      await new Promise<void>((r) => silent.close(() => r()));
    }
  });
});

describe('the live socket with a scripted device', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  function rig(accessImpl?: () => Promise<DeviceSocketAccess>) {
    const events: PageSocketEvent[] = [];
    const { wss, connect } = fakeConnect();
    const real = new PageRateGate();
    const gate = { acquire: vi.fn((p: string) => real.acquire(p)), release: vi.fn((p: string) => real.release(p)) };
    const access = vi.fn(accessImpl ?? (async () => okAccess()));
    const sockets = new PageLiveSockets({ access, gate, connect });
    const owner = (key = 'window:1', result: () => 'sent' | 'backed-up' | 'gone' = () => 'sent'): SocketOwner => ({ key, push: (e) => { events.push(e); return result(); } });
    const open = async (o = owner(), over: Partial<typeof call> = {}) => {
      const res = await sockets.open(o, { ...call, ...over, url: URL_HA });
      if (!res.ok) throw new Error(res.message);
      return res.socket;
    };
    const ping = (socket: string) => sockets.ping('window:1', { ...call, socket });
    return { sockets, events, wss, access, gate, owner, open, ping, last: () => stateOf(events), texts: () => textsOf(events) };
  }
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  it('keeps to 2 per page, 4 per window and 8 per app, and gives each open its own rate-gate slot', async () => {
    const r = rig();
    const [a, b, c] = [r.owner('window:1'), r.owner('window:2'), r.owner('window:3')];
    const tryOpen = (o: SocketOwner, page: string) => r.sockets.open(o, { page, frame: 'f', url: URL_HA });
    await r.open(a, { page: 'p1' }); await r.open(a, { page: 'p1' });
    expect(await tryOpen(a, 'p1')).toMatchObject({ ok: false, message: expect.stringContaining('at most 2') });
    await r.open(a, { page: 'p2' }); await r.open(a, { page: 'p2' });
    expect(await tryOpen(a, 'p3')).toMatchObject({ ok: false, message: expect.stringContaining('at most 4') });
    for (const p of ['p3', 'p3', 'p4', 'p4']) await r.open(b, { page: p });
    expect(r.sockets.count).toBe(8);
    expect(await tryOpen(c, 'p5')).toMatchObject({ ok: false, message: expect.stringContaining('at most 8') });
    // WHY counted on records that exist at once: two quick opens cannot both pass the last free places.
    r.sockets.closeFor('p4');
    const both = await Promise.all([tryOpen(c, 'p5'), tryOpen(c, 'p6')]);
    expect(both.map((x) => x.ok)).toEqual([true, true]);
    // Every slot taken is given back at once: a socket must not hold an in-flight slot for hours.
    expect(r.gate.release).toHaveBeenCalledTimes(r.gate.acquire.mock.calls.length);
    r.sockets.closeAll();
  });

  it('answers only the window, page and frame that opened a socket, and never confirms an id', async () => {
    const r = rig();
    const id = await r.open();
    r.wss[0].accept();
    const mine = { ...call, socket: id };
    const ping = '{"type":"ping"}';
    expect(r.sockets.send('window:2', { ...mine, text: ping }).ok).toBe(false);
    expect(r.sockets.send('window:1', { ...mine, page: 'other', text: ping }).ok).toBe(false);
    expect(r.sockets.send('window:1', { ...mine, frame: 'frame-2', text: ping }).ok).toBe(false);
    expect(r.sockets.send('window:1', { ...mine, socket: 'ls_guess', text: ping }).ok).toBe(false);
    expect(r.sockets.close('window:2', mine).ok).toBe(false);
    expect(r.sockets.ping('window:2', mine).ok).toBe(false);
    expect(r.sockets.count).toBe(1);
    expect(r.sockets.send('window:1', { ...mine, text: ping }).ok).toBe(true);
    const id2 = await r.open(r.owner('window:2'), { page: 'other' });
    expect(id2).not.toBe(id);
    expect(id).toMatch(/^ls_[0-9a-f]{32}$/);
  });

  it('refuses an open outright when the page is not approved, and a rate-limited reconnect backs off instead of giving up', async () => {
    const no = rig(async () => refused('not-approved', 'not yours'));
    expect(await no.sockets.open(no.owner(), { ...call, url: URL_HA })).toMatchObject({ ok: false, message: expect.stringContaining('not yours') });
    expect(no.sockets.count).toBe(0);
    expect(no.wss).toHaveLength(0);

    const r = rig();
    await r.open();
    r.wss[0].accept(); r.wss[0].drop();
    r.gate.acquire.mockResolvedValueOnce(false);
    await tick(1000);
    expect(r.last()?.state).toBe('reconnecting');
    await tick(2000);
    expect(r.wss).toHaveLength(2);
  });

  it('lets a page send only while open, only checked messages, at most 20 a second (refusals count) and 64 KB each', async () => {
    const r = rig();
    const id = await r.open();
    const send = (text: string) => r.sockets.send('window:1', { ...call, socket: id, text });
    const ping = (n = 1) => `{"id":${n},"type":"ping"}`;
    expect(send(ping()).ok).toBe(false); // still connecting
    r.wss[0].accept();
    expect(send('{"id":1,"type":"auth/long_lived_access_token"}').ok).toBe(false);
    expect(send('{"id":1,"type":"config/core/update"}').ok).toBe(false);
    expect(send('not json').ok).toBe(false);
    // The re-serialised text is what goes out; a nested "type" is ordinary.
    expect(send('{"type":"auth/x","type":"ping"}').ok).toBe(true);
    expect(r.wss[0].sent.at(-1)).toBe('{"type":"ping"}');
    expect(send('{"type":"lovelace/config/save","config":{"views":[{"type":"entities"}]}}').ok).toBe(true);
    await tick(1001);
    // WHY refused ones count: a page cannot spam bad messages past the 20-a-second rule for free.
    for (let i = 0; i < LIVE_LIMITS.sendsPerSecond; i++) expect(send('not json').ok).toBe(false);
    expect(send(ping(2))).toMatchObject({ ok: false, message: expect.stringContaining('faster') });
    await tick(1001);
    expect(send(ping(3)).ok).toBe(true);
    expect(r.wss[0].sent.at(-1)).toBe(ping(3));
    await tick(1001);
    expect(send(JSON.stringify({ type: 'x', pad: 'a'.repeat(65_000) })).ok).toBe(false);
    r.wss[0].drop();
    expect(send(ping(4)).ok).toBe(false); // reconnecting
    expect(r.wss[0].sent.filter((s) => s.includes('"type":"ping"'))).toHaveLength(2);
  });

  it('passes on what the device says in order, hidden from the key, batched every 100 ms and split at 256 KB', async () => {
    const r = rig();
    await r.open();
    const ws = r.wss[0];
    ws.accept();
    ws.say({ type: 'auth_ok' }); ws.say({ type: 'event', note: `token ${KEY}` }); ws.say('plain text');
    expect(r.texts()).toEqual([]); // nothing until the batch window ends
    await tick(100);
    expect(r.events.filter((e) => e.kind === 'messages')).toHaveLength(1);
    expect(r.texts()).toHaveLength(3);
    expect(r.texts()[0]).toBe('{"type":"auth_ok"}');
    expect(r.texts().join('')).not.toContain(KEY);
    r.events.length = 0;
    for (let i = 0; i < 5; i++) ws.say('a'.repeat(100_000));
    await tick(100);
    expect(r.events.map((e) => (e.kind === 'messages' ? e.texts.length : 0))).toEqual([2, 2, 1]);
    r.events.length = 0;
    ws.say('b'.repeat(900_000)); // a whole house's first answer goes alone: it cannot be cut
    await tick(100);
    expect(r.events).toHaveLength(1);
    expect(r.texts()[0]).toHaveLength(900_000);
  });

  it('closes on more than 2 MB in 10 s (not when spread out), on 20 binary frames and on an oversized message, and forgets old traffic', async () => {
    const r = rig();
    const id = await r.open();
    const ws = r.wss[0];
    ws.accept();
    for (let i = 0; i < 4; i++) { ws.say('c'.repeat(400_000)); await tick(3500); r.ping(id); }
    expect(r.sockets.count).toBe(1); // 1.6 MB, but the early part aged out
    ws.say('c'.repeat(700_000)); ws.say('c'.repeat(700_000));
    expect(r.sockets.count).toBe(0);
    expect(r.last()).toMatchObject({ state: 'closed', why: expect.stringContaining('more than the app will pass') });
    expect(ws.terminated).toBe(true);

    // Many small messages: the window is counted in buckets, and old buckets are forgotten.
    const s = rig();
    const sid = await s.open();
    s.wss[0].accept();
    const small = 'c'.repeat(1000);
    for (let i = 0; i < 1500; i++) s.wss[0].say(small);
    expect(s.sockets.count).toBe(1);
    await tick(LIVE_LIMITS.floodWindowMs + 1000);
    s.ping(sid);
    for (let i = 0; i < 1500; i++) s.wss[0].say(small);
    expect(s.sockets.count).toBe(1);
    for (let i = 0; i < 600; i++) s.wss[0].say(small);
    expect(s.sockets.count).toBe(0);

    // Binary frames could carry the key past the text redaction: 20 close it and none is passed on.
    const b = rig();
    await b.open();
    b.wss[0].accept();
    for (let i = 0; i < 19; i++) b.wss[0].emit('message', Buffer.from(KEY), true);
    expect(b.sockets.count).toBe(1);
    b.wss[0].emit('message', Buffer.from(KEY), true);
    expect(b.sockets.count).toBe(0);
    expect(JSON.stringify(b.events)).not.toContain(KEY);

    // The wire reports a too-big message as an error and then a 1009 close: that ends it for good.
    const o = rig();
    await o.open();
    o.wss[0].accept();
    o.wss[0].emit('error', Object.assign(new RangeError('Max payload size exceeded'), { code: 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' }));
    o.wss[0].drop(1009);
    expect(o.last()).toMatchObject({ state: 'closed', why: expect.stringContaining('larger') });
    await tick(60_000);
    expect(o.wss).toHaveLength(1);
  });

  it('looks inside messages only until the login reply, and costs the same per message in a flood of tiny ones', async () => {
    const r = rig();
    await r.open();
    const ws = r.wss[0];
    ws.accept();
    const parse = vi.spyOn(JSON, 'parse');
    try {
      ws.say({ type: 'pong' });
      expect(parse).toHaveBeenCalledTimes(1); // still waiting for the login reply: looked at
      ws.say({ type: 'auth_ok' });
      parse.mockClear();
      for (let i = 0; i < 50; i++) ws.say({ type: 'event', n: i });
      expect(parse).not.toHaveBeenCalled(); // logged in: later pushes pass unread
    } finally { parse.mockRestore(); }
    await tick(LIVE_LIMITS.batchMs);
    expect(r.texts()).toHaveLength(52);
    const before = process.cpuUsage();
    for (let i = 0; i < 40_000; i++) ws.say('x');
    const cpu = process.cpuUsage(before);
    expect(r.sockets.count).toBe(1);
    // Re-summing the whole window per message took seconds of CPU; a running total takes well under one.
    expect((cpu.user + cpu.system) / 1000).toBeLessThan(2000);
  });

  it('closes a socket whose owner is gone or too slow, and leaves no retry timer behind', async () => {
    const slow = rig();
    let backed = false;
    await slow.open(slow.owner('client:abc', () => (backed ? 'backed-up' : 'sent')));
    slow.wss[0].accept();
    backed = true;
    slow.wss[0].say('hello');
    await tick(100);
    expect(slow.sockets.count).toBe(0);
    expect(slow.wss[0].terminated).toBe(true);
    // The page is told, or its handle would stay 'open' and send into nothing.
    expect(slow.last()).toMatchObject({ state: 'closed', why: expect.stringContaining('not keeping up') });

    const gone = rig();
    let away = false;
    await gone.open(gone.owner('window:1', () => (away ? 'gone' : 'sent')));
    gone.wss[0].accept();
    gone.wss[0].say('hello'); // waiting in the batch
    away = true;
    gone.wss[0].drop(); // the push inside the drop ends the socket
    expect(gone.sockets.count).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    const first = rig();
    await first.open(first.owner('window:1', () => 'gone'));
    first.wss[0].accept();
    expect(first.sockets.count).toBe(0);
  });

  it('retries after 1, 2, 4, 8, 16 then every 30 seconds, and starts over only after a login that stayed up', async () => {
    const r = rig();
    const id = await r.open();
    r.wss[0].accept();
    r.wss[0].drop();
    for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
      const before = r.wss.length;
      await tick(delay * 1000 - 1);
      r.ping(id);
      expect(r.wss.length, `before ${delay}s`).toBe(before);
      await tick(1);
      expect(r.wss.length, `at ${delay}s`).toBe(before + 1);
      r.wss.at(-1)!.drop();
    }
    await tick(29_999); r.ping(id); await tick(1); // the next attempt, 30 s later
    // The device logs in and stays up 30 s: the next wait is 1 s again.
    r.wss.at(-1)!.accept();
    r.wss.at(-1)!.say({ type: 'auth_ok' });
    await tick(LIVE_LIMITS.readyStableMs - 1);
    r.ping(id);
    await tick(1);
    const n = r.wss.length;
    r.wss.at(-1)!.drop();
    await tick(999);
    expect(r.wss).toHaveLength(n);
    await tick(1);
    expect(r.wss).toHaveLength(n + 1);
  });

  it.each([
    ['opens and closes at once', (w: ReturnType<typeof rig>['wss'], t: number) => { w[t].accept(); w[t].drop(); }],
    ['logs in and then drops at once', (w: ReturnType<typeof rig>['wss'], t: number) => { w[t].accept(); w[t].say({ type: 'auth_ok' }); w[t].drop(); }],
  ])('keeps backing off for a device that %s', async (_n, misbehave) => {
    const r = rig();
    await r.open();
    r.wss[0].accept(); r.wss[0].drop();
    await tick(1000); r.wss[1].drop();
    await tick(2000);
    misbehave(r.wss, 2);
    await tick(3999);
    expect(r.wss).toHaveLength(3); // the wait is 4 s, not 1 s
    await tick(1);
    expect(r.wss).toHaveLength(4);
  });

  it('counts a connection with no login reply as sound once it has stayed open 10 s', async () => {
    const r = rig(async () => okAccess(device({ socketReady: undefined })));
    await r.open();
    r.wss[0].accept(); r.wss[0].drop();
    await tick(1000); r.wss[1].drop();
    await tick(2000); r.wss[2].accept();
    await tick(LIVE_LIMITS.stableMs);
    r.wss[2].drop();
    await tick(1000);
    expect(r.wss).toHaveLength(4);
  });

  it('gives up after ten minutes down, with a plain reason', async () => {
    const r = rig();
    const id = await r.open();
    r.wss[0].accept();
    const startedAt = Date.now();
    r.wss[0].drop();
    while (r.sockets.count > 0 && Date.now() - startedAt < 20 * 60_000) {
      await tick(1000);
      r.ping(id); // the page is still there; only the device is not
      const ws = r.wss.at(-1)!;
      if (!ws.terminated) ws.drop();
    }
    const waited = Date.now() - startedAt;
    expect(r.sockets.count).toBe(0);
    expect(waited).toBeGreaterThan(9 * 60_000);
    expect(waited).toBeLessThanOrEqual(10 * 60_000 + 1000);
    expect(r.last()).toMatchObject({ state: 'closed', why: expect.stringContaining('10 minutes') });
  });

  it('never tries again after the device says the key is wrong, and only the exact reply type counts', async () => {
    const r = rig();
    await r.open();
    const ws = r.wss[0];
    ws.accept();
    ws.say({ type: 'auth_invalid_but_not_really' }); ws.say({ type: 'result', message: 'auth_invalid' }); ws.say('auth_invalid');
    expect(r.sockets.count).toBe(1);
    ws.say({ type: 'auth_invalid', message: `no ${KEY}` });
    expect(r.sockets.count).toBe(0);
    expect(r.last()).toMatchObject({ state: 'closed', why: expect.stringContaining('refused the saved key') });
    await tick(10 * 60_000);
    expect(r.wss).toHaveLength(1);
    expect(r.texts().at(-1)).not.toContain(KEY); // what it said still reached the page, redacted
  });

  it('closes a first attempt that never opens or fails before opening; a socket that has worked is retried', async () => {
    const never = rig();
    await never.open();
    await tick(LIVE_LIMITS.openWaitMs);
    expect(never.sockets.count).toBe(0);
    expect(never.last()).toMatchObject({ state: 'closed', why: expect.stringContaining('10 seconds') });
    expect(never.wss[0].terminated).toBe(true);

    const second = rig();
    await second.open();
    second.wss[0].accept(); second.wss[0].drop();
    await tick(1000 + LIVE_LIMITS.openWaitMs); // the reconnect never opens
    expect(second.sockets.count).toBe(1);
    expect(second.last()?.state).toBe('reconnecting');

    const refusedAtOnce = rig();
    await refusedAtOnce.open();
    refusedAtOnce.wss[0].emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    expect(refusedAtOnce.sockets.count).toBe(0);
    expect(refusedAtOnce.last()).toMatchObject({ state: 'closed', why: expect.stringContaining('192.168.4.54') });

    const worked = rig();
    await worked.open();
    worked.wss[0].accept();
    worked.wss[0].emit('error', new Error('read ECONNRESET'));
    expect(worked.sockets.count).toBe(1);
    expect(worked.last()?.state).toBe('reconnecting');
    for (const x of [second, worked]) x.sockets.closeAll();
  });

  it('asks the whole check chain again on every reconnect: a no stops it for good, a failed look-up is retried', async () => {
    let n = 0;
    const r = rig(async () => (++n === 1 ? okAccess() : refused('not-approved', 'not yours')));
    await r.open();
    r.wss[0].accept(); r.wss[0].drop();
    await tick(1000);
    expect(r.access).toHaveBeenCalledTimes(2);
    expect(r.sockets.count).toBe(0);
    expect(r.last()).toMatchObject({ state: 'closed', why: expect.stringContaining('not yours') });
    await tick(60_000);
    expect(r.access).toHaveBeenCalledTimes(2);

    let m = 0;
    const t = rig(async () => (++m === 2 ? refused('network', 'lookup failed') : okAccess()));
    await t.open();
    t.wss[0].accept(); t.wss[0].drop();
    await tick(1000);
    expect(t.sockets.count).toBe(1);
    expect(t.last()?.state).toBe('reconnecting');
    await tick(2000);
    expect(t.wss).toHaveLength(2);
  });

  it('throws away what an old connection says after it was replaced, and closes a late open from it', async () => {
    const r = rig();
    await r.open();
    const old = r.wss[0];
    old.accept(); old.drop();
    await tick(1000);
    const fresh = r.wss[1];
    fresh.accept();
    old.say({ type: 'event', from: 'the old connection' });
    old.drop();
    fresh.say({ type: 'event', from: 'the new one' });
    await tick(100);
    expect(r.texts().join('')).toContain('the new one');
    expect(r.texts().join('')).not.toContain('the old connection');
    expect(r.sockets.count).toBe(1);
    expect(r.last()?.state).toBe('open');

    const late = rig();
    await late.open();
    late.wss[0].drop(); // closed before it ever opened
    await tick(1000);
    late.wss[0].accept();
    expect(late.wss[0].terminated).toBe(true);
    expect(late.wss[0].sent).toHaveLength(0); // no greeting on a dead connection
  });

  it('cleans up when closed mid-flight: during the reconnect wait, during the first check, and with last words pending', async () => {
    const r = rig();
    const id = await r.open();
    r.wss[0].accept(); r.wss[0].drop();
    expect(r.last()?.state).toBe('reconnecting');
    expect(r.sockets.close('window:1', { ...call, socket: id }).ok).toBe(true);
    await tick(60_000);
    expect(r.wss).toHaveLength(1);
    expect(r.sockets.count).toBe(0);

    let release!: (a: DeviceSocketAccess) => void;
    const c = rig(() => new Promise<DeviceSocketAccess>((res) => { release = res; }));
    const pending = c.sockets.open(c.owner(), { ...call, url: URL_HA });
    await tick(0);
    c.sockets.closeOwner('window:1');
    release(okAccess());
    expect(await pending).toMatchObject({ ok: false });
    expect(c.wss).toHaveLength(0);
    expect(c.sockets.count).toBe(0);

    const w = rig();
    await w.open();
    w.wss[0].accept();
    w.wss[0].say('last words');
    w.sockets.closeFor('personal:home');
    // What had arrived is told before the close.
    expect(w.events.map((e) => (e.kind === 'messages' ? 'messages' : e.kind === 'state' ? e.state : e.kind))).toEqual(['open', 'messages', 'closed']);
  });

  it('closes a socket nobody pinged for 60 s (also while reconnecting), keeps a pinged one, and ticks nothing once closed', async () => {
    const r = rig();
    await r.open();
    r.wss[0].accept();
    await tick(LIVE_LIMITS.leaseMs - 1);
    expect(r.sockets.count).toBe(1);
    await tick(1);
    expect(r.sockets.count).toBe(0);
    expect(r.wss[0].terminated).toBe(true);
    expect(r.last()).toMatchObject({ state: 'closed', why: expect.stringContaining('stopped checking in') });

    const k = rig();
    const id = await k.open();
    k.wss[0].accept();
    for (let i = 0; i < 12; i++) { await tick(20_000); expect(k.ping(id).ok).toBe(true); }
    expect(k.sockets.count).toBe(1);
    k.sockets.closeAll();
    expect(vi.getTimerCount()).toBe(0);

    const d = rig();
    await d.open();
    d.wss[0].accept(); d.wss[0].drop();
    await tick(LIVE_LIMITS.leaseMs);
    expect(d.sockets.count).toBe(0);
  });

  it('closeFor ends one page\'s sockets (a connection id narrows it) and closeOwner one window\'s, nobody else\'s', async () => {
    const r = rig();
    await r.open(r.owner('window:1'), { page: 'a' });
    await r.open(r.owner('client:x'), { page: 'b' });
    r.wss.forEach((w) => w.accept());
    r.sockets.closeFor('a', 'some-other-connection');
    expect(r.sockets.count).toBe(2);
    // The same connection id on another page's socket is not touched by a closeFor on this page.
    r.sockets.closeFor('a', 'ha');
    expect(r.sockets.count).toBe(1);
    expect(r.wss.map((w) => w.terminated)).toEqual([true, false]);
    r.sockets.closeOwner('window:1');
    expect(r.sockets.count).toBe(1);
    r.sockets.closeFor('b', 'ha');
    expect(r.sockets.count).toBe(0);
    expect(r.wss[1].terminated).toBe(true);
  });
});
