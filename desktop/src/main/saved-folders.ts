// The session picker's saved-folder store (~/.claude/youcoded-folders.json), a bare JSON array of SavedFolder.
// One reader/writer for all of main.
import fs from 'fs';
import os from 'os';
import path from 'path';

import type { SavedFolder } from '../shared/prefs-types';
import { atomicWriteSync } from './atomic-write';
import { readStoreFile } from './store-file';
export type { SavedFolder };

/** True on the phone, where home is the app's private folder: never offered as a project; a session
 *  with no folder opens in "No folder" (no-folder.ts). */
export function homeIsAppPrivate(): boolean { return !!process.env.YOUCODED_HEADLESS_PORT; }

/** Drops a saved Home entry on the phone (existing installs have one). */
export function withoutPrivateHome<T extends { path: string }>(folders: T[]): T[] {
  if (!homeIsAppPrivate()) return folders;
  const home = path.resolve(os.homedir());
  return folders.filter((f) => path.resolve(f.path) !== home);
}

function foldersFilePath(): string {
  return path.join(os.homedir(), '.claude', 'youcoded-folders.json');
}

/** For display: an unreadable list shows as empty. */
export function readFolders(file: string = foldersFilePath()): SavedFolder[] {
  try { return readFoldersForUpdate(file); } catch { return []; }
}

/** For a caller that must not hold up the main process. An unreadable list is empty, and nothing is written. */
export async function readFoldersAsync(file: string = foldersFilePath()): Promise<SavedFolder[]> {
  try {
    const list: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return Array.isArray(list) ? list as SavedFolder[] : [];
  } catch { return []; } // benign: callers fall back to the folder's own name
}

/** Undefined = first use (no list yet, or a damaged one set aside). `[]` = the person emptied it. */
export function readSavedList(file: string = foldersFilePath()): SavedFolder[] | undefined {
  return readStoreFile<SavedFolder[]>(file, Array.isArray);
}

/** For anything that writes the list back: throws if it cannot be read right now. */
export function readFoldersForUpdate(file: string = foldersFilePath()): SavedFolder[] {
  return readSavedList(file) ?? [];
}

// Atomic, because the dev instance and the built app share ~/.claude. There is no lock: two
// writers at once can still lose one change.
export function writeFolders(folders: SavedFolder[], file: string = foldersFilePath()): void {
  atomicWriteSync(file, JSON.stringify(folders, null, 2));
}

/** The ONE "same folder" comparison: case-blind on Windows/macOS, not on Linux; NFC because macOS
 *  decomposes accents. Reads process.platform per call so tests can stub it. */
export function pathKey(p: string): string {
  const r = path.resolve(p).normalize('NFC');
  return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
}

function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/** Rewrite one entry's path (used when a folder is moved on disk). Returns
 *  false when no entry matched — callers treat that as fine (the folder may
 *  never have been saved; the managed-projects merge will list it anyway). */
export function updateFolderPath(oldPath: string, newPath: string, file: string = foldersFilePath()): boolean {
  const folders = readFoldersForUpdate(file);
  const entry = folders.find(f => samePath(f.path, oldPath));
  if (!entry) return false;
  entry.path = path.resolve(newPath);
  writeFolders(folders, file);
  return true;
}
