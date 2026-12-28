// The new-session folder picker's five operations, shared by BOTH transports.
//
// ipc-handlers.ts and remote-server.ts both call these; a hand-copied handler drifts and a phone
// sees a different list. Guarded by the ast-grep rules no-folders-json-outside-service and
// folders-service-called-by-both-transports.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readFoldersForUpdate, readSavedList, writeFolders, homeIsAppPrivate, withoutPrivateHome, pathKey, type SavedFolder } from './saved-folders';
import { folderUsage, noteProjectUsed } from './folder-usage';
import { testCopyFolderRefusal } from './test-copy';
import { getManagedRoots, isRemovedProject } from './sync-spaces/service';
import { PROJECT_DESCRIPTION_MAX } from '../shared/artifacts/types';

import type { PickerFolder } from '../shared/prefs-types';
export type { PickerFolder };

// pathKey is the one definition of "same folder".
const keyOf = pathKey;

/** A synced project (directly in ~/YouCoded/Projects) removed from every device's lists.
 *  Its folder is still on disk. */
function isRemovedManaged(folderPath: string): boolean {
  const root = getManagedRoots()?.projectsRoot;
  if (!root || keyOf(path.dirname(folderPath)) !== keyOf(root)) return false;
  return isRemovedProject(path.basename(path.resolve(folderPath)));
}

/** Whether a project at this path stays off the lists: removed everywhere, and not added back
 *  on this computer since (Add a project marks the saved entry `readded`). Project View's list
 *  (artifacts/projects-index.ts) asks the same question. */
export function isRemovedFromLists(folderPath: string, saved: SavedFolder[]): boolean {
  if (!isRemovedManaged(folderPath)) return false;
  const k = keyOf(folderPath);
  return !saved.some((f) => f.readded && keyOf(f.path) === k);
}

/** Saved folders (seeded with Home on first use), then every synced project not already saved. */
export function listPickerFolders(file?: string): PickerFolder[] {
  let folders: SavedFolder[] = [];
  try {
    const stored = readSavedList(file);
    folders = stored ?? [];
    // First use only: a list the person emptied stays empty.
    if (!stored && !homeIsAppPrivate()) {
      folders = [{ path: os.homedir(), nickname: 'Home', addedAt: Date.now() }];
      writeFolders(folders, file);
    }
  } catch { /* benign: unreadable right now, so list only the synced projects and write nothing */ }
  // The phone never lists its app-private home (saved-folders.ts → homeIsAppPrivate).
  folders = withoutPrivateHome(folders);
  // A removed synced project leaves this list: its saved entry (import writes one)
  // and its synthesized row below.
  const saved = folders;
  folders = folders.filter((f) => !isRemovedFromLists(f.path, saved));
  // A saved folder under ~/YouCoded/Projects/ is a managed project; badge it too.
  const projectsRoot = getManagedRoots()?.projectsRoot;
  const projectsPrefix = projectsRoot ? pathKey(projectsRoot) + path.sep : null;
  const managed = getManagedRoots()?.listProjects() ?? [];
  const usage = managed.length ? folderUsage(file) : {};
  const result: PickerFolder[] = folders.map((f) => {
    // A stamped project that later became a saved folder keeps its recency (read-only here).
    const stamp = usage[pathKey(f.path)];
    const lastUsedAt = stamp && stamp > (f.lastUsedAt ?? 0) ? stamp : f.lastUsedAt;
    return {
      ...f,
      ...(lastUsedAt ? { lastUsedAt } : {}),
      exists: fs.existsSync(f.path),
      ...(projectsPrefix && pathKey(f.path).startsWith(projectsPrefix) ? { managed: true as const } : {}),
      ...(pathKey(f.path) === pathKey(os.homedir()) ? { home: true as const } : {}),
    };
  });
  // Managed projects always appear, deduped by normalized path; addedAt:0 sorts them
  // below user-added folders.
  const known = new Set(result.map((f) => pathKey(f.path)));
  for (const p of managed) {
    if (isRemovedFromLists(p.path, saved)) continue;
    if (!known.has(pathKey(p.path))) {
      const at = usage[pathKey(p.path)];
      result.push({ path: p.path, nickname: p.name, addedAt: 0, exists: true, managed: true, ...(at ? { lastUsedAt: at } : {}) });
    }
  }
  // Most recently used first; stable, so unused folders keep their order.
  return result.map((f, i) => ({ f, i })).sort((a, b) => ((b.f.lastUsedAt ?? 0) - (a.f.lastUsedAt ?? 0)) || a.i - b.i).map((x) => x.f);
}

/** Stamp a folder as just used (a session the person started in it): a saved folder on its own entry, a synced project in the usage file.
 *  A start in a one-off folder (neither) must not add it to the list. Never throws. */
export function noteFolderUsed(folderPath: unknown, file?: string): void {
  try {
    if (typeof folderPath !== 'string' || !folderPath) return;
    const folders = readFoldersForUpdate(file);
    const entry = folders.find((f) => keyOf(f.path) === keyOf(folderPath));
    if (entry) {
      entry.lastUsedAt = Date.now();
      writeFolders(folders, file);
      return;
    }
    // Not saved: a synced project is stamped in the usage file, WITHOUT being saved.
    const projects = getManagedRoots()?.listProjects() ?? [];
    const here = projects.find((p) => keyOf(p.path) === keyOf(folderPath));
    if (!here || isRemovedFromLists(here.path, folders)) return;
    noteProjectUsed(keyOf(here.path), new Set(projects.map((p) => keyOf(p.path))), file);
  } catch { /* an unwritable list must never stop a session from starting */ }
}

/** When each listed folder was last used, keyed by pathKey: a session started in it, else when it was added here. No entry = unknown. */
export function folderUsedAt(saved: SavedFolder[], file?: string): Map<string, number> {
  const out = new Map<string, number>(Object.entries(folderUsage(file)));
  for (const f of saved) {
    const at = Math.max(out.get(keyOf(f.path)) ?? 0, f.lastUsedAt ?? f.addedAt ?? 0);
    if (at) out.set(keyOf(f.path), at);
  }
  return out;
}

export function addFolder(folderPath: string, nickname: string | undefined, file?: string): SavedFolder {
  const folders = readFoldersForUpdate(file);
  const normalized = path.resolve(folderPath);
  const outside = testCopyFolderRefusal(normalized);
  if (outside) throw new Error(outside);
  // pathKey, not ===: on Windows/macOS the other casing is the same folder.
  const existing = folders.find((f) => pathKey(f.path) === pathKey(normalized));
  // Re-adding a removed synced project lists it on THIS computer only; sync stays stopped
  // (a stop is permanent).
  const readd = isRemovedManaged(normalized);
  if (existing) {
    if (readd && !existing.readded) { existing.readded = true; writeFolders(folders, file); }
    return existing;
  }
  const entry: SavedFolder = { path: normalized, nickname: nickname || path.basename(normalized), addedAt: Date.now(), ...(readd ? { readded: true as const } : {}) };
  folders.unshift(entry);
  writeFolders(folders, file);
  return entry;
}

/** A folder device sync shares must be on the list. Adds it unless it already shows there (under any spelling); returns how to take that entry off again, or null. */
export async function listSharedFolder(folderPath: string, file?: string): Promise<(() => void) | null> {
  const real = (p: string): Promise<string> => fs.promises.realpath(p).then(pathKey, () => pathKey(path.resolve(p)) /* benign: not there */);
  listPickerFolders(file);   // (seeds the list on first use)
  // WHY the SAVED entries and not the picker's list: a project under YouCoded/Projects shows there only while its folder exists; without an entry of its own a deleted or moved one would
  // vanish from the list instead of showing as missing, with Restore and Locate folder
  const saved = readSavedList(file) ?? [];
  const [wanted, ...listed] = await Promise.all([folderPath, ...saved.filter((f) => !isRemovedFromLists(f.path, saved)).map((f) => f.path)].map(real));
  if (listed.includes(wanted)) return null;
  addFolder(folderPath, undefined, file);
  return () => { removeFolder(folderPath, file); };
}

/** "Remove" from the list. `stop` ends the folder's syncing; `shared` says whether device sync holds that real folder. */
export async function removeListedFolder(folderPath: string, sync: { stop(folder: string): Promise<void>; shared(real: string): boolean }, file?: string): Promise<boolean> {
  // WHY a shortcut is only dropped: the person removed the shortcut, not the folder it points to
  const link = await fs.promises.lstat(folderPath).then((st) => st.isSymbolicLink(), () => false /* benign: not there */);
  if (!link) await sync.stop(folderPath);
  const removed = removeFolder(folderPath, file);
  if (link) {
    const real = await fs.promises.realpath(folderPath).catch(() => null /* benign: a broken shortcut */);
    // nothing may sync unlisted, and the shortcut may have been its only entry
    if (real && sync.shared(real)) await listSharedFolder(real, file);
  }
  return removed;
}

export function removeFolder(folderPath: string, file?: string): boolean {
  const stored = readSavedList(file);
  const folders = stored ?? [];
  // Home is shown before any list exists (Project View): removing it then writes the empty list.
  if (!stored && pathKey(folderPath) === pathKey(os.homedir())) { writeFolders([], file); return true; }
  // pathKey: Project View passes `c:\…` while the store holds `C:\…`.
  const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);
  const normalized = path.resolve(folderPath);
  const filtered = folders.filter((f) => !samePath(path.resolve(f.path), normalized));
  if (filtered.length === folders.length) return false;
  writeFolders(filtered, file);
  return true;
}

export function renameFolder(folderPath: string, nickname: string, file?: string): boolean {
  const folders = readFoldersForUpdate(file);
  const normalized = path.resolve(folderPath);
  const entry = folders.find((f) => pathKey(f.path) === pathKey(normalized));
  if (!entry) return false;
  entry.nickname = nickname;
  writeFolders(folders, file);
  return true;
}

export function setFolderDescription(folderPath: string, description: string, file?: string): boolean {
  const folders = readFoldersForUpdate(file);
  const normalized = path.resolve(folderPath);
  const entry = folders.find((f) => pathKey(f.path) === pathKey(normalized));
  if (!entry) return false;
  // Trim and cap here too: the UI is never the boundary.
  entry.description = String(description ?? '').trim().slice(0, PROJECT_DESCRIPTION_MAX) || null;
  writeFolders(folders, file);
  return true;
}
