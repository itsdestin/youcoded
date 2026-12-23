// claude-install-watcher.ts — turns "a file is growing in ~/.claude/downloads" into install progress.
//
// WHY (Install on Start redesign, 2026-12-09): Anthropic's installer (https://claude.ai/install.sh and install.ps1) is run as one
// buffered command, so the app hears nothing until it ends. What it does do, on every platform, is download ONE file into
// ~/.claude/downloads named claude-<version>-<platform> (".exe" on Windows, ".zst" when macOS/Linux has zstd and fetches the
// compressed copy first). The size that file will reach is published in <base>/<version>/manifest.json (platforms[<platform>].size),
// or manifest.zst.json for the .zst. So watching the folder, and reading that one number once, gives a real "84 of 212 MB".
//
// RULES this file keeps (owner-approved):
//  - NEVER invent a number. No file seen -> received null. Manifest unreadable -> total null (the screen shows MB received with a
//    sweeping bar). The size is never estimated from anything else.
//  - The watcher can NEVER fail the install: every read is wrapped, a thrown error is swallowed, and it only ever reports.
//  - Claude-Code-coupled: the file name and manifest layout are the installer's. See docs/cc-dependencies.md ("Install progress").
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClaudeInstallProgress } from '../shared/claude-install-types';

const DOWNLOAD_BASE_URL = 'https://downloads.claude.ai/claude-code-releases';
/** claude-<version>-<platform>, optionally .exe or .zst. Platform keys look like linux-x64, darwin-arm64, win32-x64, linux-arm64-musl. */
const DOWNLOAD_NAME = /^claude-(\d+\.\d+\.\d+[^\s]*?)-((?:linux|darwin|win32)-[a-z0-9]+(?:-musl)?)(\.exe|\.zst)?$/i;

interface InstallFile { version: string; platform: string; compressed: boolean; size: number; }

/** The newest-looking download in `dir`, or null. Pure reading; a missing folder or a vanished file is just "nothing". */
// WHY async fs (performance rule 1): this runs on a timer in the main process, which must never block on a *Sync call.
// WHY `notBefore` (review fix): a file left in the folder by an earlier attempt must not be shown as this attempt's progress. The
// watcher passes the moment it began (minus a small allowance for file-clock rounding); a file last written before that is a leftover and
// is skipped, while a re-download of the same name rewrites the file and so counts again. (Judged by time, not by a list of what was
// there, because a list would need a second folder read that could race with the installer's first bytes.)
export async function findInstallDownload(dir: string, notBefore?: number): Promise<InstallFile | null> {
  let names: string[];
  try { names = await fs.promises.readdir(dir); } catch { return null; /* benign: no folder yet just means no download seen yet */ }
  let best: (InstallFile & { mtime: number }) | null = null;
  for (const name of names) {
    const m = DOWNLOAD_NAME.exec(name);
    if (!m) continue;
    try {
      const st = await fs.promises.stat(path.join(dir, name));
      if (!st.isFile()) continue;
      if (notBefore != null && st.mtimeMs < notBefore) continue; // not written since the watcher began: a leftover, not this install
      // A leftover from an older attempt must not win over the one growing now: take the most recently written.
      if (!best || st.mtimeMs >= best.mtime) best = { version: m[1], platform: m[2], compressed: (m[3] ?? '').toLowerCase() === '.zst', size: st.size, mtime: st.mtimeMs };
    } catch { /* benign: gone between listing and reading, so skip it */ }
  }
  return best ? { version: best.version, platform: best.platform, compressed: best.compressed, size: best.size } : null;
}

/** The size the file will reach, from the release manifest. Null on ANY problem (offline, a changed layout, a missing platform). */
async function fetchExpectedSize(
  version: string, platform: string, compressed: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<number | null> {
  try {
    const url = `${DOWNLOAD_BASE_URL}/${version}/${compressed ? 'manifest.zst.json' : 'manifest.json'}`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const json: any = await res.json();
    const size = json?.platforms?.[platform]?.size;
    return typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : null;
  } catch { return null; /* benign: an unreadable manifest only means no total is shown (the bar sweeps) */ }
}

interface InstallWatcherOptions {
  emit: (p: ClaudeInstallProgress) => void;
  dir?: string;
  intervalMs?: number;
  /** Test seams. */
  fetchSize?: (version: string, platform: string, compressed: boolean) => Promise<number | null>;
  /** How long to wait before asking the manifest again after a failed read (default 10 s). */
  retryMs?: number;
}
const MAX_MANIFEST_TRIES = 4;

/**
 * Starts watching. Emits a running frame at once (an unmoving bar, no numbers), then a frame whenever what is visible changes.
 * Returns stop(): it emits the final running:false frame. Safe to call stop() twice.
 */
export function watchClaudeInstall(opts: InstallWatcherOptions): () => void {
  const dir = opts.dir ?? path.join(os.homedir(), '.claude', 'downloads');
  const fetchSize = opts.fetchSize ?? ((v, p, c) => fetchExpectedSize(v, p, c));
  let stopped = false;
  let last: ClaudeInstallProgress = { running: true, receivedBytes: null, totalBytes: null };
  // Which file the total belongs to. WHY (review fix): only a SUCCESSFUL read is kept for good; one network hiccup used to hide the
  // total (a sweeping bar instead of "84 of 212 MB") for the rest of the install. A failure is retried, but no more than every
  // retryMs and only a few times, so an offline machine is not hammered.
  const retryMs = opts.retryMs ?? 10_000;
  const totals = new Map<string, { value: Promise<number | null>; ok: boolean; settled: boolean; at: number; tries: number }>();
  const totalFor = (f: InstallFile): Promise<number | null> => {
    const key = `${f.version}|${f.platform}|${f.compressed}`;
    const cur = totals.get(key);
    if (cur && (cur.ok || !cur.settled || cur.tries >= MAX_MANIFEST_TRIES || Date.now() - cur.at < retryMs)) return cur.value;
    const entry = { value: null as unknown as Promise<number | null>, ok: false, settled: false, at: Date.now(), tries: (cur?.tries ?? 0) + 1 };
    entry.value = fetchSize(f.version, f.platform, f.compressed).catch(() => null /* benign: no total just makes the bar sweep */)
      .then((v) => { entry.ok = v != null; entry.settled = true; entry.at = Date.now(); return v; });
    totals.set(key, entry);
    return entry.value;
  };
  // WHY: macOS/Linux download the small .zst, then unpack it into the big plain file. Counting the unpacked file would make the bar
  // jump backwards (to ~40%) just before finishing. Once the .zst has fully arrived, hold at its full size and ignore the unpack.
  let zstComplete: { received: number; total: number } | null = null;
  const push = (next: ClaudeInstallProgress) => {
    if (stopped) return;
    if (next.running === last.running && next.receivedBytes === last.receivedBytes && next.totalBytes === last.totalBytes) return;
    last = next;
    try { opts.emit(next); } catch { /* benign: a listener's problem is never the install's */ }
  };
  // Direct, not push(): push() skips a frame equal to the last one, and this opening frame must reach the screens.
  try { opts.emit({ ...last }); } catch { /* benign: a listener's problem is never the install's */ }
  const notBefore = Date.now() - 2000;
  let ticking = false;
  const tick = async () => {
    if (stopped || ticking) return;
    ticking = true;
    try {
      if (zstComplete) { push({ running: true, receivedBytes: zstComplete.received, totalBytes: zstComplete.total }); return; }
      const file = await findInstallDownload(dir, notBefore);
      if (!file) return;
      const total = await totalFor(file);
      if (stopped) return;
      // Never report more than the total: a size that disagrees with the manifest is a sign something else is being read.
      const received = total != null ? Math.min(file.size, total) : file.size;
      if (file.compressed && total != null && file.size >= total) zstComplete = { received: total, total };
      push({ running: true, receivedBytes: received, totalBytes: total });
    } catch { /* benign: the watcher only reports and must never fail the install */ } finally { ticking = false; }
  };
  const timer = setInterval(() => { void tick(); }, opts.intervalMs ?? 500);
  // The timer must not keep the app alive on its own.
  (timer as any).unref?.();
  void tick();
  return () => {
    if (stopped) return;
    clearInterval(timer);
    stopped = true;
    try { opts.emit({ running: false, receivedBytes: null, totalBytes: null }); } catch { /* benign: the closing frame is best effort */ }
  };
}

/**
 * WHY (review fix): the welcome screen, the "New session" tab, the Settings card and a paired phone can all press install. Each used to
 * start its own installer and its own watcher, so two installers wrote the same file and each caller's closing frame wiped the other's
 * numbers. Callers now share ONE in-flight run: a second caller gets the same answer when it ends. Once it ends, the next call starts fresh.
 */
export function createSharedInstall<A, T>(run: (arg: A) => Promise<T>): (arg: A) => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return (arg) => {
    // The first caller's argument runs the install; later callers just join it.
    if (!inFlight) inFlight = run(arg).finally(() => { inFlight = null; });
    return inFlight;
  };
}
