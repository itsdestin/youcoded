// Office's Recent list (files opened here, newest first) in <userData>/office-recent.json. Written through casWrite
// with an updatedAt token so two windows or instances do not drop each other's entries.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { OfficeFile, OfficeKind } from '../../shared/office-types';
import { casWrite, CAS_REPLACE_ANY, type CasExpectation } from '../artifacts/cas-write';
import { log } from '../logger';
import { surelyGone } from './office-recovery';

const RECENT_MAX = 12;
const FILE = 'office-recent.json';
/** Past this the entry is dropped: never worth failing an open. */
const MAX_TRIES = 5;

/** A sleeping network drive must not delay Recent; a timed-out file is still listed. */
const STAT_TIMEOUT_MS = 300;

export interface RecentOptions {
  statTimeoutMs?: number;
  /** Test seam. */
  stat?: (p: string) => Promise<{ isFile(): boolean }>;
}

/** The files `keep` says yes to; one that takes too long to answer is kept. */
async function keeping(files: OfficeFile[], keep: (p: string) => Promise<boolean>, opts: RecentOptions): Promise<OfficeFile[]> {
  const ms = opts.statTimeoutMs ?? STAT_TIMEOUT_MS;
  const kept = await Promise.all(files.map((f) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<boolean>((r) => { timer = setTimeout(() => r(true), ms); });
    return Promise.race([keep(f.path), slow]).finally(() => clearTimeout(timer));
  }));
  return files.filter((_, i) => kept[i]);
}

/** What Recent shows: the files that can be opened now. */
function stillThere(files: OfficeFile[], opts: RecentOptions): Promise<OfficeFile[]> {
  const stat = opts.stat ?? ((p: string) => fsp.stat(p));
  return keeping(files, (p) => stat(p).then((s) => s.isFile(), () => false), opts);
}

const KINDS: ReadonlySet<OfficeKind> = new Set(['document', 'spreadsheet', 'presentation']);

interface Stored { updatedAt: string; files: OfficeFile[] }

const target = (userData: string) => path.join(userData, FILE);

/** The file can hold anything; a relative path would resolve against the app's folder. */
function isFile(v: unknown): v is OfficeFile {
  if (!v || typeof v !== 'object') return false;
  const f = v as Record<string, unknown>;
  return typeof f.path === 'string' && path.isAbsolute(f.path)
    && typeof f.name === 'string' && typeof f.folder === 'string' && typeof f.at === 'string'
    && typeof f.kind === 'string' && KINDS.has(f.kind as OfficeKind);
}

async function read(userData: string): Promise<{ files: OfficeFile[]; expect: CasExpectation }> {
  let raw: string;
  try {
    raw = await fsp.readFile(target(userData), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { files: [], expect: null };
    throw e;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Stored>;
    const files = Array.isArray(parsed?.files) ? parsed.files.filter(isFile) : [];
    // No token: something else wrote it; replace deliberately.
    return { files, expect: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : CAS_REPLACE_ANY };
  } catch {
    // An unreadable list must not break the start screen or an open.
    log('WARN', 'Office', 'Recent list was unreadable; starting it over');
    return { files: [], expect: CAS_REPLACE_ANY };
  }
}

const extractUpdatedAt = (json: string): string | undefined => {
  const v = (JSON.parse(json) as Partial<Stored>)?.updatedAt;
  return typeof v === 'string' ? v : undefined;
};

// Serialized in process, or concurrent adds exhaust their retries.
let queue: Promise<unknown> = Promise.resolve();

export function add(userData: string, file: OfficeFile, opts: RecentOptions = {}): Promise<void> {
  const run = queue.then(() => addNow(userData, file, opts));
  queue = run.catch(() => {});
  return run;
}

/** office:open does not await add(): teardown waits here so a late write cannot recreate the folder. */
export function idle(): Promise<void> {
  return queue.then(() => {});
}

async function addNow(userData: string, file: OfficeFile, opts: RecentOptions): Promise<void> {
  for (let i = 0; i < MAX_TRIES; i++) {
    const { files: onDisk, expect } = await read(userData);
    // Pruned here too, or deleted files keep taking places. Only files surely gone: one on an unplugged drive is
    // hidden by list() but comes back with the drive.
    const files = await keeping(onDisk.filter((f) => f.path !== file.path), async (p) => !(await surelyGone(p)), opts);
    // Twelve that can be shown (the new one is the first), and up to twelve hidden ones beside them: a hidden file
    // must not take a shown one's place.
    const here = new Set(await stillThere(files, opts));
    let shown = 1, hidden = 0;
    const room = files.filter((f) => (here.has(f) ? ++shown <= RECENT_MAX : ++hidden <= RECENT_MAX));
    const next: Stored = {
      // Unique within a millisecond.
      updatedAt: `${new Date().toISOString()}#${process.pid}.${Math.random().toString(36).slice(2, 10)}`,
      files: [file, ...room],
    };
    const r = await casWrite(target(userData), expect, JSON.stringify(next, null, 2), extractUpdatedAt);
    if (r.committed) return;
  }
  log('WARN', 'Office', 'Recent list could not be updated (kept being changed elsewhere)');
}

export async function list(userData: string, opts: RecentOptions = {}): Promise<OfficeFile[]> {
  return (await stillThere((await read(userData)).files, opts)).slice(0, RECENT_MAX);
}

/** Not pruned: rename and forget touch only their entry. */
async function updateNow(userData: string, change: (files: OfficeFile[]) => OfficeFile[] | null): Promise<void> {
  for (let i = 0; i < MAX_TRIES; i++) {
    const { files, expect } = await read(userData);
    const changed = change(files);
    if (!changed) return;
    const next: Stored = {
      updatedAt: `${new Date().toISOString()}#${process.pid}.${Math.random().toString(36).slice(2, 10)}`,
      files: changed,
    };
    const r = await casWrite(target(userData), expect, JSON.stringify(next, null, 2), extractUpdatedAt);
    if (r.committed) return;
  }
  log('WARN', 'Office', 'Recent list could not be updated (kept being changed elsewhere)');
}

export function forget(userData: string, paths: string[]): Promise<void> {
  const run = queue.then(() => updateNow(userData, (files) => {
    const kept = files.filter((f) => !paths.includes(f.path));
    return kept.length === files.length ? null : kept;
  }));
  queue = run.catch(() => {});
  return run;
}

/** Same position and opened time; a file not in Recent is not added. */
export function replaceEntry(userData: string, oldPaths: string[], file: OfficeFile): Promise<void> {
  const run = queue.then(() => updateNow(userData, (files) => {
    const i = files.findIndex((f) => oldPaths.includes(f.path));
    if (i < 0) return null;
    const swapped = files.map((f, j) => (j === i ? { ...file, at: f.at } : f));
    // Never two rows for one path.
    return swapped.filter((f, j) => j === i || f.path !== file.path);
  }));
  queue = run.catch(() => {});
  return run;
}
