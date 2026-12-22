// A project two devices already synced through GitHub is recognised as the SAME project by the Mesh without asking (design 2.9).
//
// WHY the evidence is the old sync's own history and never the name alone: the history holds the GitHub repository it synced with and the
// commits it got from there. Two devices that synced one project name the same repository, so they arrive at the same project id by
// themselves; and because each starts its new history from the old one (below), the two combine against the last version they shared.
// Two folders whose histories share nothing are never combined: the carrier calls that "diverged" and leaves both as they are.
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { inspectSyncRepo } from '../../sync-spaces/repo-trust';
import { CarrierGit } from './git-run';

/** A project id that says "this came from a GitHub-synced folder": only such a project starts from an older history. */
export const GITHUB_PROJECT_PREFIX = 'github-';

export interface OlderHistory { gitDir: string; head: string; /** the last version this device got from GitHub */ fromGitHub: string; url: string }

/** The older sync's history in this folder, if it really synced with GitHub: still in place, or set aside by the Mesh. Null otherwise. */
export async function olderGitHubHistory(root: string): Promise<OlderHistory | null> {
  const dir = path.join(root, '.youcoded');
  const names = await fs.promises.readdir(dir).catch(() => [] as string[] /* benign: no hidden folder, so no older history */);
  // newest set-aside first; `sync.git` itself counts only while the Mesh has not made it its own (it has no `origin` then)
  const candidates = ['sync.git', ...names.filter((n) => /^sync\.old-\d+\.git$/.test(n)).sort().reverse()];
  for (const name of candidates) {
    const gitDir = path.join(dir, name);
    if (!names.includes(name) || (await inspectSyncRepo(gitDir, root))) continue;
    const git = new CarrierGit({ gitDir, cwd: root });
    const url = (await git.run(['config', '--get', 'remote.origin.url'], { ok: true })).out.trim();
    const rev = async (ref: string): Promise<string> => (await git.run(['rev-parse', '-q', '--verify', `${ref}^{commit}`], { ok: true })).out.trim();
    const head = await rev('refs/heads/main'); const fromGitHub = await rev('refs/remotes/origin/main');
    if (url && head && fromGitHub) return { gitDir, head, fromGitHub, url };
  }
  return null;
}

/** The id every device gives a project synced with this GitHub repository. Hashed: the address names the person's account. */
export function githubProjectId(url: string): string {
  const same = url.trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');
  return `${GITHUB_PROJECT_PREFIX}${createHash('sha256').update(same).digest('hex').slice(0, 32)}`;
}
