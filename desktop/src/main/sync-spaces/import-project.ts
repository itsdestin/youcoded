// Move an existing folder into ~/YouCoded/Projects/<name>/: guards, the move, and the remap of
// every store keyed on its absolute path.
//
// checkImport() is a PRE-FLIGHT, not a gate (TOCTOU): the move must itself tolerate a vanished
// source, a claimed destination name or a newly opened session.
import { IMPORTED_CHATS_FOLDER } from '../../shared/chat-import-types';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { validateSyncName, isIgnoredPath, MAX_IMPORT_FILE_COUNT } from './guards';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { updateFolderPath } from '../saved-folders';
import { remapProjectPath } from '../artifacts/central-index';
import { readSidecar, writeSidecar } from '../artifacts/artifact-store';
import { ccProjectSlug } from '../slug-encoding';
import type { ManualInclude } from '../../shared/artifacts/types';

export interface ImportCheckOpts {
  sourcePath: string;
  name: string;
  projectsRoot: string;
  youcodedRoot: string;
  /** cwds of live (non-destroyed) sessions — a folder in use must not move */
  liveCwds: string[];
}

// Prefix containment on canonicalize() output. SAFETY guard (stops moving a folder containing
// ~/YouCoded into itself); only the drive letter is case-folded, so callers must pass
// consistently cased paths.
function isUnder(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + '/');
}

/** Async fs.existsSync. */
async function pathExists(p: string): Promise<boolean> {
  try { await fs.promises.access(p); return true; } catch { return false; }
}

// The walk is bounded so it can't stall on the folder the user picked.
const MAX_DEPTH = 100;         // 100-deep nesting = pathological or a junction cycle
// Hard wall-clock cap regardless of tree shape. Generous: a network or cloud drive lists slowly, and the walk is async.
const WALK_BUDGET_MS = 30_000;

/** Count real files under root, skipping DEFAULT_IGNORES and symlinks; stops at limit+1.
 *  Depth and time caps matter: isSymbolicLink() misses NTFS junctions, so an empty junction
 *  cycle would never hit the file count. Too deep returns limit+1 (refuse); out of time returns 'too-slow', which
 *  says nothing about how big the folder is. */
// Async so a big folder doesn't freeze every window.
export async function countFilesBounded(root: string, limit: number): Promise<number | 'too-slow'> {
  let count = 0;
  let over = false;
  let tooSlow = false;
  const deadline = Date.now() + WALK_BUDGET_MS;
  const walk = async (dir: string, rel: string, depth: number): Promise<boolean> => {
    if (Date.now() > deadline) { tooSlow = true; return false; }
    // Depth exhaustion counts as over-limit.
    if (depth > MAX_DEPTH) { over = true; return false; }
    let entries: fs.Dirent[];
    // An unreadable directory counts 0; the move then fails with the OS error.
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return true; }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        // isIgnoredPath checks path segments: pass the bare relative path.
        if (isIgnoredPath(childRel)) continue;
        if (!(await walk(path.join(dir, e.name), childRel, depth + 1))) return false;
      } else if (e.isFile()) {
        if (isIgnoredPath(childRel, false)) continue;
        count++;
        if (count > limit) return false;
      }
    }
    return true;
  };
  await walk(root, '', 0);
  if (tooSlow) return 'too-slow';
  return over ? limit + 1 : count;
}

/** Every reason an import must be refused, checked BEFORE anything moves.
 *  Returns a user-facing message, or null when the import may proceed. */
export async function checkImport(opts: ImportCheckOpts): Promise<string | null> {
  const { sourcePath, name, projectsRoot, youcodedRoot, liveCwds } = opts;

  let st: fs.Stats;
  try { st = await fs.promises.stat(sourcePath); } catch { return 'That folder no longer exists'; }
  if (!st.isDirectory()) return 'That path is a file, not a folder';

  const nameErr = validateSyncName(name);
  if (nameErr) return nameErr;

  const srcCanon = canonicalize(sourcePath, null);
  const ycCanon = canonicalize(youcodedRoot, null);
  // Refuse a folder already inside ~/YouCoded, or one containing it (it would move into itself).
  // Except the chat import's folder: it is made there, unsynced, and its project offers "Turn on sync".
  const importedChats = canonicalize(path.join(youcodedRoot, IMPORTED_CHATS_FOLDER), null);
  const isImportedChats = isUnder(srcCanon, importedChats) && isUnder(importedChats, srcCanon);
  if (isUnder(srcCanon, ycCanon) && !isImportedChats) return 'This folder is already inside your YouCoded folder';
  if (isUnder(ycCanon, srcCanon)) return "This folder contains your YouCoded folder, so it can't be moved inside it";

  if (await pathExists(path.join(projectsRoot, name))) return 'A project with that name already exists';

  // A live session's working folder must not vanish.
  for (const cwd of liveCwds) {
    if (isUnder(canonicalize(cwd, null), srcCanon)) {
      return 'A session is currently open in this folder — close it first, then try again';
    }
  }

  const count = await countFilesBounded(sourcePath, MAX_IMPORT_FILE_COUNT);
  if (count === 'too-slow') return 'This folder took too long to check, so nothing was moved. Try again.';
  if (count > MAX_IMPORT_FILE_COUNT) {
    return `This folder has too many files to live-sync (more than ${MAX_IMPORT_FILE_COUNT.toLocaleString()}). Move what you need into a smaller folder and import that instead.`;
  }

  return null;
}

export type ImportResult =
  | { ok: true; path: string; warnings: string[] }
  | { ok: false; error: string };

export interface ImportOpts extends ImportCheckOpts {
  /** Injectable for tests; defaults to ~/.claude */
  claudeDir?: string;
}

/** Move src → dest: rename, or copy-then-delete across drives. Still a MOVE (a surviving copy
 *  forks the user's work), so a failed source delete is a warning. Throws a user-facing
 *  message on a blocked move. */
async function moveFolder(src: string, dest: string): Promise<string[]> {
  try {
    await fs.promises.rename(src, dest);
    return [];
  } catch (e: any) {
    if (e?.code === 'EXDEV') {
      // rename reports EXDEV before looking at dest, so a dest created meanwhile would be
      // merged into and then DELETED by the cleanup below. Never touch one we didn't create.
      if (await pathExists(dest)) throw new Error('A project with that name already exists');
      try {
        // Async: a full-tree copy. verbatimSymlinks: otherwise relative links are rewritten
        // to point into the source, which is deleted next.
        await fs.promises.cp(src, dest, { recursive: true, verbatimSymlinks: true });
      } catch {
        // Remove the partial copy, or it blocks every retry as "already exists". The source
        // is untouched.
        try { await fs.promises.rm(dest, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best-effort */ }
        throw new Error('Copying the folder to its new drive failed partway. Nothing was lost — your folder is still in its original place. Free up space (or close whatever is using the files) and try again.');
      }
      try {
        await fs.promises.rm(src, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        return [];
      } catch {
        return [`The folder was copied to its new home, but the original at ${src} could not be fully removed — delete it manually so you don't keep editing the old copy.`];
      }
    }
    // A dest created since checkImport: not "another program is using this folder".
    if (e?.code === 'EEXIST' || e?.code === 'ENOTEMPTY') {
      throw new Error('A project with that name already exists');
    }
    // Off Windows these two are a permission refusal, not a file in use.
    if (process.platform !== 'win32' && (e?.code === 'EPERM' || e?.code === 'EACCES')) {
      throw new Error('This computer did not allow the folder to be moved, so nothing was moved.');
    }
    if (e?.code === 'EBUSY' || e?.code === 'EPERM' || e?.code === 'EACCES') {
      throw new Error('Another program is using this folder (an open terminal, editor, or file). Close it and try again.');
    }
    throw e;
  }
}

/** The sidecar moved with the folder, but manualIncludes/Excludes hold absolute paths: rewrite
 *  the old-root prefix. */
async function remapSidecarManualPaths(newRoot: string, oldRoot: string): Promise<void> {
  const cur = await readSidecar(newRoot);
  if (cur === null || 'corrupted' in cur) return;
  const oldCanon = canonicalize(oldRoot, null);
  const newCanon = canonicalize(newRoot, null);
  const remapStr = (p: string) => (isUnder(p, oldCanon) ? newCanon + p.slice(oldCanon.length) : p);
  // includes are objects (rewrite .path only); excludes are strings.
  const remapInclude = (inc: ManualInclude): ManualInclude => ({ ...inc, path: remapStr(inc.path) });
  const nextIncludes = cur.manualIncludes.map(remapInclude);
  const nextExcludes = cur.manualExcludes.map(remapStr);
  if (JSON.stringify(nextIncludes) === JSON.stringify(cur.manualIncludes) &&
      JSON.stringify(nextExcludes) === JSON.stringify(cur.manualExcludes)) return;
  const expected = cur.updatedAt;
  cur.manualIncludes = nextIncludes;
  cur.manualExcludes = nextExcludes;
  cur.updatedAt = new Date().toISOString();
  const res = await writeSidecar(newRoot, expected, cur);
  // A lost CAS must surface: the caller turns this into a warning.
  if (!res.committed) throw new Error('sidecar-cas-miss');
}

/** CC keys transcript dirs by a slug of the cwd, so rename it or past conversations are
 *  orphaned. If the new slug dir exists, merge without clobbering. */
async function remapTranscriptDir(oldPath: string, newPath: string, claudeDir: string, resolvedOldPath?: string): Promise<void> {
  const projectsDir = path.join(claudeDir, 'projects');
  // CC slugs realpath(cwd). The old folder is already gone, so use the real path the caller
  // resolved BEFORE the move.
  let resolvedOld: string;
  if (resolvedOldPath) resolvedOld = resolvedOldPath;
  else { try { resolvedOld = await fs.promises.realpath(oldPath); } catch { resolvedOld = oldPath; } }
  let resolvedNew: string;
  try { resolvedNew = await fs.promises.realpath(newPath); } catch { resolvedNew = newPath; }
  const oldDir = path.join(projectsDir, ccProjectSlug(resolvedOld));
  const newDir = path.join(projectsDir, ccProjectSlug(resolvedNew));
  if (!(await pathExists(oldDir))) return; // no conversations for this folder — nothing to remap
  if (!(await pathExists(newDir))) {
    await fs.promises.rename(oldDir, newDir);
    return;
  }
  for (const entry of await fs.promises.readdir(oldDir)) {
    const from = path.join(oldDir, entry);
    const to = path.join(newDir, entry);
    if (!(await pathExists(to))) await fs.promises.rename(from, to);
  }
  try { await fs.promises.rmdir(oldDir); } catch { /* leftovers (all-duplicate names) — harmless */ }
}

/** Destinations (lowercased) an import in this process is moving into. */
const inFlightImports = new Set<string>();

/** Guards → move → best-effort remaps. Remap failures are warnings: the folder already moved. */
export async function importProjectFolder(opts: ImportOpts): Promise<ImportResult> {
  const claudeDir = opts.claudeDir ?? path.join(os.homedir(), '.claude');
  const dest = path.join(opts.projectsRoot, opts.name);
  // Claim the name across check→move: two imports could both pass the check, and rename()
  // silently REPLACES an empty destination on Linux/macOS. Lowercased, like the sync identity.
  const claim = dest.toLowerCase();
  if (inFlightImports.has(claim)) return { ok: false, error: 'A folder is already being imported under that name. Wait for it to finish, then try again.' };
  inFlightImports.add(claim);
  let warnings: string[];
  // Resolved before the move, or a symlinked parent yields a different slug.
  let resolvedSource: string | undefined;
  try {
    const err = await checkImport(opts);
    if (err) return { ok: false, error: err };
    try { resolvedSource = await fs.promises.realpath(opts.sourcePath); } catch { /* benign: an unresolvable path falls back to the raw path */ }
    try {
      warnings = await moveFolder(opts.sourcePath, dest);
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  } finally {
    inFlightImports.delete(claim);
  }

  const foldersFile = path.join(claudeDir, 'youcoded-folders.json');
  try { updateFolderPath(opts.sourcePath, dest, foldersFile); }
  catch { warnings.push('The saved-folders list could not be updated — remove the old entry from the picker manually.'); }

  try { await remapProjectPath(claudeDir, canonicalize(opts.sourcePath, null), canonicalize(dest, null), opts.name); }
  catch { warnings.push('The list of files could not be updated — file history may start over for this project.'); }

  try { await remapSidecarManualPaths(dest, opts.sourcePath); }
  catch { warnings.push('Files you added to the files panel by hand may need adding again.'); }

  try { await remapTranscriptDir(opts.sourcePath, dest, claudeDir, resolvedSource); }
  catch { warnings.push('Past conversations could not be re-linked to the new location.'); }

  return { ok: true, path: dest, warnings };
}
