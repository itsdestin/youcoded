// fs.promises rather than named imports so vi.spyOn can replace mkdtemp.
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { log } from '../logger';
import { awaitIdle, drainSession, stopOfficeCommands } from './office-commands';
import { settleAllRecovery } from './office-recovery';
import { createSessions } from './office-sessions';
import { cancelAllPruning } from './prune-schedule';
import { killRunningConverters } from './x2t';

// mkdtemp per instance: a fixed /tmp name would collide between instances and could be pre-created by another user.
let sessions: ReturnType<typeof createSessions> | undefined;
let tempBase: string | undefined;

const BASE_PREFIX = 'youcoded-office-';
/** Names the process a temp base belongs to, so a later launch can tell a left-over folder from a live one. */
const OWNER = 'owner.pid';

function stillRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // benign: EPERM means it runs as someone else; only "no such process" says it is gone.
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// A crash or a kill leaves unpacked document contents behind. Only folders whose marked owner is gone go: another
// running instance (dev beside live) keeps its own, and an unmarked folder is never guessed at.
async function sweepLeftOverBases(): Promise<void> {
  const tmp = os.tmpdir();
  for (const d of await fsp.readdir(tmp, { withFileTypes: true })) {
    if (!d.isDirectory() || !d.name.startsWith(BASE_PREFIX)) continue;
    const dir = path.join(tmp, d.name);
    // benign: no marker or not readable means it is not ours to remove.
    const pid = Number(await fsp.readFile(path.join(dir, OWNER), 'utf8').catch(() => ''));
    if (!Number.isInteger(pid) || pid <= 0 || stillRunning(pid)) continue;
    await fsp.rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
      log('WARN', 'OfficeSessions', 'could not remove a left-over temp folder', { error: String((error as NodeJS.ErrnoException).code) });
    });
  }
}

/** Call in whenReady before registerOfficeProtocol. Throws; startup uses initOfficeSessionsSafely(). */
export async function initOfficeSessions(): Promise<ReturnType<typeof createSessions>> {
  tempBase = await fsp.mkdtemp(path.join(os.tmpdir(), BASE_PREFIX));
  // benign: without the marker this folder is just never swept by a later launch.
  await fsp.writeFile(path.join(tempBase, OWNER), String(process.pid)).catch(() => {});
  // Not awaited: startup does not wait on the temp folder. benign: an unreadable one is retried next launch.
  void sweepLeftOverBases().catch(() => {});
  sessions = createSessions(tempBase, { drain: (s) => drainSession(s) });
  return sessions;
}

// A mkdtemp failure must not abort startup and leave no window.
export async function initOfficeSessionsSafely(): Promise<ReturnType<typeof createSessions> | null> {
  try {
    return await initOfficeSessions();
  } catch (error) {
    log('ERROR', 'OfficeSessions', 'Office editors unavailable: could not create the session temp base', {
      error: String(error),
    });
    return null;
  }
}

// One accessor so protocol and IPC share tokens. null if init failed or cleanup ran.
export function getOfficeSessions(): ReturnType<typeof createSessions> | null {
  return sessions ?? null;
}

// Best effort.
export async function cleanupOfficeSessions(): Promise<void> {
  if (!tempBase) return;
  const base = tempBase;
  sessions = undefined;
  tempBase = undefined;
  await fsp.rm(base, { recursive: true, force: true }).catch(() => {});
}

// Quit waits (capped) for editor commands before temp folders go, since a save may be translating one. The file is
// safe at the cap: saves only rename a finished copy, and unsaved edits stay in the recovery journal. main.ts starts
// this early and awaits it last.
export async function quitOfficeSessions(capMs = 5_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([awaitIdle(), new Promise<void>((r) => (timer = setTimeout(r, capMs)))]).catch(() => {});
  clearTimeout(timer);
  // Refuse new commands; a save still translating abandons its copy.
  stopOfficeCommands();
  cancelAllPruning();
  // Or a converter outlives the app.
  killRunningConverters();
  // Capped: a wedged disk must not hold quit.
  await Promise.race([settleAllRecovery(), new Promise<void>((r) => (timer = setTimeout(r, 1_000)))]).catch(() => {});
  clearTimeout(timer);
  // Waited for, or the app exits first and document contents stay in the temp folder. Capped for a wedged disk.
  await Promise.race([cleanupOfficeSessions(), new Promise<void>((r) => (timer = setTimeout(r, 1_000)))]);
  clearTimeout(timer);
}
