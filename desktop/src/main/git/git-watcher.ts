// Reports what changes git's own answer about a repo: a commit, checkout or staging (HEAD, index and branches under .git)
// and the repo's own ignore rules. Counted per window or phone.
import fs from 'fs';
import path from 'path';
import { watchPath, WatchCounts } from '../watch-hub';

type Emit = (evt: { repoRoot: string }) => void;

// One commit touches .git and refs/heads together.
const MERGE_MS = 100;
// Late enough that a change made while the watch was starting is told in the same event.
const FIRST_MS = 500;

let emit: Emit | null = null;
const watches = new WatchCounts();

export function initGitWatchers(cb: Emit): void {
  emit = cb;
}

// In a LINKED worktree .git is a file (`gitdir: <path>`): HEAD and index live there, while
// refs/heads lives under the main repo (via `commondir`). Watching .git itself never fires.
function resolveGitDirs(repoRoot: string): { gitDir: string; refsHeadsDir: string } | null {
  const dotGit = path.join(repoRoot, '.git');
  let stat: fs.Stats;
  try { stat = fs.statSync(dotGit); } catch { return null; }
  if (stat.isDirectory()) {
    return { gitDir: dotGit, refsHeadsDir: path.join(dotGit, 'refs', 'heads') };
  }
  if (!stat.isFile()) return null;
  let contents: string;
  try { contents = fs.readFileSync(dotGit, 'utf8'); } catch { return null; }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(contents);
  if (!m) return null;
  const gitDir = path.isAbsolute(m[1]) ? m[1] : path.resolve(repoRoot, m[1]);
  if (!fs.existsSync(gitDir)) return null;
  // commondir is often relative to gitDir.
  const commondirFile = path.join(gitDir, 'commondir');
  let commonDir = gitDir;
  try {
    const raw = fs.readFileSync(commondirFile, 'utf8').trim();
    commonDir = path.isAbsolute(raw) ? raw : path.resolve(gitDir, raw);
  } catch { /* no commondir: treat gitDir as the main one */ }
  return { gitDir, refsHeadsDir: path.join(commonDir, 'refs', 'heads') };
}

// One event per repo, however many files in it are open.
const due = new Map<string, ReturnType<typeof setTimeout>>();
const openIn = new Map<string, number>();
function announce(repoRoot: string, ms: number): void {
  if (!due.has(repoRoot)) due.set(repoRoot, setTimeout(() => { due.delete(repoRoot); if (openIn.get(repoRoot)) emit?.({ repoRoot }); }, ms));
}

/** `askedAs` is what the screen named, and what it lets go of: the repo behind it can be gone by then. */
export function watchGit(repoRoot: string, subscriberId: number, askedAs = repoRoot): { ok: boolean } {
  const dirs = resolveGitDirs(repoRoot);
  if (!dirs) return { ok: false };
  watches.add(askedAs, subscriberId, () => {
    const fire = () => announce(repoRoot, MERGE_MS);
    const stops = [
      watchPath(dirs.gitDir, 'contents', fire),
      watchPath(dirs.refsHeadsDir, 'contents', fire),
      watchPath(path.join(repoRoot, '.gitignore'), 'file', fire),
      watchPath(path.join(repoRoot, '.gitattributes'), 'file', fire),
    ];
    openIn.set(repoRoot, (openIn.get(repoRoot) ?? 0) + 1);
    // The screen read its status before this watch began.
    announce(repoRoot, FIRST_MS);
    return () => { openIn.set(repoRoot, openIn.get(repoRoot)! - 1); for (const stop of stops) stop(); };
  });
  return { ok: true };
}

export const unwatchGit = (askedAs: string, subscriberId: number): void => watches.remove(askedAs, subscriberId);
export const dropGitSubscriber = (subscriberId: number): void => watches.drop(subscriberId);
/** Test only. */
export const closeAllGitWatchers = (): void => { watches.clear(); for (const t of due.values()) clearTimeout(t); due.clear(); };
