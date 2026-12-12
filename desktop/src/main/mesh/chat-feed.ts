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
}
interface FeedStore {
  head(v: Buffer): Promise<{ lines: number; hash: string }>;
  hashAt(v: Buffer, segment: number, n: number): Promise<string | null>;
}
export interface ChatFeedOptions {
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
  /** Rewrites of one chat a device will follow with new versions before it stops and says so (default 16). */
  maxGenerations?: number;
  /** The version this device's file lines of the chat must go into when it is NOT the chat's first (root) version: the child a takeover made (become-host.ts). Null: the ordinary root version.
   *  WHY asked at attach time (not remembered): a restart must find the same answer, and the answer lives in the replicator's own list of versions. */
  hostedVersion?: (chatId: string) => Promise<Buffer | null>;
  /** Called after lines of a chat were saved into the store by this device (never given chat text): the service writes the host's `summary` here. A throw is reported and forgotten (the next batch calls again). */
  onAppended?: (chatId: string) => Promise<void>;
  /** A chat whose file on this device has a fresh session id because the taken-over transcript was placed BESIDE an older file (become-host.ts): `chatOf` names the chat a file belongs to (null: by its name, as always),
   *  `fileFor` the one file a chat is bound to (null: none). The older file of a bound chat is never read: it is left exactly as it was. */
  binding?: { chatOf(file: string): string | null; fileFor(chatId: string): string | null };
  /** A chat set aside by "Continue in a new chat" (new-chat.ts): never read again, so nothing more is copied into the frozen chat from its old file. */
  isFrozen?: (chatId: string) => boolean;
}

const DEBOUNCE_MS = 40;
const RETRY_MS = 1_000;
/** WHY these numbers (measured, tests/mesh/feed-main-thread.test.ts): at 8 MiB a batch held the one thread for about 95 ms (600 MB, 40 chats); work grows with the batch, so about 512 KiB keeps one slice near 6 ms, under a frame. */
/** More lines than this in a pair of files that exist twice: not compared, reported as unknown. */
const UNIQUE_ROWS_MAX_LINES = 2_000_000;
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
}

export interface FeedStatus { chats: number; copied: number; faults: Array<{ chat: string; why: string }>; scans: number }

/** Two copies of one chat larger than this are not compared line by line (reported as unknown, never read whole on the main thread). */
const UNIQUE_ROWS_MAX_BYTES = 256 * 1024 * 1024;
export class ChatFeed {
  readonly #o: ChatFeedOptions;
  readonly #clock: Clock;
  readonly #chats = new Map<string, Chat>();           // by chat id
  readonly #byPath = new Map<string, string>();        // file path -> chat id (first file seen for a chat wins)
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
    for (const c of this.#chats.values()) { if (c.fault) faults.push({ chat: c.chatId, why: c.fault }); if (c.state.lines > 0) copied++; }
    return { chats: this.#chats.size, copied, faults, scans: this.#scans };
  }
  /** Look the chat's version up again at the next copy (a takeover just made a child version for it) and copy now. Resolves when done. */
  async rebind(chatId: string): Promise<void> {
    if (!this.#active) return;   // (not started yet: the first look uses the binding as it already is)
    const c = this.#chats.get(chatId);
    // a chat now bound to a different file is forgotten and found again at that file (its progress note names the version, so nothing is skipped or repeated)
    const bound = this.#o.binding?.fileFor(chatId) ?? null;
    if (c && bound !== null && c.path !== bound) { this.#chats.delete(chatId); for (const [f, id] of [...this.#byPath]) if (id === chatId) this.#byPath.delete(f); await this.scan(); }
    else if (c) { c.attached = false; c.seen = null; c.announced = false; this.#dirty.add(chatId); }
    else await this.scan();
    await this.runNow();
  }
  /** The chat's file on this device (where the feed reads it), or null. */
  pathOf(chatId: string): string | null { return this.#chats.get(chatId)?.path ?? null; }
  /** The version a chat is currently written into on this device (hex), or null. */
  versionOf(chatId: string): string | null { return this.#chats.get(chatId)?.version?.toString('hex') ?? null; }

  // ---------------------------------------------------------------- finding chat files
  private armScan(): void {
    if (this.#stopped) return;
    this.#scanTimer = this.#clock.setTimeout(() => {
      void this.scan().then(() => { this.kick(); this.armScan(); }).catch((cause) => { reportFailure({ what: 'look through the chat folders for new or grown chats (tried again shortly)', cause, where: 'mesh.chat-feed' }); this.armScan(); });
    }, this.#o.scanMs ?? 30_000);
  }

  /** Look at every chat folder: remember new files, queue the ones that changed, make sure each folder is watched. */
  async scan(): Promise<void> {
    this.#scans++;
    for (const root of this.#o.roots) {
      const dirs = await this.listDir(root.dir, true);
      if (dirs === null) continue;                       // the folder does not exist (yet): nothing to read
      this.watch(root.dir, root, true);
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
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
    const chatId = this.#o.binding?.chatOf(file) ?? `${root.runtime}:${path.basename(file, '.jsonl')}`;
    // WHY the older file of a bound chat is skipped: this device resumes the chat from the file it was bound to; the older one differs from the chat and must stay untouched and unread
    const boundTo = this.#o.binding?.fileFor(chatId) ?? null;
    if (boundTo !== null && boundTo !== file) return;
    let c = this.#chats.get(chatId);
    if (c) c.size = st.size;
    if (!c) {
      c = { size: st.size,  chatId, runtime: root.runtime, path: file, gen: 0, version: null, state: initAdapterState(this.seedsFor(chatId)), attached: false, seen: null, fault: null, missing: false };
      this.#chats.set(chatId, c); this.#byPath.set(file, chatId);
    } else if (c.path !== file) {
      // WHY loud: one chat id found in two folders (it has happened). Only the first file is copied; the second is named, never merged.
      if (!this.#byPath.has(file)) {
        this.#byPath.set(file, chatId);
        // WHY the NEWEST file wins, never the biggest (reviewer round 5: size is not a safe proxy; an old file can be bigger): a file this device's session is bound to always wins (the early return above for a bound chat);
        // otherwise the file written most recently. Once copying began the chat stays on its file. The listing order alone used to decide, which is arbitrary.
        const mine = await fsp.stat(c.path).then((x) => x.mtimeMs, () => -1 /* benign: file gone = the new one is newer */);
        const swapped = st.mtimeMs > mine && c.state.lines === 0 && c.version === null;
        const loser = swapped ? c.path : file;
        if (swapped) { c.path = file; c.seen = null; }
        // WHY a failure is ALWAYS raised when the file not copied holds rows the copied one lacks: those rows never reach the other devices, and the person must be able to see that. Identical or fully-contained copies raise nothing.
        const unique = await this.uniqueRows(loser, c.path);
        this.#o.log?.('chat-in-two-places', { runtime: root.runtime, unique });
        if (unique !== 0) reportFailure({ what: 'copy a chat that exists as two files (only one file is copied; the other holds rows that are not)', where: 'mesh.chat-feed' });
        if (!swapped) return;
      } else return;
    }
    c.missing = false;
    const sig = `${st.size}:${st.mtimeMs}:${st.ino}`;
    if (sig === c.seen) return;
    if (hot) this.#dirty.add(chatId);
    else if (!this.#dirty.has(chatId) && !this.#backlog.includes(chatId)) this.#backlog.push(chatId);
  }
  /** How many lines of `from` are not in `inFile` (read once per pair, when two files for one chat are first noticed). -1 when a file cannot be read: counted as "unknown", which is reported. */
  private async uniqueRows(from: string, inFile: string): Promise<number> {
    try {
      // WHY (review): this runs on the main thread and the files can be hundreds of MB. An enormous pair, or one with more lines than UNIQUE_ROWS_MAX_LINES, is reported as "unknown" (-1)
      // instead of being read; anything else is read in streamed pieces and compared by an 8-byte digest of each line, so memory stays near 16 bytes a line. Two files of the same size are called
      // the same copy only when the first and last 64 KiB match too (same size and time alone proved nothing).
      const [sa, sb] = await Promise.all([fsp.stat(from), fsp.stat(inFile)]);
      if (sa.size > UNIQUE_ROWS_MAX_BYTES || sb.size > UNIQUE_ROWS_MAX_BYTES) return -1;
      if (sa.size === sb.size && await this.sameEnds(from, inFile, sa.size)) return 0;
      let lines = 0;
      const hashes = async (file: string, each: (h: bigint) => void): Promise<boolean> => {
        const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
        for await (const l of rl) { if (!l) continue; if (++lines > UNIQUE_ROWS_MAX_LINES) { rl.close(); return false; } each(createHash('sha1').update(l).digest().readBigUInt64LE(0)); }
        return true;
      };
      const have = new Set<bigint>(); if (!await hashes(inFile, (h) => have.add(h))) return -1;
      lines = 0; let n = 0; if (!await hashes(from, (h) => { if (!have.has(h)) n++; })) return -1;
      return n;
    } catch (cause) { this.#o.log?.('chat-in-two-places-unreadable', { cause: String(cause).slice(0, 80) }); return -1; }
  }
  /** The first and last 64 KiB of two files of one size are equal. */
  private async sameEnds(a: string, b: string, size: number): Promise<boolean> {
    const n = Math.min(size, 64 * 1024); if (n === 0) return true;
    const read = async (file: string, at: number): Promise<Buffer> => { const fh = await fsp.open(file, 'r'); try { const buf = Buffer.alloc(n); await fh.read(buf, 0, n, at); return buf; } finally { await fh.close(); } };
    return (await read(a, 0)).equals(await read(b, 0)) && (await read(a, size - n)).equals(await read(b, size - n));
  }
  private seedsFor(chatId: string): ReturnType<typeof defaultChainSeeds> { return defaultChainSeeds({ chatId, version: Buffer.alloc(0), segment: 0 }); }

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
  private versionFor(chatId: string, gen: number): Buffer { return deriveRootId(this.#o.setId, chatId, this.#o.self, this.nonceFor(chatId, gen)); }
  private nonceFor(chatId: string, gen: number): Buffer { return createHash('sha256').update('youcoded-mesh/v1/feed-nonce\0').update(chatId).update(`\0${gen}`).digest().subarray(0, 16); }
  private notePath(chatId: string): string { return path.join(this.#o.dir, `${hash16(chatId)}.json`); }

  /** Find this chat's current generation (the highest version this device has announced), create the first one if none exists, load the progress note. */
  private async attach(c: Chat): Promise<void> {
    const max = this.#o.maxGenerations ?? 16;
    let gen = 0;
    while (gen + 1 < max && this.#o.rep.describe(this.versionFor(c.chatId, gen + 1))) gen++;
    // WHY the takeover child replaces generation 0 only: a chat this device took over writes into the child of that takeover; a later rewrite of the file (generation 1 and up) is a new root version as ever
    const hosted = gen === 0 ? (await this.#o.hostedVersion?.(c.chatId)) ?? null : null;
    const version = hosted ?? this.versionFor(c.chatId, gen);
    let state = initAdapterState(this.seedsFor(c.chatId));
    const raw = await readFileIfExists(this.notePath(c.chatId));
    if (raw) {
      try {
        const n = JSON.parse(raw.toString('utf8')) as { v?: number; chatId?: string; gen?: number; ver?: string; state?: AdapterState };
        const s = n.state;
        // WHY the version is checked when the note names one: a note written for the root version says nothing about the takeover child (and the other way round); it would make the feed skip or repeat lines
        const sameVersion = n.ver === undefined ? hosted === null : n.ver === version.toString('hex');
        // WHY every field is checked: a note that is damaged or from another time is ignored (the file is read from line zero and the store reconciles), never trusted
        if (n.v === NOTE_VERSION && n.chatId === c.chatId && n.gen === gen && sameVersion && s && Number.isSafeInteger(s.offset) && s.offset >= 0 && Number.isSafeInteger(s.lines) && s.lines >= 0 && typeof s.chain === 'string' && /^[0-9a-f]{64}$/.test(s.chain) && typeof s.conv === 'string') state = s;
      } catch (cause) { reportFailure({ what: 'read a chat progress note (the chat is read again from the start; nothing is lost)', cause, where: 'mesh.chat-feed' }); }
    }
    if (!this.#o.rep.describe(version)) await this.create(c, gen, version);   // (a takeover child already exists: become-host.ts made it)
    c.gen = gen; c.version = version; c.state = state; c.attached = true;
  }
  private async create(c: Chat, gen: number, version: Buffer): Promise<void> {
    await this.#o.rep.createVersion({ version, chatId: c.chatId, runtime: c.runtime, parent: null, forkLine: null, forkHash: null, token: null, nonce: this.nonceFor(c.chatId, gen) });
  }
  private async saveNote(c: Chat, state: AdapterState): Promise<void> {
    await writeFileDurable(this.notePath(c.chatId), Buffer.from(JSON.stringify({ v: NOTE_VERSION, chatId: c.chatId, gen: c.gen, ver: (c.version as Buffer).toString('hex'), state })));
  }

  /** The file stopped being an extension of what was copied: start the next generation (a new version), from line zero. */
  private async nextGeneration(c: Chat, why: string): Promise<boolean> {
    const max = this.#o.maxGenerations ?? 16;
    if (c.gen + 1 >= max) { c.fault = `stuck: this chat was rewritten ${max} times and is no longer followed`; return false; }
    this.#o.log?.('chat-rewritten', { reason: why, generation: c.gen + 1, runtime: c.runtime });
    const gen = c.gen + 1; const version = this.versionFor(c.chatId, gen);
    await this.create(c, gen, version);
    c.gen = gen; c.version = version; c.state = initAdapterState(this.seedsFor(c.chatId));
    await this.saveNote(c, c.state);
    return true;
  }

  private async ingest(c: Chat, backfill = false): Promise<void> {
    // WHY nothing is read for a frozen chat: "Continue in a new chat" left it exactly as it was; its old file may still grow, and that growth belongs to the new chat
    if (this.#o.isFrozen?.(c.chatId)) { c.fault = 'frozen: this chat was continued in a new chat'; return; }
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
        if (r.rewritten.startsWith('unreadable:')) { c.fault = `waiting: the file cannot be read now (${r.rewritten})`; return; }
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
        if (this.#dirty.size > 0 && !this.#stopped) { c.owes = appended; this.#backlog.unshift(c.chatId); return; }
        await new Promise<void>((r) => { const t = setTimeout(r, Math.min(BACKFILL_PAUSE_MAX_MS, Math.ceil(performance.now() - sliceStart))); t.unref?.(); });
      } else await new Promise<void>((r) => setImmediate(r));
      sliceStart = performance.now();
    }
    c.seen = sig;
    if (appended && !c.fault && this.#o.onAppended) await this.#o.onAppended(c.chatId).catch((cause) => reportFailure({ what: 'write the chat\'s summary after a finished reply (tried again after the next lines)', cause, where: 'mesh.chat-feed' }));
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
