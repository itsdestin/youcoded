// "Turn on sync for this project on this device, and fetch it first": the job that copies a chat's project from the device that holds it.
//
// WHAT THE PERSON GETS (owner decisions, 2026-12-10): one action; a confirmation (facts()) that says what is missing, what stays behind, and the room needed against the room free; real
// "MB of MB" progress; if the only device with the project is off, the action is unavailable (`holder-offline`); an import never overwrites an existing path (`destination-exists`);
// secrets and generated or huge folders never travel; where devices' copies differ, one is picked by a fixed rule (findHolder) and the rest arrives by syncing.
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
// A person's Stop or a real failure removes the temp folder completely. A copy that is CUT (the other device off, the link dropped, this app quit, this device asleep) is not a failure: what arrived is kept
// (`.youcoded/fetch-partial.json` + the partly written file), the job says `waiting`, and it continues by itself (at the next launch, `sweep`, after the window is up). A partial older than a week is removed.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { writeFileDurable, readFileIfExists, ensureDir } from '../fs-durable';
import { foldComponent } from './inbound';
import { PROJECT_REF } from '../super-host-projects';
import { reportFailure } from '../../report-failure';
import type { MeshProject } from './project';
import type { FetchClient } from './fetch';
import { COPY_JOB_MAX_AGE_MS, FETCH_MAX_BYTES, type CannotShareWhy, type InfoBody, type Stay } from './fetch-wire';
import { bytesNeeded, destinationFor, destinationState, freeBytesNear, overlapsProject } from './fetch-place';
import type { ProjectIds } from './project-ids';
import { projectFolderIsHere } from '../project-here';
import { CarrierGit } from './git-run';
import { ensureYoucodedExcluded } from './git-exclude';
import { renameReplacing } from '../../artifacts/cas-write';

const IN_PROGRESS_MARKER = path.join('.youcoded', 'fetch-in-progress');
const TEMP_NAME = /^\..+\.yc-copying-[a-f0-9]{16}$/;
/** The folder the project's git history is built in, beside the project (renamed to `.git` last). */
const GIT_TEMP_NAME = /^\.(.+)\.yc-git-[a-f0-9]{16}$/;
/** A history folder older than this and not in use by this run is left from a copy that was killed. */
const GIT_TEMP_STALE_MS = 10 * 60_000;
/** WHY: a phone or a sleeping computer is counted "on" but never answers, and waiting it out took 40 s of a Restore. After the first yes the others get this long: enough for the
 *  question to be repeated once, which is when a slow one says it is still working (fetch.ts ask, 6 s). */
const LATE_ANSWER_MS = 8_000;

/** Ask all at once. Ends when everyone answered, or at a yes that is `sure`, or `lateMs` after the first yes once nobody who says "still working" is left; the rest are told to stop. */
export async function askRound<R extends { ok: boolean }>(online: string[], ask: (h: string, signal: AbortSignal, working: () => void) => Promise<R>, sure: (h: string, r: R) => boolean, lateMs: number, signal?: AbortSignal): Promise<Array<{ h: string; r: R }>> {
  const stop = new AbortController();
  const abort = (): void => stop.abort();
  signal?.addEventListener('abort', abort);
  if (signal?.aborted) abort();
  const got = new Map<string, R>();
  const working = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      let late = false;
      const look = (): void => { if (got.size === online.length || (late && [...working].every((h) => got.has(h)))) resolve(); };
      look();
      for (const h of online) {
        ask(h, stop.signal, () => { working.add(h); }).then((r) => {
          got.set(h, r);
          if (r.ok && sure(h, r)) { resolve(); return; }
          if (r.ok) timer ??= setTimeout(() => { late = true; look(); }, lateMs);
          look();
        }, reject);
      }
    });
    // in `online` order, which decides between equals
    return online.flatMap((h) => (got.has(h) ? [{ h, r: got.get(h)! }] : []));
  } finally { clearTimeout(timer); abort(); signal?.removeEventListener('abort', abort); }
}

/** `waiting`: the copy was cut (the other device went off, the link dropped, this device slept); what arrived is kept and the copy continues by itself when the other device is back. */
export type FetchPhase = 'preparing' | 'downloading' | 'checking' | 'placing' | 'waiting';
type FetchReason =
  | 'off' | 'chat-not-found' | 'already-here' | 'no-folder' | 'holder-offline' | 'no-holder' | 'copies-differ' | 'destination-exists' | 'holder-cannot-share' | 'inside-another-project' | 'holder-no-space' | 'not-enough-space' | 'too-large' | 'cannot-write' | 'busy'
  | 'cut' | 'verify-failed' | 'refused-unsafe' | 'cancelled' | 'unsafe-files' | 'secret-in-history' | 'no-project' | 'not-shared' | 'git-missing' | 'folder-names' | 'error';
export interface FetchFailure { reason: FetchReason; /** with `holder-cannot-share`: why, from a closed list (fetch-wire CANNOT_SHARE_WHY); never a path */ why?: CannotShareWhy; needBytes?: number; freeBytes?: number; bytes?: number; maxBytes?: number }
export type FetchEvent =
  | { type: 'progress'; job: string; phase: FetchPhase; bytesDone: number; bytesTotal: number; /** with `waiting`: the other device's name */ holderName?: string | null; /** behind another copy: not started */ queued?: true }
  | { type: 'done'; job: string; folder: string; /** continuous sync was switched on for it */ syncing: boolean; /** files that execute and were NOT applied (they wait for the person's yes) */ held: string[] }
  | { type: 'failed'; job: string; failure: FetchFailure };

/** Everything the confirmation shows. `enough` is false when the room free is less than the room needed. */
export interface FetchFacts {
  /** a folder is already where the copy would go: the person is asked whether it is the same project */ existing?: boolean;
  /** the device the chat is on says Claude Code trusts the project there */ trusted?: true;
  holder: string; holderName: string | null; /** every device that is on and has the project, the one copied from first */ holderNames?: string[]; project: string; name: string; destination: string; /** the folder as the other device has it (what the chat records) */ sourceFolder: string; tip: string;
  files: number; bytes: number; historyBytes: number; stays: Stay[]; staysTotal: number; staysCut: boolean;
  needBytes: number; freeBytes: number; enough: boolean;
  /** The sizes are an estimate (the project is not shared on the other device yet): `enough` false then only means "may not fit", and the copy is not refused on it (the real size decides when it is known). */
  approx: boolean;
}

export interface FetcherPort {
  /** Record Claude Code's "Trust this folder?" yes for a folder this copy has just made. */
  trustFolder?(folder: string): Promise<void>;
  /** The project folder the chat names (null: it names none), or 'no-such-chat'. */
  /** A person's press on a project that was stopped: what stops this device has seen then (null: not stopped). */
  stopsSeen?(project: string, sourceFolder: string): Promise<StopsSeen | null>;
  /** The copy is beginning: lifts exactly those stops. A stop made since wins. */
  switchOnAgain?(project: string, sourceFolder: string, seen: StopsSeen): Promise<void>;
  /** The copy that lifted them was given up: the project is stopped again. */
  stopAgain?(project: string, sourceFolder: string, byName: boolean): Promise<void>;
  chatFolder(chat: string): Promise<string | null | 'no-such-chat'>;
  /** Devices that are on (hex, not this one; the chat's host first), how many paired devices are off, and a name for one. */
  holders(chat: string): Promise<{ online: string[]; offlineCount: number; /** the device the chat runs (or last ran) on, when known */ host?: string | null }>;
  isOnline(deviceHex: string): Promise<boolean>;
  nameOf(deviceHex: string): string | null;
  /** The project object for a folder that is NOT yet visible (it is where the copy is unpacked). Not registered with the link: nothing arrives in it but the one copy. */
  tempProject(root: string, projectId: string): MeshProject;
  /** Switch on continuous two-way sync for the finished folder. */
  registerSync(folder: string, projectId: string): Promise<void>;
  /** "Same project": sync the folder that is already there and join the other history with no common base (nothing replaced, nothing deleted). `done` = the other side has been taken in; `leave` undoes the registration. */
  joinExisting?(folder: string, projectId: string): Promise<{ done(): Promise<boolean>; leave(): Promise<void> }>;
  /** The folders this device already syncs as projects (a copy may never land inside one or around one). */
  syncedFolders(): string[];
  /** Stop counting a project whose folder is gone as synced here, before looking where a copy goes. */
  releaseGone?(): Promise<void>;
  /** The folder this device has that project on record at, when that folder is gone (null: none). */
  goneAt?(project: string): Promise<string | null>;
  /** The one folder on this device's project list that carries this project's mark (null: none, or more than one). */
  markedFolder?(project: string): Promise<string | null>;
  /** Put a reason code on the project's list of sync problems (the folder is the finished copy). */
  noteProblem?(folder: string, reason: string): void;
}
export interface FetcherOptions {
  port: FetcherPort; client: FetchClient; ids: ProjectIds; home: string; selfHex: string;
  /** The journal of copies in progress (so a crash can be cleaned up). */
  journal: string;
  /** False where large files are fetched only when asked for (a phone). */
  autoLarge?: boolean;
  emit(e: FetchEvent): void;
  /** Test seam: the room free near a path. Default: the real, async statfs. */
  freeBytes?: (near: string) => Promise<number>;
  /** How long the others are waited for after the first yes. */
  lateAnswerMs?: number;
  /** How often a cut copy looks for its other device again (default 5 s), and how old a waiting copy may get before it is given up and removed (default 7 days). Test seams: `now`. */
  retryMs?: number; maxAgeMs?: number; now?: () => number; /** How long a holder may keep answering busy / no room before the copy gives up with that reason (default 1 hour). */ busyMaxMs?: number;
  /** How long a person's press is held while the other device only answers busy (default 20 s: the window gives a start 30 s, project-copy-actions.ts). */ pressWaitMs?: number;
  /** Is this project folder whole and on this device? Default: a folder that exists and has no in-progress marker. (A test seam: in a test both devices share one disk.) */
  folderIsHere?: (folder: string) => Promise<boolean>;
  log?: (event: string, fields?: Record<string, string | number>) => void;
}
export interface StopsSeen { seen: string[]; /** also stopped under its name */ byName: boolean }
interface JournalEntry { /** the project was stopped when the person pressed */ stops?: StopsSeen; /** this copy switched it on again, and is not complete */ lifted?: true; job: string; temp: string; dest: string; project: string; /** the folder the chat records (for the alias) */ source: string; /** to continue after a restart: the chat, the device that holds the project, the files' size, when the first try began, and the folders made for the copy (removed again if it is given up) */ chat?: string; holder?: string; bytes?: number; at?: number; madeParent?: string | null; /** how far the copy got when the app stopped: `checking` = unpacking began, `placing` = about to rename (see sweep); `tip` = the head the copy must have */ stage?: 'checking' | 'placing'; tip?: string; /** the copy was given up (a Stop or a failure) and its removal began: the sweep finishes removing it and never continues it */ abandoned?: true; /** set only AFTER the rename succeeded: the one sign that `dest` is the finished copy and not someone's own folder */ renamed?: true; /** a person's press that waits for the copy before it: nothing is on disk for it yet, and `answer` is what they said to "is this the same project?" */ pressed?: { answer?: 'combine' | 'apart' } }
/** An entry that says enough to run a copy later: in the queue now, or after a restart. */
type Waiting = JournalEntry & { chat: string; holder: string; bytes: number; at: number }
const PARTIAL_STATE = path.join('.youcoded', 'fetch-partial.json');
/** What a cut copy remembers about the file it was pulling: which file (head, size, SHA-256) and which pieces are on disk. */
interface PartialState { version: 1; project: string; tip: string; total: number; sha: string; parts: number; have: string; /** the piece size `have` counts in */ chunk: number }
const encodeHave = (got: ReadonlySet<number>, parts: number): string => { const b = Buffer.alloc(Math.ceil(parts / 8)); for (const i of got) if (i >= 0 && i < parts) b[i >> 3] |= 1 << (i & 7); return b.toString('base64'); };
const decodeHave = (s: string, parts: number): Set<number> => { const b = Buffer.from(s, 'base64'); const out = new Set<number>(); for (let i = 0; i < parts && (i >> 3) < b.length; i++) if (b[i >> 3] & (1 << (i & 7))) out.add(i); return out; };
async function readPartial(file: string): Promise<PartialState | null> {
  const raw = await readFileIfExists(file); if (!raw) return null;
  try {
    const s = JSON.parse(raw.toString('utf8')) as PartialState;
    return s.version === 1 && typeof s.project === 'string' && typeof s.tip === 'string' && typeof s.sha === 'string' && typeof s.have === 'string' && Number.isSafeInteger(s.total) && Number.isSafeInteger(s.parts) && Number.isSafeInteger(s.chunk) && s.chunk > 0 ? s : null;
  } catch { /* benign: an unreadable note about a partial file means the file is not trusted (it is started again) */ return null; }
}
interface Job { job: string; chat: string; dest: string; project: string; ctl: AbortController; done: Promise<void> }

/** True when any of these commits holds a path into this app's own folder, under any spelling a file system would take for it. */
async function holdsAppFolder(git: CarrierGit, tips: string[]): Promise<boolean> {
  for (const tip of new Set(tips)) {
    const tree = await git.run(['rev-parse', '--verify', '-q', `${tip}^{tree}`]).then((r) => r.out.trim(), () => '' /* benign: a tag on a single file has no tree */);
    if (!tree) continue;
    const names = (await git.run(['ls-tree', '-r', '-z', '--name-only', tree])).out.split('\0');
    if (names.some((n) => n.split('/').some((c) => foldComponent(c) === '.youcoded'))) return true;
  }
  return false;
}

export class ProjectFetcher {
  readonly #o: FetcherOptions;
  readonly #jobs = new Map<string, Job>();
  /** history folders this run is building right now (never swept) */
  readonly #repoTemps = new Set<string>();
  /** Set when this device is stopping: nothing new is started (a queued copy stays in the journal for the next launch). */
  #stopping = false;
  /** Jobs whose project is recorded as trusted once this app has made its folder. WHY memory only: a copy finished by a later run is asked about as usual. */
  readonly #trustAfter = new Set<string>();
  /** Copies waiting their turn, oldest first (one runs at a time): a person's press while another runs, and copies an earlier run left. They stay in the journal meanwhile. */
  readonly #queue: Waiting[] = [];
  /** Removals of waiting copies the person stopped. */
  readonly #clearing = new Set<Promise<void>>();
  /** Running jobs that are only waiting for their other device: they hold nobody back (one copy moves files at a time). */
  readonly #parked = new Set<string>();
  #journal: Promise<unknown> = Promise.resolve();
  constructor(o: FetcherOptions) { this.#o = o; }

  // ---------------------------------------------------------------- the confirmation
  /** What a fetch of this chat's project would do, or why it cannot be done. Changes nothing on this device. */
  async facts(chat: string, signal?: AbortSignal, beside = false): Promise<{ ok: true; facts: FetchFacts } | { ok: false; failure: FetchFailure }> {
    const folder = await this.#o.port.chatFolder(chat);
    await this.#o.port.releaseGone?.();
    if (folder === 'no-such-chat') return fail('chat-not-found');
    if (!folder) return fail('no-folder');
    // WHY the recorded folder goes through the alias first: a project copied here earlier lives at this device's own place for it
    const local = await this.#o.ids.resolve(folder);
    const present = await (this.#o.folderIsHere ?? projectFolderIsHere)(local);
    // WHY a folder that is here but NOT synced is not "already here": the person is asked whether it is the same project, and the two are then synced
    if (present && this.#o.port.syncedFolders().some((f) => path.resolve(f) === path.resolve(local))) return fail('already-here');
    const found = await this.findHolder(chat, signal);
    if (!found.ok) return found;
    const { holder, holders, info, host } = found;
    if (info.historyBytes! + info.bytes! > FETCH_MAX_BYTES) return fail('too-large', { bytes: info.historyBytes! + info.bytes!, maxBytes: FETCH_MAX_BYTES });
    // WHY the destination is NOT the folder the chat names: the chat names the folder as it is on the other device; this device's copy goes to the same place RELATIVE to its own home
    // WHY the mark is looked for first: a folder the person moved would otherwise get a second copy at the old place, and edits in the moved one would stay there
    // (not with nobody at the screen: an old hand-made copy, combined unasked, would bring deleted files back everywhere)
    const moved = present || beside ? null : await this.#o.port.markedFolder?.(info.project!) ?? null;
    // WHY before the place the other device suggests: "Restore" puts a project whose folder is gone back where it was on THIS device
    const gone = moved || beside ? null : await this.#o.port.goneAt?.(info.project!) ?? null;
    // WHY an EMPTY folder that is here goes through destinationFor too: it is filled without a question, and its path was named by another device
    const asked = present && await destinationState(local).then((st) => st === 'exists', () => true /* benign: the look at the destination below says what is wrong */);
    const wanted = moved ?? gone ?? (asked ? local : present ? destinationFor(local, this.#o.home, this.#o.home, info.name!) : destinationFor(info.folder!, info.home!, this.#o.home, info.name!));
    let destination = wanted;
    // WHY before the overlap check: the folder in the way may be another synced project of the same name, which is stepped beside and not refused
    if (beside) { try { destination = await numberedName(wanted, this.#o.port.syncedFolders()); } catch (e) { return fail(cannotOrError(e)); } }
    // WHY before touching the disk: sync over a folder that already belongs to another synced project would mix two projects' histories
    if (overlapsProject(destination, this.#o.port.syncedFolders())) return fail('inside-another-project');
    let state;
    try { state = await destinationState(destination); } catch (e) { return fail(cannotOrError(e)); }
    // WHY a real folder only: it can be the same project (the person is asked). A file or a link there is simply in the way
    const onDisk = state === 'exists' && (await fs.promises.lstat(destination).then((s) => s.isDirectory(), () => false /* benign: gone again */));
    if (state === 'exists' && !onDisk) return fail('destination-exists');
    // WHY a folder another project is about to be copied into counts as there: the person is asked "same project?" now, while they are looking, and not when the turn comes
    const existing = onDisk || this.#goingThere(destination, info.project!, this.#queue);
    const freeBytes = await (this.#o.freeBytes ?? freeBytesNear)(destination);
    const copyBytes = bytesNeeded({ bytes: info.bytes!, historyBytes: info.historyBytes! });
    // what is shown includes the large files where they are fetched by themselves (a computer). WHY `enough` does not: they follow the copy and wait for room on their own
    const needBytes = copyBytes + (this.#o.autoLarge === false ? 0 : Math.ceil((info.largeBytes ?? 0) * 1.1));
    return { ok: true, facts: {
      ...(existing ? { existing } : {}), ...(holder === host && info.trusted && chat.startsWith('claude-code:') ? { trusted: true as const } : {}), holder, holderName: this.#o.port.nameOf(holder), holderNames: holders.map((h) => this.#o.port.nameOf(h)).filter((n): n is string => !!n), project: info.project!, name: info.name!, destination, sourceFolder: info.folder!, tip: info.tip!, files: info.files!, bytes: info.bytes!, historyBytes: info.historyBytes!,
      stays: info.stays ?? [], staysTotal: info.staysTotal ?? 0, staysCut: info.staysCut === true, needBytes, freeBytes, enough: freeBytes >= copyBytes, approx: info.approx === true,
    } };
  }

  /** Ask every device that is on. Several that name different projects are never chosen between. */
  private async findHolder(chat: string, signal?: AbortSignal): Promise<{ ok: true; holder: string; holders: string[]; info: InfoBody; host: string | null | undefined } | { ok: false; failure: FetchFailure }> {
    const { online, offlineCount, host } = await this.#o.port.holders(chat);
    // WHY a yes is sure at once for a project asked for by itself: it names one project by its id, so a device that keeps it in step has the same one, and an older copy gets the newer files by ordinary sync
    const byId = chat.startsWith(PROJECT_REF);
    const round = () => askRound<Awaited<ReturnType<FetchClient['ask']>>>(online, (h, s, working) => this.#o.client.ask(h, chat, s, working), (h, r) => h === host || (byId && r.ok && r.info.shared === true), this.#o.lateAnswerMs ?? LATE_ANSWER_MS, signal);
    const answers = await this.whileBusy(round, (all) => !all.some((a) => a.r.ok) && all.some((a) => !a.r.ok && a.r.reason === 'busy'), signal);
    if (signal?.aborted) return fail('cancelled');
    const yes = answers.filter((a): a is { h: string; r: { ok: true; info: InfoBody } } => a.r.ok);
    if (yes.length > 0) {
      // WHY a fixed rule and not "refuse when they differ": several devices may each have their own copy of the folder. The one the chat runs on (or last ran on) is the person's own answer; else a device that
      // already shares it; else the first one by the list's stable order (`online` is in that order, the chat's device first).
      const pick = yes.find((y) => y.h === host) ?? yes.find((y) => y.r.info.shared === true) ?? yes[0];
      return { ok: true, holder: pick.h, holders: [pick.h, ...yes.filter((y) => y !== pick).map((y) => y.h)], info: pick.r.info, host };
    }
    // WHY a named holder refusal beats "off": a device that IS on and says "this project holds a secret" is the answer the person needs
    if (answers.some((a) => !a.r.ok && a.r.reason === 'no-room')) return fail('holder-no-space');
    const named = answers.map((a) => (a.r.ok ? null : a.r.reason)).find((r) => r === 'secret-in-history' || r === 'unsafe-files' || r === 'too-large' || r === 'busy');
    if (named) return fail(named);
    // WHY "off" wins over "cannot share": a device that is off may be the one that has the project (and shares it)
    if (offlineCount > 0) return fail('holder-offline');
    const cannot = answers.find((a) => !a.r.ok && a.r.reason === 'cannot-share');
    if (cannot) return { ok: false, failure: { reason: 'holder-cannot-share', ...(!cannot.r.ok && 'why' in cannot.r && cannot.r.why ? { why: cannot.r.why } : {}) } };
    const heard = answers.some((a) => !a.r.ok && (a.r.reason === 'no-project' || a.r.reason === 'not-shared' || a.r.reason === 'no-such-chat'));
    // every device that is on said "not here" or did not answer
    // WHY 'busy' for one that is still sending: it is plainly on, only its answer did not get through
    if (!heard) return fail(online.some((h) => this.#o.client.sendingUs(h)) ? 'busy' : 'holder-offline');
    return fail('no-holder');
  }

  // ---------------------------------------------------------------- the action
  /** Start the copy. Refusals that can be known up front come back now (with numbers); the rest arrive as events for the returned job. */
  /** `beside`: nobody can be asked (a screenless super-host), so a taken folder name gets a number and what is there is never touched. */
  /** `moving`: the person pressed the button to move this chat here (the one case a trusted project may arrive trusted). */
  async start(chat: string, answer?: 'combine' | 'apart' | 'beside', moving?: boolean): Promise<{ ok: true; job: string } | { ok: false; failure: FetchFailure }> {
    // a second press for a copy that is already waiting is the same press
    const same = (): { ok: true; job: string } | { ok: false; failure: FetchFailure } | null => {
      if ([...this.#jobs.values()].some((j) => j.chat === chat)) return fail('busy');
      const q = this.#queue.find((x) => x.chat === chat);
      return q ? { ok: true, job: q.job } : null;
    };
    const before = same(); if (before) return before;
    const f = await this.facts(chat, undefined, answer === 'beside');
    if (!f.ok) return f;
    const raced = same(); if (raced) return raced;
    const behind = this.#copying() || this.#queue.length > 0;   // WHY one at a time: each is a whole copy of a project on this disk and one download on this link
    // WHY only a person's press waits: with nobody at the screen (`beside`) the super-host looks again by itself
    if (behind && answer === 'beside') return fail('busy');
    // WHY not on an estimate: the other device has not shared the project yet, so its size is a guess; the real check with the real file size comes before anything is downloaded
    if (!f.facts.enough && !f.facts.approx) return fail('not-enough-space', { needBytes: f.facts.needBytes, freeBytes: f.facts.freeBytes });
    // WHY a start with no answer is refused: only a person's answer may combine two folders, or make a second one
    if (f.facts.existing && !answer) return fail('destination-exists');
    const stops = answer === 'beside' ? null : await this.#o.port.stopsSeen?.(f.facts.project, f.facts.sourceFolder) ?? null;
    const job = randomBytes(8).toString('hex');
    if (moving && f.facts.trusted) this.#trustAfter.add(job);
    await this.enqueue(job, chat, f.facts, answer === 'beside' ? undefined : answer, stops);
    return { ok: true, job };
  }
  /** Is a copy of another project on its way to this folder (running, or set aside while its device is away: nothing of it is there yet)? */
  #goingThere(dest: string, project: string, waiting: ReadonlyArray<{ dest: string; project: string }> = []): boolean {
    // (folded: "Work" and "work" are one folder on the disks most people have)
    const key = (p: string): string => path.resolve(p).split(path.sep).map(foldComponent).join(path.sep);
    return [...this.#jobs.values(), ...waiting].some((x) => x.project !== project && key(x.dest) === key(dest));
  }
  #copying(): boolean { return [...this.#jobs.keys()].some((j) => !this.#parked.has(j)); }
  /** Every press takes its turn here, at once when nothing is copying. WHY written down first: quitting the app must not throw a press away. */
  private async enqueue(job: string, chat: string, f: FetchFacts, answer: 'combine' | 'apart' | undefined, stops: StopsSeen | null): Promise<void> {
    const temp = path.join(path.dirname(f.destination), `.${path.basename(f.destination)}.yc-copying-${job}`);
    const entry: Waiting = { job, temp, dest: f.destination, project: f.project, source: f.sourceFolder, chat, holder: f.holder, bytes: f.bytes, at: this.now(), pressed: answer ? { answer } : {}, ...(stops ? { stops } : {}) };
    this.wait(entry);
    const written = this.writeJournal((j) => [...j, entry]);
    this.startNextQueued();
    try { await written; }
    catch (cause) { reportFailure({ what: 'write down a project copy (it is lost if the app closes before it starts)', cause, where: 'mesh.fetch' }); }
  }
  /** Add to the queue. A press is shown at once; a copy an earlier run left says nothing until its turn (`fetchActive` lists it). */
  private wait(e: Waiting): void {
    this.#queue.push(e);
    if (e.pressed) this.tell(e);
  }
  /** WHY also told: the window (also one opened later) draws what was last said about a job, and the job's chat is learnt from it. */
  private tell(e: Waiting): void {
    this.#o.emit({ type: 'progress', job: e.job, phase: e.pressed ? 'preparing' : 'waiting', queued: true, bytesDone: 0, bytesTotal: e.pressed ? 0 : e.bytes, ...(e.pressed ? { holderName: this.#o.port.nameOf(e.holder) } : {}) });
  }
  /**
   * Run a job. WHY every end is guarded here: whatever happens inside (a journal write that rejects, a bug), the person gets exactly ONE `done` or `failed` and nothing escapes as an unhandled rejection.
   * When one ends, the next resumed copy that was waiting its turn starts (one at a time: each is a whole copy on this disk and one download on this link).
   */
  private launch(job: string, chat: string, facts: FetchFacts, ctl: AbortController, o: { resumed?: boolean; startedAt?: number; madeParent?: string | null; stage?: 'checking' | 'placing'; pressed?: Waiting['pressed'] }): void {
    const told = { v: false };
    const entry: Job = { job, chat, ctl, dest: facts.destination, project: facts.project, done: Promise.resolve() };
    this.#jobs.set(job, entry);
    entry.done = (o.pressed ? this.turn(job, chat, facts, ctl, o.pressed, told) : facts.existing ? this.combine(job, chat, facts, ctl) : this.run(job, chat, facts, ctl, { ...o, told }))
      .catch((cause) => {
        reportFailure({ what: 'finish copying a project from another device', cause, where: 'mesh.fetch' });
        if (o.pressed) this.putBack(job).then(() => this.writeJournal((j) => j.filter((x) => x.job !== job))).catch((c2) => reportFailure({ what: 'clear the list entry of a project copy that failed', cause: c2, where: 'mesh.fetch' }));
        if (!told.v && !(ctl.signal.aborted && ctl.signal.reason === 'suspend')) { told.v = true; try { this.#o.emit({ type: 'failed', job, failure: { reason: 'error' } }); } catch (c2) { reportFailure({ what: 'tell the window a project copy failed', cause: c2, where: 'mesh.fetch' }); } }
      })
      .finally(() => {
        this.#jobs.delete(job); this.#parked.delete(job);
        // WHY guarded: a throw here would be an unhandled rejection AND leave the rest of the queue waiting for ever
        try { this.startNextQueued(); } catch (cause) { reportFailure({ what: 'start the next waiting project copy', cause, where: 'mesh.fetch' }); }
      });
  }
  /**
   * A press gets its turn. WHY only this device's disk is looked at again: the copy before may have brought the project or taken the folder name; the other device
   * may be off by now, and `run` waits for it, which asking the facts again would not.
   */
  private async turn(job: string, chat: string, f0: FetchFacts, ctl: AbortController, pressed: NonNullable<Waiting['pressed']>, told: { v: boolean }): Promise<void> {
    const forget = (): Promise<void> => this.writeJournal((j) => j.filter((x) => x.job !== job));
    const end = async (e: FetchEvent): Promise<void> => { if (e.type === 'failed') await this.putBack(job); await forget(); told.v = true; this.#o.emit(e); };
    const local = await this.#o.ids.resolve(f0.sourceFolder);
    const synced = this.#o.port.syncedFolders();
    const here = await (this.#o.folderIsHere ?? projectFolderIsHere)(local) && synced.some((x) => path.resolve(x) === path.resolve(local));
    const state = await destinationState(f0.destination);
    if (ctl.signal.aborted) { if (ctl.signal.reason !== 'suspend') await end({ type: 'failed', job, failure: { reason: 'cancelled' } }); return; }
    // another chat of the same project got there first: what was asked for is done
    if (here) return end({ type: 'done', job, folder: local, syncing: true, held: [] });
    const coming = this.#goingThere(f0.destination, f0.project);
    const taken = coming || state === 'exists';
    const combine = pressed.answer === 'combine' && state === 'exists' && !coming;
    const destination = pressed.answer === 'apart' && taken ? await freeName(f0.destination, f0.holderName, (at) => this.#goingThere(at, f0.project)) : f0.destination;
    if (!combine && pressed.answer !== 'apart' && taken) return end({ type: 'failed', job, failure: { reason: 'destination-exists' } });
    if (overlapsProject(destination, synced)) return end({ type: 'failed', job, failure: { reason: 'inside-another-project' } });
    const f = { ...f0, destination };
    const mine = this.#jobs.get(job); if (mine) mine.dest = destination;
    if (!combine) return this.run(job, chat, f, ctl, { told, queued: true });
    // WHY the entry stays until the two are combined: a quit in the middle does it again at the next launch, without asking a second time
    await this.combine(job, chat, f, ctl);
    if (!(ctl.signal.aborted && ctl.signal.reason === 'suspend')) await forget();
  }
  /**
   * "Yes, the same project". WHY the folder is remembered only once the two ARE combined: an app that restarts before then has nothing half-registered and nothing
   * half-shown: the chat still says its project is missing, and pressing it asks the same question again. Nothing is lost either way (an empty-base join never deletes).
   */
  private async combine(job: string, chat: string, f: FetchFacts, ctl: AbortController): Promise<void> {
    const emit = (e: FetchEvent): void => { try { this.#o.emit(e); } catch (cause) { reportFailure({ what: 'tell the window how copying a project is going', cause, where: 'mesh.fetch' }); } };
    const failed = async (failure: FetchFailure): Promise<void> => { await this.putBack(job); emit({ type: 'failed', job, failure }); };
    const dest = f.destination;
    this.progress(job, 'preparing', 0, 0, emit);
    // WHY a begin that is released at once: it is the request that makes the other device start sharing its folder (its person's opt-in is the press here)
    await this.lift(job, f);
    const b = await this.whileBusy(() => this.#o.client.begin(f.holder, f.project, chat, ctl.signal), (r) => !r.ok && r.reason === 'busy', ctl.signal, this.#o.busyMaxMs ?? 3600_000);
    if (!b.ok) return failed(ctl.signal.aborted ? { reason: 'cancelled' } : b.reason === 'offline' || b.reason === 'no-answer' ? { reason: 'holder-offline' } : this.fromBegin(b.reason, b.need, b.free, b.why));
    this.#o.client.release(f.holder, b.id);
    if (ctl.signal.aborted) return failed({ reason: 'cancelled' });
    let joined: Awaited<ReturnType<NonNullable<FetcherPort['joinExisting']>>>;
    try {
      if (!this.#o.port.joinExisting) throw new Error('joining an existing folder is not available');
      joined = await this.#o.port.joinExisting(dest, f.project);
    } catch (cause) {
      reportFailure({ what: 'combine a folder with the same project from another device', cause, where: 'mesh.fetch' });
      return failed({ reason: 'error' });
    }
    while (!(await joined.done())) {
      if (ctl.signal.aborted) {
        if (ctl.signal.reason === 'suspend') return;
        await joined.leave();
        return failed({ reason: 'cancelled' });
      }
      const on = await this.#o.port.isOnline(f.holder);
      if (!on) { this.#parked.add(job); this.startNextQueued(); } else if (!this.#copying()) this.#parked.delete(job);
      emit({ type: 'progress', job, phase: on ? 'checking' : 'waiting', bytesDone: 0, bytesTotal: 0, holderName: this.#o.port.nameOf(f.holder) });
      await new Promise<void>((r) => { const t = setTimeout(r, this.#o.retryMs ?? 2000); ctl.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
    }
    let syncing = true;
    try { await this.#o.ids.adopt(f.project, dest); await this.#o.ids.alias(f.sourceFolder, dest); }
    catch (cause) { syncing = false; reportFailure({ what: 'remember a folder that was just combined with the same project (it is asked about again)', cause, where: 'mesh.fetch' }); }
    emit({ type: 'done', job, folder: dest, syncing, held: [] });
  }
  /** Switch a stopped project on again, only now that its copy is about to be asked for: a press that waits, or is cancelled first, changes nothing for the other devices. */
  private async lift(job: string, f: FetchFacts): Promise<void> {
    const e = (await this.readJournal()).find((x) => x.job === job);
    if (!e?.stops || e.lifted || !(await this.#o.port.isOnline(f.holder))) return;   // nearly every copy: nothing was stopped
    let at: StopsSeen | undefined;
    // WHY written down first: a quit right after must still let Cancel stop it again
    await this.writeJournal((j) => j.map((x) => { if (x.job !== job || !x.stops || x.lifted) return x; at = x.stops; return { ...x, lifted: true as const }; }));
    if (at) await this.#o.port.switchOnAgain?.(f.project, f.sourceFolder, at);
  }
  /** The copy is given up: what it switched on is stopped again, unless another copy of the same project still wants it (that one carries it on). */
  private async putBack(job: string): Promise<void> {
    // WHY not on a quit: nobody cancelled; the copy continues at the next start
    if (this.#stopping) return;
    try {
      const all = await this.readJournal(); const e = all.find((x) => x.job === job);
      if (!e?.lifted) return;
      const other = all.find((x) => x.job !== job && x.project === e.project && !x.abandoned);
      if (!other) await this.#o.port.stopAgain?.(e.project, e.source, e.stops?.byName === true);
      await this.writeJournal((j) => j.map((x) => (x.job === job ? { ...x, lifted: undefined } : x.job === other?.job ? { ...x, lifted: true as const, stops: x.stops ?? e.stops } : x)));
    } catch (cause) { reportFailure({ what: 'stop a project syncing again after its copy was cancelled', cause, where: 'mesh.fetch' }); }
  }
  private startNextQueued(): void {
    if (this.#stopping || this.#copying()) return;
    // WHY a loop: one entry that cannot start must not hold back the ones behind it
    for (let next = this.#queue.shift(); next; next = this.#queue.shift()) {
      try { this.resumeJob(next); return; } catch (cause) { reportFailure({ what: 'continue a waiting project copy', cause, where: 'mesh.fetch' }); }
    }
  }
  /**
   * The second half of "the same as turning on the existing sync" (owner, E-9): the receiver ends up with the project's real git history (commits, branches, tags), not only its files.
   * WHY once, and never again: git's own folder is never part of the synced files (the carrier refuses to write it and never reads it), so after this the two devices each keep their OWN repository, like two
   * clones, and nothing can make two devices write the same git folder. Nothing is written over an existing `.git`. The bundle is fetched into a fresh repository, so nothing in it can run (no hooks, no config
   * are taken from it), and `read-tree` only builds the index from the commit: the files the copy just placed are not touched.
   */
  private async copyRepo(dest: string, project: string, chat: string, holder: string, signal: AbortSignal, onProgress: (done: number, total: number) => void, filesTip: string): Promise<void> {
    const gitDest = path.join(dest, '.git');
    if (signal.aborted || (await fs.promises.lstat(gitDest).then(() => true, () => false /* benign: no repository here yet */))) return;
    // WHY two tries: the first leaves out what the files copy already carried (half the bytes); if anything about that does not check out, the second asks for the whole history. Never a wrong copy, at worst a slower one.
    try {
      await this.sweepRepoTemps(path.dirname(dest)).catch((cause) => reportFailure({ what: 'remove a half-built project history left beside a project', cause, where: 'mesh.fetch' }));
      // WHY checked first: the history is built beside the project; a parent folder that cannot be written would fail quietly after a long download
      await fs.promises.access(path.dirname(dest), fs.constants.W_OK);
      for (const thin of [true, false]) {
        try { if (await this.copyRepoOnce(dest, project, chat, holder, signal, onProgress, thin ? filesTip : undefined)) return; }
        catch (cause) { if (signal.aborted || !thin) throw cause; this.#o.log?.('fetch-repo-thin-retry', { err: String((cause as Error)?.message ?? cause).slice(0, 200) }); }
        if (!thin) return;
      }
    } catch (cause) {
      if (signal.aborted) return;
      // WHY visible (same list as a history too large to copy): the files are here but the history is not
      this.#o.log?.('fetch-repo-skipped', { err: String((cause as Error)?.message ?? cause).slice(0, 200) });
      this.#o.port.noteProblem?.(dest, 'history-not-copied');
    }
  }
  /** One try. True: finished, or there is nothing to copy / a visible reason was noted (no second try); false: ask again for the whole history. */
  private async copyRepoOnce(dest: string, project: string, chat: string, holder: string, signal: AbortSignal, onProgress: (done: number, total: number) => void, have?: string): Promise<boolean> {
    const gitDest = path.join(dest, '.git');
    const b = await this.#o.client.begin(holder, project, chat, signal, true, have);
    if (!b.ok) {
      if (b.reason === 'no-project') return true;   // the sender has no repository of its own, nothing to copy
      this.#o.log?.('fetch-repo-skipped', { why: String(b.reason) });
      // WHY visible: the files are here but the history is not; a person must be able to find that out (same list as the other sync problems; the wording is the general one until a screen gives it its own)
      if (b.reason === 'too-large') this.#o.port.noteProblem?.(dest, 'history-not-copied');
      return true;
    }
    const file = path.join(dest, '.youcoded', 'mesh-files', `repo-${b.id}.bundle`);
    // WHY built beside the project and renamed into place last (review): a fetch that fails or is killed must not leave a half-built `.git` (an unborn HEAD) that the "already has a .git" check above would take for done. The folder
    // is complete or absent; a failure removes it and the next copy attempt tries again.
    const temp = path.join(path.dirname(dest), `.${path.basename(dest)}.yc-git-${b.id.slice(0, 16)}`);
    this.#repoTemps.add(temp);
    try {
      await ensureDir(path.dirname(file));
      // WHY the numbers go to the same strip (run 3: "about 4 minutes of placing with no visible change"): the history is a second download of about the size of the files, and
      // showing its bytes under "placing" lets the strip move instead of standing still. At most four updates a second, and the last one always goes out.
      let lastAt = 0;
      const dl = await this.#o.client.download(holder, b.id, b.head, file, (done, tot) => { if (done === tot || Date.now() - lastAt > 250) { lastAt = Date.now(); onProgress(done, tot); } }, signal);
      if (!dl.ok) { this.#o.log?.('fetch-repo-skipped', { why: String(dl.reason) }); return true; }
      await fs.promises.rm(temp, { recursive: true, force: true });
      const git = new CarrierGit({ gitDir: temp, cwd: dest, timeoutMs: 6 * 60 * 60 * 1000 });
      await git.run(['init', '-q', '--initial-branch=main', temp]);
      await git.run(['config', 'core.bare', 'false']);
      const heads = (await git.run(['bundle', 'list-heads', file])).out.split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]);
      const head = heads.find(([, r]) => r === 'HEAD')?.[0];
      const branches = heads.filter(([, r]) => r.startsWith('refs/heads/')).map(([sha, r]) => ({ sha, r }));
      // WHY the branch HEAD pointed at: the bundle names only its commit; the branch that holds it (main or master first) is the one the sender was on. With no HEAD in the bundle (a detached sender): main, master, then the first branch by name.
      const holding = head ? branches.filter((x) => x.sha === head) : branches;
      const pick = (list: typeof branches): string | null => list.find((x) => x.r === 'refs/heads/main')?.r ?? list.find((x) => x.r === 'refs/heads/master')?.r ?? list.map((x) => x.r).sort()[0] ?? null;
      const current = pick(holding) ?? pick(branches);
      if (!current && !head) return true;   // nothing a person could use
      // WHY HEAD parked on a ref no branch can have: git refuses to fetch into the checked-out branch, and a real branch name could clash
      await git.run(['symbolic-ref', 'HEAD', 'refs/yc-tmp/parked']);
      // WHY the alternate (the history leaves out what the files copy already carried): the objects the history lacks are in the project's files history here, which git may read from while this one is built. It is
      // a plain file in the new repository's own folder, removed again below; the objects are then copied in, so the finished `.git` stands alone.
      if (have) await fs.promises.writeFile(path.join(temp, 'objects', 'info', 'alternates'), `${path.join(dest, '.youcoded', 'sync.git', 'objects')}\n`);
      await git.run(['fetch', '-q', file, '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'], { workTree: dest });
      // WHY the tips are looked at (git itself already refuses names that reach its own folder): checking out a branch with files under this app's folder would
      // overwrite the folder that holds this project's sync. Links and large files are ordinary in a person's history and stay.
      if (await holdsAppFolder(git, [...branches.map((x) => x.sha), ...heads.filter(([, r]) => r.startsWith('refs/tags/')).map(([sha]) => sha), ...(head ? [head] : [])])) {
        this.#o.log?.('fetch-repo-skipped', { why: 'app-folder-in-history' });
        this.#o.port.noteProblem?.(dest, 'history-not-copied');
        return true;
      }
      if (current) await git.run(['symbolic-ref', 'HEAD', current]);
      else await git.run(['update-ref', '--no-deref', 'HEAD', head!]);   // a detached HEAD
      if (have) {
        await git.run(['repack', '-a', '-d', '-q'], { workTree: dest });   // no -l: the borrowed objects are copied in
        await fs.promises.rm(path.join(temp, 'objects', 'info', 'alternates'), { force: true });
        await git.run(['fsck', '--connectivity-only', '--no-dangling', '--no-progress']);   // nothing is missing now that nothing is borrowed; if something is, this throws and the whole history is asked for
      }
      await git.run(['read-tree', 'HEAD'], { workTree: dest });   // index only (no -u): the placed files are not touched
      // WHY marked: a path in the commit that the copy did not bring (a secret, a file over the size limit) would show as "deleted" and `git add -A` would record the deletion. skip-worktree says "leave this one to the person".
      const tracked = (await git.run(['ls-files', '-z'], { workTree: dest })).out.split('\0').filter(Boolean);
      const missing: string[] = [];
      for (const rel of tracked) if (!(await fs.promises.lstat(path.join(dest, rel)).then(() => true, () => false /* benign: not here */))) missing.push(rel);
      if (missing.length) await git.run(['update-index', '-z', '--skip-worktree', '--stdin'], { workTree: dest, input: missing.join('\0') + '\0' });
      await fs.promises.rename(temp, gitDest);   // the last step: complete or absent
      await ensureYoucodedExcluded(dest, (n) => this.#o.log?.('fetch-repo-note', { note: n }));
      return true;
    } finally {
      await fs.promises.rm(file, { force: true });
      await fs.promises.rm(temp, { recursive: true, force: true });
      this.#repoTemps.delete(temp);
    }
  }
  /** Stop a copy in progress. It is cleaned up completely before `failed(cancelled)` is told. */
  /** The chat a copy is for (a running one, or one waiting its turn after a restart), or null when this job is not known. */
  chatOf(job: string): string | null { return this.#jobs.get(job)?.chat ?? this.#queue.find((q) => q.job === job)?.chat ?? null; }
  /** Copies waiting their turn after a restart (not running yet), so a window can show them as waiting. */
  queued(): Array<{ job: string; chat: string; bytes: number }> { return this.#queue.map((q) => ({ job: q.job, chat: q.chat, bytes: q.bytes })); }
  cancel(job: string): boolean {
    const j = this.#jobs.get(job); if (j) { j.ctl.abort(); return true; }
    const i = this.#queue.findIndex((q) => q.job === job); if (i < 0) return false;
    if (!this.#queue[i].pressed) this.tell(this.#queue[i]);   // nothing was said about it yet
    const [e] = this.#queue.splice(i, 1);
    const p: Promise<void> = this.dropWaiting(e)
      .catch((cause) => reportFailure({ what: 'remove a waiting project copy that was stopped (finished at the next start)', cause, where: 'mesh.fetch' }))
      .finally(() => { this.#clearing.delete(p); this.#o.emit({ type: 'failed', job, failure: { reason: 'cancelled' } }); });
    this.#clearing.add(p);
    return true;
  }
  /** A stopped waiting copy. One an earlier run left has files on disk (proven ours by the sweep); a waiting press has none. */
  private async dropWaiting(e: Waiting): Promise<void> {
    await this.putBack(e.job);
    if (!e.pressed) {
      await this.writeJournal((j) => j.map((x) => (x.job === e.job ? { ...x, abandoned: true as const } : x)));
      await removeCopyTemp(e.temp);
      const mp = safeMadeParent(e.madeParent ?? null, e.dest, this.#o.home); if (mp) await removeEmptyChain(path.dirname(e.temp), mp);
    }
    await this.writeJournal((j) => j.filter((x) => x.job !== e.job));
  }
  /** This device is stopping: copies in progress stop but KEEP what arrived (they continue at the next launch). Only `cancel` (a person's Stop) removes a copy. */
  suspendAll(): void { this.#stopping = true; this.#queue.length = 0; for (const j of this.#jobs.values()) j.ctl.abort('suspend'); }
  /**
   * Ask again while the other device only answers that it is occupied (it looks at four requests at once: listing its projects' sizes alone fills them). WHY: a person pressed a
   * button, and "busy" a moment after is a press thrown away. The window shows the press as under way meanwhile. Counted in waits, not by the app clock.
   */
  private async whileBusy<T>(ask: () => Promise<T>, busy: (r: T) => boolean, signal?: AbortSignal, limitMs = this.#o.pressWaitMs ?? 20_000): Promise<T> {
    let r = await ask();
    for (let spent = 0, wait = 250; busy(r) && !signal?.aborted && spent < limitMs; spent += wait, wait = Math.min(wait * 2, 2000)) {
      await new Promise<void>((done) => { const t = setTimeout(done, wait); signal?.addEventListener('abort', () => { clearTimeout(t); done(); }, { once: true }); });
      if (!signal?.aborted) r = await ask();
    }
    return r;
  }

  private now(): number { return (this.#o.now ?? Date.now)(); }
  /** Resolves when every copy has ended (tests, shutdown). */
  async idle(): Promise<void> { await Promise.all([...[...this.#jobs.values()].map((j) => j.done), ...this.#clearing, this.#journal]); }

  /**
   * The job. `resumed`: this is a copy that an earlier run of the app left (its temp folder and journal entry exist); `startedAt` is when the FIRST attempt began (a copy that waited more than a week
   * is given up on). A cut (holder off, link cut, this device asleep) is NOT a failure: the pieces that arrived are kept and the job waits for the holder (`progress` phase `waiting`), then continues.
   */
  private async run(job: string, chat: string, f0: FetchFacts, ctl: AbortController, o: { resumed?: boolean; startedAt?: number; madeParent?: string | null; stage?: 'checking' | 'placing'; told?: { v: boolean }; queued?: boolean } = {}): Promise<void> {
    const f = { ...f0 }; const dest = f.destination; const parent = path.dirname(dest);
    const temp = path.join(parent, `.${path.basename(dest)}.yc-copying-${job}`);
    const startedAt = o.startedAt ?? this.now();
    let madeParent: string | null = o.madeParent ?? null; let published = false; let lastBegin: string | null = null;
    const emit = (e: FetchEvent): void => { try { this.#o.emit(e); } catch (cause) { reportFailure({ what: 'tell the window how copying a project is going', cause, where: 'mesh.fetch' }); } };
    // WHY one gate for the two final events: exactly one of them is ever told, even when a later step throws
    const tell = (e: FetchEvent): void => { if (o.told) { if (o.told.v) return; o.told.v = true; } emit(e); };
    const failWith = (x: FetchFailure): void => tell({ type: 'failed', job, failure: x });
    let result: FetchFailure | { held: string[]; syncing: boolean } | null = null;
    const file = path.join(temp, '.youcoded', 'mesh-files', `fetch-${job}.bundle`);
    const stateFile = path.join(temp, PARTIAL_STATE);
    // WHY these numbers (live run 9: a 200 MB copy over a 6 ms link took 2m42s and nobody could say where the time went): how long the other device took to prepare the copy, how long the pieces took, and the rest (check, unpack, place). One summary line per copy, at its end.
    const tm = { beginMs: 0, downloadMs: 0, bytes: 0, began: false }; const runStart = Date.now();   // (real time, not the app clock: these are durations)
    try {
      if (!o.resumed) {
        madeParent = await firstMissingAncestor(parent);
        await fs.promises.mkdir(parent, { recursive: true });
        // WHY before the folder exists: a crash after this line is cleaned up (or continued); a crash before leaves nothing
        // (in its own place when it waited its turn: the list's order is the order of the presses)
        const mine: JournalEntry = { job, temp, dest, project: f.project, source: f.sourceFolder, chat, holder: f.holder, bytes: f.bytes, at: startedAt, madeParent };
        await this.writeJournal((j) => (j.some((x) => x.job === job) ? j.map((x) => (x.job === job ? { ...mine, stops: x.stops, lifted: x.lifted } : x)) : [...j, mine]));
        await fs.promises.mkdir(temp, { mode: 0o700 });
        await fs.promises.mkdir(path.join(temp, '.youcoded'), { recursive: true });
        await fs.promises.writeFile(path.join(temp, IN_PROGRESS_MARKER), job);
      } else {
        // WHY an unpack that was under way is started again from a clean folder: running the carrier's import a second time over a half-unpacked project is not something that can be shown safe.
        // Only the downloaded file (if it is still there; it is hash-checked again), the marker and the note about it are kept.
        if (o.stage) await resetUnpacked(temp, job);
        await fs.promises.mkdir(path.join(temp, '.youcoded', 'mesh-files'), { recursive: true });
        await fs.promises.writeFile(path.join(temp, IN_PROGRESS_MARKER), job);
      }
      let project = this.#o.port.tempProject(temp, f.project);
      await project.init();
      let reprobed = false;
      let total = 0; let began: Extract<Awaited<ReturnType<FetchClient['begin']>>, { ok: true }> | null = null;
      let freshRetry = false; let waited = false;
      // what the window is shown while waiting: the last real numbers, so they never jump back to 0 (also on a resumed copy: from the note about the file)
      let shown = { done: 0, total: 0 }; let busySince: number | null = null; let busyStreak = 0;
      if (o.resumed) { const n0 = await readPartial(stateFile); if (n0) { const sz = await fs.promises.stat(file).then((x) => x.size, () => 0 /* benign: no file yet */); const c0 = n0.chunk; const have0 = [...decodeHave(n0.have, n0.parts)].filter((i) => Math.min(n0.total, (i + 1) * c0) <= sz); shown = { done: have0.reduce((n, i) => n + Math.min(c0, n0.total - i * c0), 0), total: n0.total }; } }
      // 4a + 4b. the holder prepares, this device pulls; a cut waits and tries again, continuing from what arrived
      for (;;) {
        if (!waited) this.progress(job, 'preparing', 0, 0, emit);   // after a wait the window keeps showing `waiting` with the real numbers
        await this.lift(job, f);
        const tb = Date.now();
        // (a copy that already waited once, or was resumed, has its own much longer wait below)
        const b = await this.whileBusy(() => this.#o.client.begin(f.holder, f.project, chat, ctl.signal), (r) => !r.ok && r.reason === 'busy' && !o.resumed && !o.queued && !waited, ctl.signal);
        tm.beginMs += Date.now() - tb;
        if (!b.ok) {
          if (b.reason === 'cancelled') { result = { reason: 'cancelled' }; throw new Stop(); }
          // WHY one quiet look again: the other device restarted since the confirmation and forgot the id it gave for a project it had not shared yet. It is asked once more; if it names the same project under a new id,
          // the copy continues under that id (nothing was downloaded yet), and only when it still does not have it is "not shared" the answer.
          if (b.reason === 'not-shared' && !reprobed) {
            reprobed = true;
            const again = await this.#o.client.ask(f.holder, chat, ctl.signal);
            if (again.ok && again.info.project && again.info.project !== f.project) {
              const nid = again.info.project;
              await this.writeJournal((j) => j.map((x) => (x.job === job ? { ...x, project: nid } : x)));
              f.project = nid; project = this.#o.port.tempProject(temp, nid); await project.init();
              continue;
            }
          }
          if (b.reason === 'offline' || b.reason === 'no-answer') { waited = true; if (await this.waitForHolder(job, chat, f, ctl, startedAt, shown.done, shown.total, emit)) continue; result = ctl.signal.aborted ? { reason: 'cancelled' } : { reason: 'holder-offline' }; throw new Stop(); }
          // WHY busy and no-room go back to waiting once a copy has been under way (or resumed): the holder is occupied or short of room for now, and the partial is worth keeping; only final answers end the copy
          if ((b.reason === 'busy' && (o.resumed || o.queued || waited)) || (b.reason === 'no-room' && (o.resumed || waited))) {
            // WHY a bound and a back-off: a holder that stays busy (or short of room) for an hour is not coming right; the copy then ends with THAT reason (not "offline") and cleans up. Meanwhile it asks less and less often (5 s up to 60 s).
            busySince ??= this.now();
            if (this.now() - busySince > (this.#o.busyMaxMs ?? 3600_000)) { result = b.reason === 'busy' ? { reason: 'busy' } : { reason: 'holder-no-space', needBytes: b.need, freeBytes: b.free }; throw new Stop(); }
            waited = true; busyStreak++;
            if (await this.waitForHolder(job, chat, f, ctl, startedAt, shown.done, shown.total, emit, Math.min(60_000, (this.#o.retryMs ?? 5000) * 2 ** Math.min(busyStreak - 1, 4)))) continue;
            result = ctl.signal.aborted ? { reason: 'cancelled' } : { reason: 'holder-offline' }; throw new Stop();
          }
          result = this.fromBegin(b.reason, b.need, b.free, b.why); throw new Stop();
        }
        lastBegin = b.id; began = b; total = b.head.total!; busySince = null; busyStreak = 0;
        // pieces from an earlier try count only for the SAME file: same head, same size, same SHA-256. Anything else (the holder's project moved on, a different cut) is discarded quietly.
        const sha = b.head.sha!.toString('hex'); let have = new Set<number>();
        const st = await readPartial(stateFile);
        // WHY the note's own size: a half-finished copy continues counting pieces in the unit it was recorded in
        let chunk = this.#o.client.chunkBytes;
        if (st && st.project === f.project && st.tip === b.head.tip && st.total === total && st.sha === sha && st.parts === Math.max(1, Math.ceil(total / st.chunk))) {
          chunk = st.chunk; const stParts = st.parts;
          const size = await fs.promises.stat(file).then((s) => s.size, () => -1 /* benign: no file = nothing to continue */);
          // WHY a size check: a file shorter than a recorded piece's end lost it (a truncated disk write); only pieces entirely inside the file are trusted
          if (size >= 0) have = new Set([...decodeHave(st.have, stParts)].filter((i) => Math.min(total, (i + 1) * chunk) <= size));
        }
        if (have.size === 0) { await fs.promises.rm(file, { force: true }); }
        await ensureDir(path.dirname(file));
        // the room: what is already on disk counts (the partial file is part of the room this copy takes)
        let haveBytes = 0; for (const i of have) haveBytes += Math.min(chunk, total - i * chunk);
        // WHY the shared formula: one number for the card and for this check (see bytesNeeded)
        const need = bytesNeeded({ bytes: f.bytes, historyBytes: total }); const free = await (this.#o.freeBytes ?? freeBytesNear)(temp);
        if (free + haveBytes < need) { result = { reason: 'not-enough-space', needBytes: need, freeBytes: free }; throw new Stop(); }
        if (have.size === 0 && !(await fs.promises.stat(file).then(() => true, () => false /* benign: nothing there yet */))) await fs.promises.writeFile(file, Buffer.alloc(0), { flag: 'wx', mode: 0o600 });
        const save = async (got: ReadonlySet<number>, c: number): Promise<void> => { const ps = Math.max(1, Math.ceil(total / c)); await writeFileDurable(stateFile, Buffer.from(JSON.stringify({ version: 1, project: f.project, tip: b.head.tip!, total, sha, parts: ps, have: encodeHave(got, ps), chunk: c } satisfies PartialState))); };
        await save(have, chunk);
        // WHY a trailing timer: at most four updates a second, but the LAST number seen is always sent (a stall right after a burst must still show how far it got)
        let last = 0; let pending: ReturnType<typeof setTimeout> | null = null; let latest = { done: haveBytes, tot: total }; shown = { done: haveBytes, total };
        const flush = (): void => { pending = null; last = Date.now(); this.progress(job, 'downloading', latest.done, latest.tot, emit); };
        const td = Date.now();
        const dl = await this.#o.client.download(f.holder, b.id, b.head, file, (done, tot) => {
          latest = { done, tot }; shown = { done, total: tot };
          if (done === tot || Date.now() - last > 250) { if (pending) { clearTimeout(pending); pending = null; } flush(); }
          else if (!pending) pending = setTimeout(flush, 250);
        }, ctl.signal, { have, chunk, save });
        if (pending) clearTimeout(pending);
        tm.downloadMs += Date.now() - td; tm.bytes = latest.done; tm.began = true;
        if (dl.ok) break;
        if (dl.reason === 'cancelled') { result = { reason: 'cancelled' }; throw new Stop(); }
        if (dl.reason === 'disk') { result = { reason: 'cannot-write' }; throw new Stop(); }
        if (dl.reason === 'verify-failed') {
          // WHY one quiet fresh start: a continued file that does not match may hold a damaged piece from an earlier try; it is never trusted, and a second mismatch (a whole fresh download) is a real failure
          await fs.promises.rm(stateFile, { force: true });
          if (have.size > 0 && !freshRetry) { freshRetry = true; continue; }
          result = { reason: 'verify-failed' }; throw new Stop();
        }
        // a cut: keep what arrived and wait for the holder to be reachable again
        waited = true;
        if (await this.waitForHolder(job, chat, f, ctl, startedAt, latest.done, total, emit)) continue;
        result = ctl.signal.aborted ? { reason: 'cancelled' } : { reason: 'holder-offline' }; throw new Stop();
      }
      // 4c. check and unpack through the carrier's own checks
      await this.writeJournal((j) => j.map((x) => (x.job === job ? { ...x, stage: 'checking' as const, tip: began!.head.tip! } : x)));   // WHY journalled first: a kill from here on must not re-run the import over a half-unpacked folder
      this.progress(job, 'checking', total, total, emit);
      if (ctl.signal.aborted) { result = { reason: 'cancelled' }; throw new Stop(); }
      const adopted = await project.adoptWholeBundle(f.holder, file, began!.head.tip!);
      if (adopted.refused) { result = { reason: adopted.refused === 'no-room' ? 'not-enough-space' : adopted.refused === 'folders' ? 'folder-names' : 'refused-unsafe' }; throw new Stop(); }
      if (adopted.head !== began!.head.tip || adopted.dirty.length > 0) { result = { reason: 'verify-failed' }; throw new Stop(); }
      // 5. visible, all at once
      this.progress(job, 'placing', total, total, emit);
      if (ctl.signal.aborted) { result = { reason: 'cancelled' }; throw new Stop(); }   // the last moment a cancel is honoured: after the rename the project is whole and stays
      // WHY the same up-front checks again: a copy that waited (or was resumed after a restart) may find the world changed: a project synced here now overlaps the destination, or the chat's project is here already
      if (overlapsProject(dest, this.#o.port.syncedFolders())) { result = { reason: 'inside-another-project' }; throw new Stop(); }
      // WHY synced as well as present (as in `facts`): the other device's place can exist here as an unrelated folder
      const local = await this.#o.ids.resolve(f.sourceFolder);
      if (await (this.#o.folderIsHere ?? projectFolderIsHere)(local) && this.#o.port.syncedFolders().some((x) => path.resolve(x) === path.resolve(local))) { result = { reason: 'already-here' }; throw new Stop(); }
      const st = await destinationState(dest);
      if (st === 'exists') { result = { reason: 'destination-exists' }; throw new Stop(); }
      // WHY rmdir and not rm -r: it removes the folder only if it is still EMPTY; anything that appeared in it meanwhile makes it fail and nothing of the person's is touched
      if (st === 'empty-folder') await fs.promises.rmdir(dest);
      // WHY the marker goes only now, right before the rename, and a quit in this instant puts it back: with the marker gone and no rename, the sweep would no longer know the folder is its own (it leaves it alone, never deletes
      // a verified copy), and with the marker present the sweep can always continue or remove it
      await this.writeJournal((j) => j.map((x) => (x.job === job ? { ...x, stage: 'placing' as const } : x)));   // WHY before the marker goes: the sweep can then tell a verified copy whose marker was removed from a stranger's folder
      await fs.promises.rm(path.join(temp, IN_PROGRESS_MARKER), { force: true });
      if (ctl.signal.aborted) { await fs.promises.writeFile(path.join(temp, IN_PROGRESS_MARKER), job); result = { reason: 'cancelled' }; throw new Stop(); }
      // Windows: a virus scanner or indexer holds files that were just written for a moment
      try { await renameReplacing(temp, dest); }
      catch (e) { const c = (e as NodeJS.ErrnoException).code; result = { reason: c === 'ENOTEMPTY' || c === 'EEXIST' ? 'destination-exists' : 'cannot-write' }; throw new Stop(); }
      published = true;
      // WHY only where nothing was there: a folder that existed (even an empty one) is the person's own and keeps Claude Code's question
      if (st === 'free' && this.#trustAfter.has(job)) await this.#o.port.trustFolder?.(dest).catch((cause) => reportFailure({ what: 'record that a copied project is trusted (Claude Code will ask)', cause, where: 'mesh.fetch' }));
      // the note about the downloaded file is of no use in the finished project (best effort: it lives in the hidden folder, which sync ignores)
      await fs.promises.rm(path.join(dest, PARTIAL_STATE), { force: true }).catch((cause) => reportFailure({ what: 'remove the note about a downloaded file from a finished project copy', cause, where: 'mesh.fetch' }));
      // 6. keep the id and switch on continuous sync (the files are already here and complete whatever happens next)
      let syncing = true;
      try { await this.writeJournal((j) => j.map((x) => (x.job === job ? { ...x, renamed: true as const } : x))); await this.#o.ids.adopt(f.project, dest); await this.#o.ids.alias(f.sourceFolder, dest); await this.#o.port.registerSync(dest, f.project); }
      catch (cause) { syncing = false; reportFailure({ what: 'switch on sync for a project that was just copied here (the files are here; sync is off for it)', cause, where: 'mesh.fetch' }); }
      // 7. the project's own git repository, once (best effort: the files and the sync are already whole, so a failure here only leaves the history behind and is logged)
      if (syncing) await this.copyRepo(dest, f.project, chat, f.holder, ctl.signal, (done, tot) => this.progress(job, 'placing', done, tot, emit), began!.head.tip!).catch((cause) => this.#o.log?.('fetch-repo-skipped', { err: String((cause as Error)?.message ?? cause).slice(0, 300) }));
      result = { held: [], syncing };   // (files that execute are applied like any other; the field stays for the screens' type)
    } catch (e) {
      if (!(e instanceof Stop)) {
        const code = (e as NodeJS.ErrnoException).code;
        result = { reason: ctl.signal.aborted ? 'cancelled' : code === 'EACCES' || code === 'EPERM' || code === 'ENOSPC' || code === 'ENOTDIR' || code === 'EROFS' ? 'cannot-write' : 'error' };
        if (result.reason === 'error') reportFailure({ what: 'copy a project from another device', cause: e, where: 'mesh.fetch' });
      }
    }
    // WHY one line, numbers only (no path, no name, no content): where the time of a copy went. `otherMs` = everything that is neither the holder preparing nor the pieces arriving (waiting for the holder, checking, unpacking, placing).
    if (tm.began) this.#o.log?.('fetch-timing', { outcome: published ? 'done' : 'not-finished', prepareMs: tm.beginMs, piecesMs: tm.downloadMs, otherMs: Math.max(0, Date.now() - runStart - tm.beginMs - tm.downloadMs), bytes: tm.bytes, kBps: tm.downloadMs > 0 ? Math.round(tm.bytes / 1.024 / tm.downloadMs) : 0 });
    // WHY a suspend (this device is stopping) keeps everything, at any step: the copy continues at the next launch (an unpack is done again from the kept download); only a person's Stop or a real failure removes it
    if (!published && ctl.signal.aborted && ctl.signal.reason === 'suspend') return;
    if (published) {
      // WHY a failed journal write does not stop the "done": the files are here; the entry is only cleared again at the next start (a published entry is never removed or re-run)
      try { await this.writeJournal((j) => j.filter((x) => x.job !== job)); }
      catch (cause) { reportFailure({ what: 'clear the list entry of a project copy that finished (it is cleared at the next start)', cause, where: 'mesh.fetch' }); }
      const r = result as { held: string[]; syncing: boolean };
      tell({ type: 'done', job, folder: dest, syncing: r.syncing, held: r.held });
      return;
    }
    // failure or cancel: remove everything this copy made (the partial included), THEN say so
    // (`already-here`: the project did arrive, so it stays on)
    if ((result as FetchFailure).reason !== 'already-here') await this.putBack(job);
    let clean = true;
    // WHY marked first: if the removal is cut short (the app quits, a file refuses to go) the next sweep must FINISH removing it, not continue the copy
    try { await this.writeJournal((j) => j.map((x) => (x.job === job ? { ...x, abandoned: true as const } : x))); } catch (cause) { reportFailure({ what: 'mark a given-up project copy for removal', cause, where: 'mesh.fetch' }); }
    try { await removeCopyTemp(temp); const mp = safeMadeParent(madeParent, dest, this.#o.home); if (mp) await removeEmptyChain(parent, mp); }
    catch (cause) { clean = false; reportFailure({ what: 'remove a half-copied project (it is removed at the next start)', cause, where: 'mesh.fetch' }); }
    if (clean) { try { await this.writeJournal((j) => j.filter((x) => x.job !== job)); } catch (cause) { reportFailure({ what: 'clear the list entry of a project copy that was given up (it is cleared at the next start)', cause, where: 'mesh.fetch' }); } }
    // WHY the holder is told on a person's Stop: it keeps a prepared copy for a cut asker; this one will not come back (best effort, it may be off)
    failWith(result as FetchFailure);
    // WHY after the event and guarded: telling the holder is a courtesy; if it throws it must never replace the reason the person was just given
    if (lastBegin && ctl.signal.aborted && ctl.signal.reason !== 'suspend') { try { this.#o.client.release(f.holder, lastBegin); } catch (cause) { reportFailure({ what: 'tell the other device a project copy was stopped', cause, where: 'mesh.fetch' }); } }
  }

  /**
   * The copy was cut: say `waiting` (with the holder's name) and poll until a device that holds the project is on again. true = go on; false = stopped (cancelled / suspended) or given up (too old).
   * WHY polling and not an event: the link has no "device came back" signal for this, and a poll every few seconds costs nothing while waiting.
   */
  private async waitForHolder(job: string, chat: string, f: FetchFacts, ctl: AbortController, startedAt: number, done: number, total: number, emit: (e: FetchEvent) => void, delayMs?: number): Promise<boolean> {
    const every = delayMs ?? this.#o.retryMs ?? 5000; const maxAge = this.#o.maxAgeMs ?? COPY_JOB_MAX_AGE_MS;
    // WHY an empty name once the device is back: the window then says the copy waits for its turn, not for the device
    const say = (name: string | null): void => emit({ type: 'progress', job, phase: 'waiting', bytesDone: done, bytesTotal: total, holderName: name });
    say(this.#o.port.nameOf(f.holder));
    // while it waits for its device this copy holds nobody back
    this.#parked.add(job); this.startNextQueued();
    let back = false;
    for (;;) {
      if (ctl.signal.aborted) return false;
      if (!back && this.now() - startedAt > maxAge) return false;
      await pause(every, ctl.signal);
      if (ctl.signal.aborted) return false;
      let on: { online: string[]; offlineCount: number };
      try { on = await this.#o.port.holders(chat); } catch (cause) { reportFailure({ what: 'look for the device that has a project being copied', cause, where: 'mesh.fetch' }); continue; }
      const here = on.online.includes(f.holder);
      if (here && !this.#copying()) { this.#parked.delete(job); return true; }
      if (here !== back) { back = here; say(here ? '' : this.#o.port.nameOf(f.holder)); }
    }
  }

  private progress(job: string, phase: FetchPhase, done: number, total: number, emit: (e: FetchEvent) => void): void {
    emit({ type: 'progress', job, phase, bytesDone: done, bytesTotal: total });
  }
  private fromBegin(r: string, need?: number, free?: number, why?: CannotShareWhy): FetchFailure {
    if (r === 'cannot-share') return { reason: 'holder-cannot-share', ...(why ? { why } : {}) };
    if (r === 'no-room') return { reason: 'holder-no-space', needBytes: need, freeBytes: free };
    if (r === 'offline' || r === 'no-answer') return { reason: 'holder-offline' };
    if (r === 'cancelled') return { reason: 'cancelled' };
    if (r === 'no-such-chat') return { reason: 'chat-not-found' };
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
    let j: { version?: number; jobs?: JournalEntry[] };
    try { j = JSON.parse(b.toString('utf8')) as { version?: number; jobs?: JournalEntry[] }; } catch { j = {}; /* benign: handled just below as an unreadable list */ }
    if (j.version !== 1 || !Array.isArray(j.jobs)) {
      // WHY set aside and start again: a list nobody can read would otherwise fail every later copy. Temp folders it named are NOT removed (without their destination and job id there is no way to prove they are ours); they stay.
      const aside = `${this.#o.journal}.corrupt-${this.now()}`;
      await fs.promises.rename(this.#o.journal, aside);
      reportFailure({ what: 'read the list of project copies in progress (it was set aside and a new one started; any half-copied folder it named is left where it is)', cause: new Error('unreadable list'), where: 'mesh.fetch' });
      return [];
    }
    return j.jobs.filter((x) => x && typeof x.job === 'string' && typeof x.temp === 'string' && typeof x.dest === 'string' && typeof x.project === 'string' && typeof x.source === 'string');
  }
  /**
   * After a crash, a kill or a restart: a copy that was cut and has a usable partial (its note about the file it was pulling, not older than a week, with its chat and device known) CONTINUES by itself;
   * anything else that never finished is removed. A copy that was published (the rename happened) but whose sync was not switched on yet is switched on now. A folder at a destination is only ever
   * treated as the finished copy when the journal says the rename happened (never merely because something is there).
   * Run once, in the background, AFTER the window is up (performance rule 14). Only a folder the journal names AND whose name has the temp shape is ever removed or continued.
   */
  async sweep(): Promise<{ removed: number; resumedSync: number; resumed: number }> {
    let removed = 0; let resumedSync = 0; let resumed = 0;
    for (const e of await this.readJournal()) {
      try {
        if (this.#jobs.has(e.job) || this.#queue.some((q) => q.job === e.job)) continue;    // alive in this process, or waiting its turn
        const tempExists = await fs.promises.lstat(e.temp).then(() => true, () => false);
        const fresh = typeof e.chat === 'string' && typeof e.holder === 'string' && typeof e.bytes === 'number' && typeof e.at === 'number' && this.now() - e.at <= (this.#o.maxAgeMs ?? COPY_JOB_MAX_AGE_MS);
        // a press that still waited when the app closed: it takes its turn again
        if (!tempExists && e.pressed && fresh) {
          if (![...this.#jobs.values()].some((j) => j.chat === e.chat) && !this.#queue.some((q) => q.chat === e.chat)) { this.wait(e as Waiting); this.startNextQueued(); resumed++; continue; }
        }
        if (tempExists) {
          // WHY all of these before anything is removed or continued: the journal is a file on disk, and a recursive remove must only ever reach a folder this feature made. The path must be the one
          // recomputed from the destination and the job id, and the folder must carry this job's marker.
          const expected = path.join(path.dirname(e.dest), `.${path.basename(e.dest)}.yc-copying-${e.job}`);
          let marker = await fs.promises.readFile(path.join(e.temp, IN_PROGRESS_MARKER), 'utf8').catch(() => null /* benign: no marker = not recognised */);
          const proven = TEMP_NAME.test(path.basename(e.temp)) && path.resolve(e.temp) === path.resolve(expected);
          // WHY the marker is put back for a `placing` entry: the app stopped right after taking the marker out, just before the rename. The journal says this copy was at that step, the path is the exact one
          // recomputed from the destination and job, and the name has the right shape: that is proof the folder is ours. With the marker back it is recognised again and continued (unpacked again from clean).
          if (proven && marker === null && e.stage === 'placing') { await fs.promises.writeFile(path.join(e.temp, IN_PROGRESS_MARKER), e.job); marker = e.job; this.#o.log?.('fetch-sweep-marker-restored'); }
          if (!proven || marker !== e.job) {
            this.#o.log?.('fetch-sweep-skipped', { why: marker === null ? 'no-marker' : 'not-ours' });
            await this.writeJournal((j) => j.filter((x) => x.job !== e.job));        // the entry is dropped; the folder is left alone
            continue;
          }
          // WHY also with nothing downloaded yet: the person asked for this copy, and only they may give it up
          if (!e.renamed && !e.abandoned && fresh) {
            const entry = e as Waiting;
            // one copy per chat, and one at a time: the others wait (they stay in the journal and are not removed)
            if ([...this.#jobs.values()].some((j) => j.chat === entry.chat) || this.#queue.some((q) => q.chat === entry.chat)) continue;
            if (this.#copying() || this.#queue.length > 0) this.wait(entry); else this.resumeJob(entry);
            resumed++;
            continue;                                                         // stays in the journal until it finishes
          }
          if (!e.renamed) await this.putBack(e.job);
          await removeCopyTemp(e.temp); removed++;
          const mp = safeMadeParent(e.madeParent ?? null, e.dest, this.#o.home); if (mp) await removeEmptyChain(path.dirname(e.temp), mp);
        } else if (e.stage === 'placing' && e.renamed !== true && typeof e.tip === 'string' && await isDir(e.dest)) {
          // the app stopped around the rename and the temp folder is gone: the destination may be our finished copy, or someone's own folder. It is treated as ours only if it IS the copy: its history ends at the
          // head this copy was made for and every file matches it. Otherwise it is left exactly as it is, and that is said loudly.
          const seen = await this.#o.port.tempProject(e.dest, e.project).verifyHere().catch((cause: unknown) => { reportFailure({ what: 'check whether a copied project was placed before the app stopped', cause, where: 'mesh.fetch' }); return null; });
          if (seen && seen.head === e.tip && seen.dirty.length === 0) {
            await this.#o.ids.adopt(e.project, e.dest); await this.#o.ids.alias(e.source, e.dest); await this.#o.port.registerSync(e.dest, e.project); resumedSync++;
          } else {
            reportFailure({ what: 'a project copy stopped while being placed and the folder at its destination does not match it, so it was left alone and sync was NOT switched on', cause: new Error('not the copy'), where: 'mesh.fetch' });
          }
        } else if (e.renamed === true && await isDir(e.dest)) {
          // published, and the app stopped before sync was switched on. WHY checked again: days may have passed and the folder at that place may no longer be our copy (deleted and made again by the person, another
          // project put there). It is taken as ours only when its own history still ends at the head this copy was made for; the person's later edits do not matter (sync records them as it always does).
          const seen = typeof e.tip === 'string' ? await this.#o.port.tempProject(e.dest, e.project).verifyHere().catch((cause: unknown) => { reportFailure({ what: 'check that a published project copy is still the copy before switching sync on', cause, where: 'mesh.fetch' }); return null; }) : null;
          if (seen && seen.head === e.tip) {
            await this.#o.ids.adopt(e.project, e.dest); await this.#o.ids.alias(e.source, e.dest); await this.#o.port.registerSync(e.dest, e.project); resumedSync++;
          } else {
            reportFailure({ what: 'a project copy was published but the folder there no longer matches it, so it was left alone and sync was NOT switched on', cause: new Error('not the copy'), where: 'mesh.fetch' });
          }
        }
        if (!tempExists && !e.renamed && e.stage !== 'placing') await this.putBack(e.job);
        await this.writeJournal((j) => j.filter((x) => x.job !== e.job));
      } catch (cause) { reportFailure({ what: 'finish cleaning up a project copy that was cut short', cause, where: 'mesh.fetch' }); }
    }
    // WHY here too: a history folder left by a killed app sits in the project's PARENT folder, outside every journal; the folders this device syncs name those parents
    for (const parent of new Set(this.#o.port.syncedFolders().map((f) => path.dirname(f)))) await this.sweepRepoTemps(parent).catch((cause) => reportFailure({ what: 'remove a half-built project history left beside a project', cause, where: 'mesh.fetch' }));
    return { removed, resumedSync, resumed };
  }

  /**
   * Remove history folders (`.<project>.yc-git-<16 hex>`) that a killed app left in `parent`. Ours only: the name has the exact shape, it is a plain folder that looks like a git repository (HEAD and objects), its
   * name belongs to a sibling folder that exists, it is older than ten minutes and this run is not using it. Anything else is left alone.
   */
  async sweepRepoTemps(parent: string): Promise<number> {
    let removed = 0; const now = Date.now();
    for (const name of await fs.promises.readdir(parent).catch(() => [] as string[] /* benign: no such folder */)) {
      const m = GIT_TEMP_NAME.exec(name); if (!m) continue;
      const full = path.join(parent, name);
      if (this.#repoTemps.has(full)) continue;
      const st = await fs.promises.lstat(full).catch(() => null /* benign: gone already */);
      if (!st || !st.isDirectory() || st.isSymbolicLink() || now - st.mtimeMs < GIT_TEMP_STALE_MS) continue;
      const sibling = await fs.promises.lstat(path.join(parent, m[1])).then((x) => x.isDirectory(), () => false /* benign: no such project here */);
      const shaped = (await fs.promises.stat(path.join(full, 'HEAD')).then((x) => x.isFile(), () => false)) && (await fs.promises.stat(path.join(full, 'objects')).then((x) => x.isDirectory(), () => false));
      if (!sibling || !shaped) continue;
      await fs.promises.rm(full, { recursive: true, force: true }); removed++;
    }
    return removed;
  }

  /** Continue a copy left by an earlier run of the app (same job id and temp folder; it waits for the other device if it is not on yet). */
  private resumeJob(e: Waiting): void {
    const ctl = new AbortController();
    const facts: FetchFacts = { holder: e.holder, holderName: this.#o.port.nameOf(e.holder), project: e.project, name: path.basename(e.dest), destination: e.dest, sourceFolder: e.source, tip: '', files: 0, bytes: e.bytes, historyBytes: 0, stays: [], staysTotal: 0, staysCut: false, approx: false, needBytes: 0, freeBytes: 0, enough: true };
    this.launch(e.job, e.chat, facts, ctl, e.pressed ? { pressed: e.pressed } : { resumed: true, startedAt: e.at, madeParent: e.madeParent ?? null, stage: e.stage });
  }
}

/** Wait `ms`, or until `signal` fires. WHY the listener is removed when the timer ends: a copy that waits for days polls thousands of times, and each poll would otherwise leave one behind. */
const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise<void>((res) => {
  if (signal.aborted) { res(); return; }
  const done = (): void => { clearTimeout(t); signal.removeEventListener('abort', done); res(); };
  const t = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
});
/**
 * Remove a copy's temp folder so that an interrupted removal is always finished by the next sweep: everything goes first, the marker next to last, the folders last. While the marker exists the folder is
 * still recognised as ours.
 */
async function removeCopyTemp(temp: string): Promise<void> {
  const hidden = path.join(temp, '.youcoded'); const marker = path.join(temp, IN_PROGRESS_MARKER);
  let top: string[] = [];
  try { top = await fs.promises.readdir(temp); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
  for (const n of top) if (n !== '.youcoded') await fs.promises.rm(path.join(temp, n), { recursive: true, force: true });
  let inner: string[] = [];
  try { inner = await fs.promises.readdir(hidden); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  for (const n of inner) if (n !== 'fetch-in-progress') await fs.promises.rm(path.join(hidden, n), { recursive: true, force: true });
  await fs.promises.rm(marker, { force: true });
  await fs.promises.rm(temp, { recursive: true, force: true });
}
/** Start a half-unpacked temp folder over: keep only the marker, the note about the downloaded file and the downloaded file itself. */
async function resetUnpacked(temp: string, job: string): Promise<void> {
  const hidden = path.join(temp, '.youcoded');
  for (const n of await fs.promises.readdir(temp).catch(() => [] as string[] /* benign: nothing there */)) if (n !== '.youcoded') await fs.promises.rm(path.join(temp, n), { recursive: true, force: true });
  for (const n of await fs.promises.readdir(hidden).catch(() => [] as string[] /* benign: nothing there */)) if (n !== 'mesh-files' && n !== 'fetch-in-progress' && n !== 'fetch-partial.json') await fs.promises.rm(path.join(hidden, n), { recursive: true, force: true });
  const files = path.join(hidden, 'mesh-files');
  for (const n of await fs.promises.readdir(files).catch(() => [] as string[] /* benign: nothing there */)) if (n !== `fetch-${job}.bundle`) await fs.promises.rm(path.join(files, n), { recursive: true, force: true });
}
/** Where "keep both" puts the copy: "website (from Phone)", then "website (from Phone) 2", never a place something is at. */
async function freeName(dest: string, holderName: string | null, claimed: (at: string) => boolean): Promise<string> {
  const base = `${dest} (from ${(holderName ?? 'another device').replace(/[\\/:*?"<>|\x00-\x1f]/g, '-')})`;
  for (let n = 1; ; n++) { const at = n === 1 ? base : `${base} ${n}`; if (!claimed(at) && (await destinationState(at)) !== 'exists') return at; }
}

/** `dest`, or "dest 2", "dest 3"...: the first that nothing is at and no synced project is remembered at. */
async function numberedName(dest: string, synced: readonly string[]): Promise<string> {
  const remembered = new Set(synced.map((p) => path.resolve(p)));
  for (let n = 1; ; n++) { const at = n === 1 ? dest : `${dest} ${n}`; if (!remembered.has(path.resolve(at)) && (await destinationState(at)) !== 'exists') return at; }
}

/** The folder made for a copy may be removed again only when it is provably an ancestor of the destination and inside this device's home folder (the journal is a file on disk; its word alone is not enough). */
function safeMadeParent(madeParent: string | null, dest: string, home: string): string | null {
  if (!madeParent) return null;
  const mp = path.resolve(madeParent); const d = path.resolve(dest); const h = path.resolve(home);
  const under = (c: string, r: string): boolean => c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  return mp !== h && under(mp, h) && (d === mp || under(d, mp)) ? mp : null;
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
