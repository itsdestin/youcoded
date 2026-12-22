import { describe, expect, it, vi } from 'vitest';
import { meshSettled, noteMeshStarting } from '../../src/main/mesh/active';

// A resume just after launch waits for the Mesh's log, but never for long.
describe('waiting for the Mesh to finish starting', () => {
  it('does not wait at all when the Mesh was never started', async () => { await meshSettled(10_000); });
  it('waits for the start, no longer than the limit', async () => {
    vi.useFakeTimers();
    let finish!: () => void; noteMeshStarting(new Promise<void>((r) => { finish = r; }));
    let limited = false; let whole = false;
    void meshSettled(10_000).then(() => { limited = true; }); void meshSettled().then(() => { whole = true; });
    await vi.advanceTimersByTimeAsync(9_999); expect(limited).toBe(false);
    await vi.advanceTimersByTimeAsync(1); expect([limited, whole]).toEqual([true, false]);
    finish(); await vi.advanceTimersByTimeAsync(0); expect(whole).toBe(true);
    vi.useRealTimers();
  });
  it('a start that failed lets resumes go on', async () => { noteMeshStarting(Promise.reject(new Error('damaged'))); await meshSettled(); });
});
