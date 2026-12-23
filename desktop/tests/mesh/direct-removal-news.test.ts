// A device that has been away from the internet since a removal hears of it over the same wifi from any device that has, and drops the removed one.
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

describe('news of a removal over the same wifi', () => {
  it('a device still connected to the removed one is told at the first contact with one that knows', async () => {
    W = serviceWorld(['A', 'C', 'R'], { direct: true });
    const A = await W.boot('A'); const C = await W.boot('C'); const R = await W.boot('R');
    await A.svc.createSet(); await W.pair('A', 'C'); await W.pair('A', 'R');
    await W.until(() => [A, C, R].every((d) => d.svc.status().activeDevices.length === 3), 'all three know all three', 120_000);
    R.svc.directDial('127.0.0.1', C.svc.directPort() as number);
    await W.until(() => C.svc.status().directPeers.length === 1, 'C and R connected directly', 5_000);
    C.carrier.setOnline(false);                               // C loses the internet; its wifi stays
    await A.svc.removeDevice(R.svc.status().deviceId as string);
    await W.until(() => A.svc.status().activeDevices.length === 2, 'A has removed R', 30_000);
    expect(C.svc.status().directPeers.length, 'C has not heard and still talks to R').toBe(1);
    A.svc.directDial('127.0.0.1', C.svc.directPort() as number, true);
    await W.until(() => C.svc.status().activeDevices.length === 2 && !C.svc.status().directPeers.some((p) => JSON.stringify(p).includes((R.svc.status().deviceId as string).slice(0, 8))), 'C heard over wifi and dropped R', 10_000);
  }, 180_000);
});
