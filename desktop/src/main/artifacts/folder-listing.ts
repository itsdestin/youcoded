// ONE folder of a project, read from disk, a page at a time (artifacts:list-folder). Not the discovery walk: browsing
// must have no caps and show dot-folders, node_modules and nested repos. Not listed: symlinks, protected credential
// paths, import temp files.
import fs from 'fs';
import path from 'path';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { protectedReadPath } from '../../shared/artifacts/editable-path-policy';
import {
  FOLDER_PAGE_SIZE, FOLDER_SAMPLE_FILES, type FolderPage, type FolderSort, type FolderSummary,
} from '../../shared/artifacts/folder-page';
import { discoveredFileRecord } from './project-file-discovery';
import { authorizeArtifactRead } from './write-authorization';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from '../phone-read-deny';
import { mapLimit } from '../map-limit';

const MAX_PAGE_SIZE = 1000;
/** Unbounded stats cost hundreds of MB on huge folders. */
const STAT_CONCURRENCY = 64;

interface Entry { name: string; isDir: boolean; mtimeMs?: number }
interface Snapshot { ts: number; scope: string; realDir: string; files: Entry[]; folders: Entry[] }

// Later pages read the snapshot page 0 took, so a changing folder never repeats or skips. Keyed by id, not folder, so
// a second reader cannot replace the first's snapshot.
const snapshots = new Map<string, Snapshot>();
// Renewed by each page read.
const SNAPSHOT_TTL_MS = 5 * 60_000;
const MAX_SNAPSHOTS = 32;
let snapshotSeq = 0;

function scopeOf(root: string, rel: string, sort: FolderSort): string {
  return `${canonicalize(root, null)}\0${rel}\0${sort}`;
}

function isImportTemp(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('.youcoded-import-') && lower.endsWith('.part');
}

/** Throws the fs error. */
async function readEntries(absDir: string): Promise<{ files: Entry[]; folders: Entry[] }> {
  const dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
  const files: Entry[] = [];
  const folders: Entry[] = [];
  for (const d of dirents) {
    if (d.isSymbolicLink()) continue;
    if (isImportTemp(d.name)) continue;
    if (protectedReadPath(canonicalize(path.join(absDir, d.name), null))) continue;
    if (d.isDirectory()) folders.push({ name: d.name, isDir: true });
    else if (d.isFile()) files.push({ name: d.name, isDir: false });
  }
  return { files, folders };
}

const byName = (a: Entry, b: Entry) => a.name.localeCompare(b.name);

// Built with canonicalize() like discovery, so browsed, searched and linked files share one id.
function relId(relDir: string, name: string): string {
  return canonicalize(relDir ? `${relDir}/${name}` : name, '/');
}

async function statInto(absDir: string, entries: Entry[]): Promise<void> {
  await mapLimit(entries, STAT_CONCURRENCY, async (e) => {
    if (e.mtimeMs !== undefined) return;
    try { e.mtimeMs = (await fs.promises.stat(path.join(absDir, e.name))).mtimeMs; }
    catch { /* gone between readdir and stat — shows with no date */ }
  });
}

function errorFor(e: any): FolderPage {
  const code: string | undefined = e?.code;
  if (code === 'ENOENT') return { ok: false, error: 'not-found' };
  if (code === 'ENOTDIR') return { ok: false, error: 'not-a-folder' };
  if (code === 'EACCES' || code === 'EPERM') return { ok: false, error: 'permission-denied' };
  return { ok: false, error: 'unavailable', detail: code ?? String(e?.message ?? e) };
}

async function summarize(absDir: string, relDir: string, name: string): Promise<FolderSummary> {
  const rel = relId(relDir, name);
  try {
    const inner = await readEntries(path.join(absDir, name));
    const samples = inner.files.sort(byName).slice(0, FOLDER_SAMPLE_FILES)
      .map((f) => discoveredFileRecord(relId(rel, f.name), ''));
    return { name, path: rel, itemCount: inner.files.length + inner.folders.length, samples };
  } catch {
    // Unreadable: still listed; opening it shows the reason.
    return { name, path: rel, samples: [] };
  }
}

/** The real folder behind a listing or a watch of it, or why this caller may not have it. Throws what the system says. */
export async function locateFolder(projectRoot: string, relDir: string, refusePrivate?: boolean): Promise<
  { ok: true; realPath: string } | { ok: false; error: 'outside-project' | 'not-found' | 'protected-path' | typeof KEPT_ON_COMPUTER }
> {
  // path.relative, not canonicalize(), which treats backslash as a separator even on Linux.
  const absDir = path.resolve(projectRoot, relDir.replace(/\\/g, '/').replace(/^\/+/, ''));
  const back = path.relative(path.resolve(projectRoot), absDir);
  if (back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) return { ok: false, error: 'outside-project' };
  // Same check as artifacts:get, so a link partway along the path cannot leave the project.
  const auth = await authorizeArtifactRead(projectRoot, absDir, true);
  if (!auth.ok) {
    if ('orphan' in auth) return { ok: false, error: 'not-found' };
    return { ok: false, error: auth.error === 'protected-path' ? 'protected-path' : 'outside-project' };
  }
  if (refusePrivate && await isPhoneDeniedFile(absDir, auth.realPath)) return { ok: false, error: KEPT_ON_COMPUTER };
  return auth;
}

/** relDir is project-relative ('' = root). Files first (by name, or newest first), then folders. */
export async function listFolderPage(
  projectRoot: unknown,
  relDir: unknown,
  opts?: {
    sort?: FolderSort; offset?: number; limit?: number;
    /** From page 0. */
    snapshot?: string;
    /** Skips stats and subfolder previews. */
    namesOnly?: boolean;
    /** Phone only: refuses folders on the phone deny list. */
    refusePrivate?: boolean;
  },
): Promise<FolderPage> {
  if (typeof projectRoot !== 'string' || projectRoot.length === 0 || typeof relDir !== 'string') {
    return { ok: false, error: 'bad-request' };
  }
  const sort: FolderSort = opts?.sort === 'recent' ? 'recent' : 'name';
  const offset = Number.isInteger(opts?.offset) && (opts!.offset as number) > 0 ? (opts!.offset as number) : 0;
  const limit = Number.isInteger(opts?.limit) && (opts!.limit as number) > 0
    ? Math.min(opts!.limit as number, MAX_PAGE_SIZE) : FOLDER_PAGE_SIZE;

  const rel = relDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const scope = scopeOf(projectRoot, rel, sort);
  let id = offset > 0 && typeof opts?.snapshot === 'string' ? opts.snapshot : '';
  let snap = id ? snapshots.get(id) : undefined;
  if (snap && (snap.scope !== scope || Date.now() - snap.ts > SNAPSHOT_TTL_MS)) snap = undefined;
  // Tell the caller to re-read from the top rather than splice two listings.
  const restarted = offset > 0 && !snap;

  if (snap) {
    snap.ts = Date.now();
  } else {
    try {
      const auth = await locateFolder(projectRoot, rel, opts?.refusePrivate);
      if (!auth.ok) return auth;
      const { files, folders } = await readEntries(auth.realPath);
      folders.sort(byName);
      if (sort === 'recent') {
        // Newest first needs every mtime before paging.
        await statInto(auth.realPath, files);
        files.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || byName(a, b));
      } else {
        files.sort(byName);
      }
      snap = { ts: Date.now(), scope, realDir: auth.realPath, files, folders };
      id = `s${++snapshotSeq}`;
      snapshots.set(id, snap);
      while (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value as string);
    } catch (e) {
      return errorFor(e);
    }
  }

  const total = snap.files.length + snap.folders.length;
  const end = Math.min(offset + limit, total);
  const pageFiles = snap.files.slice(Math.min(offset, snap.files.length), Math.min(end, snap.files.length));
  const folderStart = Math.max(0, offset - snap.files.length);
  const folderEnd = Math.max(0, end - snap.files.length);
  const pageFolders = snap.folders.slice(folderStart, folderEnd);

  if (!opts?.namesOnly) await statInto(snap.realDir, pageFiles);
  const files = pageFiles.map((f) => discoveredFileRecord(
    relId(rel, f.name),
    f.mtimeMs !== undefined ? new Date(f.mtimeMs).toISOString() : '',
  ));
  const folders = opts?.namesOnly
    ? pageFolders.map((f) => ({ name: f.name, path: relId(rel, f.name), samples: [] }))
    : await mapLimit(pageFolders, 16, (f) => summarize(snap!.realDir, rel, f.name));
  return {
    ok: true, files, folders, total, offset, hasMore: end < total, snapshot: id,
    ...(restarted ? { restarted: true } : {}),
  };
}

/** Test seam. */
export function clearFolderSnapshots(): void {
  snapshots.clear();
}
