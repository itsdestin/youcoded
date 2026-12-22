// Backup, mutate, atomic replace, verify and roll back: the one write path for a Word or Excel file.
import { promises as fs } from 'fs';
import { createHash } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import JSZip from 'jszip';
import { introducesUndeclaredPrefix } from './xml-text-safety';
import { atomicWrite } from '../atomic-write';

export type PipelineError = 'read-failed' | 'backup-failed' | 'write-failed' | 'verify-failed' | 'file-open-elsewhere';

/** Every name Word/Excel may give the lock ("owner") file. Word drops the first one or two characters
 *  of a longer name (`Report2024.docx` -> `~$port2024.docx`); Excel keeps the whole name. A false match
 *  only asks the person to close a file, never overwrites. */
function officeOwnerFilePaths(absolutePath: string): string[] {
  const dir = path.dirname(absolutePath);
  const name = path.basename(absolutePath);
  const forms = new Set([name, name.slice(1), name.slice(2)].filter((n) => n.length > 0));
  return [...forms].map((n) => path.join(dir, `~$${n}`));
}
function libreOfficeLockFilePath(absolutePath: string): string {
  return path.join(path.dirname(absolutePath), `.~lock.${path.basename(absolutePath)}#`);
}

/** True when a Word/Excel or LibreOffice lock file sits beside the target: that program's next save
 *  would overwrite this write. False proves nothing (a program may hold a file without a lock file). */
async function isFileOpenElsewhere(absolutePath: string): Promise<boolean> {
  for (const candidate of [...officeOwnerFilePaths(absolutePath), libreOfficeLockFilePath(absolutePath)]) {
    try {
      await fs.access(candidate);
      return true;
    } catch {
      /* doesn't exist — check the other convention */
    }
  }
  return false;
}

// Outside every project: a folder inside one would be committed or cloud-synced with it.
const BACKUP_DIR = path.join(os.homedir(), '.claude', 'youcoded-doc-backups');

/** One rolling backup per source file (the name hashes its path), overwritten by the next write. */
export function backupPathFor(absolutePath: string, backupSuffix: string): string {
  const hash = createHash('sha256').update(absolutePath).digest('hex').slice(0, 20);
  return path.join(BACKUP_DIR, `${hash}${backupSuffix}`);
}

/** `ErrorResult` is any `{ok:false}` shape, so a format can carry extra fields on some errors. Callers
 *  name both type arguments; pass `{}` (not `Record<string, never>`) when there is no extra ok field. */
export type MutateFn<Extra extends Record<string, unknown>, ErrorResult extends { ok: false }> = (
  currentBytes: Buffer
) => Promise<({ ok: true; bytes: Buffer } & Extra) | ErrorResult>;

/** One write at a time per file, within this process. */
const writeLocks = new Map<string, Promise<unknown>>();

function withWriteLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prior = writeLocks.get(lockKey) ?? Promise.resolve();
  const settled = prior.then(fn, fn);
  // Chain a NEVER-REJECTING tracker so one failed mutation doesn't poison the
  // lock for the next caller — `settled` itself (returned below) still
  // carries this call's own real outcome, including a rejection.
  writeLocks.set(
    lockKey,
    settled.then(
      () => undefined,
      () => undefined
    )
  );
  return settled;
}

/** Runs `mutate` under the file's lock. When `verify` returns false or throws, the original bytes are
 *  put back, so the file is always either the new version or exactly what it was. */
export async function writeFileMutation<Extra extends Record<string, unknown>, ErrorResult extends { ok: false }>(
  absolutePath: string,
  backupSuffix: string,
  mutate: MutateFn<Extra, ErrorResult>,
  // `originalBytes` lets a check judge only what this write changed, not damage the file arrived with.
  verify: (newBytes: Buffer, extra: Extra, originalBytes: Buffer) => Promise<boolean>
): Promise<({ ok: true } & Extra) | ErrorResult | { ok: false; error: PipelineError }> {
  return withWriteLock(absolutePath, async () => {
    // Before anything is read or backed up.
    if (await isFileOpenElsewhere(absolutePath)) {
      return { ok: false, error: 'file-open-elsewhere' };
    }

    let originalBytes: Buffer;
    try {
      originalBytes = await fs.readFile(absolutePath);
    } catch {
      return { ok: false, error: 'read-failed' };
    }

    const mutated = await mutate(originalBytes);
    if (!mutated.ok) return mutated;
    const { bytes: newBytes, ...extraRest } = mutated;
    const extra = extraRest as unknown as Extra;

    const backupPath = backupPathFor(absolutePath, backupSuffix);
    try {
      // Security: a copy of a private document must not be readable by others. The chmods tighten a
      // folder or copy that already exists; a filesystem that refuses them must not stop the save.
      await fs.mkdir(path.dirname(backupPath), { recursive: true, mode: 0o700 });
      await fs.chmod(path.dirname(backupPath), 0o700).catch(() => {}); // benign: refused by some network filesystems
      await fs.writeFile(backupPath, originalBytes, { mode: 0o600 });
      await fs.chmod(backupPath, 0o600).catch(() => {}); // benign: refused by some network filesystems
    } catch {
      return { ok: false, error: 'backup-failed' };
    }

    // Atomic replace, never a direct overwrite; keeps the file's permissions and follows a symlink.
    try {
      await atomicWrite(absolutePath, newBytes, { fsync: true });
    } catch {
      try {
        await fs.unlink(backupPath);
      } catch {
        /* best-effort — the real target was never touched either way */
      }
      return { ok: false, error: 'write-failed' };
    }

    // Verify, with AUTOMATIC ROLLBACK on failure.
    let verified: boolean;
    try {
      verified = (await xmlPartsStayWellFormed(newBytes, originalBytes)) && (await verify(newBytes, extra, originalBytes));
    } catch {
      verified = false;
    }
    if (!verified) {
      // Restored from memory, never by renaming the backup: a rename cannot cross drives (another disk,
      // a USB stick, a network share) and would leave the rejected file in place.
      try {
        await atomicWrite(absolutePath, originalBytes, { fsync: true });
      } catch {
        /* backup at backupPath still holds the original bytes */
      }
      return { ok: false, error: 'verify-failed' };
    }
    return { ok: true, ...extra };
  });
}

/** JSZip's internal per-entry record for an archive it LOADED — the same
 *  internal zip-size-guard.ts already relies on for `uncompressedSize`. */
interface LoadedEntryData {
  _data?: { crc32?: number; uncompressedSize?: number };
}

const XML_PART_RE = /\.(xml|rels|vml)$/i;

/** The XML parser writes an undeclared namespace prefix without complaint and reads it back happily,
 *  while Word and Excel call such a file damaged. So every changed XML part is checked against its
 *  original, which also excuses damage the file already had. */
async function xmlPartsStayWellFormed(newBytes: Buffer, originalBytes: Buffer): Promise<boolean> {
  let after: JSZip;
  try {
    after = await JSZip.loadAsync(newBytes);
  } catch {
    // Not an archive at all: nothing here to judge. Each format's own verify
    // already refuses bytes it cannot open.
    return true;
  }
  let before: JSZip | null;
  try {
    before = await JSZip.loadAsync(originalBytes);
  } catch {
    before = null;
  }
  for (const name of Object.keys(after.files)) {
    const entry = after.files[name];
    if (entry.dir || !XML_PART_RE.test(name)) continue;
    const original = before?.file(name) ?? null;
    const a = (entry as unknown as LoadedEntryData)._data;
    const b = original ? (original as unknown as LoadedEntryData)._data : undefined;
    if (a && b && a.crc32 !== undefined && a.crc32 === b.crc32 && a.uncompressedSize === b.uncompressedSize) continue;
    const [afterXml, beforeXml] = await Promise.all([
      entry.async('string'),
      original ? original.async('string') : Promise.resolve(null),
    ]);
    if (introducesUndeclaredPrefix(beforeXml, afterXml)) return false;
  }
  return true;
}
