// Orphan guard for agy's tool children. agy runs the user's tools as children inside its own process group (the client spawns it
// detached), and that group outlives agy: if YouCoded itself crashes (or is killed) nothing sweeps it. So each spawn leaves one tiny
// file named for the group id, removed on a clean close; at the next launch whatever is still there is a crash leftover.
//
// SAFETY (the point of this file): a stale number may belong to a stranger by now (a reboot, a reused pid). A group is signalled only if
//  - it still exists (kill(-pgid, 0)), and
//  - when its leader pid is alive, that process's command line names `agy` (a reused pid is some other program: skipped).
// A group id cannot be handed out as a new pid while any member of the group lives, so "leader gone, group still there" can only be
// our own orphaned tool children. Never runs on Windows (no process groups; the client uses taskkill /T instead).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const AGY_GROUPS_DIR = 'antigravity-groups';

/** What the client calls: never throws, never blocks. */
export interface AgyGroupRecorder {
  record(pgid: number): Promise<void>;
  remove(pgid: number): Promise<void>;
}

/** The command line of a live pid, or null when there is no such process (or it cannot be read). */
export type CommandLineOf = (pid: number) => Promise<string | null>;

const defaultCommandLine: CommandLineOf = (pid) => new Promise((resolve) => {
  execFile('ps', ['-o', 'args=', '-p', String(pid)], { windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
});

function alive(pid: number, target: number = pid): boolean {
  try { process.kill(target, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export class AgyOrphanGroups implements AgyGroupRecorder {
  constructor(private readonly dir: string, private readonly commandLineOf: CommandLineOf = defaultCommandLine) {}

  // WHY one queue: a process that ends at once would otherwise let its remove() run before its record() finished writing, leaving a file behind.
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

  /**
   * Launch-time sweep of crash leftovers. Returns the group ids it signalled.
   * WHY only a group whose leader is GONE is signalled: a live leader that reads as agy may belong to ANOTHER YouCoded running now
   * (a dev copy beside the installed app share this folder), and killing it would end someone's live chat. Its file is kept for that
   * instance to clear. A live leader that is not agy is a reused pid: the file is stale and is only deleted.
   */
  async sweepStale(): Promise<number[]> {
    if (process.platform === 'win32') return [];
    let names: string[];
    try { names = await fs.promises.readdir(this.dir); } catch { return []; }
    const swept: number[] = [];
    for (const name of names) {
      const pgid = Number(name);
      if (!Number.isInteger(pgid) || pgid <= 1 || String(pgid) !== name) continue;
      if (alive(pgid)) {
        const command = await this.commandLineOf(pgid);
        if (command !== null && /\bagy\b/i.test(command)) continue; // possibly another instance's live agy: leave it and its file alone
        await this.remove(pgid); // a reused pid: the leftover file means nothing
        continue;
      }
      // Leader gone. A group id is never reused as a pid while any member lives, so whatever still answers on -pgid is our orphaned tools.
      if (alive(pgid, -pgid)) { try { process.kill(-pgid, 'SIGKILL'); swept.push(pgid); } catch { /* benign: it ended meanwhile */ } }
      await this.remove(pgid);
    }
    return swept;
  }
}
