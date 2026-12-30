// The chat feed: the real chat files the app already writes (Claude Code transcripts, YouCoded's own chats) flow into the mesh chat
// store, through the replicator, as THIS device's lines. Design 5.3 ("Which chats"), seam S1 (store/adapter.ts does the reading).
//
// WHAT IT DOES, in plain words. It finds every chat file under the chat folders, remembers how far into each file it has copied, and
// whenever a file grows it copies the new whole lines into the store (`appendLocal`), which sends them on to the other devices. It only
// ever OPENS the chat files for reading: it never writes, renames or deletes one (design 5.3: the mesh never touches a file a runtime has open).
//
// WHY THE STORE, NOT THIS FILE, IS THE TRUTH (crash safety). The "how far have I read" note (`<mesh>/feed/<chat>.json`) is only a speed-up. The
// store's head says what has really been copied. Every batch is reconciled against it:
//   * note behind the store (a crash between "lines saved in the store" and "note saved"): the lines the store already has are skipped, after
//     checking that they are the same bytes (their chain value equals the store's);
//   * note missing, torn or from an older version: the same, starting from line zero;
//   * note AHEAD of the store (the store was restored from a backup): the note is dropped and the file is read again from line zero.
// So a kill at any point loses nothing and copies nothing twice.
//
// WHY THE VERSION ID IS COMPUTED, NOT STORED. A chat's first version id is `deriveRootId(set, chat, this device, nonce)` with a nonce that is a plain
// function of the chat id and a "generation" number. So a lost note cannot make a second, duplicate version: the same chat always maps to the
// same version id, and "which generation is current" is the highest one this device has already announced.
//
// WHEN A FILE STOPS BEING A PURE EXTENSION (shrunk, replaced by different bytes, edited in the middle) the old version stays exactly as it was
// everywhere and the file's new content starts a NEW version of the same chat from line zero (design 5.3, "rewritten"). A diagnostic is logged
// (never chat text). A file that merely disappeared (Claude Code deletes old chats) is NOT a rewrite: nothing is created, nothing is deleted.
// SEAM (not built here): the new version should name the old one as its parent; that link belongs to the control log's version rules.
import { helpersSitAmongChats } from '../../shared/mesh-chat-kind';
import { isAutomationSlug } from '../slug-encoding';
import { placedNonce } from './chat-fold';
import { splitChatId } from './transcript-place';
import { isHelperHeader } from './side-files/helper-header';
import * as fsp from 'node:fs/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { createHash } from 'node:crypto';
import { poll, initAdapterState, isRewritten, type AdapterState } from './store/adapter';
import { chainStep, defaultChainSeeds, hex, unhex, type RuntimeKind } from './store/chain';
import { deriveRootId } from './replicator/directory';
import { readFileIfExists, writeFileDurable } from './fs-durable';
import { realClock, type Clock } from './replicator/ctx';
import { reportFailure } from '../report-failure';

export interface ChatRoot { runtime: RuntimeKind; dir: string }
type FeedLog = (event: string, fields?: Record<string, string | number | boolean>) => void;

/** The parts of the replicator and the store the feed uses (narrow on purpose: a test can hand in the real ones). */
interface FeedReplicator {
  describe(wire: Buffer): unknown | null;
  createVersion(d: { version: Buffer; chatId: string; runtime: RuntimeKind; parent: null; forkLine: null; forkHash: null; token: null; nonce: Buffer }): Promise<void>;
  appendLocal(wire: Buffer, lines: Buffer[], expected: { lines: number; hash: string }): Promise<{ lines: number; hash: string; result: 'saved' | 'already-saved' | 'durable-not-recorded' }>;
  localId(wire: Buffer): Promise<Buffer>;
  /** Non-null: the person deleted this version; nothing is written into it again. */
  erased?(wire: Buffer): number | null;
}
interface FeedStore {
  head(v: Buffer): Promise<{ lines: number; hash: string }>;
  hashAt(v: Buffer, segment: number, n: number): Promise<string | null>;
}
export interface ChatFeedOptions {
  /** The chat this chat id is only a leftover placed copy of (this device placed the file), or null. */
  placedCopyOf?: (chatId: string) => string | null;
  /** `<mesh>/feed`: the progress notes. Created on first write. */
  dir: string;
  roots: ChatRoot[];
  setId: Buffer;
  self: Buffer;
  rep: FeedReplicator;
  store: FeedStore;
  clock?: Clock;
  log?: FeedLog;
  /** The slow full look at every chat folder, a safety net behind the folder watchers (default 30 s). */
  scanMs?: number;
  /** Turn the folder watchers off (a test that moves its own clock). */
  watch?: boolean;
  /** Called once per chat per run, after the chat's first lines are in the store on THIS device (the writing device): the service writes the chat's claim and summary here. A throw is reported and the call is made again at the next look. Never given chat lines. */
  onChatIngested?: (c: { chatId: string; runtime: RuntimeKind; path: string; head: { lines: number; hash: string } }) => Promise<void>;
  /** The chat's file can no longer be followed (rewritten more often than `maxGenerations`, or a line too long to read): the service says so to every device. */
  onStopped?: (chatId: string) => Promise<void>;
  /** A file left on disk that still holds deleted lines: not read while it is unchanged. */
  ignore?: (file: string, size: number, mtimeMs: number) => boolean;
  /** Test seam: the size and line count above which two files of one chat are not compared line by line (they are then both kept). Defaults: 256 MiB, 2,000,000 lines. */
  compareMaxBytes?: number; compareMaxLines?: number;
  /** Rewrites of one chat a device will follow with new versions before it stops and says so (default 16). */
  maxGenerations?: number;
  /** The version this device's file lines of the chat must go into when it is NOT the chat's first (root) version: the child a takeover made (become-host.ts). Null: the ordinary root version.
   *  WHY asked at attach time (not remembered): a restart must find the same answer, and the answer lives in the replicator's own list of versions. */
  hostedVersion?: (chatId: string, noted?: string) => Promise<Buffer | null>;
  /** Called after lines of a chat were saved into the store by this device (never given chat text): the service writes the host's `summary` here. A throw is reported and forgotten (the next batch calls again). */
  onAppended?: (chatId: string) => Promise<void>;
  /** A chat whose file on this device has a fresh session id because the taken-over transcript was placed BESIDE an older file (become-host.ts): `chatOf` names the chat a file belongs to (null: by its name, as always),
   *  `fileFor` the one file a chat is bound to (null: none). The older file of a bound chat is never read: it is left exactly as it was. */
  binding?: { chatOf(file: string): string | null; fileFor(chatId: string): string | null };
}

const DEBOUNCE_MS = 40;
const RETRY_MS = 1_000;
/** WHY these numbers (measured, tests/mesh/feed-main-thread.test.ts): at 8 MiB a batch held the one thread for about 95 ms (600 MB, 40 chats); work grows with the batch, so about 512 KiB keeps one slice near 6 ms, under a frame. */
/** More lines than this in a pair of files that exist twice: not compared, reported as unknown. */
const UNIQUE_ROWS_MAX_LINES = 250_000;
/** A second file that changed is compared again no sooner than this (a live second file would otherwise be compared at every append). */
const TWIN_RECHECK_MS = 2_000;
const BATCH_BYTES = 512 * 1024;
/** After a batch of the history (not a live chat) the loop rests about as long as the batch took (at most this long), so the app keeps about half the thread while the history is copied. */
const BACKFILL_PAUSE_MAX_MS = 20;
/** The history copy needs this much free space per byte of history still to copy (the store keeps a second copy, plus its own bookkeeping). */
const FREE_SPACE_FACTOR = 1.5;
const SPACE_RECHECK_MS = 10 * 60_000;
/** A failing round (a full disk, an unreadable store) waits twice as long each time, up to this. */
const RETRY_MAX_MS = 5 * 60_000;
const NOTE_VERSION = 1;
const hash16 = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 40);

interface Chat {
  chatId: string; runtime: RuntimeKind; path: string;
  /** moves waiting for a restart from the file (see restartFromFile) and the file state the last restart was made at */
  restartWaiters?: Array<(ok: boolean) => void>; restartedSig?: string;
  gen: number; version: Buffer | null; state: AdapterState; attached: boolean;
  /** size, mtime and inode seen BEFORE the last read: a file that still looks the same needs no read at all. */
  seen: string | null;
  fault: string | null; missing: boolean;
  /** `onChatIngested` has been called for this chat in this run. */
  announced?: boolean;
  /** Size when last looked at (bytes still to copy for the free-space check). */
  size?: number;
  /** Lines were copied in an earlier slice of a long copy that gave way to live chats; the finished-reply summary is still owed. */
  owes?: boolean;
  /** The first file was chosen because the chat's progress note names it: it is not swapped for a newer one. */
  pinned?: boolean;
  /** Set on the SECOND file of a chat that exists as two files (same chat id in two folders): the key this file is kept under here, its own copy (version) in the store, its own progress note. The first file keeps the plain chat id. */
  lane?: string;
  /** The takeover child this chat was last attached with, and the rewrite number it had then (set by attach, kept in the note). */
  after?: string; base?: number;
}
/** The key a followed file is kept under: the chat id for the first file of a chat, the lane key for a second file. */
const keyOf = (c: Chat): string => c.lane ?? c.chatId;

export interface FeedStatus { chats: number; copied: number; faults: Array<{ chat: string; why: string }>; scans: number }

/** Two copies of one chat larger than this are not compared line by line (reported as unknown, never read whole on the main thread). */
const UNIQUE_ROWS_MAX_BYTES = 256 * 1024 * 1024;
/** The nonce of the copy that rewrite `gen` of a chat file is read into (0: the first). The number is its last byte, so a reader knows the order without guessing, and it travels with the copy's announcement. */
export function feedNonce(chatId: string, gen: number): Buffer {
  return Buffer.concat([createHash('sha256').update('youcoded-mesh/v1/feed-nonce\0').update(chatId).update(`\0${gen}`).digest().subarray(0, 15), Buffer.from([gen])]);
}
/** Which rewrite of a chat file a copy with this nonce is (1 and up), 0 for anything else. */
export function feedGeneration(chatId: string, nonce: Buffer | null | undefined): number {
  const gen = nonce?.[15] ?? 0;
  return gen > 0 && nonce!.equals(feedNonce(chatId, gen)) ? gen : 0;
}

export class ChatFeed {
  readonly #o: ChatFeedOptions;
  readonly #clock: Clock;
  readonly #chats = new Map<string, Chat>();           // by chat id
  /** Files found to be a helper's conversation (YouCoded's own chats): never followed. They travel with their chat (side-files/). */
  readonly #helpers = new Set<string>();
  readonly #byPath = new Map<string, string>();        // file path -> key of the file followed here (chat id, or lane key of a second file)
  /** Second files already compared with the chat's first file, by size and time at the time: not compared again until they change. */
  readonly #twinSig = new Map<string, string>();
  /** How many leading bytes of a second file are known to be the first part of the chat's first file (so a file that only grew is compared from there), and the first file they were compared with. */
  readonly #twinPrefix = new Map<string, { upTo: number; winner: string; inoSecond: number; inoWinner: number; mtimeSecond: number; sizeSecond: number; sizeWinner: number; mtimeWinner: number }>();
  /** One comparison per second file at a time, and when each last ran (clock ms). */
  readonly #twinLock = new Map<string, Promise<void>>();
  readonly #twinAt = new Map<string, number>();
  readonly #twinTimer = new Set<string>();
  /** Bytes of the last second-file comparison that were read (for the log and the tests). */
  #compared = 0;
  readonly #watchers = new Map<string, fs.FSWatcher>();
  readonly #dirty = new Set<string>();                 // chat ids a watcher or a poke named
  readonly #backlog: string[] = [];                    // chat ids found by a scan, not yet read
  #timer: { cancel(): void } | null = null;
  #scanTimer: { cancel(): void } | null = null;
  #running: Promise<void> = Promise.resolve();
  #active = false;
  #stopped = false;
  #scans = 0;
  #retrying = false;
  #errStreak = 0;
  /** When the free-space check last said no (the history copy waits SPACE_RECHECK_MS before asking again). */
  #noSpaceAt = -Infinity;
  #noSpaceReported = false;

  constructor(o: ChatFeedOptions) {
    this.#o = o;
    this.#clock = o.clock ?? realClock;
  }

  // ---------------------------------------------------------------- lifecycle
  async start(): Promise<void> {
    this.#active = true;
    await this.scan();
    this.armScan();
    this.kick();
  }
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#timer?.cancel(); this.#scanTimer?.cancel();
    for (const w of this.#watchers.values()) w.close();
    this.#watchers.clear();
    await this.#running;
  }
  /** Wait for the work in hand (a test's "settled"). */
  async idle(): Promise<void> { await this.#running; }
  /** As if a watcher had fired for every chat folder: look at everything now and copy what grew. Resolves when done. (Tests drive this on a virtual clock; the real app is driven by watchers and the safety scan.) */
  async poke(): Promise<void> {
    await this.scan();
    await this.runNow();
  }
  status(): FeedStatus {
    const faults: FeedStatus['faults'] = [];
    let copied = 0;
    let chats = 0;
    for (const c of this.#chats.values()) { if (!c.lane) chats++; if (c.fault) faults.push({ chat: c.chatId, why: c.lane ? `second file: ${c.fault}` : c.fault }); if (c.state.lines > 0 && !c.lane) copied++; }
    return { chats, copied, faults, scans: this.#scans };
  }
  /** Look the chat's version up again at the next copy (a takeover just made a child version for it) and copy now. Resolves when done. */
  async rebind(chatId: string): Promise<void> {
    if (!this.#active) return;   // (not started yet: the first look uses the binding as it already is)
    const c = this.#chats.get(chatId);
    // a chat now bound to a different file is forgotten and found again at that file (its progress note names the version, so nothing is skipped or repeated)
    const bound = this.#o.binding?.fileFor(chatId) ?? null;
    // WHY (run 12): the file the chat is now bound to may already be followed as a chat of its own (Claude Code's fork of the resumed file, noticed before the app said so). It is folded into this chat: the stray entry is
    // forgotten here, and what it already copied stays in the store untouched (nothing is deleted); the file is then read once, as this chat's.
    if (bound !== null) for (const [f, id] of [...this.#byPath]) if (f === bound && id !== chatId) { this.#chats.delete(id); this.#byPath.delete(f); this.dropLanes(id); }
    if (c && bound !== null && c.path !== bound) { this.#chats.delete(chatId); for (const [f, id] of [...this.#byPath]) if (id === chatId) this.#byPath.delete(f); this.dropLanes(chatId); await this.scan(); }
    else if (c) { c.attached = false; c.seen = null; c.announced = false; this.#dirty.add(chatId); }
    else await this.scan();
    await this.runNow();
  }
  /**
   * Last resort for a move that finds the store behind the chat's own file even after a rebind: start the chat's next generation from line zero of its
   * file, so the store holds EVERY line the file holds. WHY (review of run 14): a refusal that nothing could ever clear (a wedged feed, a failed note save,
   * a wrong re-point) left the chat unmovable for good. The older copies stay in the store untouched; nothing is deleted. Resolves true when a new copy was started.
   */
  async restartFromFile(chatId: string): Promise<boolean> {
    const c = this.#chats.get(chatId); if (!c || c.lane) return false;
    // WHY once per file state (review): every restart spends one of the chat's few generations (16, then it is no longer followed). A retry on a file that has not changed since the last restart cannot give a different
    // answer, so it is refused here and spends nothing; a file that changed (a live writer, a new turn) is a new state and may be restarted once.
    let sig: string; try { const st = await fsp.lstat(c.path); sig = `${st.size}:${st.mtimeMs}:${st.ino}`; } catch { return false; /* benign: no file to restart from */ }
    if (c.restartedSig === sig) return false;
    // WHY through the work queue (review): the restart is done by the copy loop itself (ingest, below), never beside it, so a timer-driven round cannot be half way through reading this chat while its version is replaced
    return new Promise<boolean>((resolve) => {
      let done = false; const settle = (ok: boolean): void => { if (!done) { done = true; resolve(ok); } };
      (c.restartWaiters ??= []).push(settle); this.#dirty.add(chatId);
      void this.runNow().then(() => { if (c.restartWaiters?.includes(settle)) { c.restartWaiters = c.restartWaiters.filter((w) => w !== settle); settle(false); } }, () => settle(false));
    });
  }
  /** The chat's file on this device (where the feed reads it), or null. */
  /** A version was deleted: look up again which copy each file of the chat is written into. */
  refollow(chatId: string): void {
    for (const c of this.#chats.values()) if (c.chatId === chatId) { c.attached = false; c.version = null; c.seen = null; c.fault = null; }
  }
  pathOf(chatId: string): string | null { return this.#chats.get(chatId)?.path ?? null; }
  /** The feed has seen a file for this chat and it is still there (memory only). */
  hasFile(chatId: string): boolean { const c = this.#chats.get(chatId); return !!c && !c.missing; }
  /** The version a chat is currently written into on this device (hex), or null. */
  /** Name a chat that has no file yet (one just started here): the same version its file will be copied into, so another device can watch it before the first message. */
  async adopt(chatId: string, runtime: RuntimeKind): Promise<string> {
    const known = this.versionOf(chatId); if (known) return known;
    const version = this.versionFor(chatId, 0, chatId);
    if (!this.#o.rep.describe(version)) await this.#o.rep.createVersion({ version, chatId, runtime, parent: null, forkLine: null, forkHash: null, token: null, nonce: this.nonceFor(chatId, 0) });
    return version.toString('hex');
  }
  versionOf(chatId: string): string | null { return this.#chats.get(chatId)?.version?.toString('hex') ?? null; }

  // ---------------------------------------------------------------- finding chat files
  private armScan(): void {
    if (this.#stopped) return;
    this.#scanTimer = this.#clock.setTimeout(() => {
      void this.scan().then(() => { this.kick(); this.armScan(); }).catch((cause) => { reportFailure({ what: 'look through the chat folders for new or grown chats (tried again shortly)', cause, where: 'mesh.chat-feed' }); this.armScan(); });
    }, this.#o.scanMs ?? 30_000);
  }

  /** Look at every chat folder: remember new files, queue the ones that changed, make sure each folder is watched. */
  /** Has the first full look at the chat folders finished? Until then "no file seen" says nothing. */
  settled(): boolean { return this.#scansDone > 0; }
  #scansDone = 0;
  async scan(): Promise<void> { try { await this.scanNow(); } finally { this.#scansDone++; } }
  private async scanNow(): Promise<void> {
    this.#scans++;
    for (const root of this.#o.roots) {
      const dirs = await this.listDir(root.dir, true);
      if (dirs === null) continue;                       // the folder does not exist (yet): nothing to read
      this.watch(root.dir, root, true);
      for (const d of dirs) {
        // an automation run's saved session is never a chat; a folder left out here is never watched either
        if (!d.isDirectory() || isAutomationSlug(d.name)) continue;
        const dir = path.join(root.dir, d.name);
        this.watch(dir, root, false);
        const files = await this.listDir(dir, true);
        if (files === null) continue;
        for (const f of files) if (f.isFile() && f.name.endsWith('.jsonl') && !f.name.startsWith('.')) await this.note(root, path.join(dir, f.name), false);
      }
    }
  }
  private async listDir(dir: string, withTypes: true): Promise<fs.Dirent[] | null> {
    try { return await fsp.readdir(dir, { withFileTypes: withTypes }); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') return null; // a folder that is not there is normal (no chats yet, or just removed)
      reportFailure({ what: 'list a chat folder (its chats are not copied until it can be read)', cause: e, where: 'mesh.chat-feed' });
      return null;
    }
  }
  private watch(dir: string, root: ChatRoot, isRoot: boolean): void {
    if (this.#o.watch === false || this.#stopped || this.#watchers.has(dir)) return;
    try {
      // WHY a watcher AND a scan: a watcher makes "a chat grew" reach the store within a fraction of a second without polling every file;
      // the scan is the net under it (a watcher can miss events, or fail on a network drive).
      const w = fs.watch(dir, { persistent: false }, (_ev, name) => {
        const file = typeof name === 'string' ? name : null;
        if (file && file.endsWith('.jsonl')) void this.note(root, path.join(dir, file), true).then(() => this.kick());
        // WHY only the top folder rescans: a new project folder appears there; inside a project folder only `.jsonl` files are chats (a subfolder or a note file named there is not)
        else if (isRoot) { void this.scan().then(() => this.kick()).catch((cause) => reportFailure({ what: 'look through the chat folders after a change (tried again by the next scan)', cause, where: 'mesh.chat-feed' })); }
      });
      w.on('error', (cause) => { w.close(); this.#watchers.delete(dir); reportFailure({ what: 'keep watching a chat folder (the periodic scan still finds its changes)', cause, where: 'mesh.chat-feed' }); });
      this.#watchers.set(dir, w);
    } catch (cause) {
      reportFailure({ what: 'watch a chat folder (the periodic scan still finds its changes)', cause, where: 'mesh.chat-feed' });
    }
  }

  /** A file was seen (new, or named by a watcher): register it, and queue it when it looks different from the last read. */
  private async note(root: ChatRoot, file: string, hot: boolean): Promise<void> {
    let st: fs.Stats;
    try { st = await fsp.lstat(file); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') { const id = this.#byPath.get(file); if (id) { const c = this.#chats.get(id); if (c) c.missing = true; } return; } // deleted: no new version, nothing removed (see the header)
      reportFailure({ what: 'look at a chat file', cause: e, where: 'mesh.chat-feed' }); return;
    }
    if (!st.isFile()) return;                            // a link or anything else is never followed
    if (this.#o.ignore?.(file, st.size, st.mtimeMs)) return;
    const chatId = this.#o.binding?.chatOf(file) ?? `${root.runtime}:${path.basename(file, '.jsonl')}`;
    if (!splitChatId(chatId)) return;                    // a hand-copied "<id> (1).jsonl" is not a chat: it is never announced
    // WHY the older file of a bound chat is skipped: this device resumes the chat from the file it was bound to; the older one differs from the chat and must stay untouched and unread
    const boundTo = this.#o.binding?.fileFor(chatId) ?? null;
    if (boundTo !== null && boundTo !== file) return;
    // WHY the key comes from the path first: a file already followed as a chat's SECOND file is found under its lane key, so it is read like any other chat file
    let key = this.#byPath.get(file) ?? chatId;
    let c = this.#chats.get(key);
    // WHY (run 13, interim): a file the chat is BOUND to (placed for a move, or adopted) is the chat's own file, never a second copy. Found while the chat is still followed at an older file, it takes that file's place
    // here and now: the old entry and any second-file copies of the chat are forgotten (what they copied stays in the store, nothing is deleted) and the file is read once, as the chat's. Without this the look at the
    // placed file raced the re-pointing, became a second copy in its own root version, and the chat's own copy stopped growing.
    if (c && boundTo === file && c.path !== file) {
      for (const [f, id] of [...this.#byPath]) if (id === chatId || id === key) this.#byPath.delete(f);
      this.#chats.delete(chatId); this.#chats.delete(key); this.dropLanes(chatId);
      key = chatId; c = undefined;
    }
    if (c) c.size = st.size;
    // WHY asked only for a file not followed yet, and remembered: the scan looks at every file every 30 s. A first line still being written says nothing yet, so the file waits for the next look.
    if (!c && helpersSitAmongChats(root.runtime)) {
      if (this.#helpers.has(file)) return;
      const kind = await this.nativeKind(file);
      if (kind === 'helper') this.#helpers.add(file);
      if (kind !== 'chat') return;
    }
    if (!c) {
      // WHY the chat's first copy is the file its progress note names, when that file is still there (not whichever file is found first or is newest today): after a restart both files are new to the feed, and
      // choosing again by age could hand the first copy's version a different file's lines (a rewrite) and copy both files twice.
      const kept = await this.keptFile(chatId, file);
      c = { size: st.size,  chatId, runtime: root.runtime, path: kept ?? file, gen: 0, version: null, state: initAdapterState(this.seedsFor(chatId)), attached: false, seen: null, fault: null, missing: false, pinned: kept !== null };
      this.#chats.set(chatId, c); this.#byPath.set(kept ?? file, chatId);
    }
    if (c.path !== file) {
      // WHY (live run 10 follow-up, owner's bar "no quiet wrong answers"): one chat id found in two folders. It happens in real use: a project copied to this device is placed under another device's folder name while the chat
      // was also placed in the "talk only" folder (11 of 54 chats on a test copy). The second file is no longer left behind with a log line: unless it adds nothing (identical, or all of its rows are in the first file),
      // it is followed as its own copy (a second version of the SAME chat, the way a rewritten or diverged file is), so every row reaches the other devices and nothing is merged or reordered.
      const sig = `${st.size}:${st.mtimeMs}`;
      if (this.#twinSig.get(file) === sig) return;       // judged at this size and time already
      // WHY waited and one at a time (review S3): a second file that is still being written changes at every append; comparing it at every change read up to 256 MiB each time, overlapping. A change is compared at most once per TWIN_RECHECK_MS (the scan or this timer comes back), and never two at once for one file.
      const last = this.#twinAt.get(file);
      if (last !== undefined && this.#clock.now() - last < TWIN_RECHECK_MS) {
        if (!this.#twinTimer.has(file) && !this.#stopped) { this.#twinTimer.add(file); this.#clock.setTimeout(() => { this.#twinTimer.delete(file); if (!this.#stopped) void this.note(root, file, false).then(() => this.kick()).catch((cause) => reportFailure({ what: 'look at a second copy of a chat again (the next scan does too)', cause, where: 'mesh.chat-feed' })); }, TWIN_RECHECK_MS); }
        return;
      }
      const running = this.#twinLock.get(file); if (running) { await running; if (this.#twinSig.get(file) === sig) return; }
      let release: () => void = () => undefined; this.#twinLock.set(file, new Promise<void>((r) => { release = r; }));
      let unique = 0; let swapped = false; let loser = file;
      try {
      this.#twinAt.set(file, this.#clock.now());
      this.#twinSig.set(file, sig);
      // WHY the NEWEST file is the first copy, never the biggest (reviewer round 5: size is not a safe proxy; an old file can be bigger): a file this device's session is bound to always wins (the early return above for a bound chat);
      // otherwise the file written most recently. Once copying began the chat stays on its file. The listing order alone used to decide, which is arbitrary.
      const mine = await fsp.stat(c.path).then((x) => x.mtimeMs, () => -1 /* benign: file gone = the new one is newer */);
      swapped = !c.pinned && st.mtimeMs > mine && c.state.lines === 0 && c.version === null;
      loser = swapped ? c.path : file;
      if (swapped) { this.#byPath.delete(c.path); c.path = file; c.seen = null; this.#byPath.set(file, chatId); this.#twinPrefix.delete(loser); }
      unique = await this.uniqueRows(loser, c.path);
      } finally { release(); this.#twinLock.delete(file); }
      this.#o.log?.('chat-in-two-places', { runtime: root.runtime, unique, kept: unique !== 0, compared: this.#compared });
      // WHY unknown (-1: too big to compare, or unreadable) also keeps the file: a copy that cannot be proven to add nothing is never dropped
      if (unique !== 0) await this.followSecond(root, chatId, loser);
      if (!swapped) return;
    }
    c.missing = false;
    const sig = `${st.size}:${st.mtimeMs}:${st.ino}`;
    if (sig === c.seen) return;
    const k = keyOf(c);
    if (hot) this.#dirty.add(k);
    else if (!this.#dirty.has(k) && !this.#backlog.includes(k)) this.#backlog.push(k);
  }
  /** The file the chat's progress note says was copied (it may be `file` itself), when it still exists as a chat file, and the note is whole; otherwise null. */
  private async keptFile(chatId: string, file: string): Promise<string | null> {
    try {
      const raw = await readFileIfExists(this.notePath(chatId)); if (!raw) return null;
      const n = JSON.parse(raw.toString('utf8')) as { chatId?: string; file?: unknown };
      if (n.chatId !== chatId || typeof n.file !== 'string' || path.basename(n.file, '.jsonl') !== path.basename(file, '.jsonl')) return null;
      return (await fsp.lstat(n.file)).isFile() ? n.file : null;
    } catch { return null; /* benign: no note, a damaged note or a file that is gone: the first file found is the chat's first copy, as for a new chat */ }
  }
  /** Follow `file`, the second file of a chat, as its own copy of the chat. Safe to call again (the lane is made once). */
  private async followSecond(root: ChatRoot, chatId: string, file: string): Promise<void> {
    if (this.#byPath.get(file) !== undefined && this.#byPath.get(file) !== chatId) return;
    const lane = `${chatId}\u0000${hash16(file)}`;
    let size = 0; try { size = (await fsp.stat(file)).size; } catch { /* benign: the file is gone; it is looked at again when it comes back */ return; }
    // announced: the chat's claim and summary belong to the first file (a claim for this copy would name the wrong lines as the chat)
    const c: Chat = { size, chatId, runtime: root.runtime, path: file, lane, gen: 0, version: null, state: initAdapterState(this.seedsFor(chatId)), attached: false, seen: null, fault: null, missing: false, announced: true };
    this.#chats.set(lane, c); this.#byPath.set(file, lane);
    if (!this.#backlog.includes(lane)) this.#backlog.push(lane);
  }
  /** Forget every second file of one chat (the chat is being found again from scratch). */
  private dropLanes(chatId: string): void {
    for (const [k, c] of [...this.#chats]) if (c.lane && c.chatId === chatId) { this.#chats.delete(k); this.#byPath.delete(c.path); this.#twinSig.delete(c.path); }
  }
  /** How many lines of `from` are not in `inFile` (read once per pair, when two files for one chat are first noticed). -1 when that cannot be told (too big to compare, or a file cannot be read): the file is then kept as its own copy. */
  private async uniqueRows(from: string, inFile: string): Promise<number> {
    try {
      const [sa, sb] = await Promise.all([fsp.stat(from), fsp.stat(inFile)]);
      // WHY compared byte by byte first, in pieces (any size, a few MB of memory): two files of one size with the same first and last 64 KiB used to be called the same copy, and a middle line that differs was lost. Identical bytes,
      // or `from` being the first part of `inFile`, mean no row is lost by not copying `from`; this is the cheap and exact answer for the common pairs, including the very big ones.
      // WHY only the new tail when the file only grew (review S3): the part already known to be the first part of the other file is not read again
      this.#compared = 0;
      // WHY the memory is trusted only while both files are plainly the same files, grown (review T6): the same file identity (a rewrite by rename gets a new one), neither shrunk below the compared part, and the first and last 64 KiB of that part
      // still equal in both. Any doubt starts again from the beginning: an earlier answer "adds nothing" must never outlive a rewrite of either file, or the second file's rows would never be followed.
      const known = this.#twinPrefix.get(from); let start = 0;
      if (known && known.winner === inFile && known.upTo <= sa.size && known.upTo <= sb.size && known.inoSecond === sa.ino && known.inoWinner === sb.ino
        // WHY the modified times too (review): a rewrite in place keeps the file identity and, if it keeps the size, the edges; the second file must be untouched, and the winner may only have changed by growing
        && (sa.size !== known.sizeSecond || known.mtimeSecond === sa.mtimeMs) && (sb.size !== known.sizeWinner || sb.mtimeMs === known.mtimeWinner)) {
        const edge = 64 * 1024;
        // WHY a few small samples across the whole compared part too (review): the two ends alone miss a change in the middle that keeps the size and, if someone restored it, the modified time
        let same = await this.startsWith(inFile, from, Math.min(known.upTo, edge), 0) && await this.startsWith(inFile, from, known.upTo, Math.max(0, known.upTo - edge));
        for (let k = 1; same && k < 8; k++) { const off = Math.floor(known.upTo * k / 8); same = await this.startsWith(inFile, from, Math.min(known.upTo, off + 4096), off); }
        if (same) start = known.upTo;
      }
      this.#compared = 0;   // (the bytes read by the checks above are not counted: the figure says how much NEW tail was read)
      if (sa.size <= sb.size && await this.startsWith(inFile, from, sa.size, start)) { this.#twinPrefix.set(from, { upTo: sa.size, winner: inFile, inoSecond: sa.ino, inoWinner: sb.ino, mtimeSecond: sa.mtimeMs, sizeSecond: sa.size, sizeWinner: sb.size, mtimeWinner: sb.mtimeMs }); return 0; }
      this.#twinPrefix.delete(from);
      // WHY these limits stay (review): the line-by-line comparison runs on the main thread. An enormous pair, or one with more lines than UNIQUE_ROWS_MAX_LINES, is not compared (-1: the file is kept as its own copy instead);
      // anything else is read in streamed pieces and compared by an 8-byte digest of each line, kept in a Set of bigints (about 60 bytes a line in memory: the 250,000 line limit is about 15 MB).
      const maxBytes = this.#o.compareMaxBytes ?? UNIQUE_ROWS_MAX_BYTES; const maxLines = this.#o.compareMaxLines ?? UNIQUE_ROWS_MAX_LINES;
      if (sa.size > maxBytes || sb.size > maxBytes) return -1;
      let lines = 0;
      const hashes = async (file: string, each: (h: bigint) => void): Promise<boolean> => {
        const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
        for await (const l of rl) { if (!l) continue; if (++lines > maxLines) { rl.close(); return false; } each(createHash('sha1').update(l).digest().readBigUInt64LE(0)); }
        return true;
      };
      const have = new Set<bigint>(); if (!await hashes(inFile, (h) => have.add(h))) return -1;
      lines = 0; let n = 0; if (!await hashes(from, (h) => { if (!have.has(h)) n++; })) return -1;
      return n;
    } catch (cause) { this.#o.log?.('chat-in-two-places-unreadable', { cause: String(cause).slice(0, 80) }); return -1; }
  }
  /** The bytes from `from` up to `n` of `big` and `small` are equal, `small` being the first part of `big` when `from` is where an earlier check ended (read in 1 MiB pieces, one after the other). */
  private async startsWith(big: string, small: string, n: number, from = 0): Promise<boolean> {
    const [fa, fb] = [await fsp.open(big, 'r'), await fsp.open(small, 'r')];
    try {
      const PIECE = 1024 * 1024; const a = Buffer.allocUnsafe(Math.min(PIECE, Math.max(n, 1))); const b = Buffer.allocUnsafe(a.length);
      for (let at = from; at < n; at += PIECE) {
        const len = Math.min(PIECE, n - at);
        const [ra, rb] = await Promise.all([fa.read(a, 0, len, at), fb.read(b, 0, len, at)]);
        this.#compared += len;
        if (ra.bytesRead !== len || rb.bytesRead !== len || !a.subarray(0, len).equals(b.subarray(0, len))) return false;
        await new Promise<void>((r) => setImmediate(r));   // the main process has one thread: give it back between pieces
      }
      return true;
    } finally { await fa.close(); await fb.close(); }
  }
  private seedsFor(chatId: string): ReturnType<typeof defaultChainSeeds> { return defaultChainSeeds({ chatId, version: Buffer.alloc(0), segment: 0 }); }

  /** What a YouCoded chat file is, by its first line: `not-yet` while that line has no newline (a header is short; a line longer than 64 KB is not a header). */
  private async nativeKind(file: string): Promise<'chat' | 'helper' | 'not-yet'> {
    let fh: fsp.FileHandle | null = null;
    try {
      fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const buf = Buffer.alloc(64 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
      if (nl < 0) return bytesRead === buf.length ? 'chat' : 'not-yet';
      return isHelperHeader(buf.subarray(0, nl)) ? 'helper' : 'chat';
    } catch (cause) { this.#o.log?.('chat-head-unreadable', { cause: String(cause).slice(0, 80) }); return 'not-yet'; }
    finally { await fh?.close(); }
  }

  // ---------------------------------------------------------------- the work loop
  private kick(): void {
    if (this.#stopped || !this.#active || this.#timer) return;
    this.#timer = this.#clock.setTimeout(() => { this.#timer = null; void this.runNow(); }, DEBOUNCE_MS);
  }
  /** Copy what is queued, one chat at a time (the main process has one thread; a chat's batches are streamed, not read whole). */
  runNow(): Promise<void> {
    const p = this.#running.then(() => this.drain(), () => this.drain());
    this.#running = p.catch(() => undefined); /* benign: the caller of runNow gets the failure; this copy only keeps one failed round from blocking the next */
    return p;
  }
  private async drain(): Promise<void> {
    const deferred: string[] = [];
    for (;;) {
      if (this.#stopped) return;
      // chats a watcher named come first; the backlog of chats found by a scan (the whole history on first start) goes one at a time behind them
      const live = this.#dirty.values().next().value;
      // WHY (review): the history is copied only when there is room for a second copy of what is left to copy; otherwise it is not started at all (named once), and asked again later
      if (live === undefined && this.#backlog.length > 0 && !(await this.roomForHistory())) break;
      const id = live ?? this.#backlog.shift();
      if (id === undefined) break;
      this.#dirty.delete(id);
      const c = this.#chats.get(id);
      if (!c) continue;
      try { await this.ingest(c, live === undefined); }
      catch (cause) { c.fault = `error: ${cause instanceof Error ? cause.message : 'unknown'}`; reportFailure({ what: 'copy a chat into the mesh store (tried again shortly)', cause, where: 'mesh.chat-feed' }); }
      // WHY deferred and not looped on: a chat the replicator cannot take yet (waiting for the other devices' heads) must not hold up the others, nor be spun on
      if (c.fault && (c.fault.startsWith('waiting:') || c.fault.startsWith('error:'))) deferred.push(id);
      await new Promise<void>((r) => setImmediate(r));   // yield to the rest of the app between chats
    }
    for (const id of deferred) this.#dirty.add(id);
    // WHY the wait doubles while rounds keep failing (review): a full disk or an unwritable store used to be tried again every second for ever; now 1 s, 2 s, 4 s ... up to five minutes, and one good round starts over
    const failing = deferred.some((id) => this.#chats.get(id)?.fault?.startsWith('error:'));
    this.#errStreak = failing ? Math.min(this.#errStreak + 1, 20) : 0;
    if (deferred.length > 0 && !this.#retrying && !this.#stopped) {
      this.#retrying = true;
      this.#clock.setTimeout(() => { this.#retrying = false; void this.runNow(); }, Math.min(RETRY_MS * 2 ** this.#errStreak, RETRY_MAX_MS));
    }
  }

  /** True when the history still waiting can be copied: free space of at least FREE_SPACE_FACTOR times what is left to copy. When not, says so once by name and asks again after SPACE_RECHECK_MS. */
  private async roomForHistory(): Promise<boolean> {
    const t = this.#clock.now();
    if (t - this.#noSpaceAt < SPACE_RECHECK_MS) return false;
    let need = 0; for (const id of this.#backlog) { const c = this.#chats.get(id); if (c) need += Math.max(0, (c.size ?? 0) - c.state.offset); }
    let free: number;
    try { const st = await fsp.statfs(this.#o.dir).catch(() => fsp.statfs(path.dirname(this.#o.dir))); free = st.bavail * st.bsize; }
    catch { return true; /* benign: the free space cannot be read (no such call on this system); the copy goes on and a full disk still shows as a write error, which backs off */ }
    if (free >= need * FREE_SPACE_FACTOR) { this.#noSpaceAt = -Infinity; this.#noSpaceReported = false; return true; }
    this.#noSpaceAt = t;
    if (!this.#noSpaceReported) { this.#noSpaceReported = true; reportFailure({ what: 'copy the chat history into the mesh store (there is not enough free disk space for a second copy; it was not started and is checked again later)', where: 'mesh.chat-feed' }); }
    this.#clock.setTimeout(() => { if (!this.#stopped) void this.runNow(); }, SPACE_RECHECK_MS);
    return false;
  }

  // ---------------------------------------------------------------- one chat
  // WHY the version id and the progress note are made from the KEY (the chat id for a first file, the lane key for a second one): a second file is its own copy, found again at every start by the same derived id, never mixed with the first file's lines
  private versionFor(key: string, gen: number, chatId = key.split('\u0000')[0]): Buffer { return deriveRootId(this.#o.setId, chatId, this.#o.self, this.nonceFor(key, gen)); }
  // WHY a leftover file the app itself placed gets a stamped nonce (chat-fold.ts): the stamp replicates with the version, so every device can tell exactly which chats are only leftover copies of another chat
  private nonceFor(chatId: string, gen: number): Buffer { const of = this.#o.placedCopyOf?.(chatId); if (of && !chatId.includes('\u0000')) return placedNonce(of, chatId, gen); return feedNonce(chatId, gen); }
  private notePath(key: string): string { return path.join(this.#o.dir, `${hash16(key)}.json`); }

  /** Find this chat's current generation (the highest version this device has announced), create the first one if none exists, load the progress note. */
  private async attach(c: Chat): Promise<void> {
    const key = keyOf(c);
    const deleted = (v: Buffer): boolean => this.#o.rep.erased?.(v) != null;
    // WHY the numbers rise over the chat's whole life: a move picks the highest rewrite as the newest (entry-copy.ts copyFor)
    let gen = 0;
    while (gen < 255 && (this.#o.rep.describe(this.versionFor(key, gen + 1)) || deleted(this.versionFor(key, gen)))) gen++;
    let state = initAdapterState(this.seedsFor(c.chatId));
    type Note = { v?: number; chatId?: string; gen?: number; ver?: string; after?: string; base?: number; state?: AdapterState };
    const raw = await readFileIfExists(this.notePath(key));
    let n: Note | null = null;
    if (raw) {
      try { n = JSON.parse(raw.toString('utf8')) as Note; }
      catch (cause) { reportFailure({ what: 'read a chat progress note (the chat is read again from the start; nothing is lost)', cause, where: 'mesh.chat-feed' }); }
    }
    // WHY `base`: the limit counts rewrites since the chat was last taken over here, not over its life. The takeover child is written into until the file is rewritten again
    const hosted = !c.lane ? (await this.#o.hostedVersion?.(c.chatId, n?.after ?? n?.ver)) ?? null : null;
    const after = hosted?.toString('hex');
    const base = !after ? 0 : n?.after === after && Number.isSafeInteger(n.base) && (n.base as number) >= 0 && (n.base as number) <= gen ? n.base as number : gen;
    const version = hosted && base === gen && !deleted(hosted) ? hosted : this.versionFor(key, gen);
    if (n) {
      const s = n.state;
      // WHY the version is checked when the note names one: a note written for the root version says nothing about the takeover child (and the other way round); it would make the feed skip or repeat lines
      const sameVersion = n.ver === undefined ? hosted === null : n.ver === version.toString('hex');
      // WHY every field is checked: a note that is damaged or from another time is ignored (the file is read from line zero and the store reconciles), never trusted
      if (n.v === NOTE_VERSION && n.chatId === key && n.gen === gen && sameVersion && s && Number.isSafeInteger(s.offset) && s.offset >= 0 && Number.isSafeInteger(s.lines) && s.lines >= 0 && typeof s.chain === 'string' && /^[0-9a-f]{64}$/.test(s.chain) && typeof s.conv === 'string') state = s;
    }
    c.after = after; c.base = base;
    if (!this.#o.rep.describe(version)) await this.create(c, gen, version);   // (a takeover child already exists: become-host.ts made it)
    c.gen = gen; c.version = version; c.state = state; c.attached = true;
  }
  private async create(c: Chat, gen: number, version: Buffer): Promise<void> {
    await this.#o.rep.createVersion({ version, chatId: c.chatId, runtime: c.runtime, parent: null, forkLine: null, forkHash: null, token: null, nonce: this.nonceFor(keyOf(c), gen) });
  }
  private async saveNote(c: Chat, state: AdapterState): Promise<void> {
    await writeFileDurable(this.notePath(keyOf(c)), Buffer.from(JSON.stringify({ v: NOTE_VERSION, chatId: keyOf(c), file: c.path, gen: c.gen, ver: (c.version as Buffer).toString('hex'), after: c.after, base: c.base, state })));
  }

  /** The file stopped being an extension of what was copied: start the next generation (a new version), from line zero. */
  private async nextGeneration(c: Chat, why: string): Promise<boolean> {
    const max = this.#o.maxGenerations ?? 16;
    if (c.gen + 1 - (c.base ?? 0) >= max || c.gen >= 255) {   // (the number is one byte of the nonce)
      c.fault = `stuck: this chat was rewritten ${max} times and is no longer followed`;
      if (!c.lane) this.#o.log?.('chat-no-longer-followed', { chat: c.chatId.slice(-8), rewrites: max });
      await this.sayStopped(c);
      return false;
    }
    this.#o.log?.('chat-rewritten', { reason: why, generation: c.gen + 1, runtime: c.runtime });
    const gen = c.gen + 1; const version = this.versionFor(keyOf(c), gen);
    await this.create(c, gen, version);
    c.gen = gen; c.version = version; c.state = initAdapterState(this.seedsFor(c.chatId));
    await this.saveNote(c, c.state);
    return true;
  }

  private async sayStopped(c: Chat): Promise<void> {
    if (!c.lane) await this.#o.onStopped?.(c.chatId).catch((cause) => reportFailure({ what: 'tell the other devices a chat is no longer followed (tried again at the next look)', cause, where: 'mesh.chat-feed' }));
  }

  private async ingest(c: Chat, backfill = false): Promise<void> {
    // a restart asked for by a move (restartFromFile) is carried out here, inside the queue, before anything is read; the move is answered once the file has been read into the new copy
    const waiters = c.restartWaiters?.length ? c.restartWaiters : null; if (waiters) c.restartWaiters = [];
    let restarted = false;
    if (waiters) {
      const st = await fsp.lstat(c.path).catch(() => null /* benign: the file is gone; nothing to restart from */);
      try { if (st && (await this.nextGeneration(c, 'catch-up'))) { c.attached = true; c.owes = false; c.seen = null; c.restartedSig = `${st.size}:${st.mtimeMs}:${st.ino}`; restarted = true; } }
      catch (e) { for (const w of waiters) w(false); throw e; }
    }
    try { await this.ingestOnce(c, backfill); } finally { if (waiters) for (const w of waiters) w(restarted); }
  }
  private async ingestOnce(c: Chat, backfill = false): Promise<void> {
    if (!c.attached) await this.attach(c);
    const opts = { runtime: c.runtime, seeds: this.seedsFor(c.chatId), maxBatchBytes: BATCH_BYTES };
    let sliceStart = performance.now();
    // the file's look BEFORE the read: if it grows during the read the next look differs and it is read again
    let sig: string | null = null;
    try { const st = await fsp.lstat(c.path); sig = `${st.size}:${st.mtimeMs}:${st.ino}`; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') { c.missing = true; return; } throw e; }
    c.fault = null;
    let appended = c.owes === true; c.owes = false;
    for (let guard = 0; guard < 100_000; guard++) {
      const wire = c.version as Buffer;
      let local: Buffer;
      try { local = await this.#o.rep.localId(wire); }
      catch (e) { c.fault = `waiting: the version is not ready (${e instanceof Error ? e.message : 'unknown'})`; return; }
      let head = await this.#o.store.head(local);
      // note AHEAD of the store (the store was restored, or a note outlived its data): read the file again from line zero
      if (head.lines < c.state.lines) { this.#o.log?.('chat-note-ahead-of-store', { runtime: c.runtime }); c.state = initAdapterState(this.seedsFor(c.chatId)); }
      const r = await poll(c.path, c.state, opts);
      if (isRewritten(r)) {
        if (r.rewritten === 'missing') { c.missing = true; return; }
        if (r.rewritten.startsWith('unreadable:')) {
          c.fault = `waiting: the file cannot be read now (${r.rewritten})`;
          if (r.rewritten === 'unreadable:line-too-long') await this.sayStopped(c);   // this one never clears by waiting
          return;
        }
        if (!(await this.nextGeneration(c, r.rewritten))) return;
        continue;
      }
      let lines = r.lines;
      // lines the store already holds (a crash between the store's save and our note, or a lost note): skip them, after checking they are the same bytes
      const ahead = Math.max(0, head.lines - c.state.lines);
      if (ahead > 0) {
        const have = await this.#o.store.hashAt(local, 0, c.state.lines);
        if (have !== c.state.chain) { if (!(await this.nextGeneration(c, 'store-differs'))) return; continue; }
        const skip = Math.min(ahead, lines.length);
        let h = unhex(c.state.chain);
        for (let i = 0; i < skip; i++) h = chainStep(h, lines[i]);
        const there = await this.#o.store.hashAt(local, 0, c.state.lines + skip);
        if (there !== hex(h)) { if (!(await this.nextGeneration(c, 'store-differs'))) return; continue; }
        lines = lines.slice(skip);
        head = { lines: c.state.lines + skip, hash: hex(h) };
      } else if (head.lines === c.state.lines && head.hash !== c.state.chain) {
        if (!(await this.nextGeneration(c, 'store-differs'))) return;
        continue;
      }
      if (lines.length > 0) {
        try {
          const res = await this.#o.rep.appendLocal(wire, lines, { lines: head.lines, hash: head.hash });
          appended = true;
          if (res.result === 'durable-not-recorded') c.fault = 'waiting: the lines are saved; the device\'s own record of them could not be written yet';
        } catch (e) {
          const m = e instanceof Error ? e.message : 'unknown';
          // writer-* refusals are the replicator waiting for peers' heads or repairing: not an error, retried shortly. Anything else is named.
          c.fault = m.startsWith('writer-') || m === 'refilling' || m === 'version-not-ready' ? `waiting: ${m}` : `error: ${m}`;
          return;
        }
      }
      // note saved only AFTER the store has the lines (a kill in between is the "note behind the store" case above)
      if (lines.length > 0 || r.state.offset !== c.state.offset) await this.saveNote(c, r.state);
      c.state = r.state;
      if (!r.more) break;
      // WHY one slice at a time (review; measured): the thread is given back after about SLICE_MS of work. A live chat only yields; the history also rests about as long as it worked, and gives way
      // entirely (coming back later) when a live chat needs copying, so a chat that is being written stays smooth while the old ones are copied in the background.
      if (backfill) {
        if (this.#dirty.size > 0 && !this.#stopped) { c.owes = appended; this.#backlog.unshift(keyOf(c)); return; }
        await new Promise<void>((r) => { const t = setTimeout(r, Math.min(BACKFILL_PAUSE_MAX_MS, Math.ceil(performance.now() - sliceStart))); t.unref?.(); });
      } else await new Promise<void>((r) => setImmediate(r));
      sliceStart = performance.now();
    }
    c.seen = sig;
    if (appended && !c.fault && !c.lane && this.#o.onAppended) await this.#o.onAppended(c.chatId).catch((cause) => reportFailure({ what: 'write the chat\'s summary after a finished reply (tried again after the next lines)', cause, where: 'mesh.chat-feed' }));
    // WHY here and once: the chat's first lines are now safely in the store; telling the control log is a separate durable step that must not block copying
    // (a failure is reported and retried at the next look, because `announced` stays false).
    if (!c.announced && c.state.lines > 0 && !c.fault && this.#o.onChatIngested) {
      try { await this.#o.onChatIngested({ chatId: c.chatId, runtime: c.runtime, path: c.path, head: { lines: c.state.lines, hash: c.state.chain } }); c.announced = true; }
      catch (cause) { reportFailure({ what: 'record a new chat in the mesh control log (tried again at the next look)', cause, where: 'mesh.chat-feed' }); c.seen = null; }
    }
  }

  // ---------------------------------------------------------------- the replicator's source of last resort
  /** The replicator asks for raw lines [from, to) of one of this device's own versions (its copy lost them and no peer has them): they come from the chat file itself. null when the file no longer has them. */
  async resupply(wire: Buffer, from: number, to: number): Promise<Buffer[] | null> {
    const key = wire.toString('hex');
    const c = [...this.#chats.values()].find((x) => x.version?.toString('hex') === key);
    if (!c || to < from) return null;
    let fh: fsp.FileHandle | null = null;
    try {
      fh = await fsp.open(c.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const out: Buffer[] = []; let n = 0; let pos = 0; let carry: Buffer[] = [];
      const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
        let start = 0; let nl: number;
        const chunk = buf.subarray(0, bytesRead);
        while ((nl = chunk.indexOf(0x0a, start)) !== -1) {
          const piece = chunk.subarray(start, nl + 1);
          if (n >= from && n < to) out.push(Buffer.concat([...carry, piece]));
          carry = []; n++; start = nl + 1;
          if (n >= to) return out.length === to - from ? out : null;
        }
        // a line spanning reads: kept only while it is part of the wanted range (so a huge unwanted line is not held)
        if (start < bytesRead && n >= from && n < to) carry.push(Buffer.from(chunk.subarray(start)));
        else carry = [];
      }
      return n >= to && out.length === to - from ? out : null;
    } catch (cause) {
      reportFailure({ what: 'read lines back from a chat file to repair the mesh copy', cause, where: 'mesh.chat-feed' });
      return null;
    } finally { await fh?.close(); }
  }
}
