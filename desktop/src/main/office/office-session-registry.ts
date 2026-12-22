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

/** Call in whenReady before registerOfficeProtocol. Throws; startup uses initOfficeSessionsSafely(). */
export async function initOfficeSessions(): Promise<ReturnType<typeof createSessions>> {
  tempBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'youcoded-office-'));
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

// Best effort, not awaited: quit must not wait on a wedged filesystem.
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
  void cleanupOfficeSessions();
}
