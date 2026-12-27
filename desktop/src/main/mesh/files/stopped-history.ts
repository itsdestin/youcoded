// What a folder held when sync was stopped, read from the history set aside then (service.ts `setHistoryAside`).
import fs from 'fs';
import path from 'path';
import { inspectSyncRepo } from '../../sync-spaces/repo-trust';
import { CarrierGit } from './git-run';

/** The tree of the newest set-aside history's last version, or null: never stopped here, or a history that may not be run against. */
export async function treeWhenStopped(root: string): Promise<string | null> {
  const dir = path.join(root, '.youcoded');
  const names = await fs.promises.readdir(dir).catch(() => [] as string[] /* benign: no hidden folder */);
  const newest = names.filter((n) => /^sync-stopped-\d+$/.test(n)).sort((a, b) => Number(b.slice(13)) - Number(a.slice(13)))[0];
  if (!newest) return null;
  const gitDir = path.join(dir, newest, 'sync.git');
  if (!(await fs.promises.stat(gitDir).then(() => true, () => false /* benign: no history there */)) || (await inspectSyncRepo(gitDir, root))) return null;
  const tree = (await new CarrierGit({ gitDir, cwd: root }).run(['rev-parse', '-q', '--verify', 'refs/heads/main^{tree}'], { ok: true })).out.trim();
  return /^[0-9a-f]{40}$/.test(tree) ? tree : null;
}
