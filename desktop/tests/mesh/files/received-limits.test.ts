// Another device's update may not ask for more listing than a project could need.
import { execFileSync } from 'child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { MeshProject } from '../../../src/main/mesh/files/project';
import { FilesWorld } from './world';

vi.setConfig({ testTimeout: 180_000 });
const project = (w: FilesWorld, n: string): MeshProject => w.devs.get(n)!.project;

describe('an update that lists more than a project could hold', () => {
  /** A commit on B's history, as if received from A, whose folders repeat one another: few objects, millions of entries. */
  function repeated(w: FilesWorld, leaf: string): string {
    const d = w.devs.get('B')!;
    const git = (args: string[], input = ''): string => execFileSync('git', ['--git-dir', path.join(d.root, '.youcoded', 'sync.git'), ...args], { input, env: { PATH: process.env.PATH!, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' } }).toString().trim();
    const names = Array.from({ length: 64 }, (_, i) => String(i));
    const tree = (kind: 'blob' | 'tree', id: string): string => git(['mktree'], names.map((n) => `${kind === 'blob' ? '100644 blob' : '040000 tree'} ${id}\t${n}\n`).join(''));
    let id = leaf === 'files' ? tree('blob', git(['hash-object', '-w', '--stdin'], 'x')) : git(['mktree']);
    for (let i = 0; i < 4; i++) id = tree('tree', id);
    const tip = git(['commit-tree', id, '-p', git(['rev-parse', 'refs/heads/main']), '-m', 'x']);
    git(['update-ref', `refs/mesh/${w.hexOf('A')}/${tip}`, tip]);
    return tip;
  }

  it.each(['files', 'empty folders'])('of %s is refused like any other bad update, and the project goes on syncing', async (leaf) => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'plain.txt', 'hello');
    expect(await w.quiesce({ cap: 60 })).not.toBeNull();
    const tip = repeated(w, leaf);
    await project(w, 'B').pump();
    expect(Object.keys((await project(w, 'B').status()).refused)).toEqual([tip]);
    expect(w.git('B', ['for-each-ref', 'refs/mesh/'])).not.toContain(tip);
    w.write('A', 'after.txt', 'later\n');
    expect(await w.quiesce({ cap: 60 })).not.toBeNull();
    expect(w.read('B', 'after.txt')).toBe('later\n');
    expect(w.files('B').sort()).toEqual(['after.txt', 'plain.txt']);
  });
});
