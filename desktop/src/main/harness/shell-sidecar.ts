// Per-conversation record of background commands (`sessions/<slug>/<sessionId>.shells.json`), so
// after a restart or crash a card shows what really happened and can re-attach to survivors.
// Writes are async and coalesced; a failed write only costs restart fidelity.
import * as fs from 'fs';
import * as path from 'path';
import type { NativeHome } from '../native-home';
import { nativeStoreSlug } from '../slug-encoding';
import { log } from '../logger';
import type { ShellStopReason } from '../../shared/types';

const OUTPUT_WRITE_INTERVAL_MS = 5_000;
// Oldest finished dropped first.
const MAX_RECORDS = 100;
const MAX_WRITE_RETRIES = 2;

export interface PersistedShellRun {
  shellId: string;
  toolUseId: string;
  command: string;
  description?: string;
  cwd: string;
  status: 'running' | 'exited' | 'stopped';
  exitCode?: number;
  signal?: string;
  stopReason?: ShellStopReason;
  detached: boolean;
  startedAt: number;
  endedAt?: number;
  logPath: string;
  // ANSI-stripped, as of the last write.
  tail: string;
  // Root pid (on POSIX also the group id).
  pid?: number;
  // Linux start time, to tell our group from a reused pid.
  procStart?: string;
  // A running record from a different instance is an orphan candidate.
  ownerInstance: string;
  // Ended without us seeing it.
  exitUnknown?: boolean;
  maybeStillRunning?: boolean;
}

interface SidecarFile { v: 1; runs: PersistedShellRun[] }

function shellSidecarRel(cwd: string, sessionId: string): string {
  return path.join('sessions', nativeStoreSlug(cwd), `${sessionId}.shells.json`);
}

// [] when none or unreadable.
export async function readPersistedShells(home: NativeHome, cwd: string, sessionId: string): Promise<PersistedShellRun[]> {
  try {
    const raw = await fs.promises.readFile(path.join(home.root, shellSidecarRel(cwd, sessionId)), 'utf8');
    const parsed = JSON.parse(raw) as SidecarFile;
    return Array.isArray(parsed?.runs) ? parsed.runs : [];
  } catch {
    return []; // missing or corrupt: "nothing recorded", exactly like the ledger's coerce()
  }
}

// (A test can pass a fake.)
export interface ShellPersistence {
  // `urgent` = write now; else throttled.
  upsert(rec: PersistedShellRun, urgent: boolean): void;
}

export class ShellSidecar implements ShellPersistence {
  private pending = new Map<string, PersistedShellRun>();
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private failures = 0;

  constructor(
    private readonly home: NativeHome,
    private readonly cwd: string,
    private readonly sessionId: string,
    private readonly outputIntervalMs: number = OUTPUT_WRITE_INTERVAL_MS,
  ) {}

  upsert(rec: PersistedShellRun, urgent: boolean): void {
    this.pending.set(rec.shellId, rec);
    if (urgent) { void this.flush(); return; }
    if (this.timer) return;
    // unref'd so a pending refresh never holds quit.
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.outputIntervalMs);
    this.timer.unref();
  }

  // Resolves once on disk or failed for good.
  flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const batch = [...this.pending.values()];
    if (batch.length === 0) return this.chain;
    this.pending.clear();
    this.chain = this.chain.then(async () => {
      try {
        await this.home.mutateJson(shellSidecarRel(this.cwd, this.sessionId), (cur) => {
          const runs = Array.isArray((cur as SidecarFile | null)?.runs) ? [...(cur as SidecarFile).runs] : [];
          for (const rec of batch) {
            const i = runs.findIndex((r) => r.shellId === rec.shellId);
            if (i >= 0) runs[i] = rec; else runs.push(rec);
          }
          // Drop finished records first.
          while (runs.length > MAX_RECORDS) {
            const drop = runs.findIndex((r) => r.status !== 'running');
            runs.splice(drop >= 0 ? drop : 0, 1);
          }
          return { v: 1, runs } satisfies SidecarFile;
        });
        this.failures = 0;
      } catch (err) {
        // Re-queue; a newer record for the same run wins.
        for (const rec of batch) if (!this.pending.has(rec.shellId)) this.pending.set(rec.shellId, rec);
        if (++this.failures <= MAX_WRITE_RETRIES) {
          if (!this.timer) { this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.outputIntervalMs); this.timer.unref(); }
        } else {
          log('WARN', 'ShellSidecar', 'could not record background commands for this conversation — a restart will not know their outcome', { sessionId: this.sessionId, error: String(err) });
          this.pending.clear();
          this.failures = 0;
        }
      }
    });
    return this.chain;
  }
}

// Start time in ticks since boot; undefined without /proc or if the process is gone.
export async function processStartStamp(pid: number): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8');
    // The command name may contain spaces/parens, so split after the LAST ')'.
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return rest[19]; // field 22 overall = index 19 after state (field 3)
  } catch {
    return undefined;
  }
}

// POSIX: signal 0 to the group (EPERM means it exists); Windows: to the pid.
export function groupAlive(pid: number): boolean {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

export type OrphanVerdict = 'running' | 'maybe-running' | 'gone';

// 'running' = verified ours and alive (Stop may signal it); 'maybe-running' = cannot prove it (no
// /proc), never signalled; 'gone'.
export async function judgeOrphan(rec: Pick<PersistedShellRun, 'pid' | 'procStart'>): Promise<OrphanVerdict> {
  if (!rec.pid || !groupAlive(rec.pid)) return 'gone';
  if (process.platform !== 'linux' || !rec.procStart) return 'maybe-running';
  const now = await processStartStamp(rec.pid);
  // Leader gone but members alive: a live group's id is never reused. Leader present with a
  // different start time: reused.
  if (now === undefined) return 'running';
  return now === rec.procStart ? 'running' : 'gone';
}
