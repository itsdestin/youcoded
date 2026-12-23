// An outside agent runs in its own process group, which survives a YouCoded crash. Each hand-off leaves a note named
// for the group; a clean end removes it, and the next launch ends whatever the remaining notes still point at.
// SAFETY: a stale number may now be a stranger's. A live leader is signalled only when it started at the recorded
// moment (so it is the very same process), and never while the app that wrote the note is still running.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAlive } from '../agy/helpers';
import type { AcpGroupRecorder } from './stdio-client';

export const LINKED_GROUPS_DIR = 'linked-agent-groups';

interface Note { app: number; at: number; started: string | null }

/** When a process started, as the system words it; null when there is none or it cannot be read. */
const startedAt = (pid: number): Promise<string | null> => new Promise((resolve) => {
  execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
});

export class LinkedOrphans implements AcpGroupRecorder {
  private readonly appPid: number;
  private readonly now: () => number;
  private readonly startOf: (pid: number) => Promise<string | null>;
  // Queued so remove() never runs before record() has written.
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly dir: string, opts: { appPid?: number; now?: () => number; startOf?: (pid: number) => Promise<string | null> } = {}) {
    this.appPid = opts.appPid ?? process.pid;
    this.now = opts.now ?? Date.now;
    this.startOf = opts.startOf ?? startedAt;
  }

  private enqueue(work: () => Promise<void>): Promise<void> { this.queue = this.queue.then(work, work); return this.queue; }

  record(pgid: number): Promise<void> {
    return this.enqueue(async () => {
      try {
        const note: Note = { app: this.appPid, at: this.now(), started: await this.startOf(pgid) };
        await fs.promises.mkdir(this.dir, { recursive: true });
        await fs.promises.writeFile(path.join(this.dir, String(pgid)), JSON.stringify(note));
      } catch { /* benign: only the crash backstop is lost */ }
    });
  }

  remove(pgid: number): Promise<void> {
    return this.enqueue(async () => {
      try { await fs.promises.rm(path.join(this.dir, String(pgid)), { force: true }); } catch { /* benign: judged again at next launch */ }
    });
  }

  /** Returns the group ids signalled. Never on Windows, which has no process groups. */
  async sweepStale(): Promise<number[]> {
    if (process.platform === 'win32') return [];
    let names: string[];
    try { names = await fs.promises.readdir(this.dir); } catch { return []; /* benign: no hand-off has ever run */ }
    const swept: number[] = [];
    // A minute of slack: the start-up time is worked out from the clock, which the system may since have corrected.
    const bootedAt = Date.now() - os.uptime() * 1000 - 60_000;
    for (const name of names) {
      const pgid = Number(name);
      if (!Number.isInteger(pgid) || pgid <= 1 || String(pgid) !== name) continue;
      let note: Note | null = null;
      try { note = JSON.parse(await fs.promises.readFile(path.join(this.dir, name), 'utf8')) as Note; } catch { /* benign: an unreadable note is dropped below */ }
      if (note && note.at >= bootedAt) {
        if (isAlive(note.app)) continue; // its app is running: the agent is working, not left over
        // Leader gone: whatever still answers on the group is what it left running.
        const ours = isAlive(pgid) ? note.started !== null && await this.startOf(pgid) === note.started : isAlive(-pgid);
        if (ours) { try { process.kill(-pgid, 'SIGKILL'); swept.push(pgid); } catch { /* benign: it ended meanwhile */ } }
      }
      await this.remove(pgid);
    }
    return swept;
  }
}
