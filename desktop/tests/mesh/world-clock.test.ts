// The test world's virtual clock must not depend on how long work takes in real time (60 MiB big-line test, which failed only when every relay call was slowed by real milliseconds).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { repWorld, wireId, type World } from './replicator-world';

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

// WHY (a full verify run failed "world did not settle (no progress for 300000 ms)" after 50 s of test time, in the same second the laptop suspended; the wall clock jumped over the sleep): the world's hang guards must not read a
// wall-clock jump as silence. Here the wall clock is made to leap an hour in the middle of a settle; the settle must still finish.
describe('hang guards and a jump of the wall clock', () => {
  it('a settle that sees the wall clock leap an hour (machine sleep) still succeeds', async () => {
    w = await repWorld(['A', 'B']); const world = w;
    {
      await world.create('A', wireId('jump')); await world.append('A', wireId('jump'), [Buffer.from('{"type":"user","message":{"content":"x"}}\n')]);
      const realNow = Date.now.bind(Date); let leaped = 0;
      const spy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + leaped);
      const p = world.settle(300_000, 15, 3);
      leaped = 3_600_000; await p;
      await world.clock.advance(5_000); leaped = 7_200_000; await world.settle(300_000, 15, 3);
      spy.mockRestore();
    }
  }, 60_000);
});
