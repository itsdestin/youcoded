// Crash recovery for Office documents: the editor's OWN recovery, kept by main.
//
// WHY: Euro-Office's bridge.js already streams every batch of edits to its host as it is made
// (save_changes, about once a second while the person types) and can replay such a log through the
// editor's own open pipeline (recovery_load → _recoveryEnqueue). Its host only had to keep the log.
// With it kept, nothing typed is lost when the app crashes, is killed, or a window closes before the
// next save — the next open of that file replays what never reached it. That made the close/quit
// "save every document first" handshake unnecessary, and it is gone.
//
// One journal per document, in a private folder under <userData>/office-recovery/ (0700, like the
// session temp folders), named by a hash of the file's path so no folder name says where it lives:
//   info.json    the file it belongs to, its kind, and how much of the log the file already holds
//   base.bin     the editor's starting point: the Editor.bin it opened (the log replays onto it)
//   media/       that document's pictures, and every picture added while editing
//   changes.log  one line per batch: [deleteIndex | null, [change, …]] — appended, never rewritten
// WHY lazily (only on the first real edit): opening a file to read it writes nothing.
// WHY `rev` and not a count of changes: an undo shortens the list (deleteIndex) and a redo can bring
// it back to the same length; every batch that changes anything is one more revision, and the file
// holds every revision up to the one its last save was made from (`savedRev`).
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { log } from '../logger';
import type { OfficeSession } from './office-sessions';

let root: string | null = null;
/** Where journals live (registerOfficeIpc passes userData at startup). */
export function keepRecoveryIn(userData: string): void {
  root = path.join(userData, 'office-recovery');
}

interface Journal {
  dir: string;
  /** The session (token) writing it. A newer session of the same file takes it over. */
  owner: string;
  docType: string;
  /** Edits received (in memory, counted as they arrive) / held by the file / in the list now. */
  rev: number;
  savedRev: number;
  len: number;
  /** Where the editor's own numbering starts in the list. WHY: after a recovery, sdkjs counts its
   *  deleteIndex from the start of ITS session, not counting the replayed edits (measured in the dev
   *  window 2026-09-30: the first undo-trim after a recovery said 0, not 37). 0 for a fresh journal. */
  offset: number;
  /** The folder, base and info, written once (on the first edit or the first save). */
  start: Promise<void> | null;
  /** Every disk write for this journal, in arrival order. */
  chain: Promise<void>;
  /** Pictures already copied into media/. */
  media: Set<string>;
}
const journals = new Map<string, Journal>(); // by the session's (real) file path

const keyOf = (file: string) => createHash('sha256').update(file).digest('hex').slice(0, 32);
const DOC_TYPES = new Set(['word', 'cell', 'slide', 'pdf']);

function mine(s: OfficeSession): Journal | null {
  const j = journals.get(s.path);
  return j && j.owner === s.token ? j : null;
}
function queue(j: Journal, work: () => Promise<void>): Promise<void> {
  // WHY never rejecting: one failed write (a full disk) must not stop the next — and recovery is a
  // safety net; its failure is logged, never shown as a failed save.
  j.chain = j.chain.then(work).catch((e) => log('WARN', 'Office', 'recovery journal write failed', { error: String(e) }));
  return j.chain;
}
async function fileStamp(file: string): Promise<{ size: number; mtimeMs: number } | null> {
  const st = await fsp.stat(file).catch(() => null);
  return st ? { size: st.size, mtimeMs: st.mtimeMs } : null;
}
/** How long an open waits for a journal's earlier writes (a reloaded page's last edits). WHY capped
 *  (fix round 1): a wedged disk must not hold an open; past it the file opens as it is, logged. */
const CHAIN_WAIT_MS = 2_000;
async function settled(file: string): Promise<boolean> {
  const chain = journals.get(file)?.chain;
  if (!chain) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ok = await Promise.race([chain.then(() => true), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), CHAIN_WAIT_MS)))]);
  clearTimeout(timer);
  if (!ok) log('WARN', 'Office', 'recovery journal still writing; opening the file as it is');
  return ok;
}
async function writeInfo(j: Journal, s: OfficeSession): Promise<void> {
  const info = { path: s.path, docType: j.docType, savedRev: j.savedRev, file: await fileStamp(s.path) };
  // Write-then-rename: a crash mid-write must not leave half an info file (the journal would be lost).
  await fsp.writeFile(path.join(j.dir, 'info.json.part'), JSON.stringify(info));
  await fsp.rename(path.join(j.dir, 'info.json.part'), path.join(j.dir, 'info.json'));
}
async function syncMedia(j: Journal, s: OfficeSession): Promise<void> {
  // Picture files are never changed once written (office-pictures.ts writes each under a new
  // name), so a name already copied never needs copying again.
  const names = await fsp.readdir(path.join(s.temp, 'media')).catch(() => [] as string[]);
  for (const n of names) {
    if (j.media.has(n)) continue;
    await fsp.copyFile(path.join(s.temp, 'media', n), path.join(j.dir, 'media', n));
    j.media.add(n);
  }
}
function started(j: Journal, s: OfficeSession): Promise<void> {
  if (!j.start) {
    // WHY behind the chain: the previous journal of this file (a reloaded page's) may still be
    // appending to the same folder, which this replaces. And the chain waits for the start, so no
    // line is appended to a folder not made yet.
    j.start = j.chain.then(async () => {
      // A journal left from before that was not recovered (the editor began afresh) goes now —
      // unless it still holds edits no save has: then it is set aside as this file's held edits,
      // offered (Recover / Discard) at the next open. WHY (independent review, 2026-11-14): an
      // open that could not replay it (its writes still settling past the 2 s wait, a base too
      // large) began afresh, and the first new keystroke here silently deleted the old typing.
      const old = await readJournal(j.dir);
      if (old && old.info.path === s.path && old.rev > old.info.savedRev) {
        const held = heldDir(s.path);
        // A held set already waiting keeps its place; this one is kept beside it (still on disk,
        // pruned like any old journal) rather than replacing either.
        const to = (await exists(held)) ? `${held}-${Date.now()}` : held;
        await fsp.rename(j.dir, to).catch((e) => log('WARN', 'Office', 'could not set earlier unsaved edits aside', { error: String(e) }));
      }
      await fsp.rm(j.dir, { recursive: true, force: true });
      await fsp.mkdir(path.join(j.dir, 'media'), { recursive: true, mode: 0o700 });
      // Still the Editor.bin the editor opened: write_editor_bin waits for this before replacing it.
      await fsp.copyFile(path.join(s.temp, 'Editor.bin'), path.join(j.dir, 'base.bin'));
      await syncMedia(j, s);
      await writeInfo(j, s);
    });
    j.chain = j.start.catch((e) => log('WARN', 'Office', 'recovery journal could not start', { error: String(e) }));
  }
  return j.start;
}

/** The editor opened the document (recovery_begin): a fresh journal, written on its first edit. */
export function beginRecovery(s: OfficeSession, docType: unknown): void {
  if (!root) return;
  const prior = journals.get(s.path);
  journals.set(s.path, {
    dir: path.join(root, keyOf(s.path)), owner: s.token, docType: typeof docType === 'string' && DOC_TYPES.has(docType) ? docType : 'word',
    rev: 0, savedRev: 0, len: 0, offset: 0, start: null, media: new Set(),
    // After the previous journal of this file has finished writing (a reload of the same document).
    chain: prior ? prior.chain : Promise.resolve(),
  });
}

/** One batch of edits (save_changes). Counted at once — before any await — so a save asked for
 *  right after it knows exactly which edits its bytes hold (recoveryRev). */
export function recordChanges(s: OfficeSession, changes: string[], deleteIndex: number | null): void {
  const j = mine(s);
  if (!j) return;
  const before = j.len;
  // Kept as a place in the whole list, so the log reads the same whichever session wrote it.
  const at = deleteIndex === null ? null : j.offset + deleteIndex;
  if (at !== null && at >= 0 && at < j.len) j.len = at;
  j.len += changes.length;
  // A save marks where it is with an empty batch at the current length: nothing changed.
  if (changes.length === 0 && j.len === before) return;
  j.rev += 1;
  const line = JSON.stringify([at, changes]) + '\n';
  started(j, s).catch(() => {}); // logged by the chain
  void queue(j, async () => {
    await syncMedia(j, s);
    await fsp.appendFile(path.join(j.dir, 'changes.log'), line);
  });
}

/** How many edits the editor has sent so far (taken when its bytes arrive for a save). */
export function recoveryRev(s: OfficeSession): number {
  return mine(s)?.rev ?? 0;
}

/** Before the session's Editor.bin is replaced by a save's bytes: the starting point is kept. */
export async function beforeBinReplaced(s: OfficeSession): Promise<void> {
  const j = mine(s);
  // A journal that cannot start is logged (above), never a reason for the save itself to fail.
  if (j) await started(j, s).catch(() => {});
}

/** A save landed holding every edit up to `rev`: those are no longer anything to recover. */
export function markRecoverySaved(s: OfficeSession, rev: number): void {
  const j = mine(s);
  if (!j || rev <= j.savedRev) return;
  j.savedRev = rev;
  if (j.start) void queue(j, () => writeInfo(j, s));
}

interface OnDisk { info: { path: string; docType: string; savedRev: number; file: { size: number; mtimeMs: number } | null; overChange?: boolean }; list: string[]; rev: number }
async function readJournal(dir: string): Promise<OnDisk | null> {
  try {
    const info = JSON.parse(await fsp.readFile(path.join(dir, 'info.json'), 'utf8'));
    if (!info || typeof info.path !== 'string' || typeof info.savedRev !== 'number') return null;
    const text = await fsp.readFile(path.join(dir, 'changes.log'), 'utf8').catch(() => '');
    let list: string[] = [];
    let rev = 0;
    for (const line of text.split('\n')) {
      if (!line) continue;
      let batch: unknown;
      // WHY skip a line that does not parse: a crash can cut the last append short.
      try { batch = JSON.parse(line); } catch { continue; }
      if (!Array.isArray(batch) || !Array.isArray(batch[1])) continue;
      const [d, changes] = batch as [unknown, unknown[]];
      const before = list.length;
      if (typeof d === 'number' && d >= 0 && d < list.length) list = list.slice(0, d);
      list.push(...changes.filter((c): c is string => typeof c === 'string'));
      if (changes.length > 0 || list.length !== before) rev += 1;
    }
    return { info, list, rev };
  } catch {
    return null; // no journal (the usual case), or one that cannot be read: nothing to offer
  }
}

/** recovery_candidates: this document's unsaved edits, if a journal holds any — never another
 *  file's, and never a folder (the frame learns no paths). */
export async function recoveryCandidates(s: OfficeSession): Promise<Array<{ id: string; name: string; docType: string; modifiedMs: number }>> {
  if (!root) return [];
  const dir = path.join(root, keyOf(s.path));
  if (!(await settled(s.path))) return []; // a reloaded page's last edits may still be writing
  const j = await readJournal(dir);
  if (!j || j.info.path !== s.path || j.rev <= j.info.savedRev) return [];
  const st = await fsp.stat(path.join(dir, 'changes.log')).catch(() => null);
  return [{ id: keyOf(s.path), name: path.basename(s.path), docType: j.info.docType, modifiedMs: st?.mtimeMs ?? Date.now() }];
}

/**
 * recovery_load: put the journal's starting point and pictures into this session's temp folder
 * (what the editor and the office:// pictures route read) and hand the editor the bytes and the
 * edits to replay. This session takes the journal over and goes on writing it. `outsideChange`:
 * the file changed outside Office since its last save here — the editor still recovers the edits
 * (the file as it was is kept by Versions as "When you opened it"), and the strip says so.
 */
export async function loadRecovery(s: OfficeSession, id: unknown, maxBytes: number, asBytes = false): Promise<{ id: string; data: string | Uint8Array; name: string; path: string; docType: string; changes: string[]; outsideChange: boolean } | null> {
  if (!root || id !== keyOf(s.path)) return null;
  const dir = path.join(root, keyOf(s.path));
  if (!(await settled(s.path))) return null;
  const j = await readJournal(dir);
  if (!j || j.info.path !== s.path || j.rev <= j.info.savedRev) return null;
  const base = path.join(dir, 'base.bin');
  const size = (await fsp.stat(base)).size;
  if (size > maxBytes) return null;
  await fsp.rm(path.join(s.temp, 'media'), { recursive: true, force: true });
  await fsp.cp(path.join(dir, 'media'), path.join(s.temp, 'media'), { recursive: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
  await fsp.copyFile(base, path.join(s.temp, 'Editor.bin'));
  const now = await fileStamp(s.path);
  const was = j.info.file;
  journals.set(s.path, {
    dir, owner: s.token, docType: j.info.docType, rev: j.rev, savedRev: j.info.savedRev, len: j.list.length, offset: j.list.length,
    start: Promise.resolve(), chain: Promise.resolve(), media: new Set(await fsp.readdir(path.join(dir, 'media')).catch(() => [] as string[])),
  });
  return {
    id: keyOf(s.path), // WHY bytes when asked: same as open_file — the editor start no longer round-trips 140 MB of text.
    data: await fsp.readFile(base).then((b) => asBytes ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : b.toString('base64')),
    // The name only: bridge.js uses the path for the document's name and extension, never to read.
    name: path.basename(s.path), path: path.basename(s.path), docType: j.info.docType, changes: j.list,
    outsideChange: j.info.overChange === true || !!was && !!now && (was.size !== now.size || was.mtimeMs !== now.mtimeMs),
  };
}

// ── Edits kept for a file that changed outside Office since ──
// WHY never replayed on their own: the edits were made to the file as it was, and replaying them
// would overwrite what changed it since (the assistant's comments, another app). So at open such a
// journal is set aside (<key>.held), the file opens as it is on disk, and the person chooses on
// the strip: Recover unsaved changes (the held journal comes back and the editor reopens with it;
// the file as it is stays in Versions, kept when it opened) or Discard. Kept until they answer.
const heldDir = (file: string) => path.join(root!, `${keyOf(file)}.held`);
const exists = (p: string) => fsp.stat(p).then(() => true, () => false);

/** office:open, before the editor starts: whether to offer this file's held edits (sets them aside
 *  first when the file changed since). Never touches a journal a live session is writing. */
export async function offerRecovery(file: string): Promise<boolean> {
  if (!root) return false;
  if (await exists(heldDir(file))) return true;
  if (journals.has(file)) return false;
  const dir = path.join(root, keyOf(file));
  const j = await readJournal(dir);
  if (!j || j.info.path !== file || j.rev <= j.info.savedRev) return false;
  const now = await fileStamp(file);
  const was = j.info.file;
  if (now && was && now.size === was.size && now.mtimeMs === was.mtimeMs) return false; // unchanged: replayed at open
  await fsp.rename(dir, heldDir(file));
  return true;
}

/** Recover unsaved changes: the held journal replaces whatever this session journaled since, and
 *  is marked as made over a changed file (so the strip says the file's version is in Versions). */
export async function acceptHeldRecovery(s: OfficeSession): Promise<boolean> {
  if (!root || !(await exists(heldDir(s.path)))) return false;
  await settled(s.path); // what this session journaled meanwhile is replaced below
  journals.delete(s.path);
  const dir = path.join(root, keyOf(s.path));
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.rename(heldDir(s.path), dir);
  const info = JSON.parse(await fsp.readFile(path.join(dir, 'info.json'), 'utf8'));
  info.file = await fileStamp(s.path);
  info.overChange = true;
  await fsp.writeFile(path.join(dir, 'info.json'), JSON.stringify(info));
  return true;
}

/** Discard on the offer: the held edits go. */
export async function discardHeldRecovery(file: string): Promise<void> {
  if (root) await fsp.rm(heldDir(file), { recursive: true, force: true }).catch(() => {});
}

/** A restore put a kept version back: edits journaled against the old content are
 *  meaningless now. The reloading editor begins a fresh journal from the restored file. */
export async function discardRecoveryFor(file: string): Promise<void> {
  if (!root) return;
  await settled(file);
  journals.delete(file);
  await fsp.rm(path.join(root, keyOf(file)), { recursive: true, force: true }).catch(() => {});
  await discardHeldRecovery(file);
}

/** A file was renamed in the app: its journal (and a set-aside `.held` one) follow it. The folders
 *  are keyed on the path and their info.json records it (offerRecovery refuses a journal whose
 *  info.path differs), so both are moved and rewritten. WHY best-effort: the rename has already
 *  happened; a journal that cannot follow is only logged. A target key that already has a folder
 *  is left alone (nothing is merged). The file must not be open (the caller checked). */
export async function moveRecovery(oldFile: string, newFile: string): Promise<void> {
  if (!root) return;
  const writePath = async (dir: string, file: string) => {
    const infoFile = path.join(dir, 'info.json');
    const info = JSON.parse(await fsp.readFile(infoFile, 'utf8'));
    info.path = file;
    await fsp.writeFile(`${infoFile}.part`, JSON.stringify(info));
    await fsp.rename(`${infoFile}.part`, infoFile); // whole or not at all, like writeInfo
  };
  for (const [from, to] of [
    [path.join(root, keyOf(oldFile)), path.join(root, keyOf(newFile))],
    [heldDir(oldFile), heldDir(newFile)],
  ]) {
    try {
      if (!(await exists(from))) continue;
      // WHY the path is rewritten BEFORE the folder moves: a journal must never sit under the new
      // key still naming the old path (offerRecovery would refuse it and startup would sweep it).
      // If the rewrite fails nothing has moved and the journal stays whole under the old key.
      await writePath(from, newFile);
      // WHY set aside, not skipped: a journal already under the new key belongs to some other file
      // that once had this name. Skipping would leave this one to be swept as "file gone"; instead
      // the other is renamed out of the way (pruneRecovery removes it after 30 quiet days).
      const aside = `${to}.stale-${Date.now()}`;
      const hadTarget = await exists(to);
      if (hadTarget) await fsp.rename(to, aside);
      try {
        await fsp.rename(from, to);
      } catch (e) {
        // Undo, so nothing is left half-moved.
        if (hadTarget) await fsp.rename(aside, to).catch(() => {});
        await writePath(from, oldFile).catch(() => {});
        throw e;
      }
    } catch (e) {
      log('WARN', 'Office', 'a recovery journal could not follow a rename', { code: (e as NodeJS.ErrnoException)?.code ?? null });
    }
  }
}

/** Startup tidy-up, never awaited by anyone: journals of files that are gone, and
 *  journals nothing touched for 30 days, are removed. */
export const RECOVERY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** WHY not plain `!exists` (office review 2026-11-14): any failed look counted as "gone", so a
 *  file on a USB stick or network drive that was not connected at launch — or a permission
 *  hiccup — had its unsaved edits deleted for good. Gone means: the file is missing (ENOENT) AND
 *  its folder is still there to say so. Anything else keeps the journal (30-day rule still applies). */
async function surelyGone(file: string): Promise<boolean> {
  try {
    await fsp.stat(file);
    return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    return exists(path.dirname(file));
  }
}
export async function pruneRecovery(now = Date.now()): Promise<void> {
  if (!root) return;
  const names = await fsp.readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      const info = JSON.parse(await fsp.readFile(path.join(dir, 'info.json'), 'utf8')) as { path?: unknown };
      const touched = Math.max(...(await Promise.all(['info.json', 'changes.log'].map((f) => fsp.stat(path.join(dir, f)).then((st) => st.mtimeMs, () => 0)))));
      const gone = typeof info.path !== 'string' || (await surelyGone(info.path));
      if (!gone && now - touched < RECOVERY_MAX_AGE_MS) continue;
      if (typeof info.path === 'string' && journals.has(info.path)) continue; // being written right now
    } catch { /* no readable info: a broken journal, nothing can recover it */ }
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** recovery_discard, Close without saving, Discard and quit: these edits are let go of on purpose.
 *  WHY the journal stops for this session too: its starting point would no longer match. */
export async function discardRecovery(s: OfficeSession): Promise<void> {
  if (!root) return;
  const j = journals.get(s.path);
  if (j && j.owner !== s.token) return;
  journals.delete(s.path);
  await j?.chain;
  await fsp.rm(path.join(root, keyOf(s.path)), { recursive: true, force: true }).catch(() => {});
}

async function settle(file: string, j: Journal): Promise<void> {
  journals.delete(file);
  await j.chain;
  // Kept while it holds edits the file does not: the next open of the file offers them back.
  if (j.rev <= j.savedRev) await fsp.rm(j.dir, { recursive: true, force: true }).catch(() => {});
}

/** The document closed (its tab, its window): an all-saved journal goes. */
export async function closeRecovery(s: OfficeSession): Promise<void> {
  const j = mine(s);
  if (j) await settle(s.path, j);
}

/** Quit: every all-saved journal goes; the rest stay for the next launch. Capped by the caller. */
export async function settleAllRecovery(): Promise<void> {
  await Promise.all([...journals.entries()].map(([file, j]) => settle(file, j)));
}

/** Tests only. */
export function resetRecoveryForTests(): void {
  journals.clear();
  root = null;
}
