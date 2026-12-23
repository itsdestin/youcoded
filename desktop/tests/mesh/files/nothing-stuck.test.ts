// Things that used to leave a project not syncing and now do not (plan 2026-12-22-mesh-nothing-stuck). Real git, real carrier, in-process devices.
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';

describe('a folder a person named like a build folder', () => {
  it('with capitals ("Build", "Out") it syncs like any other folder', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'Build/plan.txt', 'plan\n'); w.write('A', 'trip/Out/list.txt', 'list\n'); w.write('A', 'notes.txt', 'n\n');
    await w.quiesce();
    expect(w.read('B', 'Build/plan.txt')).toBe('plan\n');
    expect(w.read('B', 'trip/Out/list.txt')).toBe('list\n');
    expect(w.read('B', 'notes.txt')).toBe('n\n');
  }, 600_000);
});
