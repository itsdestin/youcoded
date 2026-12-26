// While something keeps a project from finishing an update, its row says so (the sync screen reads failingProjects()).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld> | null = null;
afterEach(async () => { await W?.stopAll(); W = null; });

describe('a project that cannot finish an update', () => {
  it('shows on its row while a new lock is in the way, and goes when the update is done', async () => {
    W = serviceWorld(['A', 'B'], { files: true });
    await W.boot('A', { projectWatch: { debounceMs: 50, maxWaitMs: 100, retryBaseMs: 20, failingAfterMs: 100 } as never }); await W.boot('B');
    const A = W.devs.A.svc; await A.createSet(); await W.pair('A', 'B');
    await W.until(() => A.status().rosterCount >= 3, 'paired', 60_000);
    const folder = path.join(tmp('row-'), 'work'); fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, 'a.txt'), 'a\n');
    await A.shareFolder(folder, { chosen: true });
    const hidden = path.join(folder, '.youcoded');
    const git = (...a: string[]): string => execFileSync('git', a, { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, GIT_CONFIG_GLOBAL: '/dev/null', GIT_DIR: path.join(hidden, 'sync.git'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    await vi.waitFor(() => git('rev-parse', 'refs/heads/main'), { timeout: 60_000, interval: 100 });
    // what a crash leaves: an update written down and not finished, and a lock too new to be removed
    const from = git('rev-parse', 'refs/heads/main'); const to = git('commit-tree', `${from}^{tree}`, '-p', from, '-m', 'theirs');
    const lock = path.join(hidden, 'sync.git', 'HEAD.lock'); fs.writeFileSync(lock, '');
    fs.writeFileSync(path.join(hidden, 'mesh-files', 'journal.json'), JSON.stringify({ from, to }));
    fs.writeFileSync(path.join(folder, 'b.txt'), 'b\n');
    await vi.waitFor(() => expect(A.failingProjects().map((p) => p.folder)).toEqual([folder]), { timeout: 60_000, interval: 50 });
    fs.rmSync(lock);
    await vi.waitFor(() => expect(A.failingProjects()).toEqual([]), { timeout: 60_000, interval: 50 });
  }, 120_000);
});
