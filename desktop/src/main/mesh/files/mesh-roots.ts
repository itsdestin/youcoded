// Which folders THIS app's mesh project sharing owns, and how mesh's own hidden history is told apart from the older GitHub-based sync's.
//
// WHY one small leaf file (fs and path only): the older sync (sync-spaces) must be able to ask "is this folder one the mesh syncs?" without importing the mesh service, and the mesh asks the
// reverse question of the older sync. Both use the SAME hidden folder name (`.youcoded/sync.git`), so two systems working in one folder would write one history from two sides.
import fs from 'fs';
import path from 'path';
import { untrustedRepoError } from '../../sync-spaces/repo-trust';

/** Written by mesh when it first sets a folder up, BEFORE its history is created: "this hidden history is mesh's own". Inside mesh's own hidden folder, so nothing else in `.youcoded` is touched. */
const MARKER = path.join('.youcoded', 'mesh-files', 'owner');
const foldsNames = (): boolean => process.platform === 'win32' || process.platform === 'darwin';
const key = (p: string): string => { const r = path.resolve(p); return foldsNames() ? r.toLowerCase() : r; };

const roots = new Map<string, string>(); // compared form → the folder as given
/** The service tells this about every folder it shares (the real folder) and every one it stops sharing. */
export function setMeshRoot(real: string, on: boolean): void { if (on) roots.set(key(real), real); else roots.delete(key(real)); }

const stopped = new Map<string, string>();
/** Folders whose sharing was stopped here, so the screens can go on saying so. */
export function setMeshStopped(real: string, on: boolean): void { if (on) stopped.set(key(real), real); else stopped.delete(key(real)); }
export const meshStoppedPaths = (): string[] => [...stopped.values()];

const sep = path.sep;
const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
/** Is exactly this folder one the mesh shares right now? */
export const isMeshRoot = (p: string): boolean => roots.has(key(p));
export const meshRootPaths = (): string[] => [...roots.values()];
/** Equal, inside, or a parent of any folder the mesh shares right now (compared as text, no disk). */
export function overlapsMeshRoot(p: string): boolean {
  const k = key(p);
  for (const r of roots.keys()) if (inside(k, r) || inside(r, k)) return true;
  return false;
}

/**
 * Refuses a project whose hidden folder is not this app's own plain folders and files. WHY: a folder from elsewhere can carry links there, and what
 * is then written or removed "inside the project" lands somewhere else on this computer. Ask before the first write or removal in `.youcoded`.
 */
export async function assertOwnHiddenFolder(root: string): Promise<void> {
  const look = (p: string): Promise<fs.Stats | null> => fs.promises.lstat(p).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; });
  const refuse = (): never => { throw untrustedRepoError('it holds a link'); };
  const hidden = path.join(root, '.youcoded');
  for (const dir of [hidden, path.join(hidden, 'sync.git'), path.join(hidden, 'mesh-files')]) {
    const st = await look(dir);
    if (st && !st.isDirectory()) refuse();
  }
  // (the listing says what each entry is: no look per file, and a history has many)
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return [] as fs.Dirent[]; throw err; })) {
      if (e.isSymbolicLink()) refuse();
      if (e.isDirectory()) await walk(path.join(dir, e.name));
    }
  };
  await walk(path.join(hidden, 'sync.git'));
  await walk(path.join(hidden, 'mesh-files'));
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

/** In `.youcoded/mesh-files/`: this history holds notes about large files (files/large.ts). */
export const LARGE_MARK = 'large-notes';

/** The newest older-sync history the Mesh set aside in this folder that still knows its GitHub repository (`sync.old-<time>.git`), or null. */
export async function newestSetAside(root: string): Promise<string | null> {
  const dir = path.join(root, '.youcoded');
  const names = (await fs.promises.readdir(dir).catch(() => [] as string[] /* benign: no hidden folder */)).filter((n) => /^sync\.old-\d+\.git$/.test(n)).sort().reverse();
  for (const name of names) {
    const config = await fs.promises.readFile(path.join(dir, name, 'config'), 'utf8').catch(() => '' /* benign: not a history */);
    if (/^\s*\[remote\s+"origin"\]/m.test(config)) return name;
  }
  return null;
}

/**
 * GOING BACK to the older GitHub sync (the Mesh switched off): put the Mesh's history aside and the older one back in its place. WHY: what changed since the switch is then
 * ordinary edits and deletions against what GitHub last saw. Run on the Mesh's history instead, the older sync would combine two unrelated histories and bring deleted files and old text back.
 * Nothing is removed. Safe to run again after a stop half way: the Mesh's marker is moved last, and only its presence starts this. A folder the Mesh never took over from the older sync is left alone.
 */
export async function takeBackFromMesh(root: string): Promise<boolean> {
  if (!(await hasMeshMarker(root))) return false;
  const dir = path.join(root, '.youcoded');
  // WHY asked first: `sync.git` with an origin is the older history already back (a run that stopped before the marker moved). Only the marker is left to move; an earlier one still set aside is stale.
  const restored = await hasOriginRemote(root);
  const older = restored ? null : await newestSetAside(root);
  // WHY also with no older history to put back, when there are notes: the older sync would adopt this one and send the notes on as if they were the files
  const notes = !older && !restored && await fs.promises.stat(path.join(dir, 'mesh-files', LARGE_MARK)).then(() => true, () => false /* benign: no notes */);
  if (!older && !restored && !notes) return false;
  const aside = path.join(dir, `mesh-aside-${Date.now()}`);
  await fs.promises.mkdir(aside, { recursive: true });
  const move = (from: string, to: string): Promise<void> => fs.promises.rename(from, to).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
  if (older || notes) {
    await move(path.join(dir, 'sync.git'), path.join(aside, 'sync.git'));
    if (older) await fs.promises.rename(path.join(dir, older), path.join(dir, 'sync.git'));
  }
  await move(path.join(dir, 'mesh-files'), path.join(aside, 'mesh-files'));
  return true;
}
