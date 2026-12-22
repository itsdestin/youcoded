// Where Bash spills output that does not fit inline. Its own module because guards.ts must
// recognize spill files and bash.ts imports guards.ts.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Root of every session's spill folder; one parent so the retention sweep covers them all. */
export function spillRoot(): string {
  return path.join(os.tmpdir(), 'youcoded-harness-bash-output');
}

export function spillDirFor(sessionId: string): string {
  // sessionId is never a path segment verbatim: it must not escape spillRoot().
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'unknown';
  return path.join(spillRoot(), safe);
}

// Sweep once per process, on the first spill (no timer). Here, not in bash.ts, because
// ShellRegistry's background logs share the tree and must trigger it too.
const SPILL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
let sweepScheduled = false;

/** The sweep itself; exported for tests. */
export async function sweepOldSpillFiles(): Promise<void> {
  const root = spillRoot();
  const cutoff = Date.now() - SPILL_TTL_MS;
  let sessionDirs: fs.Dirent[];
  try {
    sessionDirs = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    // No spill folder yet.
    return;
  }
  for (const d of sessionDirs) {
    if (!d.isDirectory()) continue;
    const sessDir = path.join(root, d.name);
    let files: string[] = [];
    try {
      files = await fs.promises.readdir(sessDir);
    } catch {
      continue;
    }
    for (const f of files) {
      const fp = path.join(sessDir, f);
      try {
        const st = await fs.promises.stat(fp);
        if (st.mtimeMs < cutoff) await fs.promises.unlink(fp);
      } catch {
        // Best-effort: retried on the next launch.
      }
    }
    // Remove an emptied session folder.
    try {
      const remaining = await fs.promises.readdir(sessDir);
      if (remaining.length === 0) await fs.promises.rmdir(sessDir);
    } catch {
      /* best-effort */
    }
  }
}

/** Once per process; called by both writers. */
export function sweepOldSpillFilesOnce(): void {
  if (sweepScheduled) return;
  sweepScheduled = true;
  void sweepOldSpillFiles().catch(() => {
    /* best-effort — retried on the next process launch */
  });
}

/** Largest a spill file may grow; reads only ever show a small slice. */
export const SPILL_MAX_BYTES = 64 * 1024 * 1024;
/** Most output allowed to sit queued in memory waiting for a slow disk. */
const SPILL_MAX_PENDING_BYTES = 8 * 1024 * 1024;
export const SPILL_CAP_MARKER = '\n[log size limit reached; later output is not saved to this file]\n';
const cappedStreams = new WeakSet<fs.WriteStream>();

/** True once writeSpillCapped has stopped feeding this stream. */
export function isSpillCapped(stream: fs.WriteStream): boolean {
  return cappedStreams.has(stream);
}

/** Write to a spill file unless it is full or the disk is falling behind (a looping command
 *  would fill the disk or memory). On first refusal one marker is written and nothing after,
 *  so there is never a silent hole. `cb` fires for accepted writes, never for 'dropped'. */
export function writeSpillCapped(
  stream: fs.WriteStream, text: string, cb?: () => void,
  maxBytes = SPILL_MAX_BYTES, maxPending = SPILL_MAX_PENDING_BYTES,
): 'written' | 'marker' | 'dropped' {
  if (cappedStreams.has(stream)) return 'dropped';
  const len = Buffer.byteLength(text);
  if (stream.bytesWritten + stream.writableLength + len > maxBytes || stream.writableLength > maxPending) {
    cappedStreams.add(stream);
    stream.write(SPILL_CAP_MARKER, cb);
    return 'marker';
  }
  stream.write(text, cb);
  return 'written';
}
