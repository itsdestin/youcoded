// THE INTERIM GITHUB LANE, engine side (design 7.3), from Phase 7 until the backup rebuild.
//
// WHAT THE LANE IS: after a device switches it never pulls from GitHub again; it only PUSHES a branch nobody else writes (`mesh-backup/<id>`), so nothing can clash. Everything below is the
// part that can be decided and tested without a screen and without touching git: the rules for when a push may happen, what the branch is called, what the backup status says, and the
// one-time restore. The git calls themselves (`git-transport.ts`: an upload-only mode, excluding `Conversations/` etc. from the two-way sync) are NOT here: see "left for the owner of
// sync-spaces" in the report.
//
//   * `mayPush` is the gate: a push needs the saved phase to allow the lane (machine.ts flags) AND the repository to be positively known private. Unknown counts as not private (a public
//     repository must never receive a chat; a check that could not run is a refusal, never a pass).
//   * `laneStatus`: "last successful upload", amber after 48 hours (design 7.3). A failed push never changes the time.
//   * `backupBranch`: the branch carries a random id made once for this device, never a device id or a name (threat model H-1 to H-5). NOTE the design text says "the per-set random id" and also
//     "branches only it ever writes"; one id per set would make every device in the set write ONE branch, so this is one random id per DEVICE (assumption, listed in the report).
//   * the one-time restore is `runRestore`: the old `main` and every backup branch, checked out by the caller as folders shaped like the Personal repository, are compared with what the store
//     holds by the same prefix rule as the import (longer copy stands, different copies kept as versions) and only ever ADD. Fetching the branches is git work and is the caller's.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { runImport, type ImportOptions, type ImportReport } from './import';
import type { Flags } from './machine';

// ---------------------------------------------------------------------------------------------------------------------------------------------- the gate
export type Visibility = 'private' | 'public' | 'unknown';
export type PushVerdict = { allow: true } | { allow: false; why: 'lane-not-running' | 'repository-public' | 'repository-visibility-unknown' };

/** May the lane push right now? Both conditions, every time (the design checks visibility on EVERY push). */
export function mayPush(flags: Flags, visibility: Visibility): PushVerdict {
  if (!flags.backupLane) return { allow: false, why: 'lane-not-running' };       // e.g. old sync still two-way, or rolled back: the old system pushes for itself
  if (visibility === 'public') return { allow: false, why: 'repository-public' };
  if (visibility !== 'private') return { allow: false, why: 'repository-visibility-unknown' };
  return { allow: true };
}

const BRANCH_ID = /^[0-9a-f]{32}$/;
/** A new random id for this device's backup branch (made once and kept; 128 bits, so it says nothing about the device). */
export const newBackupId = (): string => randomBytes(16).toString('hex');
export function backupBranch(id: string): string {
  if (!BRANCH_ID.test(id)) throw new Error('the backup branch id must be 32 lowercase hex characters');
  return `mesh-backup/${id}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- status
export const AMBER_AFTER_MS = 48 * 3_600_000;
export type LaneStatus = { state: 'never'; lastOkMs: null } | { state: 'ok' | 'amber'; lastOkMs: number };
/** "Last successful upload", amber after 48 hours. The caller records `lastOkMs` only on a push that succeeded. */
export function laneStatus(lastOkMs: number | null, nowMs: number): LaneStatus {
  if (lastOkMs === null) return { state: 'never', lastOkMs: null };
  return { state: nowMs - lastOkMs > AMBER_AFTER_MS ? 'amber' : 'ok', lastOkMs };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- what GitHub never had
/** GitHub's file cap in today's sync (`guards.ts`, 50 MiB): such a chat was never uploaded, so the restore must say it is missing. */
export const GITHUB_FILE_CAP = 50 * 1024 * 1024;
/** The chat ids on this device whose file is over the cap (read only; ids, never text). `roots` are the chat folders as the chat feed has them. */
export async function chatsOverUploadCap(roots: Array<{ runtime: 'claude-code' | 'native'; dir: string }>, cap = GITHUB_FILE_CAP): Promise<string[]> {
  const out: string[] = [];
  for (const root of roots) {
    let dirs; try { dirs = await fsp.readdir(root.dir, { withFileTypes: true }); } catch (e) { if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) continue; throw e; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      for (const f of await fsp.readdir(path.join(root.dir, d.name), { withFileTypes: true })) {
        if (!f.isFile() || !f.name.endsWith('.jsonl') || f.name.startsWith('.')) continue;
        if ((await fsp.lstat(path.join(root.dir, d.name, f.name))).size > cap) out.push(`${root.runtime}:${path.basename(f.name, '.jsonl')}`);
      }
    }
  }
  return out.sort();
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- the one-time restore
export interface RestoreTree { /** `main`, or `mesh-backup/<id>`. */ label: string; /** A checked-out copy shaped like the Personal repository's `Conversations/` folder. */ conversationsDir: string }
export interface RestoreReport {
  trees: Array<{ label: string; report: ImportReport }>;
  /** Chats on GitHub that this device did not hold at all before the restore ("N chats on GitHub are not on this device"). */
  notOnDevice: number;
  /** Chats where a branch disagreed with what the device holds and was kept beside it as a second version. */
  keptAsVersion: string[];
  complete: boolean;
}

/**
 * Add what GitHub holds to the store, never overwriting (design 7.3, S11): for each tree, in the order given, run the same comparison as the import. The chat folders on the device are
 * passed as `chatRoots` so a chat the device already holds from its own files is compared, not duplicated. Safe to run again.
 */
export async function runRestore(o: Omit<ImportOptions, 'roots'> & { chatRoots: ImportOptions['roots']['chatRoots']; trees: RestoreTree[] }): Promise<RestoreReport> {
  const out: RestoreReport = { trees: [], notOnDevice: 0, keptAsVersion: [], complete: true };
  const held = new Set<string>();
  for (const root of o.chatRoots) for (const id of await listIdsIn(root.dir, root.runtime)) held.add(id);
  const mine = o.mineByChat ? await o.mineByChat() : new Map<string, unknown[]>();
  for (const id of mine.keys()) held.add(id);
  for (const t of o.trees) {
    const { trees: _t, chatRoots, ...rest } = o;
    const report = await runImport({ ...rest, roots: { chatRoots, oldSyncConversationsDir: t.conversationsDir, label: t.label } });
    out.trees.push({ label: t.label, report });
    out.keptAsVersion.push(...report.keptAsVersion);
    if (!report.complete) out.complete = false;
  }
  // the count is taken from what the device held BEFORE the first tree: a chat first brought by `main` and then extended by a backup branch is counted once
  const seen = new Set<string>();
  for (const t of o.trees) for (const id of await listIdsIn(path.join(t.conversationsDir, 'claude', 'transcripts'), 'claude-code').then(async (a) => [...a, ...(await listIdsIn(path.join(t.conversationsDir, 'native', 'transcripts'), 'native'))])) if (!held.has(id)) seen.add(id);
  out.notOnDevice = seen.size;
  return out;
}

async function listIdsIn(root: string, runtime: 'claude-code' | 'native'): Promise<string[]> {
  const ids: string[] = [];
  let dirs; try { dirs = await fsp.readdir(root, { withFileTypes: true }); } catch (e) { if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return ids; throw e; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    for (const f of await fsp.readdir(path.join(root, d.name), { withFileTypes: true })) if (f.isFile() && f.name.endsWith('.jsonl') && !f.name.startsWith('.')) ids.push(`${runtime}:${path.basename(f.name, '.jsonl')}`);
  }
  return ids;
}
