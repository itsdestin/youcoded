// The simulator's file system: the same real files, written in the same order, but each operation is done at once instead of on a background thread. WHY: a sequence spent most of its time waiting for that
// thread (10,000 short sleeps in six sequences) before the virtual clock could move on. It also gives the one place every write passes through (`onWrite`), where a sequence cuts a device off between two writes.
// What this does not model: two operations overlapping on the thread pool. Code that awaits still yields between operations, so the tasks of one device still interleave there.
import fs from 'node:fs';

/** Asked before every operation that changes a file, with its path. `true` = the operation is silently not done: a device killed just before that write keeps running in memory for the rest of the step (the
 *  simulator then restarts it from the disk), so the disk holds exactly what was written before the kill. */
export const hooks: { dropped: ((file: string) => boolean) | null; /** asked before a file is made or swapped in: `true` = that one write is refused and the app runs on */ fails: ((file: string) => boolean) | null } = { dropped: null, fails: null };
const refuse = (file: unknown): void => { if (hooks.fails && typeof file === 'string' && hooks.fails(file)) throw Object.assign(new Error('EPERM: operation not permitted (simulated)'), { code: 'EPERM' }); };
const WRITES = new Set(['appendFile', 'copyFile', 'cp', 'link', 'mkdir', 'rename', 'rm', 'rmdir', 'symlink', 'truncate', 'unlink', 'utimes', 'writeFile', 'chmod']);
const gone = (file: unknown): boolean => !!hooks.dropped && typeof file === 'string' && hooks.dropped(file);

class Handle {
  constructor(readonly fd: number, private readonly file: string, /** a killed device's handle: nothing reaches any disk */ private readonly nowhere = false) {}
  async read(buf: Buffer | { buffer: Buffer; offset?: number; length?: number; position?: number | null }, offset?: number, length?: number, position?: number | null): Promise<{ bytesRead: number; buffer: Buffer }> {
    const b = Buffer.isBuffer(buf) || ArrayBuffer.isView(buf) ? (buf as Buffer) : buf.buffer;
    const o = ArrayBuffer.isView(buf) ? offset ?? 0 : (buf as { offset?: number }).offset ?? 0;
    const n = ArrayBuffer.isView(buf) ? length ?? b.length - o : (buf as { length?: number }).length ?? b.length - o;
    const p = ArrayBuffer.isView(buf) ? position ?? null : (buf as { position?: number | null }).position ?? null;
    return { bytesRead: fs.readSync(this.fd, b, o, n, p), buffer: b };
  }
  async write(data: Buffer | string, offset?: number, length?: number, position?: number | null): Promise<{ bytesWritten: number; buffer: unknown }> {
    if (gone(this.file)) return { bytesWritten: typeof data === 'string' ? Buffer.byteLength(data) : length ?? data.length - (offset ?? 0), buffer: data };
    const n = typeof data === 'string' ? fs.writeSync(this.fd, data, offset) : fs.writeSync(this.fd, data, offset ?? 0, length ?? data.length - (offset ?? 0), position ?? null);
    return { bytesWritten: n, buffer: data };
  }
  async writev(bufs: Buffer[], position?: number): Promise<{ bytesWritten: number; buffers: Buffer[] }> { if (gone(this.file)) return { bytesWritten: bufs.reduce((n, b) => n + b.length, 0), buffers: bufs }; return { bytesWritten: fs.writevSync(this.fd, bufs, position), buffers: bufs }; }
  async writeFile(data: Buffer | string): Promise<void> { if (!gone(this.file)) fs.writeFileSync(this.fd, data); }
  async appendFile(data: Buffer | string): Promise<void> { if (!gone(this.file)) fs.appendFileSync(this.fd, data); }
  async readFile(o?: BufferEncoding): Promise<Buffer | string> { return fs.readFileSync(this.fd, o); }
  async stat(o?: fs.StatOptions): Promise<fs.Stats | fs.BigIntStats> { return fs.fstatSync(this.fd, o as never); }
  async sync(): Promise<void> { if (!this.nowhere) fs.fsyncSync(this.fd); }
  async datasync(): Promise<void> { if (!this.nowhere) fs.fdatasyncSync(this.fd); }
  async truncate(n?: number): Promise<void> { if (!gone(this.file)) fs.ftruncateSync(this.fd, n); }
  async chmod(m: number): Promise<void> { fs.fchmodSync(this.fd, m); }
  // (once, like a real handle: a second close would shut whatever file has since been given the same number)
  #closed = false;
  async close(): Promise<void> { if (!this.#closed) { this.#closed = true; fs.closeSync(this.fd); } }
}

export const promises: Record<string, unknown> = { ...fs.promises };
for (const name of Object.keys(fs.promises)) {
  const sync = (fs as unknown as Record<string, unknown>)[`${name}Sync`] as ((...a: unknown[]) => unknown) | undefined;
  if (name === 'open' || typeof sync !== 'function') continue;
  promises[name] = async (...a: unknown[]) => { if (name === 'rename' || name === 'writeFile' || name === 'appendFile') refuse(name === 'rename' ? a[1] : a[0]); if (WRITES.has(name) && gone(name === 'rename' || name === 'copyFile' || name === 'link' ? a[1] : a[0])) return undefined; return sync(...a); };
}
// (a killed device's new file is never made: the handle writes nowhere)
promises.open = async (file: string, flags: string | number = 'r', mode?: number) => { if (typeof flags === 'string' ? /[wa]/.test(flags) : flags & fs.constants.O_CREAT) refuse(file);   /* (a read opens too: only one that makes or rewrites a file is a write) */ return flags !== 'r' && gone(file) ? new Handle(fs.openSync('/dev/null', 'r+'), file, true) : new Handle(fs.openSync(file, flags, mode), file); };
