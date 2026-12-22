// nextTerminalUpdate waits for the screen to CHANGE: onBufferReady's catch-up call on
// subscribe must not count, or the poll loop spins on microtasks and writes never land.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { nextTerminalUpdate } from '../src/renderer/hooks/usePlanMenu';
import { registerTerminal, unregisterTerminal } from '../src/renderer/hooks/terminal-registry';

afterEach(() => { vi.useRealTimers(); unregisterTerminal('t1'); });

describe('nextTerminalUpdate', () => {
  it('ignores the subscribe-time catch-up and waits for the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    registerTerminal('t1', {} as never);
    let resolved = false;
    void nextTerminalUpdate('t1', 1000).then(() => { resolved = true; });
    for (let i = 0; i < 5; i++) await Promise.resolve(); // drain the catch-up microtasks
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(resolved).toBe(true);
  });
});
