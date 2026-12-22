// desktop/src/main/conversations/naming-store.ts
// IO for name ownership: <namesRoot>/<provider>/<id>.json; decisions live in naming-core.ts.
// WHY beside Personal/Conversations, not inside: older clients rewrite what they find there through
// a field whitelist. Sync carries this folder because it stages the whole Personal worktree.
// Sync conflict copies are folded on read with the commutative merge, then deleted.
import fs from 'node:fs';
import path from 'node:path';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { isConflictCopyName, extractConflictBase } from './store-core';
import {
  NamingRecord, emptyNamingRecord, parseNamingRecord, mergeNamingRecords,
} from './naming-core';

/** Recheck against the record after the writer's await, so a stale automatic result is never projected. */
export async function mayPublishAutomaticName(input: {
  read: () => Promise<NamingRecord | null>;
  hasTitle: () => Promise<boolean>;
  name: string;
  expectedAutoAt?: string;
  opening?: boolean;
  enabled: () => boolean;
}): Promise<boolean> {
  if (!input.enabled()) return false;
  const rec = await input.read();
  if (rec?.manual || (input.expectedAutoAt !== undefined &&
      (!rec || rec.auto !== input.name || rec.autoAt !== input.expectedAutoAt))) return false;
  // Only the opening placeholder defers to an existing title; scheduled reviews must replace it.
  if (input.opening && await input.hasTitle()) return false;
  return input.enabled();
}

/** Per-process projection ordering; never holds the disk lock. */
export function createTitleQueue() {
  const pending = new Map<string, Promise<void>>();
  return async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = pending.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    pending.set(key, current);
    try {
      if (previous) await previous;
      return await work();
    } finally {
      if (pending.get(key) === current) pending.delete(key);
      release();
    }
  };
}

export interface NamingStore {
  get(provider: string, id: string): Promise<NamingRecord | null>;
  /** Read-modify-write one record under the cross-process lock. */
  mutate(provider: string, id: string, fn: (cur: NamingRecord) => NamingRecord): Promise<NamingRecord>;
  remove(provider: string, id: string): Promise<void>;
  root: string;
}

// Same allowlist as conversation-store: these become path segments behind IPC.
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const isSafeSegment = (s: string) =>
  SAFE_SEGMENT_RE.test(s) && s !== '.' && s !== '..' && !WINDOWS_RESERVED.test(s);

export function createNamingStore(namesRoot: string): NamingStore {
  const rootResolved = path.resolve(namesRoot);

  function providerDir(provider: string): string {
    const dir = path.resolve(rootResolved, provider);
    if (!isSafeSegment(provider) || !dir.startsWith(rootResolved + path.sep)) {
      throw new Error(`naming-store: invalid provider '${provider}'`);
    }
    return dir;
  }

  function recordPath(provider: string, id: string): string {
    const dir = providerDir(provider);
    const target = path.resolve(dir, `${id}.json`);
    if (!isSafeSegment(id) || !target.startsWith(dir + path.sep)) {
      throw new Error(`naming-store: invalid conversation id '${id}'`);
    }
    return target;
  }

  // WHY async: get() runs on every completed reply; sync disk reads froze every window.
  async function readAt(file: string): Promise<NamingRecord | null> {
    try { return parseNamingRecord(await fs.promises.readFile(file, 'utf8')); } catch { return null; }
  }

  // ---- Conflict-copy index ----
  // get() runs once per reply, so the folder is re-listed only when its mtime moves. A change within
  // the filesystem's coarse time tick would not move it, so a listing is trusted only if the last
  // change was RACY_MS older than the look (git's "racily clean" rule).
  const RACY_MS = 3000;
  interface DirIndex { mtimeMs: number; trusted: boolean; copies: Map<string, string[]> }
  const dirIndex = new Map<string, DirIndex>();
  // Single-flight for overlapping callers.
  const listing = new Map<string, Promise<Map<string, string[]>>>();

  function conflictCopiesIn(dir: string): Promise<Map<string, string[]>> {
    const running = listing.get(dir);
    if (running) return running;
    const run = (async () => {
      const lookedAt = Date.now();
      let mtimeMs: number;
      try { mtimeMs = (await fs.promises.stat(dir)).mtimeMs; } catch {
        dirIndex.delete(dir);
        return new Map<string, string[]>();
      }
      const cached = dirIndex.get(dir);
      if (cached && cached.trusted && cached.mtimeMs === mtimeMs) return cached.copies;
      let entries: string[];
      try { entries = await fs.promises.readdir(dir); } catch {
        dirIndex.delete(dir);
        return new Map<string, string[]>();
      }
      const copies = new Map<string, string[]>();
      for (const name of entries) {
        if (!isConflictCopyName(name)) continue;
        const base = extractConflictBase(name);
        if (!base) continue;
        const list = copies.get(base);
        if (list) list.push(name); else copies.set(base, [name]);
      }
      // stat came BEFORE the listing, so a change in between is listed or bumps the time.
      dirIndex.set(dir, { mtimeMs, trusted: mtimeMs <= lookedAt - RACY_MS, copies });
      return copies;
    })();
    listing.set(dir, run);
    const clear = () => { if (listing.get(dir) === run) listing.delete(dir); };
    run.then(clear, clear);
    return run;
  }

  interface ReadCopy { file: string; parsed: NamingRecord | null }

  // A copy that vanished since the listing was folded by someone else.
  async function readConflictCopies(provider: string, id: string): Promise<ReadCopy[]> {
    let dir: string;
    try { dir = providerDir(provider); } catch { return []; }
    const names = (await conflictCopiesIn(dir)).get(`${id}.json`) ?? [];
    const out: ReadCopy[] = [];
    for (const name of names) {
      const file = path.join(dir, name);
      let raw: string;
      try { raw = await fs.promises.readFile(file, 'utf8'); } catch { continue; }
      let parsed: NamingRecord | null = null;
      try { parsed = parseNamingRecord(raw); } catch { parsed = null; }
      out.push({ file, parsed });
    }
    return out;
  }

  // Merge copies into `base`. The caller must persist before deleting them, or a name is lost.
  // Synchronous: runs inside the lock's callback.
  function foldConflicts(base: NamingRecord, copies: ReadCopy[]): { rec: NamingRecord; folded: string[] } {
    const folded: string[] = [];
    let rec = base;
    for (const { file, parsed } of copies) {
      // Unparseable copies are deleted too, else the engine re-offers them on every read.
      if (parsed) rec = mergeNamingRecords(rec, parsed);
      folded.push(file);
    }
    return { rec, folded };
  }

  async function mutate(
    provider: string,
    id: string,
    fn: (cur: NamingRecord) => NamingRecord,
  ): Promise<NamingRecord> {
    const target = recordPath(provider, id);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    // Copies are read before the lock (its callback is synchronous). Only the ones read here are
    // deleted and the merge is commutative; a copy landing later waits for the next read.
    const copies = await readConflictCopies(provider, id);
    let result: NamingRecord | undefined;
    let folded: string[] = [];
    const committed = await mutateFileUnderLock(target, (onDisk) => {
      const existing = (onDisk ? parseNamingRecord(onDisk) : null) ?? emptyNamingRecord(id, provider);
      const fold = foldConflicts(existing, copies);
      folded = fold.folded;
      result = fn(fold.rec);
      // WHY: an unchanged record is not rewritten, but folded copies must still persist.
      if (result === fold.rec && !folded.length) return null;
      return JSON.stringify(result, null, 2);
    });
    if (!committed || !result) {
      throw new Error(`naming-store: could not write ${provider}/${id} (lock timeout)`);
    }
    // Only now that the merge is durable may the copies go.
    for (const copy of folded) { try { await fs.promises.unlink(copy); } catch { /* already gone */ } }
    // Also covers a clock too coarse to show the deletes.
    if (folded.length) dirIndex.delete(path.dirname(target));
    return result;
  }

  return {
    root: rootResolved,

    async get(provider: string, id: string): Promise<NamingRecord | null> {
      let target: string;
      try { target = recordPath(provider, id); } catch { return null; }
      const onDisk = await readAt(target);
      const copies = await readConflictCopies(provider, id);
      const { rec, folded } = foldConflicts(onDisk ?? emptyNamingRecord(id, provider), copies);
      if (folded.length) {
        // Persist the fold before answering. MERGE what the lock hands back, never `() => rec`:
        // that would discard another process's write made since the read above.
        try { return await mutate(provider, id, (cur) => mergeNamingRecords(cur, rec)); } catch { return rec; }
      }
      return onDisk;
    },

    mutate,

    async remove(provider: string, id: string): Promise<void> {
      try { await fs.promises.rm(recordPath(provider, id), { force: true }); } catch { /* nothing to remove */ }
    },
  };
}
