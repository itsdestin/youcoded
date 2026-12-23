import { promises as fs, constants as fsConstants } from 'fs';
import { join, dirname, extname, basename, relative, isAbsolute, resolve, sep } from 'path';
import { ProjectSidecar, ArtifactRecord } from '../../shared/artifacts/types';
import { newArtifactId, newVersionId } from '../../shared/artifacts/ulid';
import { SIDECAR_SCHEMA_VERSION } from '../../shared/artifacts/types';
import { casWrite, CAS_REPLACE_ANY, renameReplacing, type CasExpectation } from './cas-write';
import { migrateRelativeExternals } from '../../shared/artifacts/migrate-relative-externals';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { authorizeArtifactWrite, isAbsoluteRecorded, judgeRelativeRecord } from './write-authorization';
import { readFolders } from '../saved-folders';
import { pruneVersions } from '../../shared/artifacts/version-retention';

const SIDECAR_RELATIVE = '.youcoded/artifacts.json';

export type ReadResult = ProjectSidecar | null | { corrupted: true };

export async function readSidecar(projectRoot: string): Promise<ReadResult> {
  const path = join(projectRoot, SIDECAR_RELATIVE);
  let raw: string;
  try {
    raw = await fs.readFile(path, 'utf8');
  } catch (e: any) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    return JSON.parse(raw) as ProjectSidecar;
  } catch {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    await fs.copyFile(path, `${path}.bak.${ts}`);
    return { corrupted: true };
  }
}

// Parsed sidecars can be many MB and are read in bursts; a parse per reader has run main out of memory.
// readSidecarShared keeps ONE copy per project (checked by stat) and it is READ-ONLY: a caller that mutates and writes
// back uses readSidecar for a private copy.

export const SIDECAR_CACHE_IDLE_MS = 60_000;

interface SharedSidecar {
  // ino + ctime are in the key so another process's atomic replace with equal size and mtime is still seen.
  ino: number;
  ctimeMs: number;
  mtimeMs: number;
  size: number;
  value: ReadResult;
  idleTimer: NodeJS.Timeout;
}
const sharedSidecars = new Map<string, SharedSidecar>();
const sharedInFlight = new Map<string, Promise<ReadResult>>();

function sidecarPath(projectRoot: string): string {
  return join(projectRoot, SIDECAR_RELATIVE);
}

type StatKey = { mtimeMs: number; size: number; ino: number; ctimeMs: number };
const sameStat = (a: StatKey, b: StatKey) => a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino && a.ctimeMs === b.ctimeMs;

function retain(path: string, stat: StatKey, value: ReadResult): void {
  const prev = sharedSidecars.get(path);
  if (prev) clearTimeout(prev.idleTimer);
  const idleTimer = setTimeout(() => {
    // Only drop what this timer was armed for.
    if (sharedSidecars.get(path)?.idleTimer === idleTimer) sharedSidecars.delete(path);
  }, SIDECAR_CACHE_IDLE_MS);
  idleTimer.unref?.();
  sharedSidecars.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, ctimeMs: stat.ctimeMs, value, idleTimer });
}

function touch(entry: SharedSidecar): void {
  entry.idleTimer.refresh();
}

/** Read-only, shared parsed copy; see the contract above. */
export async function readSidecarShared(projectRoot: string): Promise<ReadResult> {
  const path = sidecarPath(projectRoot);
  let stat: StatKey;
  try {
    stat = await fs.stat(path);
  } catch (e: any) {
    if (e.code === 'ENOENT') {
      const prev = sharedSidecars.get(path);
      if (prev) { clearTimeout(prev.idleTimer); sharedSidecars.delete(path); }
      return null;
    }
    throw e;
  }
  const cached = sharedSidecars.get(path);
  if (cached && sameStat(cached, stat)) {
    touch(cached);
    return cached.value;
  }
  const inFlight = sharedInFlight.get(path);
  if (inFlight) return inFlight;
  const p = (async () => {
    // Keyed on the PRE-read stat: keying on a post-read one could pin stale content under a fresh key.
    const value = await readSidecar(projectRoot);
    retain(path, stat, value);
    return value;
  })();
  sharedInFlight.set(path, p);
  try {
    return await p;
  } finally {
    sharedInFlight.delete(path);
  }
}

/** Enough of the file's head to find updatedAt. */
const HEAD_PROBE_BYTES = 4096;

async function seedSharedSidecar(projectRoot: string, value: ProjectSidecar): Promise<void> {
  const path = sidecarPath(projectRoot);
  try {
    // Seed only if the file is still ours and does not move while we look; otherwise another process's write would be
    // keyed to our content.
    const before = await fs.stat(path);
    const fh = await fs.open(path, 'r');
    let head = '';
    try {
      // A long project name can push updatedAt past the first probe.
      for (const size of [HEAD_PROBE_BYTES, 64 * 1024]) {
        const buf = Buffer.alloc(size);
        const { bytesRead } = await fh.read(buf, 0, size, 0);
        head = buf.subarray(0, bytesRead).toString('utf8');
        if (extractUpdatedAt(head) !== undefined || bytesRead < size) break;
      }
    } finally { await fh.close(); }
    const after = await fs.stat(path);
    if (extractUpdatedAt(head) === value.updatedAt && sameStat(before, after)) retain(path, after, value);
    else evictShared(path);
  } catch {
    // Not fatal — the next reader parses from disk.
  }
}

function evictShared(path: string): void {
  const prev = sharedSidecars.get(path);
  if (prev) { clearTimeout(prev.idleTimer); sharedSidecars.delete(path); }
  sharedInFlight.delete(path);
}

/** Tests only: drop every shared copy and timer. */
export function _resetSidecarCacheForTests(): void {
  for (const e of sharedSidecars.values()) clearTimeout(e.idleTimer);
  sharedSidecars.clear();
  sharedInFlight.clear();
}

/**
 * The CAS comparand without parsing. updatedAt is a top-level-only key, so the first match is right. undefined = not
 * in this text (casWrite then retries with the whole file).
 */
function extractUpdatedAt(json: string): string | undefined {
  return /"updatedAt"\s*:\s*"([^"]*)"/.exec(json)?.[1];
}

/**
 * updatedAt is the CAS comparand at millisecond resolution, so each write must move it strictly forward; otherwise a
 * stale reader still matches and clobbers (ABA). Compared as parsed times because Android's Instant.toString() drops
 * trailing zeros.
 */
function bumpPastExpected(candidate: string, expected: CasExpectation): string {
  if (expected === null || expected === CAS_REPLACE_ANY) return candidate;
  const expMs = Date.parse(expected);
  const candMs = Date.parse(candidate);
  if (Number.isNaN(expMs) || Number.isNaN(candMs)) return candidate;
  if (candMs > expMs) return candidate;
  return new Date(expMs + 1).toISOString();
}

export async function writeSidecar(
  projectRoot: string,
  expectedUpdatedAt: CasExpectation,
  next: ProjectSidecar
): Promise<{ committed: boolean }> {
  const path = join(projectRoot, SIDECAR_RELATIVE);
  // Here so every sidecar writer inherits it. Mutates next: after a CAS conflict it holds a timestamp that was never
  // written, so a retry must re-read.
  next.updatedAt = bumpPastExpected(next.updatedAt, expectedUpdatedAt);
  // Compact on purpose (size and speed); nothing line-diffs or hand-reads this file.
  const json = JSON.stringify(next);
  const result = await casWrite(
    path,
    expectedUpdatedAt,
    json,
    // extractUpdatedAt goes in even for a null expectation; casWrite decides what to do.
    extractUpdatedAt
  );
  // What we wrote is the on-disk state: seed it for the readers that follow.
  if (result.committed) await seedSharedSidecar(projectRoot, next);
  // A refused write means our cached copy is stale.
  else evictShared(path);
  return { committed: result.committed };
}

const MAX_RETRIES = 5;

/**
 * Which record does this (kind, path, absolutePath) name? An external's path is only its file name, so it is keyed on
 * its full location (relative ones resolved against projectRoot, so a replay still matches a repaired record).
 * Lowercased where the file system ignores case.
 */
export function recordIdentityKey(
  rec: { kind: string; path: string; absolutePath?: string | null },
  projectRoot: string,
): string {
  if (rec.kind === 'external' && rec.absolutePath) {
    const abs = isAbsoluteRecorded(rec.absolutePath) ? rec.absolutePath : join(projectRoot, rec.absolutePath);
    const canon = canonicalize(abs, null);
    return `external\0${CASE_INSENSITIVE_FS ? canon.toLowerCase() : canon}`;
  }
  return `${rec.kind}\0${rec.path}`;
}
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

export interface AppendVersionInput {
  path: string;            // canonical
  kind: 'internal' | 'external';
  absolutePath: string | null;
  sessionId: string;
  type: 'create' | 'edit' | 'delete' | 'read' | 'delivered';
  author: 'agent' | 'user';
  /** Transcript tool_use id: with sessionId, the dedupe key. Unset = always append. */
  toolUseId?: string;
  /** Conversation id when it differs from sessionId (see VersionEvent.conversationId). */
  conversationId?: string;
  /** See VersionEvent.comment. */
  comment?: boolean;
}

export interface AppendVersionResult {
  committed: boolean;
  artifactId: string | null;
  /** Already recorded; nothing was written. */
  deduped?: boolean;
}

/**
 * Appends are queued per project and applied in one read/write cycle: one cycle per call ran main out of memory when a
 * long transcript was replayed. Other processes are handled by the CAS retry.
 */
interface PendingAppend {
  input: AppendVersionInput;
  resolve: (r: AppendVersionResult) => void;
  reject: (e: unknown) => void;
}
interface ProjectQueue {
  projectId: string;
  projectName: string;
  pending: PendingAppend[];
  /** Run between append batches, never beside one. */
  jobs: Array<() => Promise<void>>;
  draining: boolean;
}
const appendQueues = new Map<string, ProjectQueue>();

export function appendVersion(
  projectRoot: string,
  projectId: string,
  projectName: string,
  input: AppendVersionInput
): Promise<AppendVersionResult> {
  return new Promise<AppendVersionResult>((resolve, reject) => {
    let q = appendQueues.get(projectRoot);
    if (!q) {
      q = { projectId, projectName, pending: [], jobs: [], draining: false };
      appendQueues.set(projectRoot, q);
    }
    q.projectId = projectId;
    q.projectName = projectName;
    q.pending.push({ input, resolve, reject });
    if (!q.draining) void drainAppendQueue(projectRoot, q);
  });
}

/**
 * Run job on this project's append queue so the two never interleave. The job must NOT call appendVersion (it would
 * wait on itself).
 */
export function enqueueMaintenance<T>(projectRoot: string, job: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let q = appendQueues.get(projectRoot);
    if (!q) {
      q = { projectId: '', projectName: '', pending: [], jobs: [], draining: false };
      appendQueues.set(projectRoot, q);
    }
    q.jobs.push(async () => { try { resolve(await job()); } catch (e) { reject(e); } });
    if (!q.draining) void drainAppendQueue(projectRoot, q);
  });
}

export function isAppendQueueIdle(projectRoot: string): boolean {
  return !appendQueues.has(projectRoot);
}

async function drainAppendQueue(projectRoot: string, q: ProjectQueue): Promise<void> {
  q.draining = true;
  try {
    while (q.pending.length > 0 || q.jobs.length > 0) {
      // Appends first; a job runs only when none is waiting.
      if (q.pending.length === 0) { await q.jobs.shift()!(); continue; }
      const batch = q.pending.splice(0);
      let results: AppendVersionResult[];
      try {
        results = await appendVersionsDirect(
          projectRoot, q.projectId, q.projectName, batch.map((b) => b.input)
        );
      } catch (e) {
        for (const b of batch) b.reject(e);
        continue;
      }
      batch.forEach((b, i) => b.resolve(results[i]));
    }
  } finally {
    q.draining = false;
    // Nothing async runs between the loop exit and here, so dropping the entry is safe.
    if (q.pending.length === 0 && q.jobs.length === 0) appendQueues.delete(projectRoot);
  }
}

/** One read/apply-all/CAS-write cycle; results[i] answers inputs[i]. Production goes through appendVersion. */
export async function appendVersionsDirect(
  projectRoot: string,
  projectId: string,
  projectName: string,
  inputs: AppendVersionInput[]
): Promise<AppendVersionResult[]> {
  if (inputs.length === 0) return [];
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    // The shared copy avoids a parse per cycle. It is read-only, so edits below are copy-on-write.
    const current = await readSidecarShared(projectRoot);
    let sidecar: ProjectSidecar;
    let expectedUpdatedAt: CasExpectation;
    if (current === null || 'corrupted' in current) {
      const now = new Date().toISOString();
      sidecar = {
        $schema: SIDECAR_SCHEMA_VERSION,
        projectId,
        name: projectName,
        createdAt: now,
        updatedAt: now,
        artifacts: [],
        manualExcludes: [],
        manualIncludes: [],
      };
      // null refuses the write if a sidecar appeared meanwhile; a corrupt file is replaced on purpose.
      expectedUpdatedAt = current === null ? null : CAS_REPLACE_ANY;
    } else {
      sidecar = { ...current, artifacts: current.artifacts.slice() };
      expectedUpdatedAt = sidecar.updatedAt;
    }

    // Identity -> position; the first match wins.
    const slotOf = new Map<string, number>();
    sidecar.artifacts.forEach((a, i) => { const k = recordIdentityKey(a, projectRoot); if (!slotOf.has(k)) slotOf.set(k, i); });
    const owned = new Set<ArtifactRecord>();
    const own = (rec: ArtifactRecord, slot: number): ArtifactRecord => {
      if (owned.has(rec) || current === null || 'corrupted' in current) return rec;
      const copy = { ...rec, versions: rec.versions.slice() };
      sidecar.artifacts[slot] = copy;
      owned.add(copy);
      return copy;
    };

    const results: AppendVersionResult[] = [];
    let changed = false;
    for (const input of inputs) {
      const key = recordIdentityKey(input, projectRoot);
      const slot = slotOf.get(key);
      let existing = slot === undefined ? undefined : sidecar.artifacts[slot];
      // Never dedupe on toolUseId alone.
      if (
        existing &&
        input.toolUseId &&
        existing.versions.some(
          (v) => v.sessionId === input.sessionId && v.toolUseId === input.toolUseId
        )
      ) {
        results.push({ committed: true, artifactId: existing.id, deduped: true });
        continue;
      }
      const now = new Date().toISOString();
      const versionEvent = {
        id: newVersionId(),
        ts: now,
        sessionId: input.sessionId,
        type: input.type,
        author: input.author,
        ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
        ...(input.comment ? { comment: true } : {}),
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      };
      let artifactId: string;
      if (existing) {
        existing = own(existing, slot!);
        existing.versions.push(versionEvent);
        // 'read' and 'delivered' are not modifications: they must not reorder "recently modified".
        if (input.type !== 'read' && input.type !== 'delivered') existing.lastModified = now;
        existing.status = input.type === 'delete' ? 'deleted' : 'active';
        artifactId = existing.id;
      } else {
        artifactId = newArtifactId();
        const fresh: ArtifactRecord = {
          id: artifactId,
          path: input.path,
          kind: input.kind,
          absolutePath: input.absolutePath,
          lastModified: now,
          status: input.type === 'delete' ? 'deleted' : 'active',
          versions: [versionEvent],
          comments: [],
          tags: [],
        };
        slotOf.set(key, sidecar.artifacts.length);
        sidecar.artifacts.push(fresh);
        owned.add(fresh);
      }
      changed = true;
      results.push({ committed: true, artifactId });
    }

    // All duplicates: leave the file byte-identical. A rebuild over a corrupt file must still be written.
    if (!changed && typeof expectedUpdatedAt === 'string') return results;

    // Retention runs in the writer, so an oversized sidecar heals on its next write with no migration. Below the
    // dedupe return on purpose. Copy-on-write; policy in shared/artifacts/version-retention.ts.
    const nowMs = Date.now();
    sidecar.artifacts.forEach((rec, i) => {
      const pruned = pruneVersions(rec.versions, nowMs);
      if (pruned !== rec.versions) sidecar.artifacts[i] = { ...rec, versions: pruned };
    });

    sidecar.updatedAt = new Date().toISOString();
    const result = await writeSidecar(projectRoot, expectedUpdatedAt, sidecar);
    if (result.committed) return results;
    await sleep(10 * (attempt + 1));
  }
  return inputs.map(() => ({ committed: false, artifactId: null }));
}

/**
 * Removes the tracking record, never the file. Not permanent: a later edit re-creates it (manualExcludes is the
 * opt-out).
 */
export async function removeArtifactRecord(
  projectRoot: string,
  artifactId: string
): Promise<{ ok: boolean; error?: string }> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const current = await readSidecar(projectRoot);
    if (current === null || 'corrupted' in current) return { ok: false, error: 'sidecar-missing' };
    const idx = current.artifacts.findIndex((a) => a.id === artifactId);
    if (idx === -1) return { ok: false, error: 'artifact-not-found' };
    const expectedUpdatedAt = current.updatedAt;
    current.artifacts.splice(idx, 1);
    current.updatedAt = new Date().toISOString();
    const result = await writeSidecar(projectRoot, expectedUpdatedAt, current);
    if (result.committed) return { ok: true };
    await sleep(10 * (attempt + 1));
  }
  return { ok: false, error: 'write-conflict' };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// Roots already migrated by this process (the pass walks every record). Deliberately not persisted, so a repair
// skipped by a transient failure retries next launch.
const migrationChecked = new Set<string>();

/**
 * Repairs externals whose absolutePath is still relative (written through ../), only where judgeRelativeRecord trusts
 * the target. Needs the filesystem, so not in the pure module.
 */
export async function repairRelativeExternals(
  sidecar: ProjectSidecar,
  projectRoot: string,
  savedRoots: string[],
  home?: string,
): Promise<{ sidecar: ProjectSidecar; repaired: { from: string; to: string }[] }> {
  const repaired: { from: string; to: string }[] = [];
  const internalPaths = new Set(sidecar.artifacts.filter((a) => a.kind === 'internal').map((a) => a.path));
  const realRoot = await fs.realpath(projectRoot).catch(() => null);
  const artifacts = [];
  for (const a of sidecar.artifacts) {
    if (a.kind !== 'external' || !a.absolutePath || isAbsoluteRecorded(a.absolutePath)) { artifacts.push(a); continue; }
    const verdict = await judgeRelativeRecord(projectRoot, a.absolutePath, savedRoots, home);
    if (!verdict?.ok) { artifacts.push(a); continue; }
    const inside = realRoot ? relative(realRoot, verdict.realPath) : '';
    const rel = inside && !inside.startsWith('..') && !isAbsolute(inside) ? canonicalize(inside, null) : null;
    const next = rel && !internalPaths.has(rel)
      ? { ...a, kind: 'internal' as const, path: rel, absolutePath: null }
      : { ...a, path: basename(verdict.realPath), absolutePath: canonicalize(verdict.realPath, null) };
    if (next.kind === 'internal') internalPaths.add(next.path);
    repaired.push({ from: a.absolutePath, to: next.absolutePath ?? next.path });
    artifacts.push(next);
  }
  return { sidecar: repaired.length ? { ...sidecar, artifacts } : sidecar, repaired };
}

/**
 * Repair of relative-external records. Gated on "did anything change", not a $schema bump, which could not notice the
 * problem coming back. Not inside readSidecar: a hot path must not write.
 */
export async function runSidecarMigration(
  projectRoot: string,
  // Injectable so a test can avoid the shared saved-folders file.
  savedRootsOf: () => string[] = () => readFolders().map((f) => f.path),
  home?: string,
): Promise<{ migrated: boolean; reclassified: number; merged: number }> {
  const NOTHING = { migrated: false, reclassified: 0, merged: 0 };
  // Memo key: canonical root (callers spell it differently) plus the saved-folder list, since saving a folder can make
  // a record repairable.
  const savedRoots = savedRootsOf();
  const key = `${canonicalize(projectRoot, null)}\0${[...savedRoots].sort().join('\0')}`;
  if (migrationChecked.has(key)) return NOTHING;

  // Runs inside listing handlers, so it must never throw: a rejection would leave their spinner stuck. A failure is
  // memoized so doomed work is not repeated until next launch.
  try {
    // The app writes this file continuously, so retry a CAS conflict.
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await readSidecar(projectRoot);
      if (current === null || 'corrupted' in current) {
        migrationChecked.add(key);
        return NOTHING;
      }

      const result = migrateRelativeExternals(current, projectRoot);
      const escaped = await repairRelativeExternals(result.sidecar, projectRoot, savedRoots, home);
      if (result.reclassified === 0 && escaped.repaired.length === 0) {
        migrationChecked.add(key);   // nothing to do — don't re-scan this process
        return NOTHING;
      }

      // The only way back if the merge rule is wrong. Fixed name, so retries do not pile up backups.
      const sidecarPath = join(projectRoot, SIDECAR_RELATIVE);
      try {
        await fs.copyFile(sidecarPath, `${sidecarPath}.pre-migration.bak`, fsConstants.COPYFILE_EXCL);
      } catch (e: any) {
        if (e.code !== 'EEXIST') throw e;   // a backup already exists — keep the oldest
      }

      const next: ProjectSidecar = escaped.sidecar;
      const { committed } = await writeSidecar(projectRoot, current.updatedAt, next);
      if (committed) {
        migrationChecked.add(key);
        // Log every rewrite: over-reclassifying raises no error anywhere.
        const LIST_CAP = 20;
        const remapped = result.reclassifiedFrom.filter((r) => r.wasAbsolute).length;
        const listed = result.reclassifiedFrom.slice(0, LIST_CAP)
          .map((r) => `    ${r.from} -> ${r.to}${r.merged ? ' (merged into existing record)' : ''}${r.wasAbsolute ? ' [cross-OS remap]' : ''}`)
          .join('\n');
        const more = result.reclassifiedFrom.length > LIST_CAP ? `\n    … and ${result.reclassifiedFrom.length - LIST_CAP} more` : '';
        const escapedLines = escaped.repaired.slice(0, LIST_CAP).map((r) => `    ${r.from} -> ${r.to} [../ record, checked inside a project folder]`).join('\n');
        console.warn(
          `[artifact-store] sidecar repair in ${projectRoot}: ${result.reclassified} record(s) reclassified external -> internal`
          + ` (${result.merged} merged into an existing record, ${remapped} re-homed from an ABSOLUTE path — check those by eye).`
          + ` They now show in Project View. If any of them were never in this project, restore ${sidecarPath}.pre-migration.bak.\n`
          + listed + more
          + (escaped.repaired.length ? `\n  ${escaped.repaired.length} ../ record(s) repaired:\n${escapedLines}` : ''),
        );
        return { migrated: true, reclassified: result.reclassified + escaped.repaired.length, merged: result.merged };
      }
    }
    return NOTHING;   // three conflicts — do NOT memo; the next call retries
  } catch (err) {
    // Logged because a failed repair otherwise looks exactly like files that are gone.
    console.error('[artifact-store] runSidecarMigration failed for', projectRoot, err);
    migrationChecked.add(key);   // see the WHY block above — fail closed, don't retry every call
    return NOTHING;
  }
}

export interface RenameResult {
  ok: boolean;
  error?: string;
  newPath?: string;
}

/** Never clobbers. Null = renamed. */
async function renameOnDisk(oldAbs: string, newAbs: string): Promise<RenameResult | null> {
  if (await fs.access(newAbs).then(() => true, () => false)) {
    // On a disk that ignores capitals (Mac, Windows), "notes" → "Notes" finds the file itself.
    const stats = (p: string) => fs.lstat(p, { bigint: true });
    const itself = newAbs.toLowerCase() === oldAbs.toLowerCase()
      && await Promise.all([stats(oldAbs), stats(newAbs)])
        .then(([a, b]) => a.ino !== 0n && a.ino === b.ino && a.dev === b.dev, () => false);
    if (!itself) return { ok: false, error: 'name-taken' };
  }

  try {
    await renameReplacing(oldAbs, newAbs);
    return null;
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { ok: false, error: 'file-missing' };
    const denied = e?.code === 'EACCES' || e?.code === 'EPERM' || e?.code === 'EROFS';
    return { ok: false, error: denied ? 'permission-denied' : 'rename-failed' };
  }
}

/** A file with no record (opened from a chat link) has its relative path as its id. It is renamed
 *  behind the same write checks as a save, and gets no record. */
async function renameUnrecorded(projectRoot: string, relPath: string, baseName: string): Promise<RenameResult> {
  const root = resolve(projectRoot);
  const oldAbs = resolve(root, relPath);
  const inside = relative(root, oldAbs);
  const notFound = { ok: false, error: 'artifact-not-found' };
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return notFound;
  if (!await fs.stat(oldAbs).then((s) => s.isFile(), () => false)) return notFound;
  const newAbs = join(dirname(oldAbs), baseName + extname(oldAbs));
  const newPath = relative(root, newAbs).replace(/\\/g, '/');
  if (newAbs === oldAbs) return { ok: true, newPath };
  // No `confirmed`: a settings or dotenv file is refused under either name.
  for (const fullPath of [oldAbs, newAbs]) {
    const auth = await authorizeArtifactWrite({ projectRoot, fullPath, mustStayInRoot: true });
    if (!auth.ok) return auth.error === 'artifact-not-found' ? notFound : { ok: false, error: 'protected-path' };
  }
  return await renameOnDisk(oldAbs, newAbs) ?? { ok: true, newPath };
}

// Renames the file and updates its record. newBaseName has no extension (the old one is kept). The file is renamed
// once; only the sidecar write retries.
export async function renameArtifact(
  projectRoot: string,
  artifactId: string,
  newBaseName: string
): Promise<RenameResult> {
  const clean = newBaseName.trim();
  if (!clean || /[\\/]/.test(clean) || clean === '.' || clean === '..') {
    return { ok: false, error: 'invalid-name' };
  }

  const first = await readSidecar(projectRoot);
  if (first !== null && 'corrupted' in first) return { ok: false, error: 'sidecar-missing' };
  const a0 = first?.artifacts.find((a) => a.id === artifactId);
  if (!a0) return renameUnrecorded(projectRoot, artifactId, clean);

  const oldAbs = a0.kind === 'internal' ? join(projectRoot, a0.path) : (a0.absolutePath ?? '');
  // A relative external path would resolve against the PROCESS cwd and rename some other file.
  if (a0.kind === 'external' && !isAbsoluteRecorded(oldAbs)) return { ok: false, error: 'no-path' };
  if (!oldAbs) return { ok: false, error: 'no-path' };
  const dir = dirname(oldAbs);
  const ext = extname(a0.path); // keep the original extension
  const newFilename = clean + ext;
  const newAbs = join(dir, newFilename);
  if (newAbs === oldAbs) return { ok: true, newPath: a0.path }; // no-op (same name)

  const refused = await renameOnDisk(oldAbs, newAbs);
  if (refused) return refused;

  const relDir = a0.kind === 'internal' ? dirname(a0.path) : '';
  const newRelPath = a0.kind === 'internal'
    ? (relDir === '.' || relDir === '' ? newFilename : `${relDir.replace(/\\/g, '/')}/${newFilename}`)
    : newFilename;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const cur = await readSidecar(projectRoot);
    // The file has moved; report success even if the sidecar is gone or corrupt.
    if (cur === null || 'corrupted' in cur) return { ok: true, newPath: newRelPath };
    const art = cur.artifacts.find((a) => a.id === artifactId);
    if (!art) return { ok: true, newPath: newRelPath };

    const expectedUpdatedAt = cur.updatedAt;
    art.path = newRelPath;
    if (art.kind === 'external') art.absolutePath = newAbs.replace(/\\/g, '/');
    const now = new Date().toISOString();
    art.lastModified = now;
    cur.updatedAt = now;

    const result = await writeSidecar(projectRoot, expectedUpdatedAt, cur);
    if (result.committed) return { ok: true, newPath: newRelPath };
    await sleep(10 * (attempt + 1));
  }
  return { ok: true, newPath: newRelPath };
}
