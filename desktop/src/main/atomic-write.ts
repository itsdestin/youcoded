// A reader sees the old whole file or the new whole file, never half.
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

// A counter as well as the pid: two overlapping writes in one process must not share a temp name.
// pid keeps the dev instance and the installed app apart.
let atomicWriteSeq = 0;
// A temporary file is named after its target, cut short when the two would pass the file system's 255-byte limit.
const TMP_STEM_MAX_BYTES = 200;
export function tmpStem(targetBase: string): string {
  if (Buffer.byteLength(targetBase) <= TMP_STEM_MAX_BYTES) return targetBase;
  let head = '';
  for (const char of targetBase) {
    if (Buffer.byteLength(head + char) > TMP_STEM_MAX_BYTES - 9) break;
    head += char;
  }
  return `${head}~${createHash('sha1').update(targetBase).digest('hex').slice(0, 8)}`;
}
// Ends in `.tmp` so a watched folder ignores it (watch-hub.ts): a save must not show a second file.
const tmpPathFor = (target: string) =>
  path.join(path.dirname(target), `${tmpStem(path.basename(target))}.tmp.${process.pid}.${atomicWriteSeq++}.tmp`);

// Windows refuses a rename onto a file that another rename or a virus scanner has open at that
// instant; it succeeds a few milliseconds later.
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
async function renameOverTarget(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await fs.promises.rename(from, to); return; }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 8 || !code || !RENAME_RETRY_CODES.has(code)) throw err;
      await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
    }
  }
}

// The caller cannot await, so this blocks: 90 ms at most.
function renameOverTargetSync(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 3 || !code || !RENAME_RETRY_CODES.has(code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
    }
  }
}

// Renaming over the path itself would turn a symlinked settings file into a plain one, and a new
// temp file has the default mode, so both are taken from the file being replaced.
function existing(target: string, mode?: number): { target: string; mode?: number } {
  try {
    const kept = fs.statSync(target).mode & 0o777;
    return { target: fs.realpathSync(target), mode: mode ?? kept };
  } catch {
    return { target, mode }; // benign: no file yet, so there is nothing to keep
  }
}

// The async writer's form: it runs on busy paths, so it must not block.
async function existingAsync(target: string, mode?: number, followLinks = true): Promise<{ target: string; mode?: number }> {
  try {
    const kept = (await fs.promises.stat(target)).mode & 0o777;
    return { target: followLinks ? await fs.promises.realpath(target) : target, mode: mode ?? kept };
  } catch {
    return { target, mode }; // benign: no file yet, so there is nothing to keep
  }
}

// A network or FUSE folder can refuse chmod. A mode that was only being kept is then given up, so the
// save still happens; a mode the caller asked for is a privacy promise, so the write fails.
const giveUpKeptMode = (asked: number | undefined) => (err: unknown): void => {
  if (asked !== undefined) throw err;
};

/** Atomic write via temp file + rename; creates the folder, and a failed write removes its temp file.
 *  Mode bits are passed at creation AND chmod'ed: the umask and some filesystems alter the former.
 *  `opts.fsync` flushes file and folder, for documents the person cannot regenerate.
 *  A linked file is written through; `followLinks: false` replaces the link instead. */
export async function atomicWrite(path_: string, content: string | Uint8Array, opts?: { mode?: number; fsync?: boolean; followLinks?: boolean }): Promise<void> {
  const { target, mode } = await existingAsync(path_, opts?.mode, opts?.followLinks);
  const tmpPath = tmpPathFor(target);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  try {
    if (opts?.fsync) {
      // One handle for write and flush: a read-only mode would refuse a second open for writing.
      const fh = await fs.promises.open(tmpPath, 'w', mode);
      try {
        await fh.writeFile(content);
        if (mode !== undefined && process.platform !== 'win32') await fh.chmod(mode).catch(giveUpKeptMode(opts.mode));
        await fh.sync();
      } finally {
        await fh.close();
      }
    } else {
      await fs.promises.writeFile(tmpPath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
      if (mode !== undefined && process.platform !== 'win32') await fs.promises.chmod(tmpPath, mode).catch(giveUpKeptMode(opts?.mode));
    }
    await renameOverTarget(tmpPath, target);
  } catch (err) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  if (opts?.fsync) await syncDirectory(path.dirname(target));
}

// The rename itself is durable only once the folder is flushed. Not possible on Windows.
async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await fs.promises.open(dir, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  } catch {
    // benign: unsupported on this platform or filesystem, and the write has already succeeded
  }
}

/** atomicWrite for callers that must stay synchronous. */
export function atomicWriteSync(path_: string, content: string, opts?: { mode?: number }): void {
  const { target, mode } = existing(path_, opts?.mode);
  const tmpPath = tmpPathFor(target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(tmpPath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
    if (mode !== undefined && process.platform !== 'win32') {
      try { fs.chmodSync(tmpPath, mode); } catch (err) { giveUpKeptMode(opts?.mode)(err); }
    }
    renameOverTargetSync(tmpPath, target);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}
