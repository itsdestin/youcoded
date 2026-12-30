// A Stop in the middle of a long save ends it (seconds, not minutes): afterwards nothing holds the folder, and the history is whole.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// The save's `git add` is made endless: a real program running in the project folder, as a huge add does, with the lock an add holds.
const long = vi.hoisted(() => ({ on: false, started: 0, ended: 0 }));
vi.mock('../../src/main/proc-runner/proc-runner', async (orig) => {
  const m = await orig<typeof import('../../src/main/proc-runner/proc-runner')>();
  return {
    ...m,
    execFileViaRunner: async (file: string, args: string[], o: Parameters<typeof m.execFileViaRunner>[2] = {}) => {
      if (!long.on || !args.includes('add') || !o.env?.GIT_DIR) return m.execFileViaRunner(file, args, o);
      fs.writeFileSync(path.join(o.env.GIT_DIR, 'index.lock'), '');
      long.started++;
      try { return await m.execFileViaRunner(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { cwd: o.cwd, signal: o.signal }); }
      finally { long.ended++; }
    },
  };
});
import { serviceWorld } from './service-world';
import { tmp } from './helpers';
vi.setConfig({ testTimeout: 240_000 });

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { long.on = false; await W?.stopAll(); });

const filesUnder = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String);

describe.each(['Stop syncing', 'Remove from the list', 'the Mesh stopping'])('%s in the middle of a long save', (how) => {
  it('ends the save at once, leaves the history whole and lets the folder go', async () => {
    W = serviceWorld(['A'], { files: true });
    const home = tmp('homeA-'); const folder = path.join(home, 'proj'); fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, 'a.txt'), 'one\n');
    const A = await W.boot('A', { homeFolder: home, projectWatch: { debounceMs: 50, settleMs: 0 } as never });
    await A.svc.createSet();
    await A.svc.shareFolder(folder);
    const gitDir = path.join(folder, '.youcoded', 'sync.git');
    const git = (dir: string, ...args: string[]): string => execFileSync('git', [`--git-dir=${dir}`, ...args], { encoding: 'utf8' }).trim();
    await vi.waitFor(() => expect(git(gitDir, 'ls-tree', '--name-only', 'main')).toContain('a.txt'), { timeout: 30_000, interval: 50 });
    await W.elapse(10_000, 5_000);
    const before = git(gitDir, 'rev-parse', 'main');
    long.on = true;
    fs.writeFileSync(path.join(folder, 'b.txt'), 'two\n');
    await vi.waitFor(() => expect(long.started).toBeGreaterThan(0), { timeout: 30_000, interval: 50 });   // (the watch runs on real time)

    const t0 = performance.now(); let done = false;
    const stopping = (how === 'the Mesh stopping' ? A.svc.stop() : A.svc.stopFolder(folder, how === 'Stop syncing')).then(() => { done = true; });
    await W.until(() => done, 'the stop returns', 30_000);
    await stopping;
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(long.ended).toBe(long.started);

    const aside = filesUnder(path.join(folder, '.youcoded')).find((p) => /^sync-stopped-\d+[\\/]sync\.git$/.test(p));
    const history = aside ? path.join(folder, '.youcoded', aside) : gitDir;
    expect(filesUnder(history).filter((p) => p.endsWith('.lock'))).toEqual([]);
    git(history, 'fsck', '--full');
    expect(git(history, 'rev-parse', 'main')).toBe(before);
    expect(fs.readFileSync(path.join(folder, 'b.txt'), 'utf8')).toBe('two\n');
    fs.rmSync(folder, { recursive: true });                                    // no retries: on Windows this fails while anything is still in there
  });
});
