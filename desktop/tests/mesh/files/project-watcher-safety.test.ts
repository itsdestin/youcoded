// The folder watcher must never fail silently: a slow round always runs, a failing condition is reported once (and again only after it recovered), files still being written stay out of a round,
// and a very large deletion waits. All with fake timers and a hand-made change source (no real watch, no waiting).
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tmp } from '../helpers';

const reported: string[] = [];
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: (r: { what: string }) => { reported.push(r.what); } }));
import { ProjectWatcher, type RoundResult, type WatchHandlers } from '../../../src/main/mesh/files/watcher';
import { ProjectRootGone } from '../../../src/main/mesh/files/project';

let w: ProjectWatcher | null = null;
beforeEach(() => { vi.useFakeTimers(); reported.length = 0; });
afterEach(async () => { await w?.stop(); w = null; vi.useRealTimers(); });

interface Rig { root: string; h: WatchHandlers; rounds: { n: number }; next: { r: RoundResult | Error | undefined } }
function rig(o: Partial<Parameters<typeof ProjectWatcher.start>[0]> = {}): Rig {
  const root = fs.realpathSync(tmp('pws-')); const rounds = { n: 0 }; const next: Rig['next'] = { r: undefined };
  let handlers!: WatchHandlers;
  w = ProjectWatcher.start({
    root, debounceMs: 100, maxWaitMs: 400, safetyMs: 300_000, settleMs: 1000, recheckMs: 15_000,
    pump: async () => { rounds.n++; if (next.r instanceof Error) throw next.r; return next.r; },
    source: (_root, h) => { handlers = h; return { close: async () => undefined }; },
    ...o,
  });
  return { root, get h() { return handlers; }, rounds, next } as Rig;
}
const tick = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };

describe('the safety round', () => {
  it('runs about every five minutes even when the watch reports nothing at all', async () => {
    const r = rig(); r.h.ready(false, 10); await tick(200);
    const first = r.rounds.n; expect(first).toBe(1);                       // the round after the first look
    await tick(299_000); expect(r.rounds.n).toBe(first);                   // nothing yet, and no event arrived
    await tick(2_000); expect(r.rounds.n).toBe(first + 1);                 // the slow round
    await tick(300_000); expect(r.rounds.n).toBe(first + 2);
  });
  it('a nudge (the relay connected again, the computer woke) starts a round soon', async () => {
    const r = rig(); r.h.ready(false, 0); await tick(200);
    const n = r.rounds.n; w!.nudge(); await tick(150);
    expect(r.rounds.n).toBe(n + 1);
  });
});

describe('failures are loud, once, and clear on recovery', () => {
  it('a send that failed is reported once however many rounds repeat it, and again after a good round in between', async () => {
    const r = rig(); r.h.ready(false, 0); await tick(200);
    r.next.r = { sendFailures: 2 };
    for (let i = 0; i < 3; i++) { w!.nudge(); await tick(200); }
    expect(reported.filter((x) => x.includes('send this project'))).toHaveLength(1);
    r.next.r = { sendFailures: 0 }; w!.nudge(); await tick(200);              // recovered
    r.next.r = { sendFailures: 1 }; w!.nudge(); await tick(200);              // fails again
    expect(reported.filter((x) => x.includes('send this project'))).toHaveLength(2);
  });
  it('files over the size limit are reported once (they stay on this device)', async () => {
    const r = rig(); r.h.ready(false, 0); await tick(200);
    r.next.r = { oversize: ['big.bin'] };
    for (let i = 0; i < 3; i++) { w!.nudge(); await tick(200); }
    expect(reported.filter((x) => x.includes('size limit'))).toHaveLength(1);
  });
  it('a folder that is not found here is reported as such (once), keeps being tried on the slow round, and clears when it is back', async () => {
    const r = rig(); r.h.ready(false, 0); await tick(200);
    r.next.r = new ProjectRootGone('missing');
    w!.nudge(); await tick(200); await tick(301_000);
    const n = r.rounds.n; expect(n).toBeGreaterThanOrEqual(3);                 // it kept trying
    expect(reported.filter((x) => x.includes('folder was not found'))).toHaveLength(1);
    r.next.r = undefined; w!.nudge(); await tick(200);
    r.next.r = new ProjectRootGone('empty'); w!.nudge(); await tick(200);
    expect(reported.filter((x) => x.includes('folder was not found'))).toHaveLength(2);
  });
  it('a watch that broke (also a full watch table) is reported once and the slow check takes over', async () => {
    const r = rig({ pollMs: 60_000 }); r.h.ready(false, 0); await tick(200);
    const enospc = Object.assign(new Error('ENOSPC: system limit for number of file watchers reached'), { code: 'ENOSPC' });
    r.h.error(enospc); r.h.error(enospc);
    expect(reported.filter((x) => x.includes('file watches'))).toHaveLength(1);
    const n = r.rounds.n; await tick(61_000);
    expect(r.rounds.n).toBeGreaterThan(n);                                   // changes are still found
  });
  it('a round that throws is reported once and the next change tries again', async () => {
    const r = rig(); r.h.ready(false, 0); await tick(200);
    r.next.r = new Error('disk trouble');
    for (let i = 0; i < 3; i++) { w!.nudge(); await tick(200); }
    expect(reported.filter((x) => x.includes('tried again'))).toHaveLength(1);
    r.next.r = undefined; const n = r.rounds.n; w!.nudge(); await tick(200); expect(r.rounds.n).toBe(n + 1);
  });
});

describe('a file that is still being written stays out', () => {
  it('a file whose time is within the last second is held back; a settled one is not; the held one goes once it has settled', async () => {
    const r = rig(); r.h.ready(false, 0); await tick(200);
    const now = Date.now();
    fs.writeFileSync(path.join(r.root, 'partial.bin'), 'half'); fs.utimesSync(path.join(r.root, 'partial.bin'), new Date(now), new Date(now));
    fs.writeFileSync(path.join(r.root, 'done.txt'), 'whole'); fs.utimesSync(path.join(r.root, 'done.txt'), new Date(now - 60_000), new Date(now - 60_000));
    r.h.event('add', path.join(r.root, 'partial.bin')); r.h.event('change', path.join(r.root, 'done.txt'));
    expect(await w!.unsettled()).toEqual(['partial.bin']);
    await tick(1500);                                                          // a moment passes; the file did not change again
    expect(await w!.unsettled()).toEqual([]);
  });
  it('a file that keeps growing is held however long it grows (no cut at the ceiling), the others are not, and it goes the moment it stops', async () => {
    const r = rig(); r.h.ready(false, 0); await tick(200);
    const f = path.join(r.root, 'growing.log');
    for (let i = 0; i < 24; i++) {                                              // 12 seconds of writing (a write every half second), longer than the 400 ms ceiling and the 1 s settle
      fs.appendFileSync(f, 'x'.repeat(100)); const t = new Date(Date.now()); fs.utimesSync(f, t, t);
      r.h.event('change', f); await tick(500);
      expect(await w!.unsettled()).toEqual(['growing.log']);
    }
    await tick(1500); expect(await w!.unsettled()).toEqual([]);
  });
  it('a round that held something back looks again soon, on its own, until the file has settled', async () => {
    const r = rig(); r.h.ready(false, 0); await tick(200);
    const f = path.join(r.root, 'late.bin'); fs.writeFileSync(f, 'a'); const t = new Date(Date.now()); fs.utimesSync(f, t, t);
    r.h.event('add', f); await tick(200); const n = r.rounds.n;                // the round ran (the real project would have left the file out)
    await tick(1100); expect(r.rounds.n).toBeGreaterThan(n);                   // and it came back by itself
  });
});

describe('a very large deletion waits', () => {
  it('a round that reports a held deletion looks again after the recheck time, not every second', async () => {
    const r = rig(); r.h.ready(false, 0); await tick(200);
    r.next.r = { braked: 80 }; w!.nudge(); await tick(200); const n = r.rounds.n;
    await tick(10_000); expect(r.rounds.n).toBe(n);                            // not yet
    await tick(6_000); expect(r.rounds.n).toBe(n + 1);                         // after about fifteen seconds
  });
});
