// Kept versions of Office files: how an autosaved change is undone.
//   userData/office-versions/<sha1 of real path>/index.json {updatedAt, path, versions}, casWrite only
//   <id>.<reason>.<ext>: one whole copy each; the reason survives a lost index entry
// Priority: never lose the person's file, then never lose a version (copy written before the index names
// it; index drops it before the copy is removed). No hashing: it would stall main.
import { randomBytes, createHash } from 'node:crypto';
import { constants as fsc, promises as fsp } from 'node:fs';
import path from 'node:path';
import type { OfficeVersion } from '../../shared/office-types';
import { CAS_REPLACE_ANY, casWrite, renameReplacing, type CasExpectation } from '../artifacts/cas-write';
import { noteOwnWrite } from '../artifacts/project-watcher';
import { authorizeArtifactWrite } from '../artifacts/write-authorization';
import { log } from '../logger';
import { finishCopy, saveDirPrefix, sweepStaleSaveDirsSoon } from './office-commands';

const KEEP_ALL_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PER_FILE = 50;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

const MSG = {
  notKept: 'That version is no longer kept.',
  damaged: "That kept copy is damaged, so it can't be restored.",
  protected: "Office can't change files in this protected folder.",
  needsConfirm: "Office can't change settings files like this one yet.",
  folderGone: "This file's folder no longer exists.",
  noPermission: "Office doesn't have permission to change this file.",
  diskFull: "The disk is full, so Office couldn't restore this version.",
  readOnly: "This file is on a read-only disk, so Office couldn't restore it.",
  general: "Office couldn't restore this version.",
} as const;

interface Entry extends OfficeVersion {
  ext: string;
}
interface Index {
  updatedAt: string;
  /** For a person browsing the folder; nothing reads it. */
  path: string;
  versions: Entry[];
}

const ID_RE = /^\d{4}-\d{2}-\d{2}T\d{6}\.\d{3}Z-[0-9a-f]{4}$/;
const EXT_RE = /^(docx|xlsx|pptx)$/;
const INDEX = 'index.json';
// Old enough to be crash debris.
const STRAY_AGE_MS = 60 * 60 * 1000;

export function versionsDir(userData: string, filePath: string): string {
  // Hash of the REAL path: a safe folder name that does not reveal the location.
  return path.join(userData, 'office-versions', createHash('sha1').update(filePath).digest('hex'));
}

/** All from the last 24 h; 1-30 days: newest per local day; nothing older; at most 50. */
export function pruneKeep(versions: { id: string; at: string; bytes: number }[], now: Date): Set<string> {
  const newestFirst = [...versions].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const keep: string[] = [];
  const daysSeen = new Set<string>();
  for (const v of newestFirst) {
    const at = new Date(v.at);
    const age = now.getTime() - at.getTime();
    // A clock change must never discard a version.
    if (!Number.isFinite(age) || age <= KEEP_ALL_MS) { keep.push(v.id); continue; }
    if (age > KEEP_DAYS_MS) continue;
    const day = `${at.getFullYear()}-${at.getMonth()}-${at.getDate()}`;
    if (daysSeen.has(day)) continue;
    daysSeen.add(day);
    keep.push(v.id);
  }
  return new Set(keep.slice(0, MAX_PER_FILE));
}

// One operation per folder at a time; casWrite covers other processes.
const chains = new Map<string, Promise<unknown>>();
function locked<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const prior = chains.get(dir) ?? Promise.resolve();
  const p = prior.then(run, run);
  const tail = p.catch(() => undefined);
  chains.set(dir, tail);
  void tail.then(() => { if (chains.get(dir) === tail) chains.delete(dir); });
  return p;
}

const copyName = (e: { id: string; reason: string; ext: string }) => `${e.id}.${e.reason}.${e.ext}`;
const copyPath = (dir: string, e: { id: string; reason: string; ext: string }) => path.join(dir, copyName(e));
// Older <id>.<ext> copies are left unread.
const COPY_RE = /^(.+)\.(opened|autosave|before-restore|assistant)\.(docx|xlsx|pptx)$/;
const publicShape = (e: Entry): OfficeVersion => ({ id: e.id, at: e.at, reason: e.reason, bytes: e.bytes });
const byNewest = (a: Entry, b: Entry) => Date.parse(b.at) - Date.parse(a.at);

function isEntry(x: unknown): x is Entry {
  const e = x as Entry;
  return !!e && typeof e.id === 'string' && ID_RE.test(e.id) && typeof e.at === 'string' && typeof e.bytes === 'number'
    && typeof e.ext === 'string' && EXT_RE.test(e.ext) && (e.reason === 'opened' || e.reason === 'autosave' || e.reason === 'before-restore' || e.reason === 'assistant' || e.reason === 'other-device');
}

/** A damaged index is rebuilt from the copies, never treated as empty. */
async function readIndex(dir: string): Promise<{ versions: Entry[]; token: CasExpectation }> {
  let text: string;
  try {
    text = await fsp.readFile(path.join(dir, INDEX), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { versions: [], token: null };
    throw e;
  }
  try {
    const parsed = JSON.parse(text) as Partial<Index>;
    if (typeof parsed.updatedAt === 'string' && Array.isArray(parsed.versions)) {
      return { versions: parsed.versions.filter(isEntry).sort(byNewest), token: parsed.updatedAt };
    }
  } catch { /* fall through to the rebuild */ }
  log('WARN', 'Office', 'a versions index was unreadable; rebuilt it from the kept copies');
  return { versions: await adoptCopies(dir, [], 0), token: CAS_REPLACE_ANY };
}

/** Re-adds copies the index does not name, once old enough not to be in progress. */
async function adoptCopies(dir: string, versions: Entry[], minAgeMs: number): Promise<Entry[]> {
  const known = new Set(versions.map(copyName));
  const out = [...versions];
  const now = Date.now();
  for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
    const m = COPY_RE.exec(name);
    if (!m || known.has(name) || !ID_RE.test(m[1])) continue;
    const st = await fsp.stat(path.join(dir, name)).catch(() => null);
    if (!st?.isFile() || (minAgeMs > 0 && now - st.mtimeMs < minAgeMs)) continue;
    const iso = m[1].replace(/T(\d{2})(\d{2})(\d{2})/, 'T$1:$2:$3').replace(/-[0-9a-f]{4}$/, '');
    const at = Number.isFinite(Date.parse(iso)) ? new Date(iso).toISOString() : new Date(st.mtimeMs).toISOString();
    out.push({ id: m[1], at, reason: m[2] as Entry['reason'], bytes: st.size, ext: m[3] });
  }
  return out.sort(byNewest);
}

async function updateIndex(dir: string, filePath: string, change: (versions: Entry[]) => Entry[]): Promise<Entry[]> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { versions, token } = await readIndex(dir);
    const next = change(versions).sort(byNewest);
    // Random tail: two writes in one millisecond need different tokens.
    const index: Index = { updatedAt: `${new Date().toISOString()}#${randomBytes(4).toString('hex')}`, path: filePath, versions: next };
    // Default mode is fine inside this 0700 folder.
    const r = await casWrite(path.join(dir, INDEX), token, JSON.stringify(index, null, 1), (json) => (JSON.parse(json) as Index).updatedAt);
    if (r.committed) return next;
  }
  throw new Error('the versions index stayed busy');
}

function newId(now: Date): string {
  return `${now.toISOString().replace(/:/g, '')}-${randomBytes(2).toString('hex')}`;
}

async function sameAsCopy(dir: string, e: Entry, bytes: Buffer): Promise<boolean> {
  if (e.bytes !== bytes.length) return false;
  const kept = await fsp.readFile(copyPath(dir, e)).catch(() => null);
  return !!kept && kept.equals(bytes);
}

async function snapshotLocked(userData: string, filePath: string, reason: OfficeVersion['reason'], bytes: Buffer, now: Date): Promise<OfficeVersion | null> {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (!EXT_RE.test(ext)) return null;
  const dir = versionsDir(userData, filePath);
  // These are the person's documents.
  await fsp.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const { versions } = await readIndex(dir);
  if (versions[0] && (await sameAsCopy(dir, versions[0], bytes))) return null;
  // Reopening after a restore would duplicate the version just restored.
  const restoredId = justRestored.get(filePath);
  if (restoredId !== undefined) {
    justRestored.delete(filePath);
    const restored = versions.find((v) => v.id === restoredId);
    if (reason === 'opened' && restored && (await sameAsCopy(dir, restored, bytes))) return null;
  }

  const entry: Entry = { id: newId(now), at: now.toISOString(), reason, bytes: bytes.length, ext };
  const dest = copyPath(dir, entry);
  const part = `${dest}.part`;
  try {
    // Fsync'd before the index names it; a failed write must not leave a huge .part.
    const fh = await fsp.open(part, 'w', 0o600);
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(part, dest);
    await updateIndex(dir, filePath, (list) => [entry, ...list.filter((v) => v.id !== entry.id)]);
  } catch (e) {
    await fsp.rm(part, { force: true }).catch(() => {});
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw e;
  }
  // A failed prune never fails the snapshot.
  await pruneDirLocked(dir, filePath, now).catch((e) => log('WARN', 'Office', 'pruning versions failed', { error: String(e) }));
  return publicShape(entry);
}

/** Index first, then copies. */
async function pruneDirLocked(dir: string, filePath: string, now: Date, alsoDrop: ReadonlySet<string> = new Set()): Promise<Entry[]> {
  let dropped: Entry[] = [];
  const kept = await updateIndex(dir, filePath, (list) => {
    const keep = pruneKeep(list, now);
    dropped = list.filter((v) => !keep.has(v.id) || alsoDrop.has(v.id));
    return list.filter((v) => keep.has(v.id) && !alsoDrop.has(v.id));
  });
  for (const v of dropped) await fsp.rm(copyPath(dir, v), { force: true }).catch(() => {});
  return kept;
}

/** null when identical to the newest. */
export async function snapshot(userData: string, filePath: string, reason: OfficeVersion['reason'], bytes: Buffer): Promise<OfficeVersion | null> {
  return locked(versionsDir(userData, filePath), () => snapshotLocked(userData, filePath, reason, bytes, new Date()));
}

export async function list(userData: string, filePath: string): Promise<OfficeVersion[]> {
  // No catch: an error must read as "couldn't load", never "no versions".
  const { versions } = await readIndex(versionsDir(userData, filePath));
  return versions.map(publicShape);
}

const justRestored = new Map<string, string>();

class RestoreRefusal extends Error {}

/** Keeps the current file first (or replaces nothing), then writes back like a save. */
export async function restore(userData: string, filePath: string, id: string): Promise<{ ok: true } | { ok: false; message: string }> {
  if (typeof id !== 'string' || !ID_RE.test(id)) return { ok: false, message: MSG.notKept };
  const dir = versionsDir(userData, filePath);
  try {
    return await locked(dir, async () => {
      const { versions } = await readIndex(dir);
      const entry = versions.find((v) => v.id === id);
      if (!entry) return { ok: false as const, message: MSG.notKept };
      // Read first: the snapshot below may prune this very version.
      const bytes = await fsp.readFile(copyPath(dir, entry)).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') throw new RestoreRefusal(MSG.notKept);
        throw e;
      });
      // A truncated copy must never replace the file.
      if (bytes.length !== entry.bytes || bytes.subarray(0, 4).toString('latin1') !== 'PK\x03\x04') throw new RestoreRefusal(MSG.damaged);
      const current = await fsp.readFile(filePath).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return null; // deleted meanwhile: restoring brings it back
        throw e;
      });
      if (current) await snapshotLocked(userData, filePath, 'before-restore', current, new Date());
      await writeBack(filePath, bytes);
      justRestored.set(filePath, entry.id);
      return { ok: true as const };
    });
  } catch (e) {
    if (e instanceof RestoreRefusal) return { ok: false, message: e.message };
    const code = (e as NodeJS.ErrnoException)?.code;
    log('ERROR', 'Office', 'restoring a version failed', { error: String(e), code: code ?? null });
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, message: MSG.noPermission };
    if (code === 'ENOSPC') return { ok: false, message: MSG.diskFull };
    if (code === 'EROFS') return { ok: false, message: MSG.readOnly };
    return { ok: false, message: MSG.general };
  }
}

async function authorize(filePath: string): Promise<void> {
  const r = await authorizeArtifactWrite({ projectRoot: path.dirname(filePath), fullPath: filePath, mustStayInRoot: false });
  if (r.ok) return;
  if (r.error === 'protected-path') throw new RestoreRefusal(MSG.protected);
  if (r.error === 'needs-confirm') throw new RestoreRefusal(MSG.needsConfirm);
  throw new RestoreRefusal(MSG.folderGone);
}

// Same guarantees as saveFile: private folder beside the file, mode and group kept, re-authorized, atomic rename.
async function writeBack(target: string, bytes: Buffer): Promise<void> {
  await authorize(target);
  const orig = await fsp.stat(target).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (orig) await fsp.access(target, fsc.W_OK);
  const base = path.basename(target);
  // Sweep crash leftovers beside the file (not awaited).
  sweepStaleSaveDirsSoon(path.dirname(target), base);
  const priv = await fsp.mkdtemp(path.join(path.dirname(target), saveDirPrefix(base)));
  try {
    const tmp = path.join(priv, base);
    await fsp.writeFile(tmp, bytes);
    await finishCopy(tmp, orig);
    await authorize(target);
    noteOwnWrite(target);
    await renameReplacing(tmp, target);
  } finally {
    await fsp.rm(priv, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Per-file rules, then 1 GB across files, oldest first; a file's newest is never dropped by the shared cap. Never
 * throws.
 */
export async function pruneAll(userData: string, now: Date = new Date(), maxTotalBytes: number = MAX_TOTAL_BYTES): Promise<void> {
  const base = path.join(userData, 'office-versions');
  const names = await fsp.readdir(base).catch(() => [] as string[]);
  const perDir: { dir: string; filePath: string; versions: Entry[] }[] = [];
  for (const name of names) {
    // .stale- folders are set-aside histories (moveVersions).
    if (!/^[0-9a-f]{40}(\.stale-\d+)?$/.test(name)) continue;
    const dir = path.join(base, name);
    try {
      const kept = await locked(dir, async () => {
        const filePath = await indexPath(dir);
        await sweepStrays(dir);
        const { versions } = await readIndex(dir);
        const adopted = await adoptCopies(dir, versions, STRAY_AGE_MS);
        if (adopted.length !== versions.length) await updateIndex(dir, filePath, (list) => mergeById(list, adopted));
        const present = await Promise.all(adopted.map(async (v) => (await fsp.stat(copyPath(dir, v)).catch(() => null)) !== null));
        const missing = new Set(adopted.filter((_, i) => !present[i]).map((v) => v.id));
        const left = await pruneDirLocked(dir, filePath, now, missing);
        // A young copy or .part must not go with the folder.
        if (left.length === 0 && (await onlyIndexLeft(dir))) await fsp.rm(dir, { recursive: true, force: true });
        return { filePath, versions: left };
      });
      if (kept.versions.length > 0) perDir.push({ dir, ...kept });
    } catch (e) {
      log('WARN', 'Office', 'tidying a file\'s versions failed', { error: String(e) });
    }
  }

  let total = perDir.reduce((n, d) => n + d.versions.reduce((m, v) => m + v.bytes, 0), 0);
  if (total <= maxTotalBytes) return;
  const candidates = perDir
    .flatMap((d) => d.versions.slice(1).map((v) => ({ d, v })))
    .sort((a, b) => Date.parse(a.v.at) - Date.parse(b.v.at));
  const drop = new Map<string, Set<string>>();
  for (const { d, v } of candidates) {
    if (total <= maxTotalBytes) break;
    total -= v.bytes;
    drop.set(d.dir, (drop.get(d.dir) ?? new Set()).add(v.id));
  }
  for (const d of perDir) {
    const ids = drop.get(d.dir);
    if (!ids) continue;
    await locked(d.dir, () => pruneDirLocked(d.dir, d.filePath, now, ids))
      .catch((e) => log('WARN', 'Office', 'trimming versions to the total limit failed', { error: String(e) }));
  }
}

function mergeById(list: Entry[], extra: Entry[]): Entry[] {
  const ids = new Set(list.map((v) => v.id));
  return [...list, ...extra.filter((v) => !ids.has(v.id))];
}

async function onlyIndexLeft(dir: string): Promise<boolean> {
  const names = await fsp.readdir(dir).catch(() => null);
  return names !== null && names.every((n) => n === INDEX || n === `${INDEX}.lock`);
}

async function indexPath(dir: string): Promise<string> {
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(dir, INDEX), 'utf8')) as Partial<Index>;
    return typeof parsed.path === 'string' ? parsed.path : '';
  } catch {
    return '';
  }
}

async function sweepStrays(dir: string): Promise<void> {
  const now = Date.now();
  for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith('.part')) continue;
    const full = path.join(dir, name);
    const st = await fsp.stat(full).catch(() => null);
    if (st && now - st.mtimeMs > STRAY_AGE_MS) await fsp.rm(full, { force: true }).catch(() => {});
  }
}

/** Versions follow a rename. Best effort: never an error, never merged. True when moved. */
export async function moveVersions(userData: string, oldPath: string, newPath: string): Promise<boolean> {
  const from = versionsDir(userData, oldPath);
  const to = versionsDir(userData, newPath);
  if (from === to) return false;
  try {
    return await locked(from, () => locked(to, async () => {
      if (!(await fsp.stat(from).then(() => true, () => false))) return false;
      // A folder already at the new key is another file's history: rename it aside (never delete here); pruneAll ages
      // it out.
      const aside = `${to}.stale-${Date.now()}`;
      const hadTarget = await fsp.stat(to).then(() => true, () => false);
      if (hadTarget) await fsp.rename(to, aside);
      try {
        await fsp.rename(from, to);
      } catch (e) {
        if (hadTarget) await fsp.rename(aside, to).catch(() => {});
        throw e;
      }
      await updateIndex(to, newPath, (list) => list);
      return true;
    }));
  } catch (e) {
    log('WARN', 'Office', 'kept versions could not follow a rename', { error: String((e as Error)?.name), code: (e as NodeJS.ErrnoException)?.code ?? null });
    return false;
  }
}
