// Earlier versions of files the YouCoded assistant changed with Write, Edit or MakeDocument.
//   userData/file-versions/<sha1 of real path>/<id>.json (when, why, which chat) + <id>.bin (the content)
// One record per copy, so there is no shared list to corrupt or race over. This computer only: userData is
// never synced. Priority: never lose the person's file, then never lose a version.
import { createHash, randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FileRestoreResult, FileVersion } from '../../shared/artifacts/file-versions-types';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { editTier, isDotenvBasename } from '../../shared/artifacts/editable-path-policy';
import { atomicWrite } from '../atomic-write';
import { isCredentialPath, isSearchExcludedPath } from '../harness/tools/credential-paths';
import { canonicalize as lockKey } from '../harness/tools/guards';
import { withPathLock } from '../harness/tools/path-lock';
import { log } from '../logger';
import { createPruneScheduler } from '../office/prune-schedule';
import { snapshot as keepOfficeVersion } from '../office/versions';
import { noteOwnWrite } from './project-watcher';
import { authorizeArtifactWrite } from './write-authorization';

export interface FileVersionLimits { maxFileBytes: number; keepMs: number; maxPerFile: number; maxTotalBytes: number }

const FILE_VERSION_LIMITS: FileVersionLimits = {
  maxFileBytes: 20 * 1024 * 1024,
  keepMs: 30 * 24 * 60 * 60 * 1000,
  maxPerFile: 50,
  maxTotalBytes: 500 * 1024 * 1024,
};

const MSG = {
  notKept: 'That version is no longer kept.',
  damaged: "That kept copy is damaged, so it can't be restored.",
  protected: "YouCoded can't change files in this protected folder.",
  noFolder: "YouCoded couldn't find where this file belongs, so it can't be put back.",
  currentTooLarge: 'The file as it is now is too large to keep a copy of, so nothing was restored.',
  noCurrentCopy: "YouCoded couldn't keep a copy of the file as it is now, so nothing was restored.",
  noPermission: "YouCoded doesn't have permission to change this file.",
  diskFull: "The disk is full, so this version couldn't be restored.",
  readOnly: "This file is on a read-only disk, so this version couldn't be restored.",
  general: "YouCoded couldn't restore this version.",
} as const;

const ID_RE = /^\d{14}-\d{6}-[0-9a-f]{4}$/;
// A copy with no record this old is left over from a crash.
const STRAY_AGE_MS = 60 * 60 * 1000;

interface Entry {
  id: string;
  at: number;
  reason: FileVersion['reason'];
  bytes: number;
  chatId?: string;
  tooLarge?: boolean;
}

/** Password and key files are never copied: a second, long-lived copy is one more place to leak from. */
export function neverKept(filePath: string, home: string = os.homedir()): boolean {
  const c = canonicalize(filePath, null);
  const lower = c.toLowerCase();
  return isCredentialPath(c, canonicalize(home, null))
    || isSearchExcludedPath(c)
    || isDotenvBasename(lower.slice(lower.lastIndexOf('/') + 1))
    || editTier(lower) === 'denied';
}

/** The real path, also for a file (or folder) that is gone: the nearest existing folder is resolved, the rest kept. */
async function realPathOf(filePath: string): Promise<string> {
  try {
    return await fsp.realpath(filePath);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e;
    const parent = path.dirname(filePath);
    if (parent === filePath) return filePath;
    return path.join(await realPathOf(parent), path.basename(filePath));
  }
}

const orNull = (e: NodeJS.ErrnoException): null => {
  if (e.code === 'ENOENT') return null;
  throw e;
};

class Refusal extends Error {}

export interface RestoreRequest {
  projectRoot: string;
  fullPath: string;
  mustStayInRoot: boolean;
  versionId: string;
  /** The person was asked about a settings or .env file. */
  confirmed?: boolean;
}

export function createFileVersions(
  userData: string,
  opts: { limits?: Partial<FileVersionLimits>; now?: () => number; onKept?: () => void } = {},
) {
  const limits = { ...FILE_VERSION_LIMITS, ...opts.limits };
  const now = opts.now ?? Date.now;
  const base = path.join(userData, 'file-versions');
  let seq = 0;

  // A hash of the path: a safe folder name that does not reveal the location.
  const dirFor = (realPath: string) => path.join(base, createHash('sha1').update(canonicalize(realPath, null)).digest('hex'));
  const record = (dir: string, id: string) => path.join(dir, `${id}.json`);
  const copy = (dir: string, id: string) => path.join(dir, `${id}.bin`);

  /** Newest first. An unreadable record is skipped, not allowed to hide the others. */
  async function read(dir: string): Promise<Entry[]> {
    const names = await fsp.readdir(dir).catch((e: NodeJS.ErrnoException) => orNull(e) ?? []);
    const entries = await Promise.all(names.filter((n) => n.endsWith('.json') && ID_RE.test(n.slice(0, -5))).map(async (name) => {
      try {
        const e = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8')) as Entry;
        const sound = typeof e?.at === 'number' && typeof e.bytes === 'number' && (e.reason === 'assistant' || e.reason === 'before-restore' || e.reason === 'deleted' || e.reason === 'other-device');
        return sound ? { ...e, id: name.slice(0, -5) } : null;
      } catch (e) {
        log('WARN', 'FileVersions', 'an earlier-version record could not be read', { code: (e as NodeJS.ErrnoException).code ?? null });
        return null;
      }
    }));
    return entries.filter((e): e is Entry => e !== null).sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  /** Record first, so a half-removed entry never lists a copy that is gone. */
  async function remove(dir: string, id: string): Promise<void> {
    await fsp.rm(record(dir, id), { force: true });
    await fsp.rm(copy(dir, id), { force: true });
  }

  const expired = (e: Entry) => now() - e.at > limits.keepMs;

  async function add(dir: string, bytes: Buffer, meta: { reason: Entry['reason']; chatId?: string }): Promise<void> {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const before = await read(dir);
    const at = now();
    const id = `${String(at).padStart(14, '0')}-${String(seq++ % 1_000_000).padStart(6, '0')}-${randomBytes(2).toString('hex')}`;
    const tooLarge = bytes.length > limits.maxFileBytes;
    // The copy first: a record must never name a copy that was not finished.
    if (!tooLarge) await atomicWrite(copy(dir, id), bytes, { mode: 0o600, fsync: true });
    const entry: Entry = { id, at, bytes: bytes.length, ...meta, ...(tooLarge ? { tooLarge } : {}) };
    await atomicWrite(record(dir, id), JSON.stringify(entry), { mode: 0o600 });
    // The same content listed twice in a row is noise: the newer record wins.
    const last = before[0];
    const same = !tooLarge && last && !last.tooLarge && last.bytes === bytes.length
      && (await fsp.readFile(copy(dir, last.id)).catch(orNull))?.equals(bytes);
    if (same) await remove(dir, last.id);
    const rest = same ? before.slice(1) : before;
    for (const [i, e] of rest.entries()) {
      if (expired(e) || i >= limits.maxPerFile - 1) await remove(dir, e.id);
    }
  }

  // One operation per folder at a time: two chats can change one file through different spellings of its path.
  const locked = <T>(dir: string, run: () => Promise<T>) => withPathLock(`file-versions:${dir}`, run);

  /**
   * Keeps `before`, the content about to be replaced or deleted. Never rejects: the assistant's change must
   * go ahead. True only when a copy that can be put back was written.
   */
  async function keep(filePath: string, before: Buffer, chatId: string, reason: 'assistant' | 'deleted' | 'other-device' = 'assistant'): Promise<boolean> {
    try {
      const real = await realPathOf(filePath);
      if (neverKept(filePath) || neverKept(real)) return false;
      const dir = dirFor(real);
      await locked(dir, () => add(dir, before, { reason, chatId }));
      opts.onKept?.();
      const restorable = before.length <= limits.maxFileBytes;
      if (reason === 'deleted') return restorable;
      // Office documents have no button for the copy above: the person opens Office's own Versions list.
      // (Ignores other file types itself; Office's next autosave tidies its total size.)
      await keepOfficeVersion(userData, real, reason, before);
      return restorable;
    } catch (e) {
      log('WARN', 'FileVersions', 'could not keep a copy before a change', { code: (e as NodeJS.ErrnoException).code ?? null, error: String((e as Error).message) });
      return false;
    }
  }

  /** Rejects when the kept copies cannot be read: that must never look like "none". */
  async function list(filePath: string): Promise<{ versions: Array<Omit<FileVersion, 'chatName'> & { chatId?: string }>; missing: boolean; excluded: boolean }> {
    const real = await realPathOf(filePath);
    const missing = (await fsp.stat(real).catch(orNull)) === null;
    if (neverKept(filePath) || neverKept(real)) return { versions: [], missing, excluded: true };
    const versions = (await read(dirFor(real))).filter((e) => !expired(e)).map((e) => ({ ...e, at: new Date(e.at).toISOString() }));
    return { versions, missing, excluded: false };
  }

  /** The same checks a save makes, and a deleted folder is made again only where the file was allowed to be. */
  async function authorize(req: RestoreRequest): Promise<{ ok: true; realPath: string } | Extract<FileRestoreResult, { ok: false }>> {
    const ask = () => authorizeArtifactWrite({ projectRoot: req.projectRoot, fullPath: req.fullPath, mustStayInRoot: req.mustStayInRoot, confirmed: req.confirmed });
    let auth = await ask();
    if (!auth.ok && auth.error === 'artifact-not-found' && path.isAbsolute(req.fullPath)) {
      const real = await realPathOf(req.fullPath);
      const root = await realPathOf(req.projectRoot);
      if (req.mustStayInRoot && !real.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return { ok: false, message: MSG.noFolder };
      const canon = canonicalize(real, null);
      if (editTier(canon) === 'denied') return { ok: false, message: MSG.protected };
      if (editTier(canon) === 'needs-confirm' && !req.confirmed) return { ok: false, needsConfirm: true, path: canon };
      await fsp.mkdir(path.dirname(real), { recursive: true });
      auth = await ask();
    }
    if (auth.ok) return auth;
    if (auth.error === 'needs-confirm') return { ok: false, needsConfirm: true, path: auth.path };
    return { ok: false, message: auth.error === 'protected-path' ? MSG.protected : MSG.noFolder };
  }

  /** Keeps the current content first (so a restore can be undone), then puts the old content back atomically. */
  async function restore(req: RestoreRequest): Promise<FileRestoreResult> {
    if (typeof req.versionId !== 'string' || !ID_RE.test(req.versionId)) return { ok: false, message: MSG.notKept };
    try {
      // The assistant's own lock key, so a restore never lands in the middle of its Write or Edit.
      return await withPathLock(lockKey(req.fullPath, req.projectRoot), async (): Promise<FileRestoreResult> => {
        const auth = await authorize(req);
        if (!auth.ok) return auth;
        const target = auth.realPath;
        const dir = dirFor(target);
        await locked(dir, async () => {
          const entry = (await read(dir)).find((e) => e.id === req.versionId);
          if (!entry || entry.tooLarge || expired(entry)) throw new Refusal(MSG.notKept);
          // Read before keeping the current content, which may prune this very version.
          const bytes = await fsp.readFile(copy(dir, entry.id)).catch(orNull);
          if (!bytes) throw new Refusal(MSG.notKept);
          if (bytes.length !== entry.bytes) throw new Refusal(MSG.damaged);
          const st = await fsp.stat(target).catch(orNull);
          if (st && st.size > limits.maxFileBytes) throw new Refusal(MSG.currentTooLarge);
          const current = st ? await fsp.readFile(target).catch(orNull) : null;
          if (current?.equals(bytes)) return;
          if (current) {
            try { await add(dir, current, { reason: 'before-restore' }); }
            catch (e) {
              log('ERROR', 'FileVersions', 'could not keep the current content before a restore', { code: (e as NodeJS.ErrnoException).code ?? null });
              throw new Refusal(MSG.noCurrentCopy);
            }
          }
          // A rename would replace a read-only file; the person locked it on purpose.
          if (st) await fsp.access(target, fsp.constants.W_OK);
          noteOwnWrite(target);
          await atomicWrite(target, bytes, { fsync: true });
        });
        return { ok: true };
      });
    } catch (e) {
      if (e instanceof Refusal) return { ok: false, message: e.message };
      const code = (e as NodeJS.ErrnoException).code;
      log('ERROR', 'FileVersions', 'restoring a version failed', { code: code ?? null, error: String((e as Error).message) });
      if (code === 'EACCES' || code === 'EPERM') return { ok: false, message: MSG.noPermission };
      if (code === 'ENOSPC') return { ok: false, message: MSG.diskFull };
      if (code === 'EROFS') return { ok: false, message: MSG.readOnly };
      return { ok: false, message: MSG.general };
    }
  }

  /** Versions follow a rename made in the app. Best effort; another file's history is never merged into. */
  async function move(oldPath: string, newPath: string): Promise<void> {
    try {
      const from = dirFor(await realPathOf(oldPath));
      const to = dirFor(await realPathOf(newPath));
      if (from === to || (await fsp.stat(to).catch(orNull)) !== null) return;
      await locked(from, () => fsp.rename(from, to));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        log('WARN', 'FileVersions', 'kept versions could not follow a rename', { code: (e as NodeJS.ErrnoException).code ?? null });
      }
    }
  }

  /** Age out, then the total cap across all files, oldest first. */
  async function pruneAll(): Promise<void> {
    const kept: Array<Entry & { dir: string }> = [];
    for (const name of await fsp.readdir(base).catch((e: NodeJS.ErrnoException) => orNull(e) ?? [])) {
      const dir = path.join(base, name);
      try {
        await locked(dir, async () => {
          const entries = await read(dir);
          for (const e of entries) {
            if (expired(e)) await remove(dir, e.id);
            else kept.push({ ...e, dir });
          }
          const listed = new Set(entries.map((e) => `${e.id}.json`));
          const files = await fsp.readdir(dir);
          for (const file of files) {
            const its = file.replace(/\.bin$/, '.json');
            if (listed.has(its)) continue;
            const st = await fsp.stat(path.join(dir, file)).catch(orNull);
            // A record that is there but could not be read just now is not a leftover: it and its copy only age out.
            const limit = files.includes(its) ? limits.keepMs : STRAY_AGE_MS;
            if (st && now() - st.mtimeMs > limit) await fsp.rm(path.join(dir, file), { force: true });
          }
          if ((await fsp.readdir(dir)).length === 0) await fsp.rmdir(dir);
        });
      } catch (e) {
        log('WARN', 'FileVersions', 'tidying earlier versions failed', { code: (e as NodeJS.ErrnoException).code ?? null });
      }
    }
    const size = (e: Entry) => (e.tooLarge ? 0 : e.bytes);
    let total = kept.reduce((n, e) => n + size(e), 0);
    for (const e of kept.sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (total <= limits.maxTotalBytes) break;
      if (e.tooLarge) continue;
      await locked(e.dir, () => remove(e.dir, e.id));
      total -= size(e);
    }
  }

  return { keep, list, restore, move, pruneAll };
}

export type FileVersionStore = ReturnType<typeof createFileVersions>;

let installed: FileVersionStore | null = null;
/** The app's one store, made with the runtime. Both doors' handlers read it here. */
export function installFileVersions(userData: string): FileVersionStore {
  // After a change, never during it; and once after launch, so old copies age out without one.
  const pruner = createPruneScheduler(() => store.pruneAll(), { delayMs: 30_000, minGapMs: 10 * 60_000 });
  const store = createFileVersions(userData, { onKept: () => pruner.request() });
  pruner.request();
  installed = store;
  return store;
}
export function getFileVersions(): FileVersionStore | null { return installed; }

/** A change from another device is about to replace `filePath`: what is here now is kept like any earlier version. Never rejects. */
export async function keepReplacedByDevice(filePath: string): Promise<void> {
  // benign: already gone (a large file leaves by the trash first), so there is nothing to keep
  const before = installed ? await fsp.readFile(filePath).catch(() => null) : null;
  if (before) await installed!.keep(filePath, before, '', 'other-device');
}
