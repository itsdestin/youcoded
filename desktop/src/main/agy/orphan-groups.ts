// agy's tool children share its process group, which survives a YouCoded crash: each spawn leaves a file named for the group id,
// and the next launch sweeps what is left.
// SAFETY: a stale number may now be a stranger's. Signal only a group that still exists and whose leader is gone (a group id is
// never reused as a pid while a member lives). Never on Windows (taskkill /T).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isAlive } from './helpers';

export const AGY_GROUPS_DIR = 'antigravity-groups';

/** What the client calls: never throws, never blocks. */
export interface AgyGroupRecorder {
  record(pgid: number): Promise<void>;
  remove(pgid: number): Promise<void>;
}

/** Null when there is no such process or it cannot be read. */
export type CommandLineOf = (pid: number) => Promise<string | null>;

const defaultCommandLine: CommandLineOf = (pid) => new Promise((resolve) => {
  execFile('ps', ['-o', 'args=', '-p', String(pid)], { windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
});

export class AgyOrphanGroups implements AgyGroupRecorder {
  constructor(private readonly dir: string, private readonly commandLineOf: CommandLineOf = defaultCommandLine) {}

  // Queued so remove() never runs before record() has written.
  private queue: Promise<void> = Promise.resolve();
  private enqueue(work: () => Promise<void>): Promise<void> { this.queue = this.queue.then(work, work); return this.queue; }

  private fileFor(pgid: number): string { return path.join(this.dir, String(pgid)); }

  record(pgid: number): Promise<void> {
    if (process.platform === 'win32') return Promise.resolve();
    return this.enqueue(async () => {
      try { await fs.promises.mkdir(this.dir, { recursive: true }); await fs.promises.writeFile(this.fileFor(pgid), String(Date.now())); } catch { /* benign: only the crash backstop is lost */ }
    });
  }

  remove(pgid: number): Promise<void> {
    return this.enqueue(async () => {
      try { await fs.promises.rm(this.fileFor(pgid), { force: true }); } catch { /* benign: a leftover file is judged again at next launch */ }
    });
  }

  /** Returns the group ids signalled. A live `agy` leader may belong to ANOTHER running YouCoded: leave it and its file. A live
   *  non-agy leader is a reused pid: delete the file only. */
  async sweepStale(): Promise<number[]> {
    if (process.platform === 'win32') return [];
    let names: string[];
    try { names = await fs.promises.readdir(this.dir); } catch { return []; }
    const swept: number[] = [];
    for (const name of names) {
      const pgid = Number(name);
      if (!Number.isInteger(pgid) || pgid <= 1 || String(pgid) !== name) continue;
      if (isAlive(pgid)) {
        const command = await this.commandLineOf(pgid);
        if (command !== null && /\bagy\b/i.test(command)) continue; // possibly another instance's live agy: leave it and its file alone
        await this.remove(pgid); // a reused pid: the leftover file means nothing
        continue;
      }
      // Leader gone: whatever answers on -pgid is our orphaned tools.
      if (isAlive(-pgid)) { try { process.kill(-pgid, 'SIGKILL'); swept.push(pgid); } catch { /* benign: it ended meanwhile */ } }
      await this.remove(pgid);
    }
    return swept;
  }
}
