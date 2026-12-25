// Crash recovery: the editor streams edits (save_changes) and can replay them (recovery_load); main
// keeps the log, so nothing typed is lost to a crash or an early close.
// One journal per document under <userData>/office-recovery/<hash of path> (0700):
//   info.json    file, kind, how much of the log the file already holds
//   base.bin     the Editor.bin the log replays onto
//   media/       the document's pictures
//   changes.log  [deleteIndex | null, [change, …]] per line, append-only
// Created on the first edit only. `rev` counts batches, not changes: undo + redo can restore the length.
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { log } from '../logger';
import type { OfficeSession } from './office-sessions';

let root: string | null = null;
export function keepRecoveryIn(userData: string): void {
  root = path.join(userData, 'office-recovery');
}

interface Journal {
  dir: string;
  /** A newer session of the same file takes over. */
  owner: string;
  docType: string;
  rev: number;
  savedRev: number;
  len: number;
  /** Where the editor's own numbering starts: after a recovery sdkjs's deleteIndex does not count replayed edits. */
  offset: number;
  start: Promise<void> | null;
  chain: Promise<void>;
  media: Set<string>;
  /** A write failed (a full disk): edits are missing from it. */
  partial?: boolean;
}
const journals = new Map<string, Journal>(); // by the session's (real) file path

const keyOf = (file: string) => createHash('sha256').update(file).digest('hex').slice(0, 32);
const DOC_TYPES = new Set(['word', 'cell', 'slide', 'pdf']);

function mine(s: OfficeSession): Journal | null {
  const j = journals.get(s.path);
  return j && j.owner === s.token ? j : null;
}
function queue(j: Journal, work: () => Promise<void>): Promise<void> {
  // Never rejects: one failed write must not stop the next; logged only.
  j.chain = j.chain.then(work).catch((e) => { j.partial = true; log('WARN', 'Office', 'recovery journal write failed', { error: String(e) }); });
  return j.chain;
}
async function fileStamp(file: string): Promise<{ size: number; mtimeMs: number } | null> {
  const st = await fsp.stat(file).catch(() => null);
  return st ? { size: st.size, mtimeMs: st.mtimeMs } : null;
}
/** A wedged disk must not hold an open. */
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
  // A phone types on over a file that changed under it: the edits belong to the file it knew, so they are offered over the
  // newer one, never replayed into it.
  const file = s.senderId < 0 && s.knownStamp ? s.knownStamp : await fileStamp(s.path);
  const info = { owner: s.token, path: s.path, docType: j.docType, savedRev: j.savedRev, file };
  await fsp.writeFile(path.join(j.dir, 'info.json.part'), JSON.stringify(info));
  await fsp.rename(path.join(j.dir, 'info.json.part'), path.join(j.dir, 'info.json'));
}
async function syncMedia(j: Journal, s: OfficeSession): Promise<void> {
  // Picture names are never reused.
  const names = await fsp.readdir(path.join(s.temp, 'media')).catch(() => [] as string[]);
  for (const n of names) {
    if (j.media.has(n)) continue;
    await fsp.copyFile(path.join(s.temp, 'media', n), path.join(j.dir, 'media', n));
    j.media.add(n);
  }
}
function started(j: Journal, s: OfficeSession): Promise<void> {
  if (!j.start) {
    // A previous journal of this file may still be appending to the folder.
    j.start = j.chain.then(async () => {
      // An unrecovered journal with unsaved edits is set aside and offered, never silently deleted.
      const old = await readJournal(j.dir);
      if (old && old.info.path === s.path && old.rev > old.info.savedRev) {
        const held = heldDir(s.path);
        // Keep an already-waiting held set too.
        const to = (await exists(held)) ? `${held}-${Date.now()}` : held;
        await fsp.rename(j.dir, to).catch((e) => log('WARN', 'Office', 'could not set earlier unsaved edits aside', { error: String(e) }));
      }
      await fsp.rm(j.dir, { recursive: true, force: true });
      await fsp.mkdir(path.join(j.dir, 'media'), { recursive: true, mode: 0o700 });
      // write_editor_bin waits for this before replacing it.
      await fsp.copyFile(path.join(s.temp, 'Editor.bin'), path.join(j.dir, 'base.bin'));
      await syncMedia(j, s);
      await writeInfo(j, s);
    });
    j.chain = j.start.catch((e) => { j.partial = true; log('WARN', 'Office', 'recovery journal could not start', { error: String(e) }); });
  }
  return j.start;
}

export function beginRecovery(s: OfficeSession, docType: unknown): void {
  if (!root) return;
  const prior = journals.get(s.path);
  journals.set(s.path, {
    dir: path.join(root, keyOf(s.path)), owner: s.token, docType: typeof docType === 'string' && DOC_TYPES.has(docType) ? docType : 'word',
    rev: 0, savedRev: 0, len: 0, offset: 0, start: null, media: new Set(),
    chain: prior ? prior.chain : Promise.resolve(),
  });
}

/** Counted before any await, so a following save knows what its bytes hold. */
export function recordChanges(s: OfficeSession, changes: string[], deleteIndex: number | null): void {
  const j = mine(s);
  if (!j) return;
  const before = j.len;
  const at = deleteIndex === null ? null : j.offset + deleteIndex;
  if (at !== null && at >= 0 && at < j.len) j.len = at;
  j.len += changes.length;
  // An empty batch is a save's position marker.
  if (changes.length === 0 && j.len === before) return;
  j.rev += 1;
  const line = JSON.stringify([at, changes]) + '\n';
  started(j, s).catch(() => {}); // logged by the chain
  void queue(j, async () => {
    await syncMedia(j, s);
    await fsp.appendFile(path.join(j.dir, 'changes.log'), line);
  });
}

export function recoveryRev(s: OfficeSession): number {
  return mine(s)?.rev ?? 0;
}

export async function beforeBinReplaced(s: OfficeSession): Promise<void> {
  const j = mine(s);
  // Never fail the save over the journal.
  if (j) await started(j, s).catch(() => {});
}

export function markRecoverySaved(s: OfficeSession, rev: number): void {
  const j = mine(s);
  if (!j || rev <= j.savedRev) return;
  j.savedRev = rev;
  if (j.start) void queue(j, () => writeInfo(j, s));
}

interface OnDisk { info: { owner?: string; path: string; docType: string; savedRev: number; file: { size: number; mtimeMs: number } | null; overChange?: boolean }; list: string[]; rev: number }
async function writeOwner(dir: string, info: OnDisk['info'], owner: string): Promise<void> {
  await fsp.writeFile(path.join(dir, 'info.json.part'), JSON.stringify({ ...info, owner }));
  await fsp.rename(path.join(dir, 'info.json.part'), path.join(dir, 'info.json'));
}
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
      // A crash can cut the last line.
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

/** This document's only, and no folders (the frame learns no paths). */
export async function recoveryCandidates(s: OfficeSession): Promise<Array<{ id: string; name: string; docType: string; modifiedMs: number; partial?: true }>> {
  if (!root) return [];
  const dir = path.join(root, keyOf(s.path));
  if (!(await settled(s.path))) return []; // a reloaded page's last edits may still be writing
  const j = await readJournal(dir);
  if (!j || j.info.path !== s.path || j.rev <= j.info.savedRev) return [];
  const st = await fsp.stat(path.join(dir, 'changes.log')).catch(() => null);
  const partial = journals.get(s.path)?.partial ? { partial: true as const } : {};
  return [{ id: keyOf(s.path), name: path.basename(s.path), docType: j.info.docType, modifiedMs: st?.mtimeMs ?? Date.now(), ...partial }];
}

/**
 * Put the journal's base and pictures in the session temp and return the edits; this session takes the journal over.
 * outsideChange: the file changed since its last save.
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
  await writeOwner(dir, j.info, s.token);
  const now = await fileStamp(s.path);
  const was = j.info.file;
  journals.set(s.path, {
    dir, owner: s.token, docType: j.info.docType, rev: j.rev, savedRev: j.info.savedRev, len: j.list.length, offset: j.list.length,
    start: Promise.resolve(), chain: Promise.resolve(), media: new Set(await fsp.readdir(path.join(dir, 'media')).catch(() => [] as string[])),
  });
  return {
    id: keyOf(s.path), // bytes when asked, as open_file
    data: await fsp.readFile(base).then((b) => asBytes ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : b.toString('base64')),
    name: path.basename(s.path), path: path.basename(s.path), docType: j.info.docType, changes: j.list,
    outsideChange: j.info.overChange === true || !!was && !!now && (was.size !== now.size || was.mtimeMs !== now.mtimeMs),
  };
}

// Edits for a file since changed outside are never replayed unasked (they would overwrite the change): the journal is
// set aside (.held) and the person chooses Recover or Discard.
const heldDir = (file: string) => path.join(root!, `${keyOf(file)}.held`);
const exists = (p: string) => fsp.stat(p).then(() => true, () => false);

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

/** The held journal replaces this session's, marked as made over a changed file. */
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

export async function discardHeldRecovery(file: string): Promise<void> {
  if (root) await fsp.rm(heldDir(file), { recursive: true, force: true }).catch(() => {});
}

export async function discardRecoveryFor(file: string): Promise<void> {
  if (!root) return;
  await settled(file);
  journals.delete(file);
  await fsp.rm(path.join(root, keyOf(file)), { recursive: true, force: true }).catch(() => {});
  await discardHeldRecovery(file);
}

/**
 * Journals follow a rename (held one too); best effort, and an existing target is not merged. The file must not be
 * open.
 */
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
      // Path rewritten BEFORE the folder moves, or startup would sweep it.
      await writePath(from, newFile);
      // A journal under the new key is another file's: set it aside rather than lose this one.
      const aside = `${to}.stale-${Date.now()}`;
      const hadTarget = await exists(to);
      if (hadTarget) await fsp.rename(to, aside);
      try {
        await fsp.rename(from, to);
      } catch (e) {
        if (hadTarget) await fsp.rename(aside, to).catch(() => {});
        await writePath(from, oldFile).catch(() => {});
        throw e;
      }
    } catch (e) {
      log('WARN', 'Office', 'a recovery journal could not follow a rename', { code: (e as NodeJS.ErrnoException)?.code ?? null });
    }
  }
}

export const RECOVERY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Gone only if the file is ENOENT AND its folder is readable: an unplugged drive must keep its journal (and its
 *  place in Recent). */
export async function surelyGone(file: string): Promise<boolean> {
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

/** Only the edits that session kept, waiting or set aside: another editor's may be the only copy of its typing. */
export async function discardRecoveryOwnedBy(file: string, token: string): Promise<void> {
  if (!root) return;
  await settled(file);
  for (const dir of [path.join(root, keyOf(file)), heldDir(file)]) {
    const j = await readJournal(dir);
    if (j?.info.owner === token) await fsp.rm(dir, { recursive: true, force: true }).catch(() => { /* benign: offered again */ });
  }
}

export async function passOnRecovery(file: string, from: string, to: string): Promise<void> {
  if (!root) return;
  await settled(file);
  for (const dir of [path.join(root, keyOf(file)), heldDir(file)]) {
    const j = await readJournal(dir);
    if (j?.info.owner === from) await writeOwner(dir, j.info, to);
  }
}

/** Discarding on purpose; this session stops journaling too. */
export async function discardRecovery(s: OfficeSession): Promise<void> {
  if (!root || (s.continues && s.continues.token !== s.token)) return; // it journals nothing itself: what is there is someone else's
  const j = journals.get(s.path);
  if (j && j.owner !== s.token) return;
  journals.delete(s.path);
  await j?.chain;
  await fsp.rm(path.join(root, keyOf(s.path)), { recursive: true, force: true }).catch(() => {});
}

async function settle(file: string, j: Journal): Promise<void> {
  journals.delete(file);
  await j.chain;
  if (j.rev <= j.savedRev) await fsp.rm(j.dir, { recursive: true, force: true }).catch(() => {});
}

export async function closeRecovery(s: OfficeSession): Promise<void> {
  const j = mine(s);
  if (j) await settle(s.path, j);
}

/** Caller caps the wait. */
export async function settleAllRecovery(): Promise<void> {
  await Promise.all([...journals.entries()].map(([file, j]) => settle(file, j)));
}

/** Test only. */
export function resetRecoveryForTests(): void {
  journals.clear();
  root = null;
}
