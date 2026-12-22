import fs from 'fs';
import path from 'path';
import os from 'os';
import { mutateFileUnderLock } from './artifacts/cas-write';
import { getJsonPath, setJsonPath } from './safe-json-path';
import { log } from './logger';

// The ONE reader and writer of ~/.claude/settings.json. Writes take the cross-process lock: the dev
// instance and the built app share the file.
//
// A file that does not parse is renamed to `settings.json.corrupt-<timestamp>` by the next write and
// rewritten fresh: Claude Code silently ignores a malformed file, so refusing would lose the app's hooks
// with nothing on screen. Reads never repair: a read has no side effect.

type Settings = Record<string, unknown>;

export function settingsPath(): string {
  // Per call, not at module load: tests stub os.homedir.
  return path.join(os.homedir(), '.claude', 'settings.json');
}

// A repair is held until a window asks, so the person is told once. Memory only: a relaunch never repeats it.
let pendingRepairNotice: { backupPath: string } | null = null;
// One claim per kind of screen, so a phone connecting at start-up cannot use up the computer window's notice.
const repairNoticeTaken = { window: false, remote: false };

/** The one-time "your settings file was replaced" fact, handed out once per kind of screen; null when nothing was repaired or that kind already took it. */
export function takeSettingsRepairNotice(kind: 'window' | 'remote' = 'window'): { backupPath: string } | null {
  if (!pendingRepairNotice || repairNoticeTaken[kind]) return null;
  repairNoticeTaken[kind] = true;
  return pendingRepairNotice;
}

let memo: { path: string; mtimeMs: number; size: number; parsed: Settings } | null = null;

function isPlainObject(v: unknown): v is Settings {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Parse the file's text into a settings object, or null when it is not one. */
function parseSettings(raw: string): Settings | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The current settings object. `{}` when the file is missing OR unparseable
 * (a reader gets nothing either way; only the writer distinguishes the two).
 * The returned object is shared with the memo — treat it as READ-ONLY and
 * mutate through mutateSettings/setField.
 */
export async function readSettings(): Promise<Settings> {
  // Async: a sync read freezes the main thread when the disk stalls.
  const p = settingsPath();
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(p);
  } catch {
    memo = null;
    return {};
  }
  if (memo && memo.path === p && memo.mtimeMs === st.mtimeMs && memo.size === st.size) return memo.parsed;
  let raw: string;
  try { raw = await fs.promises.readFile(p, 'utf8'); }
  catch { memo = null; return {}; } // vanished between stat and read: same as missing
  const parsed = parseSettings(raw) ?? {};
  memo = { path: p, mtimeMs: st.mtimeMs, size: st.size, parsed };
  return parsed;
}

export interface MutateSettingsResult {
  /** True iff the file was rewritten — the mutator changed something, or the
   *  file had to be repaired. */
  written: boolean;
  /** Why nothing was written, when it was not because nothing changed. */
  refused?: 'locked';
  /** The file did not parse: it was moved to `backupPath` and rewritten fresh. */
  repaired?: { backupPath: string };
}

/** `settings.json.corrupt-2026-09-17T00-45-12-345Z`: the ISO timestamp with
 *  `:` and `.` replaced, because `:` is not a legal file-name character on
 *  Windows and the file must be recoverable on every platform. */
function backupPathFor(p: string): string {
  return `${p}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
}

/**
 * Read-mutate-write under the cross-process lock. `mutate` receives the
 * parsed object (fresh, `{}` when the file is absent or was just backed up as
 * corrupt) and edits it in place; the file is rewritten when the serialised
 * result differs from what was read or when it was repaired, atomically
 * (tmp + fsync + rename, via cas-write).
 */
export async function mutateSettings(mutate: (settings: Settings) => void,
  // `lockWaitMs`: for the launch-edit retry (launch-settings-chores.ts).
  opts: { lockWaitMs?: number } = {}): Promise<MutateSettingsResult> {
  const p = settingsPath();
  let repaired: MutateSettingsResult['repaired'];
  let written = false;
  const locked = await mutateFileUnderLock(p, async (onDisk) => {
    let settings: Settings = {};
    if (onDisk !== null) {
      const parsed = parseSettings(onDisk);
      if (parsed === null) {
        // Renamed inside the lock, so no other writer can race it.
        const backupPath = backupPathFor(p);
        await fs.promises.rename(p, backupPath);
        repaired = { backupPath };
      } else {
        settings = parsed;
      }
    }
    // Compact serialisations compare CONTENT, so a file another writer
    // pretty-printed differently is not rewritten just to change whitespace.
    const before = JSON.stringify(settings);
    mutate(settings);
    const after = JSON.stringify(settings);
    if (!repaired && onDisk !== null && before === after) return null;
    written = true;
    return JSON.stringify(settings, null, 2);
  }, undefined, { maxWaitMs: opts.lockWaitMs });
  if (!locked) {
    log('WARN', 'ClaudeSettings', 'settings.json is locked by another process — write skipped', { path: p });
    return { written: false, refused: 'locked' };
  }
  if (written) memo = null;
  if (repaired) {
    // A repair after both kinds of screen were already told is a new fact; one still waiting for anyone keeps the first.
    if (!pendingRepairNotice || (repairNoticeTaken.window && repairNoticeTaken.remote)) { pendingRepairNotice = { backupPath: repaired.backupPath }; repairNoticeTaken.window = false; repairNoticeTaken.remote = false; }
    log('WARN', 'ClaudeSettings', 'settings.json did not parse — backed it up and wrote a fresh file', { path: p, backupPath: repaired.backupPath });
    return { written, repaired };
  }
  return { written };
}

/** One dot-path field, read through the shared memo. Throws on an unsafe
 *  segment (`__proto__` …), exactly as getJsonPath does. */
export async function getField(field: string): Promise<unknown> {
  return getJsonPath(await readSettings(), field);
}

/**
 * A folder's permissions.defaultMode (settings.local.json, then settings.json), or undefined. Here because only
 * this file may read a Claude settings file (tests/claude-settings.test.ts).
 */
export async function readProjectDefaultMode(cwd: string): Promise<unknown> {
  for (const name of ['settings.local.json', 'settings.json']) {
    try {
      const mode = JSON.parse(await fs.promises.readFile(path.join(cwd, '.claude', name), 'utf8'))?.permissions?.defaultMode;
      if (typeof mode === 'string') return mode;
    } catch { /* missing or malformed: not set here */ }
  }
  return undefined;
}

/** Set (or, with null/undefined, delete) one dot-path field under the lock.
 *  Resolves false when the file was locked or the field is unsafe. */
export async function setField(field: string, value: unknown): Promise<boolean> {
  try {
    const r = await mutateSettings((s) => { setJsonPath(s, field, value); });
    return !r.refused;
  } catch {
    return false;
  }
}

/** Test seam: forget the read memo (a test that rewrites the file within one
 *  mtime tick would otherwise read the previous parse). */
export function __resetSettingsMemo(): void {
  memo = null;
}
