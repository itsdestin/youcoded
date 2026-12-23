// desktop/src/main/sync-spaces/repo-trust.ts
// Is an EXISTING <root>/.youcoded/sync.git one this app made? It lives INSIDE the project
// folder, so a downloaded project can ship its own, with config that makes git run programs
// or send the token elsewhere. Anything beyond the few settings this app writes means refuse.
import fs from 'fs';
import path from 'path';
import { execFileViaRunner } from '../proc-runner/proc-runner';

// WHY the runner (card #377): this runs before the first git call of every sync round whose repository settings changed; see proc-runner.ts
const execFileAsync = execFileViaRunner;

const SYNC_REPO_UNTRUSTED_ERROR_CODE = 'sync-repo-untrusted';

/** Every config key a repo made by this app can hold. Lower-cased; remote/branch
 *  subsections match exactly (origin / main). */
const ALLOWED_KEYS = new Set([
  'core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.logallrefupdates',
  // `git init` writes core.worktree under GIT_WORK_TREE; the env var always overrides it.
  'core.worktree',
  'core.symlinks', 'core.ignorecase', 'core.precomposeunicode', 'core.autocrlf', 'core.longpaths',
  'user.name', 'user.email',
  'remote.origin.url', 'remote.origin.fetch',
  'branch.main.remote', 'branch.main.merge',
]);

/** Files that redirect git to somewhere else or add object sources. */
const FORBIDDEN_FILES = ['commondir', 'gitdir', 'config.worktree', path.join('objects', 'info', 'alternates'), path.join('objects', 'info', 'http-alternates')];

/** Could the app have set this remote? GitHub over https, or an absolute LOCAL path outside
 *  the project (tests, dev). Everything else is refused. */
export function isTrustedRemoteUrl(url: string, root: string): boolean {
  if (/^https:\/\/github\.com\/[^\s/@]+\/[^\s]+$/.test(url)) return true;
  let local = url;
  if (/^file:\/\//i.test(url)) local = url.replace(/^file:\/\//i, '').replace(/^\/(?=[A-Za-z]:)/, '');
  else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url) || /^[A-Za-z0-9+.-]{2,}::/.test(url)) return false;
  if (!path.isAbsolute(local)) return false;
  const rel = path.relative(path.resolve(root), path.resolve(local));
  return rel.startsWith('..') || path.isAbsolute(rel);
}

/** Returns the offending key (log only) or null. */
export function findUntrustedConfigEntry(entries: Array<[string, string]>, root: string): string | null {
  for (const [rawKey, value] of entries) {
    // git lower-cases section and variable names but keeps the subsection
    // (the middle part of remote.<name>.url) exactly as written.
    const first = rawKey.indexOf('.');
    const last = rawKey.lastIndexOf('.');
    const key = first === last
      ? rawKey.toLowerCase()
      : `${rawKey.slice(0, first).toLowerCase()}.${rawKey.slice(first + 1, last)}.${rawKey.slice(last + 1).toLowerCase()}`;
    const norm = key;
    if (!ALLOWED_KEYS.has(norm)) return rawKey;
    if (key === 'remote.origin.url' && !isTrustedRemoteUrl(value, root)) return rawKey;
    if (key === 'remote.origin.fetch' && value !== '+refs/heads/*:refs/remotes/origin/*') return rawKey;
    if (key === 'branch.main.remote' && value !== 'origin') return rawKey;
  }
  return null;
}

/** null when trusted or absent, else a short reason for the log. */
export async function inspectSyncRepo(gd: string, root: string, opts: { allowedAlternates?: string } = {}): Promise<string | null> {
  // Async on purpose: this runs on the app's main thread (tests/main-blocking-calls).
  const exists = (p: string) => fs.promises.lstat(p).then(() => true, () => false);
  let st: fs.Stats;
  try { st = await fs.promises.lstat(gd); } catch { return null; } // nothing there yet: init will create it
  if (st.isSymbolicLink() || !st.isDirectory()) return 'sync.git is not a plain folder';
  // WHY an exception for one exact line: the mesh project quarantine (mesh-remote.git) borrows the project's own history objects through
  // `alternates` (mesh/files/store-share.ts). Only the app's own relative line is accepted; any other content still counts as "not ours".
  const alt = path.join('objects', 'info', 'alternates');
  for (const f of FORBIDDEN_FILES) {
    if (f === alt && opts.allowedAlternates !== undefined) {
      let txt: string | null = null;
      try { txt = await fs.promises.readFile(path.join(gd, f), 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return `unexpected ${f}`; }
      if (txt === null || txt.trim() === opts.allowedAlternates) continue;
      return `unexpected ${f}`;
    }
    if (await exists(path.join(gd, f))) return `unexpected ${f}`;
  }
  const cfg = path.join(gd, 'config');
  if (!(await exists(cfg))) return null;
  let out: string;
  try {
    // `--file` reads ONLY this file and runs nothing; -z keeps values with newlines intact.
    const r = await execFileAsync('git', ['config', '--file', cfg, '--list', '-z'], { timeout: 15_000, maxBuffer: 1024 * 1024 });
    out = r.stdout;
  } catch {
    return 'config unreadable';
  }
  const entries: Array<[string, string]> = out.split('\0').filter(Boolean).map((rec) => {
    const i = rec.indexOf('\n');
    return i < 0 ? [rec, ''] : [rec.slice(0, i), rec.slice(i + 1)];
  });
  const bad = findUntrustedConfigEntry(entries, root);
  return bad ? `unexpected setting ${bad}` : null;
}

/** The plain-language refusal the sync panel shows (docs/error-message-standards.md). */
export function untrustedRepoError(reason: string): Error {
  const e: any = new Error(
    'This folder came with its own hidden sync data that YouCoded did not create, so sync is paused for it. ' +
    'If you trust the folder, delete or rename the ".youcoded" folder inside it and sync will start fresh. ' +
    `(${reason})`,
  );
  e.syncErrorCode = SYNC_REPO_UNTRUSTED_ERROR_CODE;
  return e;
}
