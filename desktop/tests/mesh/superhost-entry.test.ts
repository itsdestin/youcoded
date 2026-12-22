// `YouCoded --super-host` is a parent that only waits for the real command line (superhost-entry.ts). VM test: Ctrl+C ended the parent at once, and on an AppImage
// that takes the program's files away from the child, which died halfway through putting things back.
import { afterEach, describe, expect, it, vi } from 'vitest';

const seen: number[] = [];
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const before = SIGNALS.map((s) => process.listeners(s));
vi.mock('child_process', () => ({ spawnSync: () => { seen.push(...SIGNALS.map((s, i) => process.listenerCount(s) - before[i].length)); return { status: 0, signal: null }; } }));

afterEach(() => { vi.restoreAllMocks(); SIGNALS.forEach((s, i) => process.listeners(s).filter((l) => !before[i].includes(l)).forEach((l) => process.off(s, l))); });

describe('the waiting parent of the super-host command line', () => {
  it('does not die of Ctrl+C, a closed terminal or a polite kill while its child is still tidying up', async () => {
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    await import('../../src/main/headless/superhost-entry');
    expect(seen).toEqual([1, 1, 1]);
  });
});
