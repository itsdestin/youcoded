// atomic-write.ts — write a file so a reader sees the old whole file or the new whole file, never half.
//
// WHY (2026-09-30 one-core R3-7): the async temp-file-and-rename helper lived privately in sync-state.ts,
// and ipc/model.ts wrote a second copy of it (R3-6 review). One shared helper now; sync-state and the
// model preference both call it. The per-file "one write at a time, in the order asked" queue the model
// preference needs stays in model.ts: that is a caller policy, not part of the write.
import fs from 'fs';
import path from 'path';

// WHY a per-call counter on top of the pid: `.tmp.<pid>` alone is the SAME name for every write in this
// process, so two overlapping writes to one target both write the same tmp path — the first rename moves
// it away and the second rename throws ENOENT (the cross-OS CI flake in sync-service.test.ts). pid keeps
// the dev instance and the built app apart; the counter keeps calls apart.
let atomicWriteSeq = 0;
// Ends in `.tmp` so the project watcher ignores it: a save must not show a second file.
const tmpPathFor = (target: string) => `${target}.tmp.${process.pid}.${atomicWriteSeq++}.tmp`;

// WHY a retry (Windows CI flake, 2026-10-04): on Windows a rename onto a file that another rename (or a scanner) has open at
// that instant fails with EPERM/EACCES/EBUSY and succeeds a few milliseconds later. Two overlapping writes to one target hit it
// ("two overlapping writes ... both succeed"); the same race can hit a real save. Retrying briefly is what graceful-fs does.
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
async function existingAsync(target: string, mode?: number): Promise<{ target: string; mode?: number }> {
  try {
    const kept = (await fs.promises.stat(target)).mode & 0o777;
    return { target: await fs.promises.realpath(target), mode: mode ?? kept };
  } catch {
    return { target, mode }; // benign: no file yet, so there is nothing to keep
  }
}

/** Atomic write via temp file + rename (same directory, so the same filesystem). Creates the folder.
 *  A failed write removes its temp file and rethrows.
 *
 *  Security: a new temp file gets the default 0644, so renaming it over a private file would expose
 *  it. The kept (or `opts.mode`) bits are passed at creation AND chmod'ed, because the umask removes
 *  bits at creation and some filesystems ignore the creation mode.
 *
 *  `opts.fsync`: flush the bytes before the rename (and the folder after it), so a crash cannot leave
 *  a truncated file. For documents the person cannot regenerate. */
export async function atomicWrite(path_: string, content: string | Uint8Array, opts?: { mode?: number; fsync?: boolean }): Promise<void> {
  const { target, mode } = await existingAsync(path_, opts?.mode);
  const tmpPath = tmpPathFor(target);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  try {
    if (opts?.fsync) {
      // One handle for write and flush: a read-only mode would refuse a second open for writing.
      const fh = await fs.promises.open(tmpPath, 'w', mode);
      try {
        await fh.writeFile(content);
        if (mode !== undefined && process.platform !== 'win32') await fh.chmod(mode);
        await fh.sync();
      } finally {
        await fh.close();
      }
    } else {
      await fs.promises.writeFile(tmpPath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
      if (mode !== undefined && process.platform !== 'win32') await fs.promises.chmod(tmpPath, mode);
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
    if (mode !== undefined && process.platform !== 'win32') fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, target);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}
