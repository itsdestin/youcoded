import fs from 'fs';
import path from 'path';
import os from 'os';
import chokidar, { type FSWatcher } from 'chokidar';
import { BrowserWindow } from 'electron';

const THEMES_DIR = path.join(os.homedir(), '.claude', 'wecoded-themes');
const WATCHED_EXTS = new Set(['.json', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.css']);

/** Watches ~/.claude/wecoded-themes/ for changes.
 *  Sends theme:reload to the renderer when a manifest.json or asset changes. */
export function startThemeWatcher(alsoTell?: (slug: string) => void): () => void {
  // Runs before the app's channels register: a full disk must not leave a window with nothing behind it.
  try { fs.mkdirSync(THEMES_DIR, { recursive: true }); }
  catch (err) { console.warn('[theme-watcher] could not create the themes folder:', err); }

  // Every window, buddy and tear-offs included, caches themes.
  const notify = (slug: string) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('theme:reload', slug);
    }
    // Phones and remote browsers have no window here; without this a removed theme stays in their list.
    alsoTell?.(slug);
  };

  // chokidar, not fs.watch: subfolders created at runtime (theme-builder's _preview/) are missed.
  let watcher: FSWatcher | null = null;
  const debounceMap = new Map<string, ReturnType<typeof setTimeout>>();

  const fire = (absPath: string) => {
    const rel = path.relative(THEMES_DIR, absPath).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..')) return;
    const slug = rel.split('/')[0];
    if (!slug) return;

    const ext = path.extname(rel).toLowerCase();
    if (!WATCHED_EXTS.has(ext)) return;

    const existing = debounceMap.get(slug);
    if (existing) clearTimeout(existing);
    debounceMap.set(slug, setTimeout(() => {
      debounceMap.delete(slug);
      notify(slug);
    }, 100));
  };

  try {
    watcher = chokidar.watch(THEMES_DIR, {
      ignoreInitial: true,
      // awaitWriteFinish coalesces rapid writes (including atomic rename-over) into a single event.
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 25 },
    });
    watcher.on('add', fire);
    watcher.on('change', fire);
    watcher.on('unlink', fire);
    watcher.on('unlinkDir', (absPath) => {
      // Emit a reload keyed on the removed slug so the renderer can revert active-theme state.
      const rel = path.relative(THEMES_DIR, absPath).replace(/\\/g, '/');
      if (!rel || rel.includes('/') || rel.startsWith('..')) return;
      notify(rel);
    });
    watcher.on('error', (err) => {
      console.warn('[theme-watcher] chokidar error:', err);
    });
  } catch (err) {
    console.warn('[theme-watcher] chokidar failed, themes will not hot-reload:', err);
  }

  return () => {
    void watcher?.close();
    for (const t of debounceMap.values()) clearTimeout(t);
    debounceMap.clear();
  };
}

/** Returns list of user theme slugs (directories with manifest.json). */
export function listUserThemes(): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(THEMES_DIR);
  } catch {
    return [];
  }
  // Per entry, so one bad entry hides only itself.
  return entries.filter(entry => {
    try {
      const entryPath = path.join(THEMES_DIR, entry);
      return fs.statSync(entryPath).isDirectory()
        && fs.existsSync(path.join(entryPath, 'manifest.json'));
    } catch { // benign: unreadable/vanished entry is skipped, others still listed
      return false;
    }
  });
}

/** Returns absolute path to a theme's directory. */
export function userThemeDir(slug: string): string {
  return path.join(THEMES_DIR, slug);
}

/** Returns absolute path to a theme's manifest.json. */
export function userThemeManifest(slug: string): string {
  return path.join(THEMES_DIR, slug, 'manifest.json');
}

export { THEMES_DIR };
