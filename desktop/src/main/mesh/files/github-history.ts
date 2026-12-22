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

/**
 * Remove a set-aside older history ONLY when every commit it can still reach (all refs and reflogs) is in the current history, and the current history
 * is complete. Then it holds nothing the project does not; any doubt (unreadable, untrusted, one commit missing) keeps it.
 * `justSetAside` is the one set aside by this very start: it stays until a later start has found the new history sound.
 */
export async function removeCoveredOldHistories(root: string, histDir: string, justSetAside?: string): Promise<number> {
  const dir = path.join(root, '.youcoded');
  const olds = (await fs.promises.readdir(dir).catch(() => [] as string[] /* benign: no hidden folder */)).filter((n) => /^sync\.old-\d+\.git$/.test(n) && n !== justSetAside);
  if (olds.length === 0) return 0;
  const current = new CarrierGit({ gitDir: histDir, cwd: root });
  const complete = await current.run(['rev-list', '--objects', '--quiet', 'refs/heads/main'], { ok: true });
  if (complete.code !== 0) return 0;
  const held = new Set((await current.run(['rev-list', 'refs/heads/main'])).out.split('\n').filter(Boolean));
  let removed = 0;
  for (const name of olds) {
    const gitDir = path.join(dir, name);
    if (await inspectSyncRepo(gitDir, root)) continue;
    const listed = await new CarrierGit({ gitDir, cwd: root }).run(['rev-list', '--all', '--reflog'], { ok: true });
    const commits = listed.out.split('\n').filter(Boolean);
    if (listed.code !== 0 || commits.length === 0 || commits.some((c) => !held.has(c))) continue;
    await fs.promises.rm(gitDir, { recursive: true, force: true }); removed++;
  }
  return removed;
}
