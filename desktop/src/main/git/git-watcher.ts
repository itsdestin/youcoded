// The chokidar project watcher ignores dot-directories, so commits, checkouts and staging are
// invisible to it. This watches .git (HEAD, index) and refs/heads. Refcounted like project-watcher.
import fs from 'fs';
import path from 'path';

interface GitWatchEvent {
  repoRoot: string;
}

type Emit = (evt: GitWatchEvent) => void;

const DEBOUNCE_MS = 300;

// Subscribing emits one event: macOS fs.watch() returns before the watch is armed (changes in that
// window are lost, with no "armed" event to wait for). On all platforms, to avoid a forked path.

interface Entry {
  watchers: fs.FSWatcher[];
  refs: Map<number, number>; // subscriberId -> refcount
  timer: ReturnType<typeof setTimeout> | null;
  seen: string | null; // stateOf() at the last emit
}

// Name, size and write time of what git wrote. A watch event is only a hint: Windows also raises one when a file is
// merely READ (its last-access time moves), and the app answers git:changed by reading, so only a real write counts.
async function stateOf(dirs: string[]): Promise<string | null> {
  try {
    const parts: string[] = [];
    for (const dir of dirs) {
      // benign: refs/heads is absent before the first commit
      const names = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const d of names) {
        if (d.name.endsWith('.lock')) continue;
        const file = path.join(dir, d.name);
        if (d.isDirectory()) { parts.push(file); continue; }
        const st = await fs.promises.stat(file);
        parts.push(`${file}:${st.size}:${st.mtimeMs}:${st.ino}`);
      }
    }
    return parts.sort().join('\n');
  } catch {
    return null; // benign: a file vanished mid-read; unknown always emits
  }
}

let emit: Emit | null = null;
const entries = new Map<string, Entry>();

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

export function watchGit(repoRoot: string, subscriberId: number): { ok: boolean } {
  let entry = entries.get(repoRoot);
  if (!entry) {
    const dirs = resolveGitDirs(repoRoot);
    if (!dirs) return { ok: false };
    const { gitDir, refsHeadsDir } = dirs;
    const created: Entry = { watchers: [], refs: new Map(), timer: null, seen: null };
    const fire = () => {
      // Debounce: one commit touches index, HEAD and a ref within milliseconds.
      if (created.timer) clearTimeout(created.timer);
      created.timer = setTimeout(async () => {
        created.timer = null;
        const state = await stateOf([gitDir, refsHeadsDir]);
        if (entries.get(repoRoot) !== created || (state !== null && state === created.seen)) return;
        created.seen = state;
        emit?.({ repoRoot });
      }, DEBOUNCE_MS);
    };
    // FSWatcher emits 'error' when its target vanishes, and unhandled that crashes the main
    // process. Tear the entry down so the next watchGit() re-resolves.
    const onWatcherError = () => {
      // A stale watcher's error must not tear down a replacement entry.
      if (entries.get(repoRoot) === created) closeEntry(repoRoot, created);
    };
    // Watch DIRECTORIES: git replaces HEAD/index by rename, which a file watch loses.
    for (const target of [gitDir, refsHeadsDir]) {
      try {
        const watcher = fs.watch(target, fire);
        watcher.on('error', onWatcherError);
        created.watchers.push(watcher);
      } catch {
        // refs/heads may not exist before the first commit; the HEAD watch covers it.
      }
    }
    if (created.watchers.length === 0) return { ok: false };
    entries.set(repoRoot, created);
    // Covers the macOS arming window (above). After registering, so an unwatch can cancel it.
    fire();
    entry = created;
  }
  entry.refs.set(subscriberId, (entry.refs.get(subscriberId) ?? 0) + 1);
  return { ok: true };
}

function closeEntry(repoRoot: string, entry: Entry): void {
  if (entry.timer) clearTimeout(entry.timer);
  for (const w of entry.watchers) w.close();
  entries.delete(repoRoot);
}

export function unwatchGit(repoRoot: string, subscriberId: number): void {
  const entry = entries.get(repoRoot);
  if (!entry) return;
  const n = (entry.refs.get(subscriberId) ?? 0) - 1;
  if (n > 0) entry.refs.set(subscriberId, n);
  else entry.refs.delete(subscriberId);
  if (entry.refs.size === 0) closeEntry(repoRoot, entry);
}

export function dropGitSubscriber(subscriberId: number): void {
  for (const [root, entry] of entries) {
    if (entry.refs.delete(subscriberId) && entry.refs.size === 0) closeEntry(root, entry);
  }
}

export function closeAllGitWatchers(): void {
  for (const [root, entry] of entries) closeEntry(root, entry);
}
