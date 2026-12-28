// What starts a round of project sync: a local save, promptly, once per burst, never for this app's own files, and by a slow poll when the folder is too big to watch.
import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectWatcher } from '../../../src/main/mesh/files/watcher';
import { ProjectRootGone } from '../../../src/main/mesh/files/project';
import * as reportModule from '../../../src/main/report-failure';
import { tmp } from '../helpers';

let w: ProjectWatcher | null = null;
afterEach(async () => { await w?.stop(); w = null; });
const T = { debounceMs: 60, maxWaitMs: 300 };
const rig = (o: Partial<Parameters<typeof ProjectWatcher.start>[0]> = {}) => {
  const root = fs.realpathSync(tmp('pw-')); const rounds = { n: 0, busy: 0, maxBusy: 0 };
  const pump = async (): Promise<void> => { rounds.n++; rounds.busy++; rounds.maxBusy = Math.max(rounds.maxBusy, rounds.busy); await new Promise<void>((r) => setImmediate(r)); rounds.busy--; };
  w = ProjectWatcher.start({ root, pump, ...T, ...o });
  return { root, rounds };
};
const ready = (rounds: { n: number }): Promise<void> => vi.waitFor(() => { expect(rounds.n).toBeGreaterThanOrEqual(1); });   // the first round after the first look

describe('a local save starts a round', () => {
  it('one round after the start (it finds what changed while the app was off), then one per save burst', async () => {
    const { root, rounds } = rig(); await ready(rounds); const base = rounds.n;
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), String(i));
    await vi.waitFor(() => { expect(rounds.n).toBeGreaterThan(base); });
    await vi.waitFor(() => { expect(rounds.busy).toBe(0); });
    expect(rounds.n - base).toBeLessThanOrEqual(2);                 // a burst is one round (a second only when a save landed during the first)
    expect(rounds.maxBusy).toBe(1);                                 // never two rounds at once
  });

  it('this app\'s hidden folder, git\'s folder and generated folders never start a round', async () => {
    const { root, rounds } = rig(); await ready(rounds);
    for (const d of ['.youcoded', '.git', 'node_modules']) fs.mkdirSync(path.join(root, d), { recursive: true });
    const base = rounds.n;
    for (const d of ['.youcoded', '.git', 'node_modules']) fs.writeFileSync(path.join(root, d, 'x'), 'x');
    fs.writeFileSync(path.join(root, 'real.txt'), 'x');             // the positive signal
    await vi.waitFor(() => { expect(rounds.n).toBeGreaterThan(base); });
    await vi.waitFor(() => { expect(rounds.busy).toBe(0); });
    expect(rounds.n - base).toBe(1);                                // settle: only the real save counted
  });

  // both ways of watching, whatever system this runs on: the single watch is what Windows and Mac use, the per-folder one Linux
  it.each([true, false])('a change deep down, and one in a new subfolder, are noticed (one watch for everything: %s)', async (recursive) => {
    const root = fs.realpathSync(tmp('pw-')); const deep = path.join(root, 'a', 'b', 'c'); fs.mkdirSync(deep, { recursive: true }); fs.writeFileSync(path.join(deep, 'f.txt'), 'x');
    let n = 0; w = ProjectWatcher.start({ root, pump: async () => { n++; }, ...T, recursive });
    await vi.waitFor(() => { expect(n).toBeGreaterThanOrEqual(1); });
    const noticed = async (act: () => void): Promise<void> => { await new Promise((r) => setTimeout(r, 500)); const before = n; act(); await vi.waitFor(() => { expect(n).toBeGreaterThan(before); }, { timeout: 5_000 }); };
    await noticed(() => fs.appendFileSync(path.join(deep, 'f.txt'), 'y'));
    await noticed(() => fs.mkdirSync(path.join(deep, 'new')));
    await noticed(() => fs.writeFileSync(path.join(deep, 'new', 'g.txt'), 'g'));
    await noticed(() => fs.rmSync(path.join(deep, 'f.txt')));
  }, 30_000);

  it('what a round writes in this app\'s own folder does not start the next one', async () => {
    const root = fs.realpathSync(tmp('pw-')); fs.mkdirSync(path.join(root, '.youcoded', 'mesh-files'), { recursive: true });
    let n = 0; w = ProjectWatcher.start({ root, pump: async () => { n++; fs.writeFileSync(path.join(root, '.youcoded', 'mesh-files', `s${n}`), 'x'); fs.writeFileSync(path.join(root, '.youcoded', `t${n}`), 'x'); }, ...T });
    await new Promise((r) => setTimeout(r, 2_000));
    // settle: nothing more must happen
    const settled = n; await new Promise((r) => setTimeout(r, 2_000));
    expect(n).toBe(settled);
  }, 20_000);

  it('the single watch never gives up for having seen many changes', async () => {
    const notes: string[] = []; const { root, rounds } = rig({ recursive: true, budget: 1, log: (m) => notes.push(m) }); await ready(rounds);
    for (let i = 0; i < 5; i++) fs.mkdirSync(path.join(root, `d${i}`, 'e'), { recursive: true });
    const base = rounds.n;
    await vi.waitFor(() => { expect(rounds.n).toBeGreaterThan(base); });
    expect(notes).toEqual([]);
  });

  it('a folder the single watch cannot watch is checked by the slower way, and nothing is thrown', async () => {
    const notes: string[] = []; const { root } = rig({ recursive: true, log: (m) => notes.push(m), source: undefined });
    await w!.stop(); w = ProjectWatcher.start({ root: path.join(root, 'not-there'), pump: async () => {}, ...T, recursive: true, log: (m) => notes.push(m) });
    await vi.waitFor(() => { expect(notes.some((m) => m.startsWith('watch failed'))).toBe(true); });
  });

  // Windows reports a deleted watched folder hundreds of thousands of times a second; on every system the watch must be put back when the folder returns
  it.each([true, false])('a deleted folder stops the watch, and one that comes back is watched again (one watch for everything: %s)', async (recursive) => {
    const root = path.join(fs.realpathSync(tmp('pw-')), 'p'); fs.mkdirSync(path.join(root, 'sub'), { recursive: true }); fs.writeFileSync(path.join(root, 'sub', 'f.txt'), 'x');
    let n = 0; const gone: unknown[] = [];
    w = ProjectWatcher.start({ root, ...T, recursive, rootRecheckMs: 200, rootGone: (why) => gone.push(why), pump: async () => { if (!fs.existsSync(root)) throw new ProjectRootGone('missing'); n++; } });
    await vi.waitFor(() => { expect(n).toBeGreaterThanOrEqual(1); });
    const scheduled = vi.spyOn(w as unknown as { schedule(): void }, 'schedule');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 });
    await vi.waitFor(() => { expect(gone.length).toBeGreaterThan(0); }, { timeout: 10_000 });
    // settle: nothing more must happen
    await new Promise((r) => setTimeout(r, 2_000));
    console.log(`EVENTCOUNT recursive=${recursive} scheduled=${scheduled.mock.calls.length}`);
    expect(scheduled.mock.calls.length).toBeLessThan(50);
    fs.mkdirSync(root); const back = n;
    await vi.waitFor(() => { expect(n).toBeGreaterThan(back); }, { timeout: 10_000 });
    // settle: the new watch is armed and its first round done; after that only the watch can start one (the slow poll is five minutes)
    await new Promise((r) => setTimeout(r, 2_000));
    const before = n; fs.writeFileSync(path.join(root, 'new.txt'), 'y');
    await vi.waitFor(() => { expect(n).toBeGreaterThan(before); }, { timeout: 10_000 });
  }, 60_000);

  // Windows refuses this when the watch holds the folders inside (which is why it watches once, over the whole folder)
  it('a watched project folder with folders inside can still be renamed', async () => {
    const root = fs.realpathSync(tmp('pw-')); fs.mkdirSync(path.join(root, 'sub'));
    let n = 0; w = ProjectWatcher.start({ root, pump: async () => { n++; }, ...T });
    await vi.waitFor(() => { expect(n).toBeGreaterThanOrEqual(1); });
    fs.renameSync(root, `${root}-moved`);
    fs.renameSync(`${root}-moved`, root);
  });

  it('a folder over the watch budget is polled instead (and still sends)', async () => {
    const root = fs.realpathSync(tmp('pw-')); for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(root, `f${i}`), 'x');
    const { rounds } = (() => { const r = { n: 0 }; const pump = async (): Promise<void> => { r.n++; }; w = ProjectWatcher.start({ root, pump, ...T, recursive: false, budget: 2, pollMs: 80 }); return { rounds: r }; })();
    await vi.waitFor(() => { expect(rounds.n).toBeGreaterThanOrEqual(3); });   // the poll keeps asking
  });

  it('a saved comment starts a round, though the rest of this app\'s folder does not', async () => {
    const root = fs.realpathSync(tmp('pw-')); fs.mkdirSync(path.join(root, '.youcoded', 'comments'), { recursive: true }); fs.mkdirSync(path.join(root, '.youcoded', 'mesh-files'));
    let n = 0;
    w = ProjectWatcher.start({ root, pump: async () => { n++; }, ...T });
    await vi.waitFor(() => { expect(n).toBeGreaterThanOrEqual(1); });
    // (a Mac may report the just-made folders a moment late: count from when the rounds have stopped)
    let base = 0; await vi.waitFor(async () => { base = n; await new Promise<void>((r) => setTimeout(r, 1_000)); expect(n).toBe(base); }, { timeout: 10_000 });   // settle: a second with no round
    fs.writeFileSync(path.join(root, '.youcoded', 'mesh-files', 'state.json'), '{}');
    await new Promise<void>((r) => setTimeout(r, 900));
    expect(n).toBe(base);
    fs.writeFileSync(path.join(root, '.youcoded', 'comments', 'a.txt.json'), '{}');
    await vi.waitFor(() => { expect(n).toBeGreaterThan(base); }, { timeout: 5_000 });
  });

  it('a round that says a change still waits to be stored is followed by another one by itself, until it is stored', async () => {
    let calls = 0; const root = fs.realpathSync(tmp('pw-'));
    const pump = async (): Promise<{ unstored: boolean }> => ({ unstored: ++calls < 3 });
    w = ProjectWatcher.start({ root, pump, ...T, recheckMs: 80 });
    await vi.waitFor(() => { expect(calls).toBeGreaterThanOrEqual(3); }, { timeout: 5_000 });
    // (a Mac may also report the just-made folder, which adds one round: what matters is that they stop)
    await new Promise<void>((r) => setTimeout(r, 500)); const stopped = calls;   // settle: any round on its way runs
    await new Promise<void>((r) => setTimeout(r, 500)); expect(calls).toBe(stopped);   // settle: and nothing more follows
  });

  it('a round that failed once is tried again by itself soon, without waiting for the next change', async () => {
    let calls = 0; const root = fs.realpathSync(tmp('pw-'));
    const pump = async (): Promise<void> => { calls++; if (calls === 1) throw new Error('fatal: cannot lock ref'); };
    w = ProjectWatcher.start({ root, pump, ...T, retryBaseMs: 80 });
    await vi.waitFor(() => { expect(calls).toBeGreaterThanOrEqual(2); }, { timeout: 5_000 });   // no file was changed after the failure
  });

  it('a round that keeps failing is reported once at first and again at the 10th failure in a row, saying it is retried by itself', async () => {
    const spy = vi.spyOn(reportModule, 'reportFailure'); let calls = 0; const root = fs.realpathSync(tmp('pw-'));
    const pump = async (): Promise<void> => { calls++; throw new Error('fatal: cannot lock ref'); };
    w = ProjectWatcher.start({ root, pump, ...T, retryBaseMs: 1 });
    await vi.waitFor(() => { expect(spy.mock.calls.filter(([r]) => String((r as { cause: unknown }).cause).includes('still failing after 10')).length).toBe(1); }, { timeout: 60_000 });
    expect(spy.mock.calls.filter(([r]) => String((r as { what: string }).what).startsWith('send this project')).length).toBe(2);   // the first report and the 10th
    spy.mockRestore();
  }, 90_000);

  it('says it keeps failing only once saves have failed for a while, and takes it back at the first that works', async () => {
    let broken = true; let calls = 0; const root = fs.realpathSync(tmp('pw-')); const said: Array<[boolean, number]> = [];
    const pump = async (): Promise<void> => { calls++; if (broken) throw new Error('fatal: cannot write'); };
    w = ProjectWatcher.start({ root, pump, ...T, retryBaseMs: 10, failingAfterMs: 200, failingChanged: () => { said.push([w!.keepsFailing, calls]); } });
    await vi.waitFor(() => { expect(w!.keepsFailing).toBe(true); }, { timeout: 60_000 });
    expect(said).toHaveLength(1);
    expect(said[0][1]).toBeGreaterThanOrEqual(3);
    expect(w.why).toContain('cannot write');
    broken = false;
    await w.retryNow();
    await vi.waitFor(() => { expect(w!.keepsFailing).toBe(false); });
    expect(said.map(([on]) => on)).toEqual([true, false]);
  });

  it('one failed round, or many within a moment, says nothing', async () => {
    let calls = 0; const root = fs.realpathSync(tmp('pw-'));
    const pump = async (): Promise<void> => { calls++; throw new Error('fatal: cannot write'); };
    w = ProjectWatcher.start({ root, pump, ...T, retryBaseMs: 1, failingAfterMs: 600_000 });
    await vi.waitFor(() => { expect(calls).toBeGreaterThanOrEqual(5); }, { timeout: 60_000 });
    expect(w.keepsFailing).toBe(false);
  });

  it('stop ends everything: no round after it', async () => {
    const { root, rounds } = rig(); await ready(rounds); await w!.stop(); const n = rounds.n;
    fs.writeFileSync(path.join(root, 'late.txt'), 'x');
    await vi.waitFor(() => { expect(fs.existsSync(path.join(root, 'late.txt'))).toBe(true); });
    expect(rounds.n).toBe(n);
  });
});
