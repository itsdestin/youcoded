// desktop/src/main/sync-spaces/repo-visibility.ts
// Sync must never push conversations or project files to a PUBLIC GitHub repo: an adopted
// same-named repo may be public, or one may be flipped public later. Cached re-check per cycle.
import { GITHUB_AUTH_ERROR_CODE, repoPublicError } from '../github-client';

/** `https://github.com/owner/name(.git)` -> { owner, name }, else null. */
export function parseGithubRepoUrl(url: string): { owner: string; name: string } | null {
  const m = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url);
  return m ? { owner: m[1], name: m[2] } : null;
}

type Api = (method: string, apiPath: string) => Promise<{ status: number; json: any }>;

/** Plain pause message when GitHub could not confirm the repo is private. No cause is claimed. */
function repoUncheckedError(repoName: string): Error {
  return new Error(`Sync is paused because YouCoded couldn't confirm that the GitHub repository "${repoName}" is private. It will check again shortly. If this keeps happening, make sure you're connected to GitHub in the Sync settings.`);
}

/** How long a "still private" answer is trusted before GitHub is asked again. */
export const VISIBILITY_RECHECK_MS = 30 * 60 * 1000;

/**
 * `await check(remoteUrl)` throws if the repo is public. FAILS CLOSED: a lookup with no clear
 * answer pauses that cycle. Only "private" is cached (VISIBILITY_RECHECK_MS), so fixing a
 * public repo resumes sync next cycle.
 */
export function makeRepoVisibilityChecker(api: Api, now: () => number = Date.now, recheckMs: number = VISIBILITY_RECHECK_MS) {
  const okUntil = new Map<string, number>();
  return async function check(remoteUrl: string): Promise<void> {
    const repo = parseGithubRepoUrl(remoteUrl);
    if (!repo) return; // not a github.com remote (dev/test setups): nothing to ask
    const key = `${repo.owner}/${repo.name}`.toLowerCase();
    if ((okUntil.get(key) ?? 0) > now()) return;
    let res: { status: number; json: any };
    try {
      res = await api('GET', `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`);
    } catch (e: any) {
      if (e?.syncErrorCode === GITHUB_AUTH_ERROR_CODE) throw e; // its own plain "reconnect GitHub" message
      throw repoUncheckedError(repo.name);
    }
    if (res.status !== 200) throw repoUncheckedError(repo.name);
    if (res.json?.private === false) throw repoPublicError(repo.name);
    if (res.json?.private !== true) throw repoUncheckedError(repo.name);
    okUntil.set(key, now() + recheckMs);
  };
}
