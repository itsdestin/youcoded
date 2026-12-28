// Coming back from a sleep: old messages read late must not look like a wrong clock, and the calls to the other device must not wait.
import net from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Initiator } from '../../src/main/mesh/direct/proto';
import { secret, world } from './direct-world';

type World = Awaited<ReturnType<typeof world>>;
const open: World[] = []; const servers: net.Server[] = []; const socks: net.Socket[] = [];
const mk = async (names: string[], o: Parameters<typeof world>[1] = {}): Promise<World> => { const w = await world(names, o); open.push(w); return w; };
afterEach(async () => {
  for (const s of socks.splice(0)) s.destroy();
  for (const s of servers.splice(0)) s.close();
  while (open.length) await (open.pop() as World).stop();
});
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

/** B calls A with a first message written `ageMs` before A's clock reads it (negative = B's clock is that far behind). */
async function call(w: World, now: () => number, ageMs: number): Promise<void> {
  const B = w.devs.B;
  const ini = new Initiator({ identity: B.id, signKeyFor: (d) => B.roster.signKeyFor(d) }, secret, now() - ageMs);
  const s = net.connect({ host: '127.0.0.1', port: w.devs.A.direct.port }); socks.push(s);
  s.on('error', () => undefined); s.on('connect', () => s.write(ini.m1()));
  await new Promise<void>((r) => s.once('close', () => r()));
}

describe('clock warning', () => {
  it('a device that slept 5 minutes and then reads the calls that waited for it says nothing about clocks', async () => {
    const w = await mk(['A', 'B']);
    for (const age of [300_000, 300_000, 240_000, 180_000, 121_000]) await call(w, Date.now, age);
    expect(w.devs.A.direct.clockSkew()).toBeNull();
  });
  it('a clock that really is 5 minutes behind is reported once a second call, sent later, shows the same difference', async () => {
    let later = 0; const now = () => Date.now() + later;
    const w = await mk(['A', 'B'], { clock: (n) => (n === 'A' ? now : undefined) });
    await call(w, now, 300_000);
    await call(w, now, 300_000);
    expect(w.devs.A.direct.clockSkew()).toBeNull();   // two calls at the same moment are one reading
    later = 30_000;
    await call(w, now, 300_000);
    expect(w.devs.A.direct.clockSkew()?.seconds).toBe(-300);
  });
});

describe('calls after a wait', () => {
  /** A listener like a sleeping device: the system takes the call, nothing ever answers. */
  async function silent(): Promise<{ port: number; calls: () => number }> {
    let n = 0;
    const s = net.createServer((c) => { n++; socks.push(c); c.on('error', () => undefined); }); servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return { port: (s.address() as net.AddressInfo).port, calls: () => n };
  }
  const at = (port: number) => ({ hosts: ['127.0.0.1'], port, punch: 9, ask: false });

  it('a device we were told about is called when it is time, though the last call to it just failed', async () => {
    const failed: string[] = [];
    const w = await mk(['A', 'B'], { limits: { handshakeMs: 100, recheckMs: 600_000 }, log: (_n, e) => { if (e === 'direct-dial-failed') failed.push(e); } });
    const s = await silent();
    w.devs.B.direct.reach(w.devs.A.hex, at(s.port));
    await vi.waitFor(() => expect(failed.length).toBe(1));
    w.devs.B.direct.reach(w.devs.A.hex, at(s.port));
    await vi.waitFor(() => expect(s.calls()).toBe(2));
  });
  it('after a freeze the pause after a failed call is forgotten', async () => {
    let jump = 0; const failed: string[] = [];
    const w = await mk(['A', 'B'], { limits: { handshakeMs: 100, recheckMs: 200 }, clock: (n) => (n === 'B' ? () => Date.now() + jump : undefined), log: (_n, e) => { if (e === 'direct-dial-failed') failed.push(e); } });
    const s = await silent();
    w.devs.B.direct.dial('127.0.0.1', s.port);
    await vi.waitFor(() => expect(failed.length).toBe(1));
    jump = 2_000;                                     // shorter than the 5 s pause
    await settle(500);
    w.devs.B.direct.dial('127.0.0.1', s.port);
    await vi.waitFor(() => expect(s.calls()).toBe(2), { timeout: 2_000 });
  });
  it('coming back from a freeze shorter than a minute calls at once, like a start', async () => {
    let t = Math.floor(Date.now() / 60_000) * 60_000 + 5_000;
    const start = Date.now(); let jump = 0;
    const w = await mk(['A', 'B'], { limits: { handshakeMs: 100, recheckMs: 200 }, clock: (n) => (n === 'B' ? () => t + jump + (Date.now() - start) : undefined) });
    const s = await silent();
    w.devs.B.direct.whereFor(w.devs.A.hex, false);
    w.devs.B.direct.reach(w.devs.A.hex, at(s.port));
    await settle(800);
    const before = s.calls();
    await settle(800);
    expect(s.calls()).toBe(before);   // awake, the same minute: no more calls
    jump = 20_000;
    await vi.waitFor(() => expect(s.calls()).toBeGreaterThan(before), { timeout: 2_000 });
  });
});
