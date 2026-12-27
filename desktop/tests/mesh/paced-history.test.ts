// Chat copies wait like file pieces: what one device sends another stays within what that device is acknowledging, so a question behind it is not held up.
import { randomBytes } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { line, repWorld, wireId } from './replicator-world';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('a first copy of a long chat', () => {
  it('sends about one small batch while the other device has acknowledged nothing, then all of it', async () => {
    const w = await repWorld(['A', 'B'], { fsWait: false });
    const v = wireId(1);
    w.devs.B.carrier.setOnline(false);
    w.hub.holdFilter = () => 'drop';   // (the live push of these appends is lost, so the copy is asked for, as at a first pairing)
    await w.create('A', v);
    await w.append('A', v, Array.from({ length: 200 }, (_, i) => line(randomBytes(12_000).toString('base64'), i)));
    await w.settle();
    await w.restart('A');
    w.hub.holdFilter = null;
    const before = w.hub.stored.length;
    const fetch = w.devs.B.carrier.fetchAfter.bind(w.devs.B.carrier);
    let open = (): void => undefined; const gate = new Promise<void>((r) => { open = r; });
    w.devs.B.carrier.fetchAfter = async (g, s) => { await gate; return fetch(g, s); };
    w.devs.B.carrier.setOnline(true);
    const sent = (): number => w.hub.stored.slice(before).reduce((n, f) => n + f.length, 0);
    // settle: nothing more than the first batch is sent while none of it is acknowledged
    for (let i = 0; i < 20; i++) { await w.clock.advance(500); await sleep(20); }
    await vi.waitFor(() => expect(sent()).toBeGreaterThan(0), { timeout: 10_000 });
    const waiting = sent();
    expect(waiting).toBeLessThan(200 * 1024);   // (unpaced: four batches of 640 KiB)
    open();
    await w.elapse(120_000, 1_000, true);
    expect((await w.heads('B', v)).lines).toBe(200);
    await w.stopAll(); w.cleanup();
  }, 120_000);
});
