// WHEN this device asks for a chat's side files, and what it knows is still missing. (What they are: list.ts. The transfer: transfer.ts. Placing them safely: apply.ts. Where they are kept:
// mirror.ts.) Whatever arrives goes into the Mesh's own folder; it is copied into the runtime's folders when the chat is opened, moved or continued on this device.
//
//  * A computer takes the files of a chat used in the last 30 days after each reply. An older chat waits until it is opened or moved here.
//  * A phone only learns what there is; it takes the files when the chat is opened or moved there.
//  * A super-host, and any computer with "keep old chats" on, takes every chat, slowly, one at a time.
//  * A move calls `fetchSideFiles`. If the person goes on without the files (or the other computer is off) that is remembered, and they are fetched when it is back.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { FetchClient, FetchHolder, type ClientOptions, type FetchFrame, type FetchLink } from '../files/fetch';
import { MAX_SIDE_WANTS, type SideBody, type SideWant } from '../files/fetch-wire';
import { freeBytesNear } from '../files/fetch-place';
import { splitChatId } from '../transcript-place';
import { writeFileDurable } from '../fs-durable';
import type { ChatRoot } from '../chat-feed';
import { realClock, type Clock } from '../replicator/ctx';
import { listSide, isRewritable, validKey, SAFE_SLUG, type SideList } from './list';
import { packBundle, readListing, type Listed } from './bundle';
import { chatDir, mirrorList, mirrorRoots, mirrorWhere, newest, place, shaOf } from './mirror';
import { fetchBundle, DISK_MARGIN, type BundleFailure } from './transfer';
import { applyBundle, type Where } from './apply';
import { Lineage, versionOf } from './lineage';

const RECENT_MS = 30 * 86_400_000;
const FILE_MAX = 2 * 1024 * 1024 * 1024;
const BATCH_BYTES = 256 * 1024 * 1024;
const SWEEP_MS = 5 * 60_000;
const SOON_MS = 2_000;

/** A chat as the control log has it. `stamp` changes after each reply. */
export interface SideChat { chat: string; host: string | null; stamp: string; lastUsedMs: number }
export interface SideFilesOptions {
  /** `<mesh>/side`: this device's notes, downloads and set-aside copies. */
  dir: string; roots: ChatRoot[]; self: string; link: FetchLink;
  isMember(deviceHex: string): boolean; online(deviceHex: string): boolean; nameOf(deviceHex: string): string | null;
  phone: boolean; superHost(): string | null;
  /** Is this device's own program for the chat running? Nothing of ours is replaced then. */
  running(chat: string): boolean;
  chats(only?: string[]): Promise<SideChat[]>;
  /** This device's own file of the chat, or null. */
  fileFor(chat: string): Promise<string | null>;
  /** The project folder the chat's file would be put in when it is not here (the same rule as placing the chat). */
  folderFor(chat: string): Promise<string | null>;
  log?: (event: string, fields?: Record<string, string | number>) => void;
  /** Test seams. */
  clock?: Clock; pauseMs?: number; client?: Partial<ClientOptions>; freeBytes?: (near: string) => Promise<number>; beforeReplace?: () => void;
}
export type SideFailure = BundleFailure | 'no-folder' | 'incomplete';
export type SideResult = { ok: true; files: number; bytes: number } | { ok: false; reason: SideFailure; missing: { files: number; bytes: number } };
/** For a screen. `missing`: some of the chat's side files are on `fromName`, not here. `unknown`: never asked (an older chat), so it cannot be said either way. */
export interface SideStatus { state: 'here' | 'missing' | 'unknown'; from: string | null; fromName: string | null; files: number; bytes: number }

type Level = 'look' | 'files';
const RANK: Record<Level, number> = { look: 0, files: 1 };
interface Note {
  chat: string; from: string;
  /** key -> the holder's [size, time] of the copy taken from it */
  seen: Record<string, [number, number]>;
  missing: { files: number; bytes: number };
  /** a move or an opening is still owed the files from this device */
  wanted?: string;
  /** key -> [size, time] of the Mesh's copy when it was last put into the runtime's folders */
  placed?: Record<string, [number, number]>;
  done?: { stamp: string; level: Level };
}
interface Pull { level: Level; /** a move or an opening: remembered until it has been done */ asked?: boolean; /** the move's own step, now: the device it names ran the chat last */ moving?: boolean; signal: AbortSignal; onProgress?: (done: number, total: number) => void }

export class SideFiles {
  readonly #o: SideFilesOptions;
  readonly #holder: FetchHolder;
  readonly #client: FetchClient;
  readonly #notes = new Map<string, Note | null>();
  #turn: Promise<unknown> = Promise.resolve();
  #background: AbortController | null = null;
  #waiting = 0;
  #sweeping: Promise<void> | null = null;
  #timer: { cancel(): void } | null = null;
  #soon: { cancel(): void } | null = null;
  #everything = false;
  readonly #changed = new Set<string>();
  readonly #stop = new AbortController();
  readonly #lineage: Lineage;
  readonly #mirrorLineage: Lineage;

  constructor(o: SideFilesOptions) {
    this.#o = o;
    this.#lineage = new Lineage(path.join(o.dir, 'lineage'));
    this.#mirrorLineage = new Lineage(path.join(o.dir, 'lineage-kept'));
    this.#holder = new FetchHolder({
      link: o.link, isMember: o.isMember, online: o.online, home: '', port: { allProjects: () => [] } as never, log: o.log,
      side: { dir: path.join(o.dir, 'out'), pack: (b, file, signal) => this.#pack(b, file, signal) },
    });
    this.#client = new FetchClient({ link: o.link, isOnline: async (d) => o.online(d), log: o.log, ...o.client });
  }

  onFrame(f: FetchFrame): void {
    void this.#holder.onFrame(f).catch((e) => this.#o.log?.('side-frame-failed', { err: String((e as Error).message).slice(0, 80) }));
    this.#client.onFrame(f);
  }

  /** Begin looking by itself: now, every few minutes, and shortly after a chat changes (`changed`). */
  async start(): Promise<void> {
    // bundles this device prepared before it stopped are made again if asked; half downloads older than a week are not coming back
    await fsp.rm(path.join(this.#o.dir, 'out'), { recursive: true, force: true });
    await fsp.rm(path.join(this.#o.dir, 'place'), { recursive: true, force: true });
    const incoming = path.join(this.#o.dir, 'in');
    for (const n of await fsp.readdir(incoming).catch(() => [] as string[] /* benign: none yet */)) {
      const st = await fsp.stat(path.join(incoming, n)).catch(() => null /* benign: gone */);
      if (st && this.#now() - st.mtimeMs > 7 * 86_400_000) await fsp.rm(path.join(incoming, n), { force: true });
    }
    const again = (): void => { if (this.#stop.signal.aborted) return; this.#timer = this.#clock.setTimeout(() => { void this.sweep().finally(again); }, SWEEP_MS); };
    again();
  }
  /** A chat changed; or (no chat) a device came on, so anything may now be had. */
  changed(chat?: string): void {
    if (chat) this.#changed.add(chat); else this.#everything = true;
    if (this.#soon || this.#stop.signal.aborted) return;
    this.#soon = this.#clock.setTimeout(() => { this.#soon = null; const only = this.#everything ? undefined : [...this.#changed]; this.#everything = false; this.#changed.clear(); void this.sweep(only); }, SOON_MS);
  }
  async stop(): Promise<void> {
    this.#stop.abort('suspend'); this.#background?.abort('suspend');
    this.#timer?.cancel(); this.#soon?.cancel();
    await this.#sweeping; await this.#turn;
    await this.#holder.shutdown();
  }

  // ---------------------------------------------------------------- the choice and what a screen asks
  async keepsOldChats(): Promise<boolean> {
    if (this.#o.phone) return false;
    const stored = await fsp.readFile(path.join(this.#o.dir, 'keep.json'), 'utf8').then((s) => (JSON.parse(s) as { keep?: unknown }).keep, () => undefined /* benign: never chosen */);
    return typeof stored === 'boolean' ? stored : this.#o.superHost() === this.#o.self;
  }
  async setKeepOldChats(keep: boolean): Promise<void> {
    await fsp.mkdir(this.#o.dir, { recursive: true });
    await writeFileDurable(path.join(this.#o.dir, 'keep.json'), Buffer.from(JSON.stringify({ keep })));
    if (keep) void this.sweep();
  }
  async status(chat: string): Promise<SideStatus> {
    const note = await this.#note(chat); const [c] = await this.#o.chats([chat]);
    const say = (state: SideStatus['state'], from: string | null, m = { files: 0, bytes: 0 }): SideStatus => ({ state, from, fromName: from ? this.#o.nameOf(from) : null, files: m.files, bytes: m.bytes });
    const gone = note ? await this.#gone(note) : [];
    if (note && (note.wanted || note.missing.files > 0 || gone.length)) return say('missing', note.wanted ?? note.from, { files: Math.max(note.missing.files, gone.length), bytes: note.missing.bytes + gone.reduce((n, k) => n + note.seen[k][0], 0) });
    const elsewhere = c?.host && c.host !== this.#o.self ? c.host : null;
    // said something since this device last asked, or never asked: not known
    if (elsewhere && note?.done?.stamp !== c.stamp) return say('unknown', elsewhere);
    return say('here', null);
  }

  // ---------------------------------------------------------------- the two deliberate asks
  /** THE MOVE'S STEP. Bring everything beside `chat` here from the device `from`, after the chat's own file is placed here and before its program starts. `signal` is "go on without": it
   *  resolves at once, and the files arrive later. It never rejects. */
  fetchSideFiles(chat: string, from: string, o: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}): Promise<SideResult> { return this.#asked(chat, from, { ...o, moving: true }); }
  /** The files this device took that are no longer on it anywhere: neither in the Mesh's folder nor in the runtime's. */
  async #gone(note: Note): Promise<string[]> {
    const keys = Object.keys(note.seen); if (!keys.length) return [];
    // WHY the runtime's folders only when something is missing here: listing them looks in every project folder, and this runs for every recent chat every few minutes
    const kept = await mirrorList(this.#o.dir, note.chat, keys);
    const out = keys.filter((k) => !kept.has(k)); if (!out.length) return out;
    const here = await this.#local(note.chat, keys);
    return out.filter((k) => !here.has(k));
  }
  /** Copy what the Mesh keeps of this chat into the runtime's folders (no network). Called before its program starts here; also what brings back what the runtime's clean-up deleted. */
  async placeHere(chat: string): Promise<void> {
    const note = await this.#note(chat); if (!note) return;
    const [c] = await this.#o.chats([chat]);
    const next: Note = { ...note, placed: { ...note.placed } };
    await this.#place(next, c?.host !== this.#o.self, c?.host === this.#o.self);
    const now = await this.#note(chat);
    await this.#save({ ...(now ?? next), placed: next.placed });
  }
  /** How many files could not be put in place (the chat's program is running, no room, ...). */
  async #place(note: Note, theirsWins: boolean, oursWins: boolean): Promise<number> {
    const where = await this.#where(note.chat); if (!where) return Object.keys(note.seen).length;
    const keys = Object.keys(note.seen);
    note.placed ??= {};
    return place({
      dir: this.#o.dir, chat: note.chat, where, placed: note.placed, mirrorLineage: this.#mirrorLineage, signal: this.#stop.signal, freeBytes: this.#o.freeBytes,
      kept: await mirrorList(this.#o.dir, note.chat, keys), here: await this.#local(note.chat, keys),
      placing: { chat: note.chat, aside: path.join(this.#o.dir, 'aside', chatDir(note.chat)), lineage: this.#lineage, theirsWins, oursWins, running: () => this.#o.running(note.chat), beforeReplace: this.#o.beforeReplace },
    });
  }
  /** A chat was opened on this device. */
  async opened(chat: string): Promise<void> {
    const note = await this.#note(chat); const [c] = await this.#o.chats([chat]);
    const from = note?.wanted ?? (c?.host !== this.#o.self ? c?.host : null);
    if (from) await this.#asked(chat, from, {}); else await this.placeHere(chat);
  }
  /** A fetch a person is waiting on. */
  #asked(chat: string, from: string, o: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void; moving?: boolean }): Promise<SideResult> {
    const signal = o.signal ? AbortSignal.any([o.signal, this.#stop.signal]) : this.#stop.signal;
    // WHY the background work gives way: a person is waiting on this one
    this.#background?.abort(); this.#waiting++;
    const work = this.#inTurn(() => this.#pull(chat, from, { level: 'files', asked: true, moving: o.moving, signal, onProgress: o.onProgress })).finally(() => { this.#waiting--; });
    const gone = new Promise<SideResult>((res) => { const no = (): void => res({ ok: false, reason: 'cancelled', missing: { files: 0, bytes: 0 } }); if (signal.aborted) no(); else signal.addEventListener('abort', no, { once: true }); });
    return Promise.race([work, gone]);
  }

  // ---------------------------------------------------------------- the background
  sweep(only?: string[]): Promise<void> {
    const next = (this.#sweeping ?? Promise.resolve()).then(() => this.#sweepNow(only)).catch((e) => this.#o.log?.('side-sweep-failed', { err: String((e as Error).message).slice(0, 80) }));
    this.#sweeping = next;
    return next;
  }
  async #sweepNow(only?: string[]): Promise<void> {
    const keeps = await this.keepsOldChats();
    const chats = (await this.#o.chats(only)).sort((a, b) => b.lastUsedMs - a.lastUsedMs);
    for (const c of chats) {
      if (this.#stop.signal.aborted) return;
      const note = await this.#note(c.chat);
      let from: string | null = null; let level: Level = 'files';
      if (note?.wanted && this.#o.online(note.wanted)) { from = note.wanted; }
      else if (c.host && c.host !== this.#o.self) {
        const recent = this.#now() - c.lastUsedMs < RECENT_MS;
        if (!keeps && !recent) continue;
        level = !keeps && this.#o.phone ? 'look' : 'files';
        // WHY looked at although nothing new was said: a file that has vanished from this computer is fetched again without waiting for a reply
        if (note?.done && note.done.stamp === c.stamp && RANK[note.done.level] >= RANK[level] && !(await this.#gone(note)).length) continue;
        const superHost = this.#o.superHost();
        from = this.#o.online(c.host) ? c.host : superHost && superHost !== this.#o.self && this.#o.online(superHost) ? superHost : null;
      }
      if (!from) continue;
      // a person's move or opening goes first
      while (this.#waiting > 0) await this.#turn;
      const ctl = (this.#background = new AbortController());
      const holder = from; const at = level;
      await this.#inTurn(() => this.#pull(c.chat, holder, { level: at, signal: AbortSignal.any([ctl.signal, this.#stop.signal]) }, c));
      this.#background = null;
      await new Promise<void>((r) => setTimeout(r, this.#o.pauseMs ?? 500));
    }
  }

  // ---------------------------------------------------------------- one chat from one device
  #inTurn<T>(run: () => Promise<T>): Promise<T> { const p = this.#turn.then(run); this.#turn = p.catch(() => undefined /* benign: the caller of this turn gets the failure; this copy only keeps it from blocking the next */); return p; }

  /** Fetch into the Mesh's folder, then, for a move or an opening (now or still owed), put it into the runtime's folders, even when not all of it could be fetched. */
  async #pull(chat: string, from: string, p: Pull, seenChat?: SideChat): Promise<SideResult> {
    const old = await this.#note(chat);
    const note: Note = old ? { ...old, seen: { ...old.seen }, placed: { ...old.placed } } : { chat, from, seen: {}, missing: { files: 0, bytes: 0 } };
    // WHY written down before anything is asked: a stop, a crash or a device that is off leaves this behind, and the files are fetched later
    if (p.asked) { note.wanted = from; await this.#save(note); }
    const c = seenChat ?? (await this.#o.chats([chat]))[0];
    let result = await this.#fetch(note, from, p, c);
    if (note.wanted && !this.#stop.signal.aborted) {
      // WHY who ran it last: a move's own step comes from the device that just ran it; otherwise the control log says which device the chat is on
      const theirsWins = !!p.moving || c?.host !== this.#o.self;
      try {
        const left = await this.#place(note, theirsWins, !theirsWins);
        if (left && result.ok) result = { ok: false, reason: 'incomplete', missing: { files: left, bytes: 0 } };
        if (result.ok && p.level !== 'look') delete note.wanted;
      } catch (e) {
        this.#o.log?.('side-place-failed', { err: String((e as Error).message).slice(0, 80) });
        result = { ok: false, reason: 'error', missing: note.missing };
      }
    }
    await this.#save(note);
    return result;
  }
  async #fetch(note: Note, from: string, p: Pull, c: SideChat | undefined): Promise<SideResult> {
    const chat = note.chat;
    const fail = (reason: SideFailure): SideResult => ({ ok: false, reason, missing: note.missing });
    // WHY answered at once: a move with the old computer off must never wait out the retries
    if (!this.#o.online(from)) return fail('offline');
    try {
      const incoming = path.join(this.#o.dir, 'in');
      const ask = (want?: SideWant[], onProgress?: (d: number, t: number) => void) => fetchBundle({ client: this.#client, dir: incoming, from, chat, want, signal: p.signal, onProgress, freeBytes: this.#o.freeBytes });
      const listed = await ask();
      if (!listed.ok) return fail(listed.reason);
      const listing = await readListing(listed.file); await fsp.rm(listed.file, { force: true });
      // (the Mesh's own folder: the runtime's project folder is only needed when the files are put in place)
      const where = mirrorWhere(this.#o.dir, chat);
      if (!where) return fail('no-folder');
      const items = listing.items.filter((i) => validKey(where.runtime, i.key));
      const keys = [...Object.keys(note.seen), ...items.map((i) => i.key)];
      const [kept, here] = [await mirrorList(this.#o.dir, chat, keys), await this.#local(chat, keys)];
      // what is on this computer at all: the Mesh's copy, else the runtime's
      const local: SideList = new Map([...here, ...kept]);
      // up to date: taken before, unchanged there since, and still in the Mesh's folder (or, for a chat that runs here, in the runtime's)
      const has = (i: Listed): boolean => { const s = note.seen[i.key]; return !!s && s[0] === i.size && s[1] === i.mtimeMs && local.has(i.key); };
      const needed = items.filter((i) => !has(i));
      const lack = (): { files: number; bytes: number } => {
        const left = needed.filter((i) => (p.level === 'look' ? local.get(i.key)?.size !== i.size : !has(i) || i.size > FILE_MAX));
        return { files: left.length, bytes: left.reduce((n, i) => n + Math.max(0, i.size - (local.get(i.key)?.size ?? 0)), 0) };
      };
      note.from = from; note.missing = lack(); await this.#save(note);
      if (p.level !== 'look') {
        const plan = needed.filter((i) => i.size <= FILE_MAX).map((i) => { const l = local.get(i.key); return { item: i, local: l, bytes: l && l.size <= i.size && !isRewritable(i.key) ? i.size - l.size : i.size }; });
        const total = plan.reduce((n, x) => n + x.bytes, 0); let done = 0;
        p.onProgress?.(0, total);
        for (let at = 0; at < plan.length;) {
          if (p.signal.aborted) return fail('cancelled');
          const batch = [plan[at++]]; let size = batch[0].bytes;
          while (at < plan.length && batch.length < MAX_SIDE_WANTS && size + plan[at].bytes <= BATCH_BYTES) { size += plan[at].bytes; batch.push(plan[at++]); }
          const want: SideWant[] = [];
          for (const x of batch) {
            const tail = x.local && !isRewritable(x.item.key) ? x.local : null;   // a rewritten file is always sent whole
            want.push({ key: x.item.key, have: tail?.size ?? 0, sha: tail ? await shaOf(tail.file, tail.size) : '' });
          }
          const got = await ask(want, (d) => p.onProgress?.(done + Math.min(d, size), total));
          if (!got.ok) return fail(got.reason);
          const theirsWins = !!p.moving || from === c?.host;
          const applied = await applyBundle(got.file, where, {
            chat, aside: path.join(this.#o.dir, 'aside', chatDir(chat)), lineage: this.#mirrorLineage, theirsWins, oursWins: false, running: () => false, base: (key) => here.get(key)?.file,
          });
          await fsp.rm(got.file, { force: true });
          const taken = new Set([...applied.placed, ...applied.same, ...applied.aside]);
          for (const x of batch) if (taken.has(x.item.key)) { note.seen[x.item.key] = [x.item.size, x.item.mtimeMs]; local.set(x.item.key, { file: '', size: x.item.size, mtimeMs: 0 }); }
          if (applied.aside.length) this.#o.log?.('side-set-aside', { files: applied.aside.length });
          done += size; p.onProgress?.(done, total);
          note.missing = lack(); await this.#save(note);
        }
      }
      // the holder says it is missing some itself: this device is not complete either
      if (listing.partial && note.missing.files === 0) note.missing = { files: 1, bytes: 0 };
      const whole = note.missing.files === 0;
            // WHY only from the chat's own device: another one (the super-host) may be behind it, so the question stays open
      if (c && from === c.host && (whole || p.level === 'look')) note.done = { stamp: c.stamp, level: p.level };
      return whole ? { ok: true, files: needed.length, bytes: needed.reduce((n, i) => n + i.size, 0) } : fail('incomplete');
    } catch (e) {
      this.#o.log?.('side-fetch-failed', { err: String((e as Error).message).slice(0, 80) });
      return fail('error');
    }
  }

  async #pack(b: SideBody, file: string, signal: AbortSignal): Promise<'no-such-chat' | 'no-room' | null> {
    if (!splitChatId(b.chat)) return 'no-such-chat';
    const note = await this.#note(b.chat);
    const known = Object.keys(note?.seen ?? {});
    const c = (await this.#o.chats([b.chat]))[0];
    const list = await newest(await this.#local(b.chat, known), await mirrorList(this.#o.dir, b.chat, known), b.chat, { runtime: this.#lineage, mirror: this.#mirrorLineage }, c?.host === this.#o.self);
    const keptRoots = mirrorRoots(this.#o.dir, b.chat).map((r) => r.dir + path.sep);
    if (b.want) {
      const need = b.want.reduce((n, w) => n + Math.max(0, (list.get(w.key)?.size ?? 0) - w.have), 0);
      const free = await (this.#o.freeBytes ?? freeBytesNear)(path.dirname(file)).catch(() => Number.POSITIVE_INFINITY /* benign: unreadable: a full disk still fails the write */);
      if (free < need + DISK_MARGIN) return 'no-room';
    }
    await packBundle(list, b.want, file, signal, !!note && (!!note.wanted || note.missing.files > 0), (key, bytes) => (keptRoots.some((r) => list.get(key)!.file.startsWith(r)) ? this.#mirrorLineage : this.#lineage).observe(b.chat, key, versionOf(key, bytes)));
    return null;
  }

  async #local(chat: string, known: string[]): Promise<SideList> { return listSide({ chat, roots: this.#o.roots, file: await this.#o.fileFor(chat), known }); }
  async #where(chat: string): Promise<Where | null> {
    const p = splitChatId(chat); if (!p) return null;
    const root = this.#o.roots.find((r) => r.runtime === p.runtime); if (!root) return null;
    const file = await this.#o.fileFor(chat);
    const folder = file ? path.basename(path.dirname(file)) : await this.#o.folderFor(chat);
    return folder && SAFE_SLUG(folder) ? { runtime: p.runtime, id: file ? path.basename(file, '.jsonl') : p.id, root: root.dir, folder } : null;
  }

  get #clock(): Clock { return this.#o.clock ?? realClock; }
  #now(): number { return this.#clock.now(); }
  #noteFile(chat: string): string { return path.join(this.#o.dir, 'notes', `${chatDir(chat)}.json`); }
  async #note(chat: string): Promise<Note | null> {
    const have = this.#notes.get(chat); if (have !== undefined) return have;
    const read = await fsp.readFile(this.#noteFile(chat), 'utf8').then((s) => JSON.parse(s) as Note).catch(() => null /* benign: none, or unreadable: asked again from the start */);
    const note = read && read.chat === chat && read.seen && read.missing ? read : null;
    this.#notes.set(chat, note);
    return note;
  }
  async #save(note: Note): Promise<void> {
    this.#notes.set(note.chat, { ...note, seen: { ...note.seen } });
    await fsp.mkdir(path.dirname(this.#noteFile(note.chat)), { recursive: true, mode: 0o700 });
    await writeFileDurable(this.#noteFile(note.chat), Buffer.from(JSON.stringify(note)));
  }
}
