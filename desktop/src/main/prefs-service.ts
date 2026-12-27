// Preference files that a desktop window AND a remote device read and write, one owner each.
// Every door calls these, so phone and desktop agree and a saved permission override reaches main.ts's
// enforcement cache at once. Pinned by tests/prefs-service.test.ts.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PERMISSION_OVERRIDES_DEFAULT } from '../shared/types';
import { atomicWrite, atomicWriteSync } from './atomic-write';
import { notePrefsChanged, registerPrefRows, keptIn } from './synced-prefs/bus';
import { gameRows, defaultModelRow } from './synced-prefs/rows';
import { readStoreFile, readStoreFileAsync } from './store-file';

// ─── Session defaults (~/.claude/youcoded-defaults.json) ─────────────────────

function defaultsFilePath(): string {
  return path.join(os.homedir(), '.claude', 'youcoded-defaults.json');
}

function defaultsInitial(): Record<string, any> {
  return {
    skipPermissions: false,
    model: 'sonnet',
    projectFolder: '',
    permissionOverrides: { ...PERMISSION_OVERRIDES_DEFAULT },
  };
}

/** Where a changed override block goes: main.ts's enforcement cache. Set once by ipc-handlers
 *  (main.ts cannot be imported from here — it runs the app at module scope). */
let permissionOverridesSink: ((overrides: Record<string, any>) => void) | null = null;
export function setPermissionOverridesSink(sink: (overrides: Record<string, any>) => void): void {
  permissionOverridesSink = sink;
}

function syncPermissionOverrides(defaults: Record<string, any>): void {
  const overrides = defaults.permissionOverrides;
  if (overrides && typeof overrides === 'object') permissionOverridesSink?.(overrides);
}

// Async cached read (a sync read can stall on a slow disk), validated by a stat signature because
// other code and hand edits write this file too.
interface DefaultsCacheEntry { sig: string; value: Record<string, any> }
const defaultsCache = new Map<string, DefaultsCacheEntry>();
// Saves bump this; a read that began before a save must not push older values into cache or sink.
const writeGen = new Map<string, number>();
const genOf = (file: string) => writeGen.get(file) ?? 0;

function withOverrideDefaults(parsed: Record<string, any>): Record<string, any> {
  return {
    ...defaultsInitial(), ...parsed,
    permissionOverrides: { ...PERMISSION_OVERRIDES_DEFAULT, ...parsed.permissionOverrides },
  };
}

/** Hand out a copy so a caller mutating its result can never corrupt the cache. */
function cloneDefaults(v: Record<string, any>): Record<string, any> {
  return { ...v, permissionOverrides: { ...v.permissionOverrides } };
}

/** Saved over built-in defaults, overrides merged key by key. Also refreshes the enforcement cache. */
export async function readDefaults(file = defaultsFilePath()): Promise<Record<string, any>> {
  const gen = genOf(file);
  try {
    const st = await fs.promises.stat(file);
    const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
    const hit = defaultsCache.get(file);
    if (hit && hit.sig === sig) {
      if (gen === genOf(file)) syncPermissionOverrides(hit.value);
      return cloneDefaults(hit.value);
    }
    const parsed = JSON.parse(await fs.promises.readFile(file, 'utf-8'));
    const result = withOverrideDefaults(parsed);
    if (gen === genOf(file)) {
      defaultsCache.set(file, { sig, value: result });
      syncPermissionOverrides(result);
    }
    return cloneDefaults(result);
  } catch {
    defaultsCache.delete(file);
    return defaultsInitial();
  }
}

// Read-merge-write awaits, so saves to one file run one at a time or the second drops the first's keys.
const writeQueues = new Map<string, Promise<unknown>>();

/** Merge `updates` into the saved defaults (the override block merged INTO, never replaced),
 *  write atomically, refresh the enforcement cache, and answer the result — or null when it
 *  could not be written. */
export function writeDefaults(updates: Record<string, any>, file = defaultsFilePath()): Promise<Record<string, any> | null> {
  const run = (writeQueues.get(file) ?? Promise.resolve()).then(() => writeDefaultsNow(updates, file));
  const tail = run.catch(() => {});
  writeQueues.set(file, tail);
  void tail.then(() => { if (writeQueues.get(file) === tail) writeQueues.delete(file); });
  return run;
}

async function writeDefaultsNow(updates: Record<string, any>, file: string): Promise<Record<string, any> | null> {
  try {
    const saved = await readStoreFileAsync(file); // unreadable throws, so nothing is written
    const current: Record<string, any> = saved ? withOverrideDefaults(saved) : defaultsInitial();
    const merged = { ...current, ...updates };
    if (updates && updates.permissionOverrides) {
      merged.permissionOverrides = { ...current.permissionOverrides, ...updates.permissionOverrides };
    }
    await atomicWrite(file, JSON.stringify(merged, null, 2));
    // Invalidate explicitly rather than rely on timestamps.
    defaultsCache.delete(file);
    writeGen.set(file, genOf(file) + 1);
    syncPermissionOverrides(merged);
    notePrefsChanged();
    return merged;
  } catch {
    return null;
  }
}

// ─── Game favorites + presence incognito (~/.claude/youcoded-favorites.json) ──

function gamePrefsFilePath(): string {
  return path.join(os.homedir(), '.claude', 'youcoded-favorites.json');
}

function readGamePrefs(file: string): Record<string, any> {
  try { return readStoreFile(file) ?? {}; }
  catch { return {}; }
}

function updateGamePrefs(key: string, value: unknown, file: string): boolean {
  try {
    atomicWriteSync(file, JSON.stringify({ ...readStoreFile(file), [key]: value }, null, 2));
    notePrefsChanged();
    return true;
  } catch { return false; }
}

export function getFavorites(file = gamePrefsFilePath()): unknown[] {
  return readGamePrefs(file).favorites ?? [];
}

export function setFavorites(favorites: unknown, file = gamePrefsFilePath()): boolean {
  return updateGamePrefs('favorites', favorites, file);
}

export function getIncognito(file = gamePrefsFilePath()): boolean {
  return readGamePrefs(file).incognito ?? false;
}

export function setIncognito(incognito: unknown, file = gamePrefsFilePath()): boolean {
  return updateGamePrefs('incognito', incognito, file);
}

registerPrefRows(...keptIn(defaultsFilePath, defaultModelRow({
  read: async () => { try { return (await readStoreFileAsync(defaultsFilePath())) ?? {}; } catch { return null; /* benign: unreadable is left alone */ } },
  write: (patch) => writeDefaults(patch),
})));
registerPrefRows(...keptIn(gamePrefsFilePath, ...gameRows({ getFavorites: () => getFavorites(), setFavorites: (v) => setFavorites(v), getIncognito: () => getIncognito(), setIncognito: (v) => setIncognito(v) })));
