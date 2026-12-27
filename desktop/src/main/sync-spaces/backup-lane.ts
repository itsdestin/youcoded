// desktop/src/main/sync-spaces/backup-lane.ts
// The one-way GitHub BACKUP after the switch to the Mesh (DECISIONS.md section 8): this device only ever PUSHES its own branch `mesh-backup/<id>`; it never pulls, merges or
// touches `main` again. A LEAF module (no electron, no mesh imports) so the git transport, the sync service and the Mesh state can all read it.
//
// WHAT IT HOLDS: (1) the random branch id, made once and kept (one per DEVICE: two devices writing one branch would make their pushes reject each other); (2) the last
// SUCCESSFUL upload time and the current failure, so a backup that stopped is visible in `mesh:state` instead of quiet. Both live in one small file beside the old sync's own state.
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const BRANCH_ID = /^[0-9a-f]{32}$/;
/** A new random id for this device's backup branch (128 bits, so it says nothing about the device). */
export const newBackupId = (): string => randomBytes(16).toString('hex');
export function backupBranch(id: string): string {
  if (!BRANCH_ID.test(id)) throw new Error('the backup branch id must be 32 lowercase hex characters');
  return `mesh-backup/${id}`;
}
/** True for a branch name this module could have made (`mesh-backup/<32 hex>`): the transport refuses to push anywhere else in backup mode, so a bug can never aim it at `main`. */
export const isBackupBranch = (b: string): boolean => /^mesh-backup\/[0-9a-f]{32}$/.test(b);

// WHY a switch in this leaf module: the GitHub backup and the restore are git-based and talk to GitHub, which a device without programs (the iPhone) or without cloud sync cannot do.
// boot-hook.ts sets it once from its `cloudSync` option (default true = today's behaviour); the push (service.ts setOldSyncPullOff) and the restore (restore-github.ts) both read it.
let cloudSync = true;
export const setCloudSyncAllowed = (allowed: boolean): void => { cloudSync = allowed; };
export const cloudSyncAllowed = (): boolean => cloudSync;

/** The error code of a backup push GitHub refused (a branch that moved on: another copy of this device's repo pushed it). Loud, never merged, never forced. */
export const BACKUP_PUSH_REJECTED_CODE = 'backup-push-rejected';

export interface BackupFailure { spaceId: string; /** a plain machine name (`github-auth`, `repository-public`, `backup-push-rejected`, ...), or `error` when uncoded; never text of a chat */ code: string; message: string }
export interface BackupStatus {
  /** ms epoch of the last upload that reached GitHub; null = never. */
  lastOkMs: number | null;
  /** Spaces whose last upload failed (one entry per space), empty when all is well. */
  failures: BackupFailure[];
}

interface Saved { id?: string; lastOkMs?: number | null }
const file = (): string => path.join(os.homedir(), '.claude', 'toolkit-state', 'github-backup.json');
// WHY in memory with async saves (main-blocking-calls ratchet): the status is read on every `mesh:state` and written on every upload, both on the main thread; only the file is touched asynchronously.
let mem: Saved | null = null;
let memFile = '';
async function load(): Promise<Saved> {
  if (mem && memFile === file()) return mem;
  let s: Saved = {};
  try { const j = JSON.parse(await fsp.readFile(file(), 'utf8')); if (j && typeof j === 'object') s = j as Saved; } catch { /* benign: no file yet, or an unreadable one: a new id is made and saved */ }
  mem = s; memFile = file(); return s;
}
let saving: Promise<void> = Promise.resolve();
function save(s: Saved): Promise<void> {
  const f = file(); const body = JSON.stringify(s);
  saving = saving.then(async () => {
    await fsp.mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`; await fsp.writeFile(tmp, body, { mode: 0o600 }); await fsp.rename(tmp, f);
  }).catch(() => { /* benign: the in-memory state is right; it is only kept across a restart */ });
  return saving;
}

/** This device's backup branch id: read, or made and saved the first time. Also loads the saved upload time. */
export async function backupId(): Promise<string> {
  const s = await load();
  if (typeof s.id === 'string' && BRANCH_ID.test(s.id)) return s.id;
  s.id = newBackupId(); await save(s); return s.id;
}

let running = false;
/** The service tells this module whether the push-only backup is running (so `mesh:state` adds nothing for a device without one). */
export const setBackupRunning = (v: boolean): void => { running = v; if (!v) failures.clear(); };
export const backupRunning = (): boolean => running;
const failures = new Map<string, BackupFailure>();
/** Record what an upload cycle of one space ended in. `ok` = it reached GitHub (a push that landed, or nothing new to send while GitHub answered). */
export function recordBackupOk(spaceId: string, nowMs = Date.now()): void {
  failures.delete(spaceId);
  const s = mem ?? (mem = {}); s.lastOkMs = nowMs; void save(s);
}
export function recordBackupFailure(f: BackupFailure): void { failures.set(f.spaceId, f); }
export function backupStatus(): BackupStatus {
  const s = mem ?? {};
  return { lastOkMs: typeof s.lastOkMs === 'number' ? s.lastOkMs : null, failures: [...failures.values()] };
}
