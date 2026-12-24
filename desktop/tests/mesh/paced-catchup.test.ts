// Catching up on stored messages over a slow link: the relay is asked for pages the link can carry, so a live message is not behind megabytes of them.
import { describe, expect, it } from 'vitest';
import { noteBody } from '../../src/main/mesh/wire';
import { noise, slowPair } from './slow-link';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const RATE = 150_000;

describe('a catch-up from the relay at 150 KB/s', () => {
  it('asks for small pages, so a live message waits under three seconds (unpaged: the whole 2 MB, about 14 s)', async () => {
    const { a, b } = await slowPair({ rate: 0, delayMs: 0 });
    let free = 0; // the one pipe to b: replies from the relay and live messages queue on it
    const through = (bytes: number): number => { const now = performance.now(); free = Math.max(free, now) + (bytes / RATE) * 1000; return free - now + 50; };
    b.carrier.setOnline(false);
    for (let i = 0; i < 30; i++) await a.link.sendDurable({ group: 'g', kind: 'note', body: noteBody(noise(50_000).toString('base64')) });
    await sleep(300);
    const fetch = b.carrier.fetchAfter.bind(b.carrier);
    b.carrier.fetchAfter = async (g, s, max) => { const r = await fetch(g, s, max); await sleep(through(r.frames.reduce((n, f) => n + f.bytes.length, 200))); return r; };
    a.carrier.passFilter = (_g, _to, f) => Math.round(through(f.length));
    let got = 0; let sent = 0; const waits: number[] = [];
    b.on = (f) => { if (f.header.kind === 'ping') waits.push(performance.now() - sent); else got++; };
    b.link.follow('g');
    b.carrier.setOnline(true);
    while (got < 30) {
      await sleep(400);
      sent = performance.now(); const before = waits.length;
      a.link.sendLive({ group: 'g', kind: 'ping', body: noteBody('p'), to: b.id.deviceId });
      while (waits.length === before) await sleep(20);
    }
    expect(Math.max(...waits)).toBeLessThan(3_000);
  }, 120_000);

  it('asks about several groups at once while there is next to nothing in them, and one at a time while there is much', async () => {
    const { a, b } = await slowPair({ rate: 0, delayMs: 0 });
    b.carrier.setOnline(false);
    for (let i = 0; i < 6; i++) await a.link.sendDurable({ group: `big${i}`, kind: 'note', body: noteBody(noise(50_000).toString('base64')) });
    let out = 0; let most = 0;
    const fetch = b.carrier.fetchAfter.bind(b.carrier);
    b.carrier.fetchAfter = async (g, s, max) => { most = Math.max(most, ++out); const r = await fetch(g, s, max); await sleep(20); out--; return r; };
    b.carrier.setOnline(true); await sleep(100);
    most = 0;
    await Promise.all(Array.from({ length: 6 }, (_, i) => { b.link.follow(`big${i}`); return b.link.sync(`big${i}`); }));
    expect(most).toBe(1);
    most = 0;
    await Promise.all(Array.from({ length: 40 }, (_, i) => { b.link.follow(`none${i}`); return b.link.sync(`none${i}`); }));
    expect(most).toBe(4);
  }, 60_000);
});
