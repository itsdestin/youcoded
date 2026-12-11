// page-versions.ts — the page's earlier versions, for the Versions list in its chat (pages-finish step 3, the
// Undo round: Destin picked a versions list over Undo under each reply, and "it should just work like any other
// typical version history menu and let me resume from any of the checkpoints"). Build design:
// youcoded-dev/docs/active/specs/2026-11-05-pages-step3-build.md, section D.
//
// A version is the page folder's own four files, saved before each request in the page's chat. WHY its own
// store and not the synced folder's git history: that history is written by the sync engine every ~15 seconds,
// so one request's change could straddle two of its commits or share one with the next; and writing commits
// into a repository the sync engine owns would race it. The cost: versions stay on this computer.
//
// WHY nothing is ever lost: Put back first saves what is there now, so the list always has a way back.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWrite } from '../atomic-write';
import { isDotPath, pathProblem } from '../content-id';
import { assertNoLinkedParent } from './sharing/safe-write';
import type { PageVersion, PageVersionChange } from '../../shared/pages-types';

/** The files a version holds. Everything else in the folder (pictures, programs, the `.page/` key cache) is not
 *  something the assistant's page edits change, and copying it would make versions large. */
const VERSION_FILES = ['page.html', 'page.json', 'page.md', 'data.json'] as const;
type VersionFile = typeof VERSION_FILES[number];
type Files = Partial<Record<VersionFile, string>>;

/** At most this many per page; the oldest goes first. */
export const MAX_VERSIONS = 40;
/** Pinned restore points (pages sharing task 12, design 3.9): the newest this many per page that are not waiting for
 *  the person to accept an update. They sit outside MAX_VERSIONS. */
export const MAX_PINNED = 5;
/** All pinned restore points on this computer together; reaching it is said plainly, never solved by silently
 *  dropping a restore point someone may still need. */
const DEFAULT_BYTE_CAP = 200 * 1024 * 1024;
/** A label is the request's first line, cut here. */
const LABEL_MAX = 120;

interface Saved { label: string; at: number; files: Files }
/** A pinned point stores no file contents itself: each path points at a content-addressed blob, so a file that did
 *  not change since the previous point is stored once. */
interface PinnedSaved { label: string; at: number; awaiting: boolean; files: Record<string, string> }
export type PinnedResult = { ok: true; at: number } | { ok: false; reason: 'NO_PAGE' | 'BYTE_CAP' | 'WRITE_FAILED'; message: string };
export interface PinnedInfo { at: number; label: string; awaiting: boolean }
/** Whole-file write of raw bytes (a program may not be valid UTF-8, so atomicWrite's string path would change it). */
async function writeBytes(target: string, bytes: Uint8Array): Promise<void> {
  const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
  await fs.mkdir(path.dirname(target), { recursive: true });
  try { await fs.writeFile(tmp, bytes); await fs.rename(tmp, target); }
  catch (e) { await fs.rm(tmp, { force: true }).catch(() => {}); throw e; } // benign: the write already failed and rethrows
}
const sha256 = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');

const PAGE_PART: ReadonlySet<VersionFile> = new Set(['page.html', 'page.json', 'page.md']);

function changeBetween(a: Files, b: Files): PageVersionChange | null {
  let page = false;
  let data = false;
  for (const f of VERSION_FILES) {
    if ((a[f] ?? null) === (b[f] ?? null)) continue;
    if (PAGE_PART.has(f)) page = true; else data = true;
  }
  return page && data ? 'both' : page ? 'page' : data ? 'data' : null;
}

function sameFiles(a: Files, b: Files): boolean { return changeBetween(a, b) === null; }

export function versionLabel(request: string): string {
  const line = request.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > LABEL_MAX ? `${line.slice(0, LABEL_MAX - 1)}…` : line;
}

export class PageVersions {
  /** One write at a time per page: a second request sent while the first is being saved must not interleave. */
  private chains = new Map<string, Promise<unknown>>();
  /** WHY a store-wide lock as well (code review, finding 4): the per-page queue cannot stop page A's blob cleanup from running
   *  between "page B's blobs written" and "page B's manifest written" and deleting B's blobs as unreferenced. */
  private storeChain: Promise<unknown> = Promise.resolve();
  private withStore<T>(work: () => Promise<T>): Promise<T> {
    const next = this.storeChain.catch(() => {}).then(work); // benign: the earlier holder already told its own caller
    this.storeChain = next;
    return next;
  }

  constructor(private readonly deps: { root: () => string; pageDir: (id: string) => Promise<string | null>; byteCap?: number }) {}

  private dirFor(pageId: string): string {
    // WHY a hash: page ids carry ':' and project names, which are not safe file names everywhere.
    return path.join(this.deps.root(), 'page-versions', crypto.createHash('sha1').update(pageId).digest('hex').slice(0, 20));
  }

  /** A page was deleted: its saved versions go with it. Queued behind any save still being written. */
  forget(pageId: string): Promise<void> {
    return this.serial(pageId, async () => {
      await fs.rm(this.dirFor(pageId), { recursive: true, force: true });
      await this.gcBlobs();
    });
  }

  private serial<T>(pageId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(pageId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(work); // benign: the earlier save already told its own caller; this only keeps the queue moving
    this.chains.set(pageId, next);
    return next;
  }

  private async readNow(pageDir: string): Promise<Files> {
    const out: Files = {};
    await Promise.all(VERSION_FILES.map(async (f) => {
      try { out[f] = await fs.readFile(path.join(pageDir, f), 'utf8'); } catch { /* benign: absent */ }
    }));
    return out;
  }

  private async readAll(pageId: string): Promise<Saved[]> {
    const dir = this.dirFor(pageId);
    let names: string[];
    try { names = await fs.readdir(dir); } catch { return []; }
    const saved: Saved[] = [];
    for (const n of names.filter((x) => /^\d+\.json$/.test(x))) {
      try {
        const v = JSON.parse(await fs.readFile(path.join(dir, n), 'utf8')) as Saved;
        if (typeof v?.at === 'number' && v.files && typeof v.files === 'object') saved.push(v);
      } catch { /* benign: a damaged file is skipped, never fatal */ }
    }
    return saved.sort((a, b) => b.at - a.at);
  }

  private async write(pageId: string, v: Saved): Promise<void> {
    const dir = this.dirFor(pageId);
    await fs.mkdir(dir, { recursive: true });
    await atomicWrite(path.join(dir, `${v.at}.json`), JSON.stringify(v));
  }

  private async prune(pageId: string, all: Saved[]): Promise<void> {
    const dir = this.dirFor(pageId);
    await Promise.all(all.slice(MAX_VERSIONS).map((v) => fs.rm(path.join(dir, `${v.at}.json`), { force: true })));
  }

  /** Save the page as it is now, before `label`. When nothing changed since the newest version, only its label
   *  moves to this request: both name the same state, and the newer request is the one that may change it. */
  checkpoint(pageId: string, label: string): Promise<boolean>;
  /** A full, pinned restore point: the whole package set (page.html, page.json, page.md and the declared programs and
   *  helpers; never data.json). Used before an update swaps files in. */
  checkpoint(pageId: string, label: string, opts: { full: true; pinned: true }): Promise<PinnedResult>;
  checkpoint(pageId: string, label: string, opts?: { full: true; pinned: true }): Promise<boolean | PinnedResult> {
    if (opts?.full) return this.serial(pageId, () => this.writePinned(pageId, label));
    return this.serial(pageId, async () => {
      const pageDir = await this.deps.pageDir(pageId);
      if (!pageDir) return false;
      const now = await this.readNow(pageDir);
      if (!now['page.html']) return false;
      const all = await this.readAll(pageId);
      const newest = all[0];
      if (newest && sameFiles(newest.files, now)) {
        await this.write(pageId, { ...newest, label: versionLabel(label) });
        return true;
      }
      // WHY max(): two saves inside one millisecond would otherwise share a file name.
      const at = Math.max(Date.now(), (newest?.at ?? 0) + 1);
      await this.write(pageId, { label: versionLabel(label), at, files: now });
      await this.prune(pageId, [{ label, at, files: now }, ...all]);
      return true;
    });
  }

  /** Newest first. Each version says what is different in the state after it (the next version, or now). */
  async list(pageId: string): Promise<PageVersion[]> {
    const pageDir = await this.deps.pageDir(pageId);
    if (!pageDir) return [];
    const [all, now] = await Promise.all([this.readAll(pageId), this.readNow(pageDir)]);
    return all.map((v, i) => ({ at: v.at, label: v.label, change: changeBetween(v.files, i === 0 ? now : all[i - 1].files) }));
  }

  /** Put a version back: save now first (so this, too, can be undone), then write the version's files; a file
   *  the version did not have is removed. */
  restore(pageId: string, at: number, nowLabel: string): Promise<{ ok: true } | { ok: false; message: string }> {
    return this.serial(pageId, async () => {
      const pageDir = await this.deps.pageDir(pageId);
      if (!pageDir) return { ok: false as const, message: 'This page is no longer in your library.' };
      const all = await this.readAll(pageId);
      const target = all.find((v) => v.at === at);
      if (!target) return { ok: false as const, message: 'That version is no longer saved.' };
      const now = await this.readNow(pageDir);
      if (sameFiles(target.files, now)) return { ok: true as const };
      const newest = all[0];
      if (!newest || !sameFiles(newest.files, now)) {
        const stamp = Math.max(Date.now(), (newest?.at ?? 0) + 1);
        await this.write(pageId, { label: nowLabel, at: stamp, files: now });
        await this.prune(pageId, [{ label: nowLabel, at: stamp, files: now }, ...all]);
      }
      // WHY this order (2026-11-10 review, finding 5): page.html last. Its change is what reloads the open page, and
      // by then the information and notes on disk are already the version's — the page never loads new code over
      // old information.
      for (const f of ['data.json', 'page.json', 'page.md', 'page.html'] as const) {
        const file = path.join(pageDir, f);
        const want = target.files[f];
        // WHY never noteOwnWrite here: that hides a data save from the open page (so a page saving its own data
        // does not reload itself), and after Put back the open page must show what was put back.
        if (want === undefined) await fs.rm(file, { force: true });
        else if (want !== now[f]) await atomicWrite(file, want);
      }
      return { ok: true as const };
    });
  }
  // ---- pinned, full restore points (pages sharing task 12) -------------------------------------------------

  private storeRoot(): string { return path.join(this.deps.root(), 'page-versions'); }
  private blobDir(): string { return path.join(this.storeRoot(), 'blobs'); }
  private pinnedDir(pageId: string): string { return path.join(this.dirFor(pageId), 'pinned'); }

  /** The package set as it is on disk now. WHY from page.json's own list: that list IS the declared program set
   *  (design 2.2a); a file outside it is not part of the page's package and is never saved or removed here. */
  private async readSet(pageDir: string): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>();
    const readPlain = async (rel: string) => {
      const full = path.join(pageDir, rel);
      try { const st = await fs.lstat(full); if (st.isFile()) out.set(rel, await fs.readFile(full)); } catch { /* benign: absent */ }
    };
    for (const f of ['page.html', 'page.json', 'page.md']) await readPlain(f);
    for (const rel of await this.declaredPrograms(out.get('page.json'))) await readPlain(rel);
    return out;
  }

  private async declaredPrograms(pageJson: Buffer | undefined): Promise<string[]> {
    if (!pageJson) return [];
    try {
      const list = JSON.parse(pageJson.toString('utf8'))?.programFiles;
      // WHY the path checks: this list decides which files a restore may write or delete.
      return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string' && !pathProblem(p) && !isDotPath(p) && !['page.html', 'page.json', 'page.md', 'data.json'].includes(p)) : [];
    } catch { return []; } // benign: a page.json that does not parse declares nothing
  }

  private async readPinned(pageId: string): Promise<PinnedSaved[]> {
    const dir = this.pinnedDir(pageId);
    let names: string[];
    try { names = await fs.readdir(dir); } catch { return []; }
    const out: PinnedSaved[] = [];
    for (const n of names.filter((x) => /^\d+\.json$/.test(x))) {
      try {
        const v = JSON.parse(await fs.readFile(path.join(dir, n), 'utf8')) as PinnedSaved;
        if (typeof v?.at === 'number' && v.files && typeof v.files === 'object') out.push(v);
      } catch { /* benign: a damaged file is skipped, never fatal */ }
    }
    return out.sort((a, b) => b.at - a.at);
  }

  /** Bytes the whole store holds (blobs and manifests), for the byte cap. */
  private async storeBytes(): Promise<number> {
    let n = 0;
    const walk = async (d: string) => {
      let entries; try { entries = await fs.readdir(d, { withFileTypes: true }); } catch { return; } // benign: nothing stored yet
      for (const e of entries) { const f = path.join(d, e.name); if (e.isDirectory()) await walk(f); else n += (await fs.stat(f)).size; }
    };
    await walk(this.storeRoot());
    return n;
  }

  /** Delete blobs no pinned manifest (of any page) points at any more. */
  private gcBlobs(): Promise<void> { return this.withStore(() => this.gcBlobsLocked()); }
  private async gcBlobsLocked(): Promise<void> {
    const used = new Set<string>();
    let pageDirs: string[] = [];
    try { pageDirs = (await fs.readdir(this.storeRoot(), { withFileTypes: true })).filter((e) => e.isDirectory() && e.name !== 'blobs').map((e) => e.name); } catch { return; } // benign: no store yet
    for (const d of pageDirs) {
      const dir = path.join(this.storeRoot(), d, 'pinned');
      let names: string[] = []; try { names = await fs.readdir(dir); } catch { continue; } // benign: this page has no pinned points
      for (const n of names) {
        try { for (const sha of Object.values((JSON.parse(await fs.readFile(path.join(dir, n), 'utf8')) as PinnedSaved).files)) used.add(sha); } catch { /* benign: an unreadable manifest keeps nothing alive; a blob it needed was already unrecoverable */ }
      }
    }
    let blobs: string[] = []; try { blobs = await fs.readdir(this.blobDir()); } catch { return; } // benign: no blobs
    await Promise.all(blobs.filter((b) => !used.has(b)).map((b) => fs.rm(path.join(this.blobDir(), b), { force: true })));
  }

  private async writePinned(pageId: string, label: string): Promise<PinnedResult> {
    const pageDir = await this.deps.pageDir(pageId);
    if (!pageDir) return { ok: false, reason: 'NO_PAGE', message: 'This page is no longer in your library.' };
    const set = await this.readSet(pageDir);
    if (!set.has('page.html')) return { ok: false, reason: 'NO_PAGE', message: 'This page has no content to save.' };
    // Only blobs not already stored count against the cap: an unchanged file is referenced, not copied again.
    const blobs = new Map<string, Buffer>();
    const files: Record<string, string> = {};
    for (const [rel, bytes] of set) { const sha = sha256(bytes); files[rel] = sha; blobs.set(sha, bytes); }
    let fresh = 0;
    for (const [sha, bytes] of blobs) { if (!(await fs.stat(path.join(this.blobDir(), sha)).then(() => true, () => false))) fresh += bytes.length; }
    const cap = this.deps.byteCap ?? DEFAULT_BYTE_CAP;
    if ((await this.storeBytes()) + fresh > cap) {
      return { ok: false, reason: 'BYTE_CAP', message: 'There is not enough room left for restore points on this computer. Free some space or remove old pages, then try again.' };
    }
    try {
      // The blobs and the manifest that points at them are one step as far as cleanup is concerned.
      return await this.withStore(async (): Promise<PinnedResult> => {
      await fs.mkdir(this.blobDir(), { recursive: true });
      for (const [sha, bytes] of blobs) await writeBytes(path.join(this.blobDir(), sha), bytes);
      const existing = await this.readPinned(pageId);
      // WHY max(): two points inside one millisecond would otherwise share a file name.
      const at = Math.max(Date.now(), (existing[0]?.at ?? 0) + 1);
      await fs.mkdir(this.pinnedDir(pageId), { recursive: true });
      // Written as waiting for acceptance: it cannot be evicted until the person accepts the result (or puts back).
      await atomicWrite(path.join(this.pinnedDir(pageId), `${at}.json`), JSON.stringify({ label: versionLabel(label), at, awaiting: true, files } satisfies PinnedSaved));
      return { ok: true, at };
      });
    } catch {
      return { ok: false, reason: 'WRITE_FAILED', message: 'The restore point could not be saved.' };
    }
  }

  /** Newest first. */
  async listPinned(pageId: string): Promise<PinnedInfo[]> {
    return (await this.readPinned(pageId)).map((v) => ({ at: v.at, label: v.label, awaiting: v.awaiting }));
  }

  /** The person accepted the update's result: the point may now be evicted like any older one. */
  acceptPinned(pageId: string, at: number): Promise<void> {
    return this.serial(pageId, async () => {
      const all = await this.readPinned(pageId);
      const target = all.find((v) => v.at === at);
      if (target && target.awaiting) await atomicWrite(path.join(this.pinnedDir(pageId), `${at}.json`), JSON.stringify({ ...target, awaiting: false }));
      // Keep the newest MAX_PINNED that are not waiting; a waiting one is never counted or evicted.
      const settled = (await this.readPinned(pageId)).filter((v) => !v.awaiting);
      await Promise.all(settled.slice(MAX_PINNED).map((v) => fs.rm(path.join(this.pinnedDir(pageId), `${v.at}.json`), { force: true })));
      await this.gcBlobs();
    });
  }

  /** Put a pinned point back: the whole package set returns (a replaced program or helper too). `data.json` is
   *  never read, written or removed. Files the point did not have are removed only when they are in the page's
   *  CURRENT declared set; anything else in the folder is the person's and stays. page.html goes last. */
  restorePinned(pageId: string, at: number): Promise<{ ok: true } | { ok: false; message: string }> {
    return this.serial(pageId, async () => {
      const pageDir = await this.deps.pageDir(pageId);
      if (!pageDir) return { ok: false as const, message: 'This page is no longer in your library.' };
      const target = (await this.readPinned(pageId)).find((v) => v.at === at);
      if (!target) return { ok: false as const, message: 'That restore point is no longer saved.' };
      const current = await this.readSet(pageDir);
      const wanted = new Map<string, Buffer>();
      for (const [rel, sha] of Object.entries(target.files)) {
        // WHY recheck: a manifest is a file on disk; never write to a path it names unless it is a safe package path.
        if (pathProblem(rel) || isDotPath(rel) || rel === 'data.json' || !/^[0-9a-f]{64}$/.test(sha)) return { ok: false as const, message: 'That restore point is damaged.' }; // WHY the hash shape too: it is used as a file name
        try { wanted.set(rel, await fs.readFile(path.join(this.blobDir(), sha))); } catch { return { ok: false as const, message: 'That restore point is damaged.' }; }
      }
      // WHY (code review, finding 12): nothing is written or removed through a linked folder inside the page.
      try { for (const rel of new Set([...wanted.keys(), ...current.keys()])) await assertNoLinkedParent(pageDir, rel); }
      catch { return { ok: false as const, message: 'That restore point could not be put back because a folder inside the page is a link.' }; }
      for (const rel of [...wanted.keys()].filter((r) => r !== 'page.html')) {
        if (!current.get(rel)?.equals(wanted.get(rel)!)) { await fs.mkdir(path.dirname(path.join(pageDir, rel)), { recursive: true }); await writeBytes(path.join(pageDir, rel), wanted.get(rel)!); }
      }
      for (const rel of current.keys()) if (!wanted.has(rel)) await fs.rm(path.join(pageDir, rel), { force: true });
      if (wanted.has('page.html') && !current.get('page.html')?.equals(wanted.get('page.html')!)) await writeBytes(path.join(pageDir, 'page.html'), wanted.get('page.html')!);
      // Putting back is the person saying no to the update: the point is released like an accepted one.
      if (target.awaiting) await atomicWrite(path.join(this.pinnedDir(pageId), `${at}.json`), JSON.stringify({ ...target, awaiting: false }));
      return { ok: true as const };
    });
  }
}
