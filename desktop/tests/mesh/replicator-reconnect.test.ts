// All sixteen devices reconnecting at once stay inside the relay's limits. Its own file, apart from replicator-catchup.test.ts, so the slow cases run side by side: this one alone takes about four and a half minutes of real CPU.
import { afterEach, describe, expect, it } from 'vitest';
import { repWorld, wireId, lineSet, type World } from './replicator-world';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

describe('the relay\'s limits hold under the things that used to break them', () => {
  const sum = (o: Record<string, number>): number => Object.values(o).reduce((a, b) => a + b, 0);
  // WHY eight quiet looks, not three (review 9, finding 2): the world calls the devices quiet after a few real-time looks with nothing moving, then advances the VIRTUAL clock. On a machine already running other work, sixteen devices'
  // answers can still be in flight after three looks, and the clock then advances over work that has not been done yet, so what the relay counts in one virtual window is more than the devices chose to send. That is the test's own
  // clock, not the product (the one failure seen under a load of 8 to 13 did not repeat alone); more looks make it far less likely.
  it('a reconnect of all sixteen devices at once, each following forty chats, closes nobody and refuses nothing', async () => {
    const names = 'ABCDEFGHIJKLMNOP'.split(''); w = await repWorld(names, { discoveryMs: 600_000 }); const world = w;
    const vs: Buffer[] = []; for (let i = 0; i < 40; i++) { const V = wireId(`rc${i}`); await world.create('A', V, { chatId: `claude-code:synthetic-rc-${i}` }); await world.append('A', V, lineSet(3, `r${i}`)); vs.push(V); }
    for (let t = 0; t < 60; t++) { await world.clock.advance(5000); await world.settle(300_000, 15, 8); let all = true; for (const n of names) for (const V of vs) { if ((await world.heads(n, V)).lines !== 3) { all = false; break; } if (!all) break; } if (all) break; }
    const base = world.relayStats();
    for (const n of names) world.devs[n].carrier.setOnline(false);
    await world.clock.advance(5000); for (const n of names) world.devs[n].carrier.setOnline(true);
    for (let t = 0; t < 24; t++) { await world.clock.advance(5000); await world.settle(300_000, 15, 8); }
    const now = world.relayStats();
    expect(sum(Object.fromEntries(names.map((n) => [n, now[n].closes - base[n].closes]))), 'connections closed by the relay').toBe(0);
    expect(sum(Object.fromEntries(names.map((n) => [n, now[n].overLimit - base[n].overLimit]))), 'holds refused').toBe(0);
  }, 3_600_000);
});
