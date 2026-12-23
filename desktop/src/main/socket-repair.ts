// Re-creating a Unix socket file that was deleted while the app runs.
//
// A socket file in shared /tmp can be deleted under a running app (macOS also clears old temp files), which
// leaves new sessions stuck initializing. Long-lived sockets check theirs at session start and re-listen.
import fs from 'fs';
import net from 'net';
import path from 'path';
import { log } from './logger';

/**
 * Listens a new server at `socketPath` if it is gone, else returns null. Never close the OLD server while
 * running: that deletes the new file at its path. `stillWanted` is re-checked after the awaits, so
 * nothing outlives shutdown. Deletes nothing; safe to call concurrently.
 */
export async function relistenIfDeleted(
  socketPath: string | null | undefined,
  createServer: () => net.Server,
  opts: { fileMode?: number; platform?: NodeJS.Platform; stillWanted?: () => boolean } = {},
): Promise<net.Server | null> {
  if (!socketPath || (opts.platform ?? process.platform) === 'win32') return null; // named pipes have no file
  try {
    await fs.promises.lstat(socketPath);
    return null; // still there — the normal case
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  // The folder may have gone too; 0700 applies only to folders this creates.
  const dir = path.dirname(socketPath);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined);
  if (!(await folderIsSafe(dir))) {
    log('WARN', 'SocketRepair', 'socket folder is not private to this user — not re-creating the socket', { path: socketPath });
    return null;
  }
  const server = createServer();
  const ok = await new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(socketPath, () => resolve(true));
  });
  if (!ok) { server.close(); return null; } // never bound, so this deletes nothing
  // Permanent: a later accept error (EMFILE) would otherwise be unhandled and throw.
  server.on('error', (err) => log('WARN', 'SocketRepair', 'socket server error', { path: socketPath, error: String(err) }));
  if (opts.fileMode !== undefined) await fs.promises.chmod(socketPath, opts.fileMode).catch(() => undefined);
  if (opts.stillWanted && !opts.stillWanted()) { server.close(); return null; }
  return server;
}

/** Accept a folder this user owns privately, or a sticky shared one like /tmp; else our file could be swapped. */
async function folderIsSafe(dir: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(dir);
    if (!st.isDirectory()) return false;
    if (st.mode & 0o1000) return true;
    const uid = typeof process.getuid === 'function' ? process.getuid() : st.uid;
    return st.uid === uid && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}
