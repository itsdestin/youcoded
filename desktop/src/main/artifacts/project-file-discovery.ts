// Lists the files that already exist in a project folder (merged with tracked artifacts in LIST_PROJECT). Bounded on
// every axis so a huge root cannot hang the UI; symlinks never followed.
import fs from 'fs';
import path from 'path';
import { ArtifactRecord } from '../../shared/artifacts/types';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { mapLimit } from '../map-limit';

// Every file type counts: this must be a superset of Claude-authored files.
const NOISE_FILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', '.ds_store', 'thumbs.db']);
function isNoiseFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (NOISE_FILES.has(lower)) return true;
  // A crashed import can leave its temp file behind.
  if (lower.startsWith('.youcoded-import-') && lower.endsWith('.part')) return true;
  return lower.endsWith('.map') || lower.endsWith('.min.js') || lower.endsWith('.min.css');
}

// Never walked; neither are dot-directories.
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.cache',
  'venv', '__pycache__', 'target', 'bin', 'obj', 'vendor', 'Pods', '.terraform',
  // Present when a broad root such as Home is saved.
  'AppData', 'Application Data', '$Recycle.Bin', 'System Volume Information',
]);

const MAX_FILES = 2000;     // stop collecting beyond this many docs
const MAX_DIRS = 4000;      // stop after visiting this many directories
const MAX_DEPTH = 6;        // don't descend deeper than this
const TIME_BUDGET_MS = 1500; // hard wall-clock cap regardless of tree size
const CACHE_TTL_MS = 10_000; // dedupe the hero+tab calls and rapid re-switches

export interface DiscoveryResult {
  files: ArtifactRecord[];
  truncated: boolean; // a cap was hit — the list is incomplete
}

const cache = new Map<string, { ts: number; result: DiscoveryResult }>();
// Walks under way: Projects asks for the same folder from its count and its file list at once.
const walking = new Map<string, Promise<DiscoveryResult>>();

export function invalidateDiscoveryCache(projectRoot: string): void {
  const key = canonicalize(projectRoot, null);
  cache.delete(key);
  walking.delete(key);
}

// A .git directory or file (worktrees, submodules).
async function isGitRepo(dir: string): Promise<boolean> {
  try { await fs.promises.access(path.join(dir, '.git')); return true; }
  catch { return false; }
}

/**
 * The ONE shape of a discovered (on disk, untracked) record, so a file behaves the same however it was found.
 * Pinned by tests/artifacts/resolve-artifact-path.test.ts.
 */
export function discoveredFileRecord(relPath: string, lastModified: string): ArtifactRecord {
  return {
    id: relPath,           // discovered id == canonical relative path
    path: relPath,
    kind: 'internal',
    absolutePath: null,
    lastModified,
    status: 'active',
    versions: [],
    comments: [],
    tags: [],
    discovered: true,
  };
}

// countOnly skips the file dates (most of the cost). Such a walk is never cached or shared, since a list needs the
// dates; a cached or running list walk does serve a count.
export function discoverProjectFiles(projectRoot: string, opts?: { countOnly?: boolean }): Promise<DiscoveryResult> {
  const key = canonicalize(projectRoot, null);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return Promise.resolve(hit.result);
  const running = walking.get(key);
  if (running) return running;
  if (opts?.countOnly) return walkProject(projectRoot, false);
  const walk: Promise<DiscoveryResult> = walkProject(projectRoot, true).then((result) => {
    // A walk invalidated while it ran answers its callers but is not kept.
    if (walking.get(key) === walk) { walking.delete(key); cache.set(key, { ts: Date.now(), result }); }
    return result;
  });
  walking.set(key, walk);
  return walk;
}

async function walkProject(projectRoot: string, withDates: boolean): Promise<DiscoveryResult> {
  const now = Date.now();
  const files: ArtifactRecord[] = [];
  let dirs = 0;
  let truncated = false;
  const deadline = now + TIME_BUDGET_MS;

  async function walk(dir: string, depth: number): Promise<void> {
    if (truncated || depth > MAX_DEPTH) return;
    if (Date.now() > deadline) { truncated = true; return; }
    if (++dirs > MAX_DIRS) { truncated = true; return; }

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable (permissions, gone) — skip silently
    }

    const found: Array<{ full: string; record: ArtifactRecord }> = [];
    for (const e of entries) {
      if (truncated) break;
      if (e.isSymbolicLink()) continue; // never follow symlinks — loop-safe
      const full = path.join(dir, e.name);

      if (e.isDirectory()) {
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        // Nested repos are their own trees; crawling them makes counts huge and unstable. The root is always walked. A
        // truncated scan can still differ run to run.
        if (await isGitRepo(full)) continue;
        await walk(full, depth + 1);
      } else if (e.isFile()) {
        if (isNoiseFile(e.name)) continue;
        if (files.length >= MAX_FILES) { truncated = true; break; }
        const record = discoveredFileRecord(canonicalize(full, projectRoot), '');
        files.push(record); // listed here to keep its place; dated below
        found.push({ full, record });
      }
    }
    if (withDates) await mapLimit(found, 32, async ({ full, record }) => {
      try { record.lastModified = (await fs.promises.stat(full)).mtime.toISOString(); } catch { /* leave blank */ }
    });
  }

  // benign: defensive; whatever was collected is still the answer.
  try { await walk(projectRoot, 0); } catch { /* return what we got */ }

  return { files, truncated };
}
