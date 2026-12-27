// An update that nobody answers is sent again by itself only so often: a timer that runs for as long as the app does would be work for nothing (a phone's battery).
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { MeshProject } from '../../../src/main/mesh/files/project';
import { FilesWorld } from './world';

describe('sending an unanswered update again', () => {
  it('stops after a few tries, also when the other device is not there to send to', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    const p = w.devs.get('A')!.project;
    const inner = p as unknown as { out: Map<string, object>; watchSend(peer: string, t: object): void; o: { resendMs?: number } };
    inner.o.resendMs = 5;
    const again = vi.spyOn(MeshProject.prototype as unknown as { watchSend(peer: string, t: object): void }, 'watchSend');
    const transfer = { inflight: new Map(), stopped: false };
    inner.out.set('gone', transfer);                       // a transfer to a device that is not among the peers
    inner.watchSend('gone', transfer);
    await vi.waitFor(() => expect(again.mock.calls.length).toBeGreaterThan(1), { timeout: 30_000 });
    // settle: longer than all six re-watches, so a seventh would have happened
    await new Promise((r) => setTimeout(r, 400));
    expect(again.mock.calls.length, 'first watch and six more').toBeLessThanOrEqual(7);
    inner.out.delete('gone'); again.mockRestore();
  }, 120_000);
});
