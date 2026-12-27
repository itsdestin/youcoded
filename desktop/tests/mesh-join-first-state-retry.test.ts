import { describe, it, expect, vi, afterEach } from 'vitest';
import { followMeshState } from '../src/renderer/components/mesh/mesh-state';

afterEach(() => { vi.useRealTimers(); delete (globalThis as { window?: unknown }).window; });

describe('a first state request that fails', () => {
  it('is asked once more, then no further', async () => {
    vi.useFakeTimers();
    const state = vi.fn(async () => { throw new Error('not ready'); });
    (globalThis as { window?: unknown }).window = { claude: { mesh: { state } } };
    const stop = followMeshState(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state).toHaveBeenCalledTimes(2);
    stop();
  });
});
