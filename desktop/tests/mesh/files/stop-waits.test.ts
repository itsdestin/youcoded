// What happens to a project's small timers and running clean-up when the project is stopped or repaired:
// the answer timers of a transfer in progress are cleared and never come back, and a repair waits for a running gathering of packs to finish before it replaces the history.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { CarrierGit } from '../../../src/main/mesh/files/git-run';
import { FilesWorld } from './world';

const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 400 })).not.toBeNull(); };
type Private = { ackTimers: Map<string, unknown>; ackLast: Map<string, number>; consolidating: Promise<void> | null};
/** Let everything that can run without a timer or a file read run (a negative claim needs the loop to have had its chance). */
const turns = async (n = 60): Promise<void> => { for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r)); };

describe('a stopped project', () => {
  it('has no answer timer or answer memory left, and none comes back from a piece that arrives afterwards', async () => {
    const w = new FilesWorld(['A', 'B'], { extra: { ackMinMs: 10 ** 9, ackLateMs: 10 ** 9 } } as never); await w.all();
    w.write('A', 'seed.txt', 'seed'); await settle(w);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'big.bin'), randomBytes(6_000_000));
    const B = w.devs.get('B')!; const priv = B.project as unknown as Private;
    // the transfer is under way when a timer for a later answer exists on B
    for (let i = 0; i < 400 && priv.ackTimers.size === 0; i++) await w.step();
    expect(priv.ackTimers.size, 'a trailing answer was waiting').toBeGreaterThan(0);
    B.transport.unregister(B.space);
    expect(priv.ackTimers.size).toBe(0); expect(priv.ackLast.size).toBe(0);
    for (let i = 0; i < 40; i++) await w.step();                                   // more pieces keep arriving
    expect(priv.ackTimers.size, 'no new timer after the stop').toBe(0);
  }, 120_000);
});

describe('a repair', () => {
  it('waits for a running gathering of packs, then goes on', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'a.txt', 'a\n'); await settle(w);
    const A = w.devs.get('A')!.project; const priv = A as unknown as Private;
    let release!: () => void; const gathering = new Promise<void>((r) => { release = r; });
    priv.consolidating = gathering;                                                 // a gathering is running
    await w.quiesce({ cap: 50 });
    const git = vi.spyOn(CarrierGit.prototype, 'run');   // any git command of the repair (the other device is idle)
    let repaired = false;
    const done = A.repair().then(() => { repaired = true; });
    await turns();
    expect(repaired, 'the repair has not finished while the gathering runs').toBe(false);
    expect(git, 'and has not touched the history').not.toHaveBeenCalled();
    priv.consolidating = null; release();
    await done;
    expect(repaired).toBe(true);
    w.write('A', 'later.txt', 'x\n'); await settle(w); expect(w.read('B', 'later.txt')).toBe('x\n');
  }, 120_000);
});
