// Shared rig for the sync tests that drive REAL git: a bare repo standing in for GitHub, any number of device folders
// attached to it, and the small git probes the scenarios use to look at what the remote actually holds.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { GitTransport } from '../../src/main/sync-spaces/git-transport';
import type { SyncSpace } from '../../src/main/sync-spaces/types';

export interface GitRemote {
  transport: GitTransport;
  bare: string;
  /** A fresh device folder attached to the SAME remote (init + setRemote already done). */
  makeDeviceSpace(): Promise<SyncSpace>;
  cleanup(): Promise<void>;
}

export function initBare(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '--bare', '--initial-branch=main', dir]);
}

export function makeGitRemote(): GitRemote {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gt-'));
  const bare = path.join(tmp, 'remote.git');
  initBare(bare);
  let n = 0;
  const transport = new GitTransport({ deviceName: 'TestDevice' });
  return {
    transport, bare,
    async makeDeviceSpace() {
      const root = path.join(tmp, `device-${n++}`);
      fs.mkdirSync(root, { recursive: true });
      const space: SyncSpace = { id: 'project:contract', kind: 'project', root };
      await transport.init(space);
      await transport.setRemote(space, bare);
      return space;
    },
    // WHY retries: Windows holds handles briefly after git exits, so a bare rmSync threw EPERM under load.
    async cleanup() { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); },
  };
}

/** Run git against a device's hidden repo. */
export const gitIn = (space: SyncSpace, args: string[]) => execFileSync('git', args, {
  cwd: space.root, encoding: 'utf8',
  env: { ...process.env, GIT_DIR: path.join(space.root, '.youcoded', 'sync.git'), GIT_WORK_TREE: space.root },
});

/** Commit behind the transport's back, the shape a lost race with a second app copy leaves. */
export const commitRaw = (space: SyncSpace, msg: string) => { gitIn(space, ['add', '-A']); gitIn(space, ['commit', '-qm', msg]); };

export const bareOf = (space: SyncSpace) => gitIn(space, ['remote', 'get-url', 'origin']).trim();

/** Largest blob GitHub holds. Throws on an empty remote so a broken probe can never pass as "nothing too big". */
export function largestRemoteBlob(bare: string): number {
  const sizes = execFileSync('sh', ['-c',
    `git --git-dir="${bare}" rev-list --objects --no-object-names --all | git --git-dir="${bare}" cat-file --batch-check='%(objecttype) %(objectsize)' | awk '$1=="blob"{print $2}'`,
  ], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
  if (!sizes.length) throw new Error('remote has no blobs — probe is broken');
  return Math.max(...sizes);
}
