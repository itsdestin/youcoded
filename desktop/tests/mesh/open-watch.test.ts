import { describe, expect, it } from 'vitest';
import { openWatchRetrying } from '../../src/main/mesh/open-watch';

describe('showing a moved chat again on the device that runs it now', () => {
  it('waits for a copy that is not listed yet, and opens it when it is', async () => {
    let asks = 0;
    const ok = await openWatchRetrying(async () => (++asks < 4 ? { ok: false as const, reason: 'copy-not-here-yet' } : { ok: true as const }), async () => undefined);
    expect(ok).toBe(true); expect(asks).toBe(4);
  });
  it('stops at once for a reason waiting cannot change', async () => {
    let asks = 0;
    expect(await openWatchRetrying(async () => { asks++; return { ok: false as const, reason: 'device-offline' }; }, async () => undefined)).toBe(false);
    expect(asks).toBe(1);
  });
  it('gives up after its tries when the copy never comes', async () => {
    let asks = 0;
    expect(await openWatchRetrying(async () => { asks++; return { ok: false as const, reason: 'copy-not-here-yet' }; }, async () => undefined, 3)).toBe(false);
    expect(asks).toBe(3);
  });
  it('stops asking once the service has finished', async () => {
    let asks = 0; let finished = false;
    const ok = await openWatchRetrying(async () => { asks++; return { ok: false as const, reason: 'copy-not-here-yet' }; }, async () => { finished = true; }, 6, () => finished);
    expect(ok).toBe(false); expect(asks).toBe(1);
  });
});
