// Which folders THIS app's mesh project sharing owns, and how mesh's own hidden history is told apart from the older GitHub-based sync's.
//
// WHY one small leaf file (fs and path only): the older sync (sync-spaces) must be able to ask "is this folder one the mesh syncs?" without importing the mesh service, and the mesh asks the
// reverse question of the older sync. Both use the SAME hidden folder name (`.youcoded/sync.git`), so two systems working in one folder would write one history from two sides.
import fs from 'fs';
import path from 'path';

/** Written by mesh when it first sets a folder up, BEFORE its history is created: "this hidden history is mesh's own". Inside mesh's own hidden folder, so nothing else in `.youcoded` is touched. */
const MARKER = path.join('.youcoded', 'mesh-files', 'owner');
const foldsNames = (): boolean => process.platform === 'win32' || process.platform === 'darwin';
const key = (p: string): string => { const r = path.resolve(p); return foldsNames() ? r.toLowerCase() : r; };

const roots = new Set<string>();
/** The service tells this about every folder it shares (the real folder) and every one it stops sharing. */
export function setMeshRoot(real: string, on: boolean): void { if (on) roots.add(key(real)); else roots.delete(key(real)); }

const sep = path.sep;
const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
/** Equal, inside, or a parent of any folder the mesh shares right now (compared as text, no disk). */
export function overlapsMeshRoot(p: string): boolean {
  const k = key(p);
  for (const r of roots) if (inside(k, r) || inside(r, k)) return true;
  return false;
}

/** Does the folder itself carry mesh's marker? (one look; true also when the registry does not know it yet, e.g. at the start of the app) */
export async function hasMeshMarker(root: string): Promise<boolean> { return fs.promises.stat(path.join(root, MARKER)).then((s) => s.isFile(), () => false /* benign: no marker */); }
/** Write the marker (creates only mesh's own folder inside `.youcoded`), naming the project it belongs to (`project: <id>`), so a different folder that later appears at the same path is told apart from this one. */
export async function writeMeshMarker(root: string, projectId?: string, replace = false): Promise<void> {
  const file = path.join(root, MARKER);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const have = await fs.promises.readFile(file, 'utf8').catch(() => '' /* benign: not written yet */);
  if (have && (!projectId || have.includes(`project: ${projectId}\n`))) return;
  if (have && /^project: /m.test(have) && !replace) return;   // another project's marker is never rewritten here (only a copy still being unpacked, which is ours by construction, may change its id between tries)
  await fs.promises.writeFile(file, `mesh-files\n${projectId ? `project: ${projectId}\n` : ''}`);
}
/** The project id the folder's marker names, or null (no marker, or one written before ids were kept). */
export async function readMeshMarkerId(root: string): Promise<string | null> {
  const m = /^project: (.+)$/m.exec(await fs.promises.readFile(path.join(root, MARKER), 'utf8').catch(() => '' /* benign: no marker */));
  return m ? m[1].trim() : null;
}
/** Is the folder at `root` the one registered as `projectId`? 'ok' = mesh's marker and history are there and the marker names this project (or names none: written before ids were kept);
 *  'other' = a marker for another project; 'none' = no marker or no history (some other folder, or one that was emptied). */
export async function meshFolderIdentity(root: string, projectId: string): Promise<'ok' | 'other' | 'none'> {
  let marker: string;
  try { marker = await fs.promises.readFile(path.join(root, MARKER), 'utf8'); } catch { /* benign: no marker */ return 'none'; }
  const hist = await fs.promises.stat(path.join(root, '.youcoded', 'sync.git')).then((s) => s.isDirectory(), () => false /* benign: no history */);
  if (!hist) return 'none';
  const m = /^project: (.+)$/m.exec(marker);
  return !m || m[1].trim() === projectId ? 'ok' : 'other';
}

/** The older sync's history has a remote called `origin` (it syncs with GitHub); mesh's never does. Read straight from the repository's config file (small, no program run). */
export async function hasOriginRemote(root: string): Promise<boolean> {
  try {
    const st = await fs.promises.stat(path.join(root, '.youcoded', 'sync.git', 'config'));
    if (st.size > 256 * 1024) return false;
    return /^\s*\[remote\s+"origin"\]/m.test(await fs.promises.readFile(path.join(root, '.youcoded', 'sync.git', 'config'), 'utf8'));
  } catch { /* benign: no readable config means no remote to find */ return false; }
}

/** A hidden history at `root` that the older sync made: it has an `origin` remote. (A history with no marker and no remote is only "not known to be mesh's"; the caller decides.) */
export async function isOlderSyncHistory(root: string): Promise<boolean> { return hasOriginRemote(root); }
