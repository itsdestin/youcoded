// ROLLBACK: write the Mesh store back into today's folders so ordinary GitHub sync can resume (design 7.3 "Rollback", data-loss D-14, INV-15, LT-12).
//
// WHEN: only for the whole release, as an emergency, from the `rolling-back` phase (machine.ts). It is the `export-store-to-old` action.
//
// THE RULES (design, followed exactly):
//   * A chat file is written ONLY if the store's copy is at least as long as, and has as a prefix, what the destination already holds ("the prefix rule"). A longer destination is left alone
//     (it can only be newer); a destination that differs is never overwritten.
//   * Chats whose lines were let go on this device (evicted) are SKIPPED, never stubbed: a stub would replace the full file on `main` for every old-system device.
//   * Extra versions of a chat ("second versions") go out under the old conflict naming (`<id> (from <device>, <date>).jsonl`), so the old system treats them as it always has.
//   * Deleted chats are NOT written (the old system has no tombstones) and are listed in a report file for the user, otherwise leaving them out would bring them back.
//   * Nothing is ever deleted. Chat files in the working folders (`~/.claude/projects`) are not touched at all: the destination is today's sync copy under the Personal space.
//   * Safe to run again after a kill: every write is a whole new file moved into place, and a second run finds the destination equal and skips it.
//
// WHAT IT ASSUMES, to be confirmed by the owner of `conversations/`:
//   * the destination layout `Conversations/<provider>/transcripts/<project folder name>/<id>.jsonl` (transcript-mirror.ts, conversations/service.ts mirrorIn: key = basename of the chat's folder);
//   * a record `Conversations/<provider>/<id>.json` is written only when none exists (the design says "records rebuilt from control logs"; here only what the store knows: title, project, last use);
//     flags, notes and the exact `device` text are NOT rebuilt (the control log's `flag` entries would be needed; see the report).
import * as fsp from 'node:fs/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { hex, type RuntimeKind } from '../store/chain';
import { syncDir } from '../fs-durable';
import { reportFailure } from '../../report-failure';
import { fileView, relateCopies, seedHash, type ChainView } from './chainscan';
import { RECORD_SCHEMA_VERSION } from '../../conversations/store-core';
import type { Outcome } from './driver';

export interface RollbackChat {
  chatId: string; runtime: RuntimeKind;
  title: string | null; project: string | null; lastUsedMs: number | null;
  deleted: boolean;
  /** Main version first (the order the chat list gives). */
  versions: Array<{ version: string; lines: number; stored: 'here' | 'evicted' }>;
}
export interface RollbackSource {
  chats(): Promise<RollbackChat[]>;
  /** Lines [from, to) of one version as raw bytes (the service's `chatLines`). */
  lines(version: string, from: number, to: number): Promise<Buffer[]>;
}
export interface RollbackReport {
  written: string[];            // chat ids with a file written or extended
  alreadyThere: number;
  keptLonger: string[];         // the destination was longer: left alone
  asVersions: string[];         // chat ids with an extra version written under the conflict name
  skippedEvicted: string[];
  deleted: string[];            // listed for the user
  recordsWritten: number;
  problems: string[];
}

const BATCH_LINES = 2000;
const providerOf = (r: RuntimeKind): 'claude' | 'native' => (r === 'claude-code' ? 'claude' : 'native');
const stamp = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The store's copy as a ChainView: one pass for its length and chain value, streamed again (stopping early) for "your chain at N lines". */
async function storeView(src: RollbackSource, chatId: string, v: { version: string; lines: number }): Promise<ChainView> {
  const walk = async (stopAt: number): Promise<string | null> => {
    let prev = seedHash(chatId); let n = 0;
    if (stopAt === 0) return hex(prev);
    for (let from = 0; from < v.lines; from += BATCH_LINES) {
      const batch = await src.lines(v.version, from, Math.min(v.lines, from + BATCH_LINES));
      for (const l of batch) { prev = createHash('sha256').update(prev).update(l).digest(); n++; if (n === stopAt) return hex(prev); }
    }
    return stopAt >= v.lines ? hex(prev) : null;
  };
  const end = await walk(v.lines);
  return { lines: v.lines, hash: end as string, chainAt: (n) => (n > v.lines ? Promise.resolve(null) : walk(n)) };
}

/** Write a whole new file next to the destination, fsync it and move it into place (a reader sees the old file or the new one, never half). */
async function writeStoreCopy(src: RollbackSource, v: { version: string; lines: number }, dest: string): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
  const fh = await fsp.open(tmp, 'wx', 0o600);
  try {
    for (let from = 0; from < v.lines; from += BATCH_LINES) await fh.write(Buffer.concat(await src.lines(v.version, from, Math.min(v.lines, from + BATCH_LINES))));
    await fh.sync();
  } catch (e) { await fh.close(); await fsp.rm(tmp, { force: true }); throw e; }
  await fh.close();
  await fsp.rename(tmp, dest);
  await syncDir(path.dirname(dest));
}

export interface RollbackOptions {
  source: RollbackSource;
  /** `<home>/YouCoded/Personal/Conversations` (absolute). */
  conversationsDir: string;
  /** Used in the conflict file names. */
  deviceName: string;
  now: () => number;
  /** Where the list of deleted chats is written (the switch-over folder), as `rollback-report.json`. Chat ids only. */
  reportDir: string;
}

export async function exportStoreToOld(o: RollbackOptions): Promise<RollbackReport> {
  if (!path.isAbsolute(o.conversationsDir) || !path.isAbsolute(o.reportDir)) throw new Error('rollback folders must be absolute paths');
  const rep: RollbackReport = { written: [], alreadyThere: 0, keptLonger: [], asVersions: [], skippedEvicted: [], deleted: [], recordsWritten: 0, problems: [] };
  for (const c of await o.source.chats()) {
    if (c.deleted) { rep.deleted.push(c.chatId); continue; }
    const provider = providerOf(c.runtime); const id = c.chatId.slice(c.chatId.indexOf(':') + 1);
    const key = c.project ? path.basename(c.project) || 'Unknown' : 'Unknown';
    const dir = path.join(o.conversationsDir, provider, 'transcripts', key);
    let wroteMain = false;   // the main version's file is in place (written, equal or longer): only then is a record made
    for (const [i, v] of c.versions.entries()) {
      if (v.stored === 'evicted') { rep.skippedEvicted.push(c.chatId); continue; }     // never a stub
      if (v.lines === 0) continue;
      try {
        const sv = await storeView(o.source, c.chatId, v);
        const dest = path.join(dir, i === 0 ? `${id}.jsonl` : `${id} (from ${o.deviceName}, ${stamp(o.now())}).jsonl`);
        let dv: ChainView | null = null;
        try { dv = await fileView(dest, c.chatId); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }   // no destination yet: write it
        const rel = dv ? await relateCopies(sv, dv) : null;
        if (rel === 'same') { rep.alreadyThere++; wroteMain ||= i === 0; continue; }
        if (rel === 'b-prefix-of-a' || rel === null) { await writeStoreCopy(o.source, v, dest); rep.written.push(c.chatId); wroteMain ||= i === 0; continue; }   // the destination is empty or the start of the store's copy
        if (rel === 'a-prefix-of-b') { rep.keptLonger.push(c.chatId); wroteMain ||= i === 0; continue; }                                             // the destination is longer: left alone
        // diverged: the destination is never overwritten; the store's copy goes out under the old conflict name
        const alt = path.join(dir, `${id} (from ${o.deviceName}, ${stamp(o.now())}).jsonl`);
        let av: ChainView | null = null;
        try { av = await fileView(alt, c.chatId); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
        if (!av || (await relateCopies(sv, av)) === 'b-prefix-of-a') await writeStoreCopy(o.source, v, alt);
        rep.asVersions.push(c.chatId);
      } catch (cause) {
        reportFailure({ what: 'write one chat back to today\'s sync folder during rollback (it is tried again)', cause, where: 'mesh.switchover.rollback' });
        rep.problems.push(`could not write ${c.chatId}`);
      }
    }
    // a record only when none exists (never replace what today's sync keeps)
    if (wroteMain) {
      const recFile = path.join(o.conversationsDir, provider, `${id}.json`);
      try {
        const rec = { schema: RECORD_SCHEMA_VERSION, id, provider, projectName: key, originalPath: c.project ?? '', title: c.title ?? '', lastActive: new Date(c.lastUsedMs ?? o.now()).toISOString(), device: o.deviceName, flags: {}, transcriptRef: `${provider}/transcripts/${key}/${id}.jsonl`, createdAt: new Date(c.lastUsedMs ?? o.now()).toISOString(), note: '', noteUpdatedAt: new Date(c.lastUsedMs ?? o.now()).toISOString() };
        await fsp.mkdir(path.dirname(recFile), { recursive: true });
        await fsp.writeFile(recFile, JSON.stringify(rec), { flag: 'wx' }); rep.recordsWritten++;
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') { reportFailure({ what: 'write a conversation record during rollback', cause: e, where: 'mesh.switchover.rollback' }); rep.problems.push(`could not write the record of ${c.chatId}`); } }
    }
  }
  // the list of deleted chats, for the user (the old system has no tombstones)
  await fsp.mkdir(o.reportDir, { recursive: true });
  await fsp.writeFile(path.join(o.reportDir, 'rollback-report.json'), JSON.stringify({ deletedChats: rep.deleted, skippedBecauseLetGoOnThisDevice: [...new Set(rep.skippedEvicted)], extraVersionsWrittenUnderConflictNames: rep.asVersions }, null, 1));
  return rep;
}

/** The action for `SwitchEffects.run('export-store-to-old')`: ok only when nothing is left for a retry. Skipped evicted chats and deleted chats are not failures (they are reported). */
export async function exportOutcome(o: RollbackOptions): Promise<Outcome> {
  const r = await exportStoreToOld(o);
  return r.problems.length === 0 ? { ok: true } : { ok: false, reason: `${r.problems.length} chats could not be written back yet` };
}
