// "Turn on sync for this project on this device, and fetch it first": the job that copies a chat's project from the device that holds it.
//
// WHAT THE PERSON GETS (owner decisions, 2026-12-10): one action; a confirmation (facts()) that says what is missing, what stays behind, and the room needed against the room free; real
// "MB of MB" progress; if the only device with the project is off, the action is unavailable (`holder-offline`); an import never overwrites an existing path (`destination-exists`);
// secrets and generated or huge folders never travel; copies that do not match are never guessed between (`copies-differ`).
//
// THE ORDER, and why each step is where it is:
//   1. probe every device that is on (fetch.ts): who has this chat's project, and how big is it.
//   2. work out the destination and refuse if something is there; check the free room.
//   3. make a SIBLING temp folder `.<name>.yc-copying-<job>` next to the destination (same disk, so the last step is one rename) and write it in a journal first.
//   4. the holder cuts the whole history into one file; this device pulls it, checks its SHA-256, brings it through the same checks any arriving update gets, and checks the folder
//      against the history (git compares every file's bytes).
//   5. ONLY NOW the project becomes visible: one rename of the temp folder to the destination. Until then the destination does not exist, so no other part of the app can see a half copy
//      as "the project is here" (project-here.ts also looks for the marker `.youcoded/fetch-in-progress`, for a copy that is ever made in place).
//   6. this device keeps the project's id, registers it for continuous two-way sync, and says "done".
// A cancel, a failure or a crash removes the temp folder completely (a crash: at the next launch, `sweep`, after the window is up). A cut transfer is NOT resumed: it fails, is cleaned up and a
// new attempt starts from the beginning; there are never parts left over.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { writeFileDurable, readFileIfExists, ensureDir } from '../fs-durable';
import { reportFailure } from '../../report-failure';
import type { MeshProject } from './project';
import type { FetchClient } from './fetch';
import { FETCH_MAX_BYTES, type InfoBody, type Stay } from './fetch-wire';
import { bytesNeeded, destinationFor, destinationState, freeBytesNear, overlapsProject } from './fetch-place';
import type { ProjectIds } from './project-ids';
import { projectFolderIsHere } from '../project-here';

const IN_PROGRESS_MARKER = path.join('.youcoded', 'fetch-in-progress');
const TEMP_NAME = /^\..+\.yc-copying-[a-f0-9]{16}$/;

export type FetchPhase = 'preparing' | 'downloading' | 'checking' | 'placing';
type FetchReason =
  | 'off' | 'chat-not-found' | 'already-here' | 'no-folder' | 'holder-offline' | 'no-holder' | 'copies-differ' | 'destination-exists' | 'inside-another-project' | 'holder-no-space' | 'not-enough-space' | 'too-large' | 'cannot-write' | 'busy'
  | 'cut' | 'verify-failed' | 'refused-unsafe' | 'cancelled' | 'unsafe-files' | 'secret-in-history' | 'no-project' | 'not-shared' | 'error';
export interface FetchFailure { reason: FetchReason; needBytes?: number; freeBytes?: number; bytes?: number; maxBytes?: number }
export type FetchEvent =
  | { type: 'progress'; job: string; phase: FetchPhase; bytesDone: number; bytesTotal: number }
  | { type: 'done'; job: string; folder: string; /** continuous sync was switched on for it */ syncing: boolean; /** files that execute and were NOT applied (they wait for the person's yes) */ held: string[] }
  | { type: 'failed'; job: string; failure: FetchFailure };

/** Everything the confirmation shows. `enough` is false when the room free is less than the room needed. */
export interface FetchFacts {
  holder: string; holderName: string | null; project: string; name: string; destination: string; /** the folder as the other device has it (what the chat records) */ sourceFolder: string; tip: string;
  files: number; bytes: number; historyBytes: number; stays: Stay[]; staysTotal: number; staysCut: boolean;
  needBytes: number; freeBytes: number; enough: boolean;
}

export interface FetcherPort {
  /** The project folder the chat names (null: it names none), or 'no-such-chat'. */
  chatFolder(chat: string): Promise<string | null | 'no-such-chat'>;
  /** Devices that are on (hex, not this one; the chat's host first), how many paired devices are off, and a name for one. */
  holders(chat: string): Promise<{ online: string[]; offlineCount: number }>;
  isOnline(deviceHex: string): Promise<boolean>;
  nameOf(deviceHex: string): string | null;
  /** The project object for a folder that is NOT yet visible (it is where the copy is unpacked). Not registered with the link: nothing arrives in it but the one copy. */
  tempProject(root: string, projectId: string): MeshProject;
  /** Switch on continuous two-way sync for the finished folder. */
  registerSync(folder: string, projectId: string): Promise<void>;
  /** The folders this device already syncs as projects (a copy may never land inside one or around one). */
  syncedFolders(): string[];
}
export interface FetcherOptions {
  port: FetcherPort; client: FetchClient; ids: ProjectIds; home: string; selfHex: string;
  /** The journal of copies in progress (so a crash can be cleaned up). */
  journal: string;
  emit(e: FetchEvent): void;
  /** Test seam: the room free near a path. Default: the real, async statfs. */
  freeBytes?: (near: string) => Promise<number>;
  /** Is this project folder whole and on this device? Default: a folder that exists and has no in-progress marker. (A test seam: in a test both devices share one disk.) */
  folderIsHere?: (folder: string) => Promise<boolean>;
  log?: (event: string, fields?: Record<string, string | number>) => void;
}
interface JournalEntry { job: string; temp: string; dest: string; project: string; /** the folder the chat records (for the alias) */ source: string; /** set only AFTER the rename succeeded: the one sign that `dest` is the finished copy and not someone's own folder */ renamed?: true }
interface Job { job: string; chat: string; ctl: AbortController; done: Promise<void> }

export class ProjectFetcher {
  readonly #o: FetcherOptions;
  readonly #jobs = new Map<string, Job>();
  #journal: Promise<unknown> = Promise.resolve();
  constructor(o: FetcherOptions) { this.#o = o; }

  // ---------------------------------------------------------------- the confirmation
  /** What a fetch of this chat's project would do, or why it cannot be done. Changes nothing on this device. */
  async facts(chat: string, signal?: AbortSignal): Promise<{ ok: true; facts: FetchFacts } | { ok: false; failure: FetchFailure }> {
    const folder = await this.#o.port.chatFolder(chat);
    if (folder === 'no-such-chat') return fail('chat-not-found');
    if (!folder) return fail('no-folder');
    // WHY the recorded folder goes through the alias first: a project copied here earlier lives at this device's own place for it
    if (await (this.#o.folderIsHere ?? projectFolderIsHere)(await this.#o.ids.resolve(folder))) return fail('already-here');
    const found = await this.findHolder(chat, signal);
    if (!found.ok) return found;
    const { holder, info } = found;
    if (info.historyBytes! + info.bytes! > FETCH_MAX_BYTES) return fail('too-large', { bytes: info.historyBytes! + info.bytes!, maxBytes: FETCH_MAX_BYTES });
    // WHY the destination is NOT the folder the chat names: the chat names the folder as it is on the other device; this device's copy goes to the same place RELATIVE to its own home
    const destination = destinationFor(info.folder!, info.home!, this.#o.home, info.name!);
    // WHY before touching the disk: sync over a folder that already belongs to another synced project would mix two projects' histories
    if (overlapsProject(destination, this.#o.port.syncedFolders())) return fail('inside-another-project');
    let state;
    try { state = await destinationState(destination); } catch (e) { return fail(cannotOrError(e)); }
    if (state === 'exists') return fail('destination-exists');
    const freeBytes = await (this.#o.freeBytes ?? freeBytesNear)(destination);
    const needBytes = bytesNeeded({ bytes: info.bytes!, historyBytes: info.historyBytes! });
    return { ok: true, facts: {
      holder, holderName: this.#o.port.nameOf(holder), project: info.project!, name: info.name!, destination, sourceFolder: info.folder!, tip: info.tip!, files: info.files!, bytes: info.bytes!, historyBytes: info.historyBytes!,
      stays: info.stays ?? [], staysTotal: info.staysTotal ?? 0, staysCut: info.staysCut === true, needBytes, freeBytes, enough: freeBytes >= needBytes,
    } };
  }

  /** Ask every device that is on. Several that name different projects are never chosen between. */
  private async findHolder(chat: string, signal?: AbortSignal): Promise<{ ok: true; holder: string; info: InfoBody } | { ok: false; failure: FetchFailure }> {
    const { online, offlineCount } = await this.#o.port.holders(chat);
    const answers = await Promise.all(online.map(async (h) => ({ h, r: await this.#o.client.ask(h, chat, signal) })));
    if (signal?.aborted) return fail('cancelled');
    const yes = answers.filter((a): a is { h: string; r: { ok: true; info: InfoBody } } => a.r.ok);
    if (yes.length > 0) {
      if (new Set(yes.map((y) => y.r.info.project)).size > 1) return fail('copies-differ');
      return { ok: true, holder: yes[0].h, info: yes[0].r.info };
    }
    // WHY a named holder refusal beats "off": a device that IS on and says "this project holds a secret" is the answer the person needs
    const named = answers.map((a) => (a.r.ok ? null : a.r.reason)).find((r) => r === 'secret-in-history' || r === 'unsafe-files' || r === 'too-large' || r === 'busy');
    if (named) return fail(named);
    const heard = answers.some((a) => !a.r.ok && (a.r.reason === 'no-project' || a.r.reason === 'not-shared' || a.r.reason === 'no-such-chat'));
    // every device that is on said "not here" or did not answer; one that is off may be the one that has it
    if (offlineCount > 0 || !heard) return fail('holder-offline');
    return fail('no-holder');
  }

  // ---------------------------------------------------------------- the action
  /** Start the copy. Refusals that can be known up front come back now (with numbers); the rest arrive as events for the returned job. */
  async start(chat: string): Promise<{ ok: true; job: string } | { ok: false; failure: FetchFailure }> {
    if ([...this.#jobs.values()].some((j) => j.chat === chat)) return fail('busy');
    const f = await this.facts(chat);
    if (!f.ok) return f;
    if ([...this.#jobs.values()].length >= 1) return fail('busy');   // WHY one at a time: each is a whole copy of a project on this disk and one download on this link
    if (!f.facts.enough) return fail('not-enough-space', { needBytes: f.facts.needBytes, freeBytes: f.facts.freeBytes });
    const job = randomBytes(8).toString('hex'); const ctl = new AbortController();
    const entry: Job = { job, chat, ctl, done: Promise.resolve() };
    this.#jobs.set(job, entry);
    entry.done = this.run(job, chat, f.facts, ctl).finally(() => { this.#jobs.delete(job); });
    return { ok: true, job };
  }
  /** Stop a copy in progress. It is cleaned up completely before `failed(cancelled)` is told. */
  cancel(job: string): boolean { const j = this.#jobs.get(job); if (!j) return false; j.ctl.abort(); return true; }
  /** Cancel every copy in progress (this device is stopping). */
  cancelAll(): void { for (const j of this.#jobs.values()) j.ctl.abort(); }
  /** Resolves when every copy has ended (tests, shutdown). */
  async idle(): Promise<void> { await Promise.all([...this.#jobs.values()].map((j) => j.done)); }

  private async run(job: string, chat: string, f: FetchFacts, ctl: AbortController): Promise<void> {
    const dest = f.destination; const parent = path.dirname(dest);
    const temp = path.join(parent, `.${path.basename(dest)}.yc-copying-${job}`);
    let madeParent: string | null = null; let published = false;
    const emit = (e: FetchEvent): void => { try { this.#o.emit(e); } catch (cause) { reportFailure({ what: 'tell the window how copying a project is going', cause, where: 'mesh.fetch' }); } };
    const failWith = (x: FetchFailure): void => emit({ type: 'failed', job, failure: x });
    let result: FetchFailure | { held: string[]; syncing: boolean } | null = null;
    try {
      madeParent = await firstMissingAncestor(parent);
      await fs.promises.mkdir(parent, { recursive: true });
      await this.writeJournal((j) => [...j, { job, temp, dest, project: f.project, source: f.sourceFolder }]);   // WHY before the folder exists: a crash after this line is cleaned up; a crash before leaves nothing
      await fs.promises.mkdir(temp, { mode: 0o700 });
      await fs.promises.mkdir(path.join(temp, '.youcoded'), { recursive: true });
      await fs.promises.writeFile(path.join(temp, IN_PROGRESS_MARKER), job);
      const project = this.#o.port.tempProject(temp, f.project);
      await project.init();
      // 4a. the holder prepares
      this.progress(job, 'preparing', 0, 0, emit);
      const began = await this.#o.client.begin(f.holder, f.project, chat, ctl.signal);
      if (!began.ok) { result = this.fromBegin(began.reason, began.need, began.free); throw new Stop(); }
      const total = began.head.total!;
      // the exact size is known now: the room is checked again (the download, its unpacked history and the files)
      const need = Math.ceil((2 * total + f.bytes) * 1.05); const free = await (this.#o.freeBytes ?? freeBytesNear)(temp);
      if (free < need) { result = { reason: 'not-enough-space', needBytes: need, freeBytes: free }; throw new Stop(); }
      // 4b. download
      const file = path.join(temp, '.youcoded', 'mesh-files', `fetch-${job}.bundle`);
      await ensureDir(path.dirname(file));
      // WHY a trailing timer: at most four updates a second, but the LAST number seen is always sent (a stall right after a burst must still show how far it got)
      let last = 0; let pending: ReturnType<typeof setTimeout> | null = null; let latest = { done: 0, tot: total };
      const flush = (): void => { pending = null; last = Date.now(); this.progress(job, 'downloading', latest.done, latest.tot, emit); };
      const dl = await this.#o.client.download(f.holder, began.id, began.head, file, (done, tot) => {
        latest = { done, tot };
        if (done === tot || Date.now() - last > 250) { if (pending) { clearTimeout(pending); pending = null; } flush(); }
        else if (!pending) pending = setTimeout(flush, 250);
      }, ctl.signal);
      if (pending) clearTimeout(pending);
      if (!dl.ok) { result = dl.reason === 'cancelled' ? { reason: 'cancelled' } : dl.reason === 'verify-failed' ? { reason: 'verify-failed' } : dl.reason === 'disk' ? { reason: 'cannot-write' } : { reason: (await this.#o.port.isOnline(f.holder)) ? 'cut' : 'holder-offline' }; throw new Stop(); }
      // 4c. check and unpack through the carrier's own checks
      this.progress(job, 'checking', total, total, emit);
      if (ctl.signal.aborted) { result = { reason: 'cancelled' }; throw new Stop(); }
      const adopted = await project.adoptWholeBundle(f.holder, file, began.head.tip!);
      if (adopted.refused) { result = { reason: 'refused-unsafe' }; throw new Stop(); }
      if (adopted.head !== began.head.tip || adopted.dirty.length > 0) { result = { reason: 'verify-failed' }; throw new Stop(); }
      // 5. visible, all at once
      this.progress(job, 'placing', total, total, emit);
      if (ctl.signal.aborted) { result = { reason: 'cancelled' }; throw new Stop(); }   // the last moment a cancel is honoured: after the rename the project is whole and stays
      await fs.promises.rm(path.join(temp, IN_PROGRESS_MARKER), { force: true });
      const st = await destinationState(dest);
      if (st === 'exists') { result = { reason: 'destination-exists' }; throw new Stop(); }
      // WHY rmdir and not rm -r: it removes the folder only if it is still EMPTY; anything that appeared in it meanwhile makes it fail and nothing of the person's is touched
      if (st === 'empty-folder') await fs.promises.rmdir(dest);
      try { await fs.promises.rename(temp, dest); }
      catch (e) { const c = (e as NodeJS.ErrnoException).code; result = { reason: c === 'ENOTEMPTY' || c === 'EEXIST' ? 'destination-exists' : 'cannot-write' }; throw new Stop(); }
      published = true;
      // WHY recorded now and not before: only an entry carrying this may be resumed by the crash sweep (a folder at `dest` without it might be the person's own)
      // 6. keep the id and switch on continuous sync (the files are already here and complete whatever happens next)
      let syncing = true;
      try { await this.writeJournal((j) => j.map((x) => (x.job === job ? { ...x, renamed: true as const } : x))); await this.#o.ids.adopt(f.project, dest); await this.#o.ids.alias(f.sourceFolder, dest); await this.#o.port.registerSync(dest, f.project); }
      catch (cause) { syncing = false; reportFailure({ what: 'switch on sync for a project that was just copied here (the files are here; sync is off for it)', cause, where: 'mesh.fetch' }); }
      result = { held: adopted.held, syncing };
    } catch (e) {
      if (!(e instanceof Stop)) {
        const code = (e as NodeJS.ErrnoException).code;
        result = { reason: ctl.signal.aborted ? 'cancelled' : code === 'EACCES' || code === 'EPERM' || code === 'ENOSPC' || code === 'ENOTDIR' || code === 'EROFS' ? 'cannot-write' : 'error' };
        if (result.reason === 'error') reportFailure({ what: 'copy a project from another device', cause: e, where: 'mesh.fetch' });
      }
    }
    if (published) {
      await this.writeJournal((j) => j.filter((x) => x.job !== job));
      const r = result as { held: string[]; syncing: boolean };
      emit({ type: 'done', job, folder: dest, syncing: r.syncing, held: r.held });
      return;
    }
    // failure or cancel: remove everything this copy made, THEN say so
    let clean = true;
    try { await fs.promises.rm(temp, { recursive: true, force: true }); if (madeParent) await removeEmptyChain(parent, madeParent); }
    catch (cause) { clean = false; reportFailure({ what: 'remove a half-copied project (it is removed at the next start)', cause, where: 'mesh.fetch' }); }
    if (clean) await this.writeJournal((j) => j.filter((x) => x.job !== job));
    failWith(result as FetchFailure);
  }

  private progress(job: string, phase: FetchPhase, done: number, total: number, emit: (e: FetchEvent) => void): void {
    emit({ type: 'progress', job, phase, bytesDone: done, bytesTotal: total });
  }
  private fromBegin(r: string, need?: number, free?: number): FetchFailure {
    if (r === 'no-room') return { reason: 'holder-no-space', needBytes: need, freeBytes: free };
    if (r === 'offline' || r === 'no-answer') return { reason: 'holder-offline' };
    if (r === 'cancelled') return { reason: 'cancelled' };
    return { reason: (['unsafe-files', 'secret-in-history', 'too-large', 'busy', 'no-project', 'not-shared'] as string[]).includes(r) ? (r as FetchReason) : 'error' };
  }

  // ---------------------------------------------------------------- the journal and the crash sweep
  private writeJournal(change: (j: JournalEntry[]) => JournalEntry[]): Promise<void> {
    const run = this.#journal.then(async () => {
      const cur = await this.readJournal();
      await writeFileDurable(this.#o.journal, Buffer.from(JSON.stringify({ version: 1, jobs: change(cur) })));
    });
    // benign: the failure reaches the caller through `run`; this copy only keeps the queue moving
    this.#journal = run.catch(() => {});
    return run;
  }
  private async readJournal(): Promise<JournalEntry[]> {
    const b = await readFileIfExists(this.#o.journal);
    if (!b) return [];
    const j = JSON.parse(b.toString('utf8')) as { version?: number; jobs?: JournalEntry[] };
    if (j.version !== 1 || !Array.isArray(j.jobs)) throw new Error('the list of copies in progress is not in a form this version understands');
    return j.jobs;
  }
  /**
   * After a crash or a kill: a copy that never finished is removed. A copy that was published (the rename happened) but whose sync was not switched on yet is switched on now.
   * Run once, in the background, AFTER the window is up (performance rule 14). Only a folder the journal names AND whose name has the temp shape is ever removed.
   */
  async sweep(): Promise<{ removed: number; resumedSync: number }> {
    let removed = 0; let resumedSync = 0;
    for (const e of await this.readJournal()) {
      try {
        const tempExists = await fs.promises.lstat(e.temp).then(() => true, () => false);
        if (tempExists) {
          if (!TEMP_NAME.test(path.basename(e.temp))) { this.#o.log?.('fetch-sweep-skipped', { why: 'name' }); continue; }
          await fs.promises.rm(e.temp, { recursive: true, force: true }); removed++;
        } else if (e.renamed === true && await isDir(e.dest)) {
          // published, and the app stopped before sync was switched on: do it now (nothing else about the folder is touched)
          await this.#o.ids.adopt(e.project, e.dest); await this.#o.ids.alias(e.source, e.dest); await this.#o.port.registerSync(e.dest, e.project); resumedSync++;
        }
        await this.writeJournal((j) => j.filter((x) => x.job !== e.job));
      } catch (cause) { reportFailure({ what: 'finish cleaning up a project copy that was cut short', cause, where: 'mesh.fetch' }); }
    }
    return { removed, resumedSync };
  }
}

class Stop extends Error {}
const fail = (reason: FetchReason, more: Partial<FetchFailure> = {}): { ok: false; failure: FetchFailure } => ({ ok: false, failure: { reason, ...more } });
const cannotOrError = (e: unknown): FetchReason => { const c = (e as NodeJS.ErrnoException).code; return c === 'EACCES' || c === 'EPERM' || c === 'ENOTDIR' ? 'cannot-write' : 'error'; };
const isDir = (p: string): Promise<boolean> => fs.promises.stat(p).then((s) => s.isDirectory(), () => false /* benign: nothing there = not a folder */);

/** The highest folder on the way to `p` that does not exist yet (null when all exist): the part a failed copy must remove again. */
async function firstMissingAncestor(p: string): Promise<string | null> {
  let cur = path.resolve(p); let missing: string | null = null;
  for (;;) {
    if (await isDir(cur)) return missing;
    missing = cur;
    const up = path.dirname(cur); if (up === cur) return missing;
    cur = up;
  }
}
/** Remove `from` and its parents up to and including `top`, each only if empty (rmdir never removes anything that has content). */
async function removeEmptyChain(from: string, top: string): Promise<void> {
  let cur = path.resolve(from); const stop = path.resolve(top);
  for (;;) {
    try { await fs.promises.rmdir(cur); } catch (e) { const c = (e as NodeJS.ErrnoException).code; if (c === 'ENOTEMPTY' || c === 'ENOENT' || c === 'EEXIST') return; throw e; }
    if (cur === stop) return;
    cur = path.dirname(cur);
  }
}
