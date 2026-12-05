// The test world's virtual clock must not depend on how long work takes in real time (60 MiB big-line test, which failed only when every relay call was slowed by real milliseconds).
import { afterEach, describe, expect, it } from 'vitest';
import { repWorld, type World } from './replicator-world';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

describe('the virtual clock waits for the work a timer starts', () => {
  for (const jitterMs of [0, 25]) it(`a chain of timers 500 virtual ms apart, each making a relay call (real time) before arming the next, runs ten links in a five-second window (real delay up to ${jitterMs} ms)`, async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000, jitterMs }); const world = w;
    let links = 0;
    const link = (): void => { links++; void (async () => { await world.devs.A.carrier.fetchAfter('g', 0); /* a relay call: takes up to jitterMs of REAL time */ if (links < 50) world.clock.setTimeout(link, 500); })(); };
    world.clock.setTimeout(link, 500);
    await world.clock.advance(5_000);
    expect(links, 'links fired inside one window of virtual time').toBe(10);
  }, 60_000);
});
