// Themes and appearance: theme files, the appearance file, favourite themes and the live theme relay, one body for
// both doors.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readStoreFileAsync } from '../store-file';
import { BrowserWindow } from 'electron';
import { IPC } from '../../shared/backend-contract';
import { listUserThemes, startThemeWatcher, userThemeDir, userThemeManifest, THEMES_DIR } from '../theme-watcher';
import { notePrefsChanged, registerPrefRows, keptIn } from '../synced-prefs/bus';
import { appearanceRows, type AppearanceFile } from '../synced-prefs/rows';
import { DEFAULT_THEME_FAVORITES } from '../skill-config-store';
import { atomicWrite } from '../atomic-write';
import { log } from '../logger';
import { defineChannel, type MainChannelDef } from './channel-def';
import { THEME_DEFAULT_FIELD, decideThemeDefault, parseThemeDefault } from '../../shared/theme-default';

// Security: strict slug format to prevent path traversal before path.resolve. A leading underscore is allowed for
// reserved internal slugs (e.g. _preview, used by the theme builder).
export const SAFE_SLUG_RE = /^[a-z0-9_]+(?:-[a-z0-9_]+)*$/;
const INVALID_SLUG = 'Invalid theme slug';

// Tell the windows so their theme lists re-read the stars without a polled fetch (the appearance pipe).
function announceFavorites(): void {
  try {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.APPEARANCE_SYNC, { themeFavoritesChanged: Date.now() });
  } catch { /* benign: a window closing mid-send; it reads the stars again when next opened */ }
}

// A theme built here has no other way into Appearance, which lists starred themes: a download is starred by
// the install, a build by nothing. So each local one is starred the first time it is listed or written. Downloads carry
// source "community"; `_preview` is the builder's scratch copy.
async function starNewLocalThemes(slugs: string[]): Promise<void> {
  if (!favorites) return;
  const offered = favorites.offeredThemes();
  const seen: string[] = [];
  const local: string[] = [];
  for (const slug of slugs) {
    if (slug.startsWith('_') || offered.has(slug)) continue;
    try {
      const manifest = JSON.parse(await fs.promises.readFile(userThemeManifest(slug), 'utf8'));
      seen.push(slug);
      if (manifest?.source !== 'community') local.push(slug);
    } catch { /* benign: unreadable or half-written; looked at again on the next listing */ }
  }
  if (seen.length && favorites.starThemesOnce(seen, local)) announceFavorites();
}

// The star is an extra: failing to save it must not take the theme list or the reload down with it.
function offerStars(slugs: string[]): Promise<void> {
  return starNewLocalThemes(slugs).catch((e) => log('WARN', 'Themes', 'could not star a new theme', { error: String(e) }));
}

/** The theme folder watcher. A theme built while the app runs arrives here, not through theme:list. */
export function watchThemes(tellRemote?: (slug: string) => void): () => void {
  return startThemeWatcher((slug) => { void offerStars([slug]); notePrefsChanged(); tellRemote?.(slug); });
}

const appearancePrefPath = () => path.join(os.homedir(), '.claude', 'youcoded-appearance.json');

/** The theme favourites live in the skill config store, which main builds; handed over by ipc-handlers.ts. */
interface ThemeFavorites {
  getThemeFavorites(): string[]; setThemeFavorite(slug: string, favorited: boolean): void;
  offeredThemes(): Set<string>; starThemesOnce(seen: string[], star: string[]): boolean;
}
let favorites: ThemeFavorites | null = null;
export function bindAppearance(store: ThemeFavorites): void {
  favorites = store;
  registerPrefRows(...keptIn(appearancePrefPath, ...appearanceRows(syncedAppearance, themeIsHere)));
}

/** The appearance file as sync reads and writes it; every open window hears what arrived. */
const syncedAppearance: AppearanceFile = {
  read: async () => { try { return await readStoreFileAsync(appearancePrefPath()) ?? {}; } catch { return null; /* benign: left alone until it reads again */ } },
  write: (patch) => updateAppearanceFile(async () => {
    const existing = await readStoreFileAsync(appearancePrefPath()) ?? {};
    if (Object.entries(patch).every(([k, v]) => JSON.stringify(existing[k]) === JSON.stringify(v))) return;
    await atomicWrite(appearancePrefPath(), JSON.stringify({ ...existing, ...patch }));
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.APPEARANCE_SYNC, patch);
  }),
};

/** A built-in, or an installed theme with every file its manifest names. */
async function themeIsHere(slug: string): Promise<boolean> {
  if (DEFAULT_THEME_FAVORITES.includes(slug)) return true;
  if (!SAFE_SLUG_RE.test(slug)) return false;
  try {
    const dir = userThemeDir(slug);
    const named: string[] = [];
    JSON.parse(await fs.promises.readFile(userThemeManifest(slug), 'utf8'), (_k, v) => { if (typeof v === 'string' && /^[\w./ -]+\.(png|jpe?g|webp|svg|gif|avif|css|woff2?|[ot]tf|mp4|webm|mp3|ogg|wav|m4a)$/i.test(v)) named.push(v); return v; });
    await Promise.all(named.map((f) => fs.promises.access(path.join(dir, f))));
    return true;
  } catch { return false; /* benign: not installed, or not all of it yet */ }
}

// Saves overlap (callers do not wait), so every read-merge-write of the appearance file goes through this
// queue and writes atomically; a half-written file reads as "no settings" and gets wiped.
let appearanceQueue: Promise<unknown> = Promise.resolve();
function updateAppearanceFile<T>(job: () => Promise<T>): Promise<T> {
  const next = appearanceQueue.then(job, job);
  // The caller still receives this job's own failure through `next`.
  appearanceQueue = next.catch(() => {}); // benign: only the queue's copy is swallowed, so one failed save cannot block later saves
  return next;
}

let themeDefaultSettled: Promise<void> = Promise.resolve();
// The default theme is for NEW installs only: decided from what existed BEFORE this run (main.ts calls this
// before the first window) and written once. appearance:get/set wait for it.
export function settleThemeDefault(isNewInstall: boolean, file = appearancePrefPath()): Promise<void> {
  themeDefaultSettled = updateAppearanceFile(async () => {
    let existing: Record<string, unknown>;
    try { existing = await readStoreFileAsync(file) ?? {}; }
    catch { return; } // unreadable right now: decided on a later launch
    if (parseThemeDefault(existing[THEME_DEFAULT_FIELD])) return; // already decided on an earlier launch
    try {
      await atomicWrite(file, JSON.stringify({ ...existing, [THEME_DEFAULT_FIELD]: decideThemeDefault(isNewInstall) }));
    } catch { /* a failed write is decided again next launch; the renderer keeps its own guess meanwhile */ }
  });
  return themeDefaultSettled;
}

export const appearanceChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.THEME_LIST, kind: 'handle',
    handler: async () => {
      const slugs = listUserThemes();
      await offerStars(slugs);
      return slugs;
    },
  }),

  // Open to phones (they learn the slug from appearance:get). Read-only; guards: plain slug, path inside the themes folder.
  defineChannel({
    name: IPC.THEME_READ_FILE, kind: 'handle',
    // Not installed on this computer: the phone keeps the theme it has rather than being handed a fallback it did not choose.
    remoteOnError: (error) => ({ ok: false as const, error: (error as Error)?.message === INVALID_SLUG ? INVALID_SLUG : 'Theme not found' }),
    handler: async ({ slug }) => {
      if (!SAFE_SLUG_RE.test(String(slug ?? ''))) throw new Error(INVALID_SLUG);
      const manifestPath = path.resolve(userThemeManifest(slug));
      if (!manifestPath.startsWith(THEMES_DIR + path.sep)) throw new Error(INVALID_SLUG);
      return fs.promises.readFile(manifestPath, 'utf-8');
    },
  }),

  // Writing a theme stays the computer's, like every other change to the host.
  defineChannel({
    name: IPC.THEME_WRITE_FILE, kind: 'handle', remoteAllowed: false,
    handler: async ({ slug, content }) => {
      if (!SAFE_SLUG_RE.test(slug)) throw new Error(INVALID_SLUG);
      const themeDir = path.resolve(userThemeDir(slug));
      if (!themeDir.startsWith(THEMES_DIR + path.sep)) throw new Error(INVALID_SLUG);
      await fs.promises.mkdir(path.join(themeDir, 'assets'), { recursive: true });
      await fs.promises.writeFile(path.join(themeDir, 'manifest.json'), content, 'utf-8');
    },
  }),

  // ── Appearance preference persistence (~/.claude/youcoded-appearance.json) ──
  defineChannel({
    name: IPC.APPEARANCE_GET, kind: 'handle',
    handler: async () => {
      await themeDefaultSettled;
      try { return JSON.parse(await fs.promises.readFile(appearancePrefPath(), 'utf8')); } catch { return null; }
    },
  }),
  defineChannel({
    name: IPC.APPEARANCE_SET, kind: 'handle',
    handler: async (prefs) => {
      await themeDefaultSettled;
      try {
        return await updateAppearanceFile(async () => {
          const existing = await readStoreFileAsync(appearancePrefPath()) ?? {};
          await atomicWrite(appearancePrefPath(), JSON.stringify({ ...existing, ...prefs }));
          notePrefsChanged();
          return true;
        });
      } catch { return false; }
    },
  }),

  // Theme favourites — parallel to skills:set-favorite. Drives the Appearance panel's favourites-only list.
  defineChannel({
    name: IPC.APPEARANCE_GET_FAVORITE_THEMES, kind: 'handle',
    handler: () => favorites?.getThemeFavorites() ?? [],
  }),
  defineChannel({
    name: IPC.APPEARANCE_FAVORITE_THEME, kind: 'handle', remoteAllowed: false,
    handler: ({ slug, favorited }) => {
      if (!favorites) throw new Error('theme favourites are not ready');
      favorites.setThemeFavorite(slug, favorited);
      announceFavorites();
      return favorites.getThemeFavorites();
    },
  }),

  // A change in one window or phone reaches all the others. ThemeProvider applies a received change
  // without re-broadcasting, so nothing loops.
  defineChannel({
    name: IPC.APPEARANCE_BROADCAST, kind: 'on',
    handler: (prefs, ctx) => {
      if (ctx.remote) {
        if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return;
        ctx.remote.sendToWindows(IPC.APPEARANCE_SYNC, prefs);
        ctx.remote.relayToOthers({ type: IPC.APPEARANCE_SYNC, payload: prefs }, { queueWhileRestoring: true });
        return;
      }
      // All BrowserWindows, not the session-peer registry: buddy floaters own no sessions but need the theme.
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed() || win.webContents.id === ctx.sender?.id) continue;
        win.webContents.send(IPC.APPEARANCE_SYNC, prefs);
      }
      ctx.desktop?.sendToPhones({ type: IPC.APPEARANCE_SYNC, payload: prefs });
    },
  }),
];
