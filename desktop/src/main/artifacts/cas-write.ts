import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { basename, dirname, join } from 'path';

export interface CasResult {
  committed: boolean;
  actualUpdatedAt: string | null;
}

/** Distinct from null ("the file must not exist") so that forgetting a value refuses the write rather than clobbering. */
export const CAS_REPLACE_ANY = Symbol('cas-replace-any');

/** string: this updatedAt. null: no file at all. CAS_REPLACE_ANY: replace whatever is there. */
export type CasExpectation = string | null | typeof CAS_REPLACE_ANY;

const LOCK_RETRY_MS = 10;
const LOCK_MAX_WAIT_MS = 3000;
const LOCK_STALE_MS = 30_000;

/** mkdir lock (atomic on POSIX and NTFS) shared by casWrite and mutateFileUnderLock. False on timeout. */
async function acquireLock(lock: string, maxWaitMs: number = LOCK_MAX_WAIT_MS): Promise<boolean> {
  const start = Date.now();
  while (true) {
    try {
      await fs.mkdir(lock);
      return true; // Lock acquired
    } catch (e: any) {
      // On NTFS a mkdir racing the lock's removal gives EPERM/EACCES/EBUSY: also contention.
      const contention =
        e.code === 'EEXIST' || e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY';
      if (!contention) throw e;
      // Break a lock its holder left behind by crashing.
      try {
        const stat = await fs.stat(lock);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          // One waiter at a time may break, re-checking staleness first, or a slow one deletes a fresh lock.
          const guard = lock + '.break';
          let haveGuard = false;
          try {
            await fs.mkdir(guard);
            haveGuard = true;
          } catch {
            try {
              const g = await fs.stat(guard);
              if (Date.now() - g.mtimeMs > LOCK_STALE_MS) await fs.rm(guard, { recursive: true, force: true });
            } catch { /* benign: the guard vanished on its own, so there is nothing left to clear */ }
          }
          if (haveGuard) {
            try {
              const again = await fs.stat(lock);
              if (Date.now() - again.mtimeMs > LOCK_STALE_MS) {
                await fs.rm(lock, { recursive: true, force: true });
              }
            } catch { /* benign: the stale lock is already gone, which is the outcome we wanted */ }
            finally {
              await fs.rm(guard, { recursive: true, force: true });
            }
            continue;
          }
        }
      } catch {
      }
      if (Date.now() - start > maxWaitMs) {
        return false;
      }
      await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
    }
  }
}

// Orphaned tmp files never get overwritten and would sync to other devices, so writes sweep old ones. Old enough that
// a live write is never swept.
const STALE_TMP_MS = 60 * 60 * 1000;

// A temporary file is named after its target, cut short when the two would pass the file system's 255-byte limit.
const TMP_STEM_MAX_BYTES = 200;
function tmpStem(targetBase: string): string {
  if (Buffer.byteLength(targetBase) <= TMP_STEM_MAX_BYTES) return targetBase;
  let head = '';
  for (const char of targetBase) {
    if (Buffer.byteLength(head + char) > TMP_STEM_MAX_BYTES - 9) break;
    head += char;
  }
  return `${head}~${createHash('sha1').update(targetBase).digest('hex').slice(0, 8)}`;
}

/** pid+time name: two processes must not share a tmp file. */
export function tmpPathFor(target: string): string {
  return join(dirname(target), `${tmpStem(basename(target))}.${process.pid}.${Date.now()}.tmp`);
}

/** Never fails the write it precedes. Exported for other writers using the same tmp shape. */
export async function sweepStaleTmp(dir: string, targetBase: string): Promise<void> {
  try {
    // Only this target's tmp files, never another's or the .lock dirs.
    const prefix = `${tmpStem(targetBase)}.`;
    const now = Date.now();
    for (const name of await fs.readdir(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
      const full = join(dir, name);
      try {
        if (now - (await fs.stat(full)).mtimeMs > STALE_TMP_MS) await fs.unlink(full);
      } catch { /* vanished or unreadable — nothing to sweep */ }
    }
  } catch { /* dir unreadable — skip the sweep entirely */ }
}

// On Windows a rename fails briefly while a reader, antivirus or sync has the target open, so retry. On POSIX the same
// error is real.
const RENAME_RETRY_DELAYS_MS = [20, 50, 100, 200, 400];

// shouldAbort is checked before each retry, so a save that quit has given up on cannot land late.
export async function renameReplacing(
  tmp: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
  shouldAbort?: () => boolean,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, target);
      return;
    } catch (e: any) {
      const transient = platform === 'win32' && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY');
      if (!transient || attempt >= RENAME_RETRY_DELAYS_MS.length || shouldAbort?.()) throw e;
      await new Promise((r) => setTimeout(r, RENAME_RETRY_DELAYS_MS[attempt]));
      if (shouldAbort?.()) throw e;
    }
  }
}

async function atomicWrite(target: string, content: string): Promise<void> {
  await sweepStaleTmp(dirname(target), basename(target));
  const tmp = tmpPathFor(target);
  try {
    await fs.writeFile(tmp, content, 'utf8');
    const fh = await fs.open(tmp, 'r+');
    await fh.sync();
    await fh.close();
    await renameReplacing(tmp, target);
  } catch (e) {
    try { await fs.unlink(tmp); } catch { /* already gone */ }
    throw e;
  }
}

/**
 * Read-modify-write entirely inside the lock, for files with no version field; two app instances share ~/.claude.
 * mutate gets null for a missing file and returns null to skip. False = lock timeout.
 */
export async function mutateFileUnderLock(
  target: string,
  // May be async so a mutator needing fs does not have to block.
  mutate: (onDisk: string | null) => string | null | Promise<string | null>,
  // Bounded/fatal-decoding readers must also run inside the lock.
  readCurrent?: (target: string) => Promise<string | null>,
  // Lets one caller wait longer than LOCK_MAX_WAIT_MS.
  opts: { maxWaitMs?: number } = {},
): Promise<boolean> {
  await fs.mkdir(dirname(target), { recursive: true });
  const lock = target + '.lock';
  if (!(await acquireLock(lock, opts.maxWaitMs))) return false;
  try {
    let onDisk: string | null = null;
    try {
      onDisk = readCurrent ? await readCurrent(target) : await fs.readFile(target, 'utf8');
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
    }
    const next = await mutate(onDisk);
    if (next !== null) await atomicWrite(target, next);
    return true;
  } finally {
    await fs.rm(lock, { recursive: true, force: true });
  }
}

// Try a bounded head before reading the whole file; fall back if the extractor finds nothing or throws.
const HEAD_PROBE_BYTES = 4096;

async function readComparand(
  target: string,
  extract: (json: string) => string | undefined
): Promise<string | undefined> {
  const handle = await fs.open(target, 'r');
  let head: string;
  let complete: boolean;
  try {
    const buf = Buffer.alloc(HEAD_PROBE_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEAD_PROBE_BYTES, 0);
    head = buf.subarray(0, bytesRead).toString('utf8');
    complete = bytesRead < HEAD_PROBE_BYTES;
  } finally {
    await handle.close();
  }
  if (complete) return extract(head); // the head IS the file — nothing to fall back to
  try {
    const fromHead = extract(head);
    if (fromHead !== undefined) return fromHead;
  } catch {
  }
  return extract(await fs.readFile(target, 'utf8'));
}

export async function casWrite(
  target: string,
  expectedUpdatedAt: CasExpectation,
  content: string,
  extractUpdatedAt?: (json: string) => string | undefined
): Promise<CasResult> {
  const lock = target + '.lock';
  await fs.mkdir(dirname(target), { recursive: true });

  if (!(await acquireLock(lock))) {
    return { committed: false, actualUpdatedAt: null };
  }

  try {
    // A creating writer only needs to know nothing is there.
    if (expectedUpdatedAt === null) {
      try {
        await fs.stat(target);
        // Someone else created it: refuse, and the caller merges on retry.
        return { committed: false, actualUpdatedAt: null };
      } catch (e: any) {
        if (e.code !== 'ENOENT') throw e;
      }
    } else if (extractUpdatedAt && expectedUpdatedAt !== CAS_REPLACE_ANY) {
      try {
        const actual = await readComparand(target, extractUpdatedAt);
        if (actual !== expectedUpdatedAt) {
          return { committed: false, actualUpdatedAt: actual ?? null };
        }
      } catch (e: any) {
        if (e.code !== 'ENOENT') throw e;
        // The file this writer was amending is gone.
        return { committed: false, actualUpdatedAt: null };
      }
    }

    await atomicWrite(target, content);

    return { committed: true, actualUpdatedAt: null };
  } finally {
    await fs.rm(lock, { recursive: true, force: true });
  }
}
