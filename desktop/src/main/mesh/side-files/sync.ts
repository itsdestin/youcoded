// WHEN this device takes a copy of a chat's side files, and what it knows is still missing. (What they are: list.ts. The transfer: transfer.ts. Putting them in place: place.ts.)
// The Mesh's own folder (`files/<chat>/`) holds the one copy every device serves and restores from, where no runtime's clean-up reaches.
//
//  * A chat this device runs: its files are copied into that folder after each reply.
//  * A chat another device runs: a computer fetches it there after each reply.
//  * Both only for a chat used in the last 30 days; older ones too on a super-host and any computer with "keep old chats" on. Newest first, one at a time, stopping well before the disk is full.
//  * A phone only learns what there is elsewhere; it takes the files when the chat is opened or moved there. It keeps no second copy of its own work: that is served from the runtime's folders.
//  * Files arrive in the runtime's folders only when the chat is opened, moved or continued on this device.
//  * A move calls `fetchSideFiles`. What could not be had is remembered, and fetched from whichever device has it.
import type { RuntimeKind } from '../store/chain';
import { sideChatDir } from '../old-chats-size';
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { FetchClient, FetchHolder, type ClientOptions, type FetchFrame, type FetchLink } from '../files/fetch';
import { MAX_SIDE_WANTS, type SideBody, type SideWant } from '../files/fetch-wire';
import { freeBytesNear } from '../files/fetch-place';
import { splitChatId } from '../transcript-place';
import { writeFileDurable } from '../fs-durable';
import type { ChatRoot } from '../chat-feed';
import { realClock, type Clock } from '../replicator/ctx';
import { listSide, entries, isRewritable, validKey, exists, attachmentFolder, attachmentName, safeFolder, NOT_KEPT, keepsAttachmentsIn, isPrivateAttachment, isPrivateCopyName, isLastingFile, isHelperWork, type SideList } from './list';
import { MAX_UPLOAD_BYTES } from '../../../shared/upload-limits';
import { packBundle, readListing, unpackEach, type Listed } from './bundle';
import { fetchBundle, DISK_MARGIN, type BundleFailure } from './transfer';
import { arrive, capture, place, keepCopy, alreadyKept, markNotKept, dropCopy, dropAll, mirrorList, shaOf, statOrNull, type ChatPlace, type Guard, type Recs, type Where, type Winner } from './place';
import { claudeRunsOutside } from './running';
import { Lineage, versionOfFile } from './lineage';

const RECENT_MS = 30 * 86_400_000;
const FILE_MAX = 2 * 1024 * 1024 * 1024;
const BATCH_BYTES = 256 * 1024 * 1024;
/** A move's helper files come this much at a time, so that what has arrived is usable when the chat cannot wait for the rest. */
const HELPER_BATCH_BYTES = 4 * 1024 * 1024;
const SWEEP_MS = 5 * 60_000;
const SOON_MS = 2_000;
const STARTING_MS = 60_000;
/** Copies of this device's own files stop while less than this is free (a tenth of a small disk). */
const KEEP_FREE = 20 * 1024 * 1024 * 1024;
/** What one chat's attached files aim to take here. Past it (or past the share below) the oldest copies whose original is still in a lasting place are given up; a copy that is
 *  the only lasting one stays, and a new file is still kept while the disk has its usual free room. */
const ATTACHMENTS_PER_CHAT = 500 * 1024 * 1024;
/** All chats' attached files together: a tenth of the room there would be without them. */
const ATTACHMENT_SHARE = 10;
/** After this long without hearing from a device that owes files, the chat no longer counts as incomplete (it is still asked when it is on). */
const GIVE_UP_MS = 30 * 86_400_000;

/** A chat as the control log has it. `stamp` changes after each reply. `before`: other devices that have run it. */
export interface SideChat { chat: string; host: string | null; stamp: string; lastUsedMs: number; before?: string[] }
export interface SideFilesOptions {
  /** `<mesh>/side`: this device's copies, notes, downloads and set-aside files. */
  dir: string; roots: ChatRoot[]; self: string; link: FetchLink;
  isMember(deviceHex: string): boolean; online(deviceHex: string): boolean; nameOf(deviceHex: string): string | null;
  phone: boolean;
  /** the person's "Keep specialists’ work from old chats" choice */
  keepsOld?(): Promise<boolean>; superHost(): string | null;
  /** Is this device's own program for the chat running? Nothing in the runtime's folders is written then. */
  running(chat: string): boolean;
  /** Helpers' files were written into a chat's runtime folders: a screen already showing the chat has not seen them. */
  landed?(chat: string, keys: string[]): void;
  /** The chats named that are in the Mesh and not deleted (all of them when none is named). */
  chats(only?: string[]): Promise<SideChat[]>;
  /** This device's own file of the chat, or null. */
  fileFor(chat: string): Promise<string | null>;
  /** The project folder the chat's file would be put in when it is not here (the same rule as placing the chat). */
  folderFor(chat: string): Promise<string | null>;
  log?: (event: string, fields?: Record<string, string | number>) => void;
  /** Test seams. */
  clock?: Clock; pauseMs?: number; client?: Partial<ClientOptions>; freeBytes?: (near: string) => Promise<number>; beforeWrite?: (dest: string) => unknown;
  /** test seam: what counts as a lasting place (made-up homes are in the temporary folder) */
  lasting?: (file: string) => Promise<boolean>;
  /** test seam: the two aims for attached files, in bytes (made-up files cannot fill a disk's share) */
  aims?: { chat: number; all: number };
  /** test seam: a disk that can neither share blocks nor link */
  copiesOnly?: boolean;
}
export type SideResult = { ok: true; files: number; bytes: number } | { ok: false; reason: BundleFailure | 'no-folder' | 'incomplete'; missing: { files: number; bytes: number } };
type Level = 'look' | 'files';
const RANK: Record<Level, number> = { look: 0, files: 1 };
interface Note {
  chat: string; from: string | null;
  /** key -> the holder's [size, time] of the copy taken from it */
  seen: Record<string, [number, number]>;
  missing: { files: number; bytes: number };
  /** devices a move, an opening or a takeover still has to hear from: each until what it announced has arrived */
  owes?: string[];
  /** files of this device that could not be read at the last copy: the chat is not all here */
  unread?: number;
  /** since when something has been missing here */
  since?: number;
  /** files this device attached and copied: key -> where the person's own file was */
  attached?: Record<string, string>;
  /** those of them another device has listed as its own too */
  elsewhere?: string[];
  /** the session id the files were last placed under */
  id?: string;
  /** since the chat came here: devices that have already answered in full */
  paid?: string[];
  /** Devices that gave everything they listed and only said they may lack something themselves. */
  hearsay?: string[];
  /** the device that last ran the chat, as far as this device has noticed */
  ranBy?: string;
  /** what the runtime's folders last agreed on with the copy here */
  recs: Recs;
  done?: { stamp: string; level: Level };
  /** the chat's stamp when this device last copied its own files */
  captured?: string;
  diskLow?: boolean;
}
interface Pull { level: Level; /** a move or an opening: remembered until it has been done */ asked?: boolean; /** the move's own step: the device it names ran the chat last */ moving?: boolean; signal: AbortSignal; onProgress?: (done: number, total: number) => void; same?: string }

const nothing = { files: 0, bytes: 0 };

/** What `mark` gives: every file's name and the hash of its bytes. */
async function contentMark(list: SideList, runtime: RuntimeKind): Promise<string> {
  const all = createHash('sha256');
  for (const key of [...list.keys()].filter((k) => validKey(runtime, k) && !(k.startsWith('att/') && isPrivateCopyName(k.split('/')[3]))).sort()) {
    const f = list.get(key)!;
    all.update(`${key}\0${await shaOf(f.file, f.size)}\n`);
  }
  return all.digest('hex');
}

export class SideFiles {
  readonly #o: SideFilesOptions;
  readonly #holder: FetchHolder;
  readonly #client: FetchClient;
  readonly #lineage: Lineage;
  readonly #notes = new Map<string, Note | null>();
  /** one queue per chat: whatever writes its files or its note takes a turn */
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #cleaned = new Set<string>();
  /** chats whose attached files are being fetched now */
  readonly #arriving = new Map<string, Promise<void>>();
  /** chats whose program is about to start */
  readonly #starting = new Map<string, number>();
  #turn: Promise<unknown> = Promise.resolve();
  #background: AbortController | null = null;
  #waiting = 0;
  /** counts turns of the old-chats switch, so a pass already running asks again */
  #keepAsked = 0;
  #sweeping: Promise<void> | null = null;
  #timer: { cancel(): void } | null = null;
  #soon: { cancel(): void } | null = null;
  #everything = false;
  readonly #changed = new Set<string>();
  readonly #stop = new AbortController();

  constructor(o: SideFilesOptions) {
    this.#o = o;
    keepsAttachmentsIn(path.join(o.dir, 'files'));
    this.#lineage = new Lineage(path.join(o.dir, 'lineage'));
    this.#holder = new FetchHolder({
      link: o.link, isMember: o.isMember, online: o.online, home: '', port: { allProjects: () => [] } as never, log: o.log,
      side: { dir: path.join(o.dir, 'out'), pack: (b, file, signal, asker) => this.#pack(b, file, signal, asker) },
    });
    this.#client = new FetchClient({ link: o.link, isOnline: async (d) => o.online(d), log: o.log, ...o.client });
  }

  onFrame(f: FetchFrame): void {
    void this.#holder.onFrame(f).catch((e) => this.#o.log?.('side-frame-failed', { err: String((e as Error).message).slice(0, 80) }));
    this.#client.onFrame(f);
  }

  /** Begin looking by itself: now, every few minutes, and shortly after a chat changes (`changed`). */
  async start(): Promise<void> {
    await this.#dropPrivate().catch((e) => this.#failed('side-private-cleanup-failed', e));
    // bundles this device prepared before it stopped are made again if asked; half downloads older than a week are not coming back
    await fsp.rm(path.join(this.#o.dir, 'out'), { recursive: true, force: true });
    const incoming = path.join(this.#o.dir, 'in');
    for (const n of await fsp.readdir(incoming).catch(() => [] as string[] /* benign: none yet */)) {
      const st = await fsp.stat(path.join(incoming, n)).catch(() => null /* benign: gone */);
      if (st && this.#now() - st.mtimeMs > 7 * 86_400_000) await fsp.rm(path.join(incoming, n), { force: true });
    }
    const again = (): void => { if (this.#stop.signal.aborted) return; this.#timer = this.#clock.setTimeout(() => { void this.sweep().finally(again); }, SWEEP_MS); };
    again();
    this.changed();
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
    await this.#sweeping; await this.#turn; await Promise.all(this.#queues.values());
    await this.#lineage.flush().catch(() => undefined /* benign: copies then only count as changed */);
    await this.#holder.shutdown();
  }

  // ---------------------------------------------------------------- the choice
  /** "Keep specialists’ work from old chats" as this computer has it now (the service owns the choice). Never on a phone. */
  async keepsOldChats(): Promise<boolean> { return !this.#o.phone && (await this.#o.keepsOld?.()) === true; }
  /** The switch was turned: on starts fetching at once; off stops what is being fetched. Nothing already saved is deleted. */
  keepOldChanged(on: boolean): void {
    this.#keepAsked++;
    if (on) void this.sweep(); else this.#background?.abort('suspend');
  }
  /** Files this device took that its own copy no longer has. */
  async #gone(note: Note): Promise<string[]> {
    const out: string[] = [];
    for (const key of Object.keys(note.seen)) if (!(await statOrNull(path.join(this.#mirror(note.chat), key)))) out.push(key);
    return out;
  }

  // ---------------------------------------------------------------- the deliberate asks
  /** THE MOVE'S STEP. Bring everything beside `chat` here from the device `from`, after the chat's own file is placed here and before its program starts. `signal` is "go on without": it
   *  resolves at once, and the files arrive later. It never rejects. */
  fetchSideFiles(chat: string, from: string, o: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void; /** `from`'s `mark` */ same?: string } = {}): Promise<SideResult> { return this.#asked(chat, from, { ...o, moving: true }); }
  /** One number for the CONTENT of everything beside `chat` that this device would send: the device it moves to asks for nothing when its copy gives the same one.
   *  Null: this device lacks some of it, so its number says nothing about being whole. */
  async mark(chat: string): Promise<string | null> {
    const id = splitChatId(chat); const [c] = id ? await this.#o.chats([chat]) : [];
    if (!id || !c) return null;
    await this.#capture(c);
    const { list, lacks } = await this.#holds(chat, id.runtime, this.#o.self);
    return lacks || [...list.values()].some((f) => f.size > FILE_MAX) ? null : contentMark(list, id.runtime);
  }
  /** Ahead of a move, while `from` still runs the chat: into our own copy only, so nothing is put in place and nothing is owed. */
  prefetchSideFiles(chat: string, from: string, signal?: AbortSignal): Promise<SideResult> { return this.#asked(chat, from, { signal, moving: true, ahead: true }); }
  /** The fetches made because a chat was opened: one per chat, and all of them paused for a move. */
  readonly #opening = new Map<string, Promise<void>>();
  #looks = new AbortController();
  /** A chat was opened on this device. Never rejects. */
  opened(chat: string): Promise<void> {
    const running = this.#opening.get(chat); if (running) return running;
    const done: Promise<void> = this.#resumedAfterMoves(async (looks) => {
      const note = await this.#note(chat); const [c] = await this.#o.chats([chat]); if (!c) return;
      const from = note?.owes?.[0] ?? (c.host !== this.#o.self ? c.host : null);
      if (from) await this.#asked(chat, from, { signal: looks }); else await this.placeHere(chat);
    }).catch((e) => this.#failed('side-open-failed', e)).finally(() => { if (this.#opening.get(chat) === done) this.#opening.delete(chat); });
    this.#opening.set(chat, done);
    return done;
  }
  /** Run a fetch for a chat that was opened; a move cuts it off (`looks`), and it is run again. WHY not left cancelled: nothing else asks for a chat being read a second time.
   *  The move's own work took its turn when it cut this off, so the next run queues behind it. What had arrived is not fetched again. */
  async #resumedAfterMoves(run: (looks: AbortSignal) => Promise<void>): Promise<void> {
    for (;;) {
      const looks = this.#looks.signal;
      await run(looks);
      if (!looks.aborted || this.#stop.signal.aborted) return;
    }
  }
  #failed(event: string, e: unknown): void { this.#o.log?.(event, { err: String((e as Error)?.message).slice(0, 80) }); }
  /** The chat's program is about to start here: from now, nothing but that start's own `placeHere` writes beside it. */
  starting(chat: string): void { this.#starting.set(chat, this.#now() + STARTING_MS); }
  /** These side files were deleted for good (version-erase.ts): no note here keeps their names. */
  async forget(chat: string, keys: ReadonlySet<string>, remove: () => Promise<void>): Promise<void> {
    // WHY the files are removed in the same turn as their records: a copy arriving between the two wrote a removed file's name back
    await this.#withChat(chat, async () => {
      const note = await this.#note(chat); if (!note) return remove();
      let changed = false;
      for (const k of keys) for (const of of [note.attached, note.seen, note.recs] as Array<Record<string, unknown> | undefined>) if (of && k in of) { delete of[k]; changed = true; }
      if (note.elsewhere?.some((k) => keys.has(k))) { note.elsewhere = note.elsewhere.filter((k) => !keys.has(k)); changed = true; }
      if (changed) await this.#save(note);
      await remove();
    });
  }
  /** A message with attached files was sent in this chat: copy them into the Mesh's folder now, before the temp folder is swept. They travel like the chat's other side files. */
  async attach(chat: string, paths: string[]): Promise<void> {
    await fsp.mkdir(this.#o.dir, { recursive: true, mode: 0o700 });
    let not = 0;
    const here = this.#chat(chat);
    for (const p of paths) {
      const size = await fsp.stat(p).then((st) => st.size, () => -1 /* benign: gone: nothing to keep */);
      if (size < 0) { not++; continue; }
      const refused = await isPrivateAttachment(p);
      // WHY only against this device's newest version: content attached again after something else is a new version, or that message would open the other one
      if (!refused && await this.#withChat(chat, () => alreadyKept(here, p, this.#o.self).catch(() => false /* benign: unreadable: tried as new */))) continue;
      // WHY outside this chat's turn: room may be taken from other chats, each in its own turn
      const room = !refused && size <= MAX_UPLOAD_BYTES && await this.#makeRoom(chat, p, size);
      await this.#withChat(chat, async () => {
        const key = room ? await keepCopy(here, p, this.#o.self, MAX_UPLOAD_BYTES).catch(() => null /* benign: counted and logged below; the send went on */) : null;
        if (key === null) { if (refused) await dropAll(here, attachmentFolder(p)); else not++; await markNotKept(here, p, this.#o.self).catch(() => undefined /* benign: then an older version may be offered */); return; }
        const note = await this.#note(chat) ?? this.#fresh(chat);
        (note.attached ??= {})[key] = p;
        await this.#save(note);
      });
    }
    if (not) this.#o.log?.('side-attachment-not-kept', { files: not });
    this.changed(chat);
  }
  /** Give up old copies that are not needed until `size` more fits this chat's and all chats' aims. True when the disk has room for it either way. */
  async #makeRoom(chat: string, incoming: string, size: number): Promise<boolean> {
    const root = path.join(this.#o.dir, 'files');
    const free = await (this.#o.freeBytes ?? freeBytesNear)(this.#o.dir).catch(() => Number.POSITIVE_INFINITY /* benign: unreadable: a full disk still fails the write */);
    let ofChat = await this.#attachedBytes([this.#mirror(chat)]);
    let inAll = await this.#attachedBytes((await entries(root)).map((e) => path.join(root, e.name)));
    const all = this.#o.aims?.all ?? (free + inAll) / ATTACHMENT_SHARE;
    const perChat = this.#o.aims?.chat ?? ATTACHMENTS_PER_CHAT;
    let freed = 0;
    // this chat's own first for its aim, then any chat's for the share of the disk; oldest first
    for (const [over, chats] of [[() => ofChat + size > perChat, async () => [chat]], [() => inAll + size > all, () => this.#notedChats()]] as const) {
      if (!over()) continue;
      const kept: Array<{ chat: string; key: string; original: string; there: boolean }> = [];
      for (const c of await chats()) {
        const n = await this.#note(c);
        for (const [key, original] of Object.entries(n?.attached ?? {})) kept.push({ chat: c, key, original, there: !!n?.elsewhere?.includes(key) });
      }
      const when = (k: string): number => parseInt(k.split('/')[2], 36);
      // another device's copy first, then the oldest
      for (const k of kept.sort((a, b) => Number(b.there) - Number(a.there) || when(a.key) - when(b.key))) {
        if (!over()) break;
        if (k.original === incoming || !(await (this.#o.lasting ?? isLastingFile)(k.original))) continue;
        await this.#withChat(k.chat, async () => {
          const bytes = await dropCopy(this.#chat(k.chat), k.key, k.original).catch(() => 0 /* benign: not readable: it stays */);
          const note = bytes ? await this.#note(k.chat) : null; if (!note) return;
          delete note.attached?.[k.key]; delete note.seen[k.key]; await this.#save(note);
          freed += bytes; inAll -= bytes; if (k.chat === chat) ofChat -= bytes;
        });
      }
    }
    return free + freed - size >= await this.#keepFree();
  }
  async #notedChats(): Promise<string[]> {
    const dir = path.join(this.#o.dir, 'notes'); const out: string[] = [];
    for (const e of await entries(dir)) {
      const chat = await fsp.readFile(path.join(dir, e.name), 'utf8').then((s) => (JSON.parse(s) as Note).chat).catch(() => null /* benign: unreadable */);
      if (typeof chat === 'string') out.push(chat);
    }
    return out;
  }
  /** Copies of private files kept before they were refused: judged by name, and by where the original was when that is noted. */
  async #dropPrivate(): Promise<void> {
    const root = path.join(this.#o.dir, 'files');
    for (const chat of await this.#notedChats()) await this.#withChat(chat, async () => {
      const originals = Object.values((await this.#note(chat))?.attached ?? {});
      for (const p of originals) if (await isPrivateAttachment(p)) await dropAll(this.#chat(chat), attachmentFolder(p));
    });
    for (const c of await entries(root)) for (const a of await entries(path.join(root, c.name, 'att'))) for (const v of await entries(path.join(root, c.name, 'att', a.name))) {
      // DESTRUCTIVE-OK(private-copy): the Mesh's own copy under a private file's name; never the person's file
      if (!v.name.endsWith(`-${NOT_KEPT}`) && (await entries(path.join(root, c.name, 'att', a.name, v.name))).some((f) => isPrivateCopyName(f.name))) await fsp.rm(path.join(root, c.name, 'att', a.name, v.name), { recursive: true, force: true });
    }
  }
  async #attachedBytes(mirrors: string[]): Promise<number> {
    let total = 0;
    for (const m of mirrors) for (const p of await entries(path.join(m, 'att'))) for (const v of await entries(path.join(m, 'att', p.name))) {
      for (const f of await entries(path.join(m, 'att', p.name, v.name))) total += (await statOrNull(path.join(m, 'att', p.name, v.name, f.name)))?.size ?? 0;
    }
    return total;
  }
  /** This device's copy of a file attached under the path `recorded` (as a saved chat names it). `chats`: the ids the chat may be kept under; no other chat's copy is then offered.
   *  `at`: the message's time: the version attached then. Null when there is none here, or that version was not kept.
   *  `waitMs`: while the chat's files are being fetched, wait this long for that version; `'arriving'` when they still are. */
  async attachment(recorded: string, o: { chats?: string[]; at?: number; waitMs?: number } = {}): Promise<string | null> {
    // judged again on the recorded name: the copy may come from a device that did not judge it
    if (await isPrivateAttachment(recorded)) return null;
    // a chip was tapped and nothing is here (the background may have left it for lack of room): ask for it now
    const tapped = o.waitMs !== undefined && o.at !== undefined && !(await this.#pick(recorded, o)) ? (o.chats ?? []).map((c) => this.fetchAttached(c, recorded)) : [];
    const coming = o.waitMs === undefined ? [] : [...tapped, ...(o.chats ?? []).flatMap((c) => this.#arriving.get(c) ?? [])];
    if (coming.length) {
      const now = await this.#pick(recorded, o);
      // a copy of that very moment needs no waiting; anything else may be an older version with the right one on its way
      if (now?.kept && (o.at === undefined || Math.abs(now.at - o.at) <= 10_000)) return now.file;
      let timer: NodeJS.Timeout | undefined;
      const late = await Promise.race([Promise.all(coming).then(() => false), new Promise<boolean>((r) => { timer = setTimeout(() => r(true), o.waitMs); })]);
      clearTimeout(timer);
      if (late) return 'arriving';
    }
    const pick = await this.#pick(recorded, o);
    return pick?.kept ? pick.file : null;
  }
  async #pick(recorded: string, o: { chats?: string[]; at?: number }): Promise<{ file: string; at: number; kept: boolean } | undefined> {
    const root = path.join(this.#o.dir, 'files'); const folder = attachmentFolder(recorded);
    const found: Array<{ file: string; at: number; kept: boolean }> = [];
    for (const dir of o.chats ? o.chats.map((c) => this.#mirror(c)) : (await entries(root)).map((e) => path.join(root, e.name))) {
      for (const v of await entries(path.join(dir, folder))) {
        const file = path.join(dir, folder, v.name, attachmentName(recorded));
        if (await exists(file)) found.push({ file, at: parseInt(v.name, 36), kept: !v.name.endsWith(`-${NOT_KEPT}`) });
      }
    }
    // a marker sorts before a real copy of the same moment
    found.sort((a, b) => a.at - b.at || Number(a.kept) - Number(b.kept));
    if (o.at === undefined) return found.at(-1);
    // of those attached before the message was recorded (a few seconds later is still that message's), the nearest to it: the same path sent twice in a moment has two
    const near = (v: { at: number }): number => Math.abs(v.at - o.at!);
    const before = found.filter((v) => v.at <= o.at! + 10_000);
    return before.length ? before.reduce((best, v) => (near(v) <= near(best) ? v : best)) : found[0];
  }
  /** Where the files attached to this chat are kept: the one folder the assistant may read without asking. */
  /** The bytes this device's own copy of a chat's side files takes (`'att'`: the attached files alone). */
  async mirrorBytes(chat: string, sub = ''): Promise<number> {
    let total = 0;
    for (const e of await fsp.readdir(path.join(this.#mirror(chat), sub), { recursive: true, withFileTypes: true }).catch(() => [] /* benign: nothing kept yet */)) {
      if (e.isFile()) total += (await statOrNull(path.join(e.parentPath, e.name)))?.size ?? 0;
    }
    return total;
  }
  attachmentDir(chat: string): string { return path.join(this.#mirror(chat), 'att'); }
  /** A saved chat was opened to be read: take its attached files (not the rest of its side files) from whoever has them. Never rejects. */
  fetchAttached(chat: string, tapped?: string): Promise<void> {
    const key = tapped ? `${chat}\0${tapped}` : chat;
    const running = this.#arriving.get(key); if (running) return running;
    // WHY the background work gives way: a person is reading this chat now
    this.#background?.abort(); this.#waiting++;
    // WHY paused for a move like any opened chat's fetch: an unanswered request holds the turn for many seconds; a tapped file is left to finish
    const take = (cut: AbortSignal): Promise<void> => this.#inTurn(async () => {
      const [c] = await this.#o.chats([chat]); const id = splitChatId(chat); if (!c || !id) return;
      for (const from of new Set([c.host, this.#o.superHost(), ...(c.before ?? [])])) {
        if (from && from !== this.#o.self && this.#o.online(from) && !cut.aborted) await this.#takeAttached(chat, id, from, cut, tapped);
      }
    });
    const done = (tapped ? take(this.#stop.signal) : this.#resumedAfterMoves((looks) => take(AbortSignal.any([looks, this.#stop.signal])))).catch((e) => this.#failed('side-attached-fetch-failed', e)).finally(() => { this.#waiting--; this.#arriving.delete(key); });
    this.#arriving.set(key, done);
    return done;
  }
  async #takeAttached(chat: string, id: { runtime: RuntimeKind; id: string }, from: string, signal: AbortSignal, tapped?: string): Promise<void> {
    const here = this.#chat(chat);
    // WHY the one file a person tapped only has to fit; a whole chat's files leave the usual room free
    const floor = tapped ? undefined : await this.#keepFree();
    const ask = (want?: SideWant[]) => fetchBundle({ client: this.#client, dir: path.join(this.#o.dir, 'in'), from, chat, want, signal, freeBytes: this.#o.freeBytes, floor: want ? floor : undefined });
    const listed = await ask(); if (!listed.ok) return;
    const listing = await readListing(listed.file); await fsp.rm(listed.file, { force: true });
    const local = await mirrorList(here.mirror, id.runtime);
    const note = await this.#note(chat);
    if (note && this.#seenThere(note, listing.items)) await this.#withChat(chat, () => this.#save(note));
    // an attached file never changes under its key, so one that is here at its size is the same
    const needed = listing.items.filter((i) => i.key.startsWith(tapped ? `${attachmentFolder(tapped).split(path.sep).join('/')}/` : 'att/') && validKey(id.runtime, i.key) && !isPrivateCopyName(i.key.split('/')[3]) && i.size <= FILE_MAX && local.get(i.key)?.size !== i.size);
    for (let at = 0; at < needed.length && !signal.aborted; at += MAX_SIDE_WANTS) {
      // (one attached file is at most 25 MB; a batch is kept to a few so it stays near the usual size)
      const batch = needed.slice(at, at + MAX_SIDE_WANTS); let size = 0; let n = 0;
      while (n < batch.length && (n === 0 || size + batch[n].size <= BATCH_BYTES)) size += batch[n++].size;
      at -= MAX_SIDE_WANTS - n;
      const got = await ask(batch.slice(0, n).map((i) => ({ key: i.key, have: 0, sha: '' }))); if (!got.ok) return;
      await this.#withChat(chat, () => unpackEach(got.file, async (e) => { await arrive(here, id.runtime, id.id, e, null).catch(() => undefined /* benign: asked for again at the next opening */); }));
      await fsp.rm(got.file, { force: true });
    }
  }
  /** Another device's list shows which of the files attached here it holds too: those are given up first. True when that is news. */
  #seenThere(note: Note, items: Listed[]): boolean {
    const known = new Set(note.elsewhere); const before = known.size;
    for (const i of items) if (note.attached?.[i.key]) known.add(i.key);
    if (known.size === before) return false;
    note.elsewhere = [...known];
    return true;
  }
  /** Files attached to this chat on OTHER devices and held here: what the assistant is told when the chat starts here. */
  async attachedElsewhere(chat: string): Promise<Array<{ name: string; file: string }>> {
    const runtime = splitChatId(chat)?.runtime; if (!runtime) return [];
    const mine = `-${this.#o.self.slice(0, 8)}-`;
    // oldest first, so the newest are what a shortened list keeps
    return [...(await mirrorList(this.#mirror(chat), runtime))].filter(([k]) => k.startsWith('att/') && !k.includes(mine) && !k.includes(`-${NOT_KEPT}/`))
      .sort((a, b) => parseInt(a[0].split('/')[2], 36) - parseInt(b[0].split('/')[2], 36)).map(([k, f]) => ({ name: k.split('/')[3], file: f.file }));
  }
  /** Put what the Mesh keeps of this chat into the runtime's folders. No network. Called before its program starts here; also what brings back what a clean-up deleted.
   *  `stop`: the time allowed is over; nothing is written after it answers true. */
  async placeHere(chat: string): Promise<void> {
    try {
      const [c] = await this.#o.chats([chat]); if (!c) return;
      await this.#withChat(chat, async () => {
        const note = await this.#note(chat) ?? this.#fresh(chat);
        if (this.#owe(c, note)) this.changed(chat);       // continued here before its files were: fetch them, without waiting
        await this.#place(note, c.host === this.#o.self, () => this.#o.running(chat));
        await this.#save(note);
      });
    } catch (e) { this.#failed('side-place-failed', e); }
  }
  /** Put what has arrived into the runtime's folders, for a chat that is this device's. */
  async #placeArrived(c: SideChat, note: Note, p: Pull): Promise<void> {
    if (c.host !== this.#o.self || this.#stop.signal.aborted) return;
    await this.#withChat(c.chat, async () => {
      await this.#place(note, !p.moving, () => this.#o.running(c.chat) || (!p.moving && (this.#starting.get(c.chat) ?? 0) > this.#now()), p.moving ? () => false : undefined, this.#helperGuard(c, p));
      await this.#save(note);
    }).catch((e) => this.#failed('side-place-failed', e));
  }
  /** For a chat that has moved, a running program does not hold back its helpers' work; a start about to run still does. */
  #helperGuard(c: SideChat, p: Pull): (() => boolean) | undefined {
    return p.moving || c.before?.length ? () => !p.moving && (this.#starting.get(c.chat) ?? 0) > this.#now() : undefined;
  }
  /** How many files could not be put in place (the chat's program is running, no room, ...). */
  async #place(note: Note, runsHere: boolean, blocked: () => boolean, blockedNew?: () => boolean, helper?: () => boolean): Promise<number> {
    // attached files are never put at a runtime place: they are looked up (`attachment`)
    const keys = [...(await mirrorList(this.#mirror(note.chat), splitChatId(note.chat)!.runtime)).keys()].filter((k) => !k.startsWith('att/'));
    if (!keys.length) return 0;
    const where = await this.#where(note.chat); if (!where) return keys.length;
    this.#placedAs(note, where.id);
    const outside = where.runtime === 'claude-code' ? (): Promise<boolean> => claudeRunsOutside(path.dirname(where.root), [where.id, splitChatId(note.chat)!.id]) : undefined;
    const written: string[] = [];
    const guard: Guard = { blocked, blockedNew, helper, placed: (k) => written.push(k), elsewhere: outside, before: this.#o.beforeWrite };
    const left = await place(this.#chat(note.chat), where, keys, note.recs, runsHere, guard);
    if (written.length) this.#o.landed?.(note.chat, written);
    await this.#lineage.flush();
    return left;
  }
  /** WHY: what was agreed with the runtime's folders was agreed for the files of one session id. Under another id those records would make every to-do look deleted on purpose. */
  #placedAs(note: Note, id: string): void { if (note.id && note.id !== id) note.recs = {}; note.id = id; }
  /** A takeover leaves this device owed the files of everyone who ran the chat before (which of them ran it last is not known). Answers whether someone new is owed. */
  #owe(c: SideChat, note: Note): boolean {
    if (c.host !== this.#o.self) { if (c.host) note.ranBy = c.host; delete note.paid; return false; }
    const owed = [note.ranBy, ...(c.before ?? [])].filter((d): d is string => !!d && d !== this.#o.self && this.#o.isMember(d) && !note.paid?.includes(d) && !note.owes?.includes(d));
    if (!owed.length) return false;
    note.owes = [...new Set([...(note.owes ?? []), ...owed])];
    return true;
  }
  /** A chat has been handed to this device by `from`: written down before anything is fetched, so that quitting at once loses nothing. */
  async owe(chat: string, from: string): Promise<void> {
    if (from === this.#o.self) return;
    await this.#withChat(chat, async () => {
      const n = await this.#note(chat) ?? this.#fresh(chat);
      n.owes = [...new Set([from, ...(n.owes ?? [])])]; await this.#save(n);
    }).catch((e) => this.#failed('side-owe-failed', e));
  }
  /** A fetch a person is waiting on. Never rejects. */
  #asked(chat: string, from: string, o: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void; moving?: boolean; ahead?: boolean; same?: string }): Promise<SideResult> {
    const signal = o.signal ? AbortSignal.any([o.signal, this.#stop.signal]) : this.#stop.signal;
    // WHY the background work gives way: a person is waiting on this one
    this.#background?.abort(); this.#waiting++;
    // WHY a move goes ahead of fetches for chats merely opened: they take turns, one request that gets no answer holds the turn for many seconds, and a row of them kept a move "still arriving"
    if (o.moving) { this.#looks.abort(); this.#looks = new AbortController(); }
    const work = this.#inTurn(async () => { const [c] = await this.#o.chats([chat]); return c ? await this.#pull(c, from, { level: 'files', asked: !o.ahead, moving: o.moving, signal, onProgress: o.onProgress, same: o.same }) : { ok: false as const, reason: 'no-such-chat' as const, missing: nothing }; })
      .catch((e): SideResult => { this.#failed('side-fetch-failed', e); return { ok: false, reason: 'error', missing: nothing }; })
      .finally(() => { this.#waiting--; });
    const gone = new Promise<SideResult>((res) => { const no = (): void => res({ ok: false, reason: 'cancelled', missing: nothing }); if (signal.aborted) no(); else signal.addEventListener('abort', no, { once: true }); });
    return Promise.race([work, gone]);
  }

  // ---------------------------------------------------------------- the background
  sweep(only?: string[]): Promise<void> {
    const next = (this.#sweeping ?? Promise.resolve()).then(() => this.#sweepNow(only)).catch((e) => this.#o.log?.('side-sweep-failed', { err: String((e as Error).message).slice(0, 80) }));
    this.#sweeping = next;
    return next;
  }
  async #sweepNow(only?: string[]): Promise<void> {
    let keeps = await this.keepsOldChats(); let asked = this.#keepAsked;
    const chats = (await this.#o.chats(only)).sort((a, b) => b.lastUsedMs - a.lastUsedMs);
    const pause = (): Promise<void> => new Promise((r) => setTimeout(r, this.#o.pauseMs ?? 500));
    for (const c of chats) {
      if (this.#stop.signal.aborted) return;
      if (asked !== this.#keepAsked) { asked = this.#keepAsked; keeps = await this.keepsOldChats(); }
      // one chat that fails never stops the others
      try {
        await this.#sweepChat(c, keeps, pause);
      } catch (e) { this.#failed('side-chat-failed', e); }
    }
  }
  async #sweepChat(c: SideChat, keeps: boolean, pause: () => Promise<void>): Promise<void> {
      const mine = c.host === this.#o.self; const wide = keeps || this.#now() - c.lastUsedMs < RECENT_MS;
      let note = await this.#note(c.chat);
      if (!note && !wide) return;
      if (wide && (mine || note)) {
        const owed = await this.#withChat(c.chat, async () => { note = await this.#note(c.chat) ?? this.#fresh(c.chat); const is = this.#owe(c, note); if (is) await this.#save(note); return is; });
        // its own files, once per reply
        if (mine && !owed && note!.captured !== c.stamp && (await this.#capture(c))) await pause();
      }
      let from: string | null = null; let level: Level = 'files';
      if (note?.owes?.length) from = note.owes.find((d) => this.#o.online(d)) ?? note.owes[0];
      else if (c.host && !mine) {
        if (!wide) return;
        level = !keeps && this.#o.phone ? 'look' : 'files';
        if (note?.done && note.done.stamp === c.stamp && RANK[note.done.level] >= RANK[level] && !(await this.#gone(note)).length) return;
        from = c.host;
      }
      if (!from || ![from, c.host, this.#o.superHost(), ...(c.before ?? [])].some((d) => !!d && d !== this.#o.self && this.#o.online(d))) return;
      // a person's move or opening goes first
      while (this.#waiting > 0) await this.#turn;
      const ctl = (this.#background = new AbortController());
      const holder = from; const at = level;
      await this.#inTurn(() => this.#pull(c, holder, { level: at, signal: AbortSignal.any([ctl.signal, this.#stop.signal]) }));
      this.#background = null;
      await pause();
  }
  /** This device's runtime folders -> its own copy. True when something had changed. */
  #capture(c: SideChat): Promise<boolean> {
    return this.#withChat(c.chat, async () => {
      const note = await this.#note(c.chat) ?? this.#fresh(c.chat);
      const where = await this.#where(c.chat);
      const plans = (await entries(path.join(this.#mirror(c.chat), 'plan'))).map((e) => e.name);
      const { list, skipped } = await listSide({ chat: c.chat, roots: this.#o.roots, file: await this.#o.fileFor(c.chat), plans });
      await fsp.mkdir(this.#o.dir, { recursive: true, mode: 0o700 });
      if (where) this.#placedAs(note, where.id);
      const tasks = where?.runtime === 'claude-code' ? path.join(path.dirname(where.root), 'tasks', where.id) : null;
      // WHY the disk is only asked about where a full copy would be made: a shared-block copy or a link takes no space, and the person's own files are protected however full it is
      let low: boolean | null = null;
      // WHY a phone keeps no second copy of its own work: it can neither share blocks nor link, so each would take the space twice. It is served from the runtime's folders (#pack).
      const r = await capture(this.#chat(c.chat), list, note.recs, c.host === this.#o.self, tasks, async () => !(low ??= await this.#lowDisk()), this.#o.phone);
      await this.#lineage.flush();
      if (skipped) this.#o.log?.('side-skipped', { files: skipped });
      note.diskLow = r.noRoom > 0; note.unread = r.failed;
      if (note.diskLow) this.#o.log?.('side-disk-low');
      if (r.failed) this.#o.log?.('side-unread', { files: r.failed });
      // not marked done while something is left, so it is tried again
      note.captured = r.failed || r.noRoom ? undefined : c.stamp;
      if (list.size || note.seen) await this.#save(note);
      return r.changed > 0;
    });
  }
  async #lowDisk(): Promise<boolean> {
    const free = this.#o.freeBytes ? await this.#o.freeBytes(this.#o.dir) : await freeBytesNear(this.#o.dir).catch(() => Number.POSITIVE_INFINITY /* benign: cannot be read: a full disk still fails the write */);
    return free < await this.#keepFree();
  }
  /** What copies and downloads leave free: 20 GB, or a tenth of a smaller disk. */
  async #keepFree(): Promise<number> {
    const s = this.#o.freeBytes ? null : await fsp.statfs(this.#o.dir).catch(() => null /* benign: size unknown: the larger floor */);
    return s ? Math.min(KEEP_FREE, (s.blocks * s.bsize) / 10) : KEEP_FREE;
  }

  // ---------------------------------------------------------------- one chat from the devices that have it
  #inTurn<T>(run: () => Promise<T>): Promise<T> { const p = this.#turn.then(run); this.#turn = p.catch(() => undefined /* benign: the caller of this turn gets the failure; this copy only keeps it from blocking the next */); return p; }
  /** WHY a queue per chat: an opening, a background fetch and a copy of our own files would otherwise write the same files and the same note at once. Never held over the network. */
  #withChat<T>(chat: string, run: () => Promise<T>): Promise<T> {
    const p = (this.#queues.get(chat) ?? Promise.resolve()).then(run);
    this.#queues.set(chat, p.catch(() => undefined /* benign: the caller gets the failure; this copy only keeps it from blocking the next */));
    return p;
  }
  /** Fetch into our own copy and, for a move, an opening or a takeover (now or still owed), put it into the runtime's folders, even when not all of it could be had.
   *  Every device still owed is asked, and each stays owed until everything it announced has arrived. */
  async #pull(c: SideChat, from: string, p: Pull): Promise<SideResult> {
    const chat = c.chat;
    let owed = false;
    const note = await this.#withChat(chat, async () => {
      const n = await this.#note(chat) ?? this.#fresh(chat);
      // WHY written down before anything is asked: a stop, a crash or a device that is off leaves this behind, and the files are fetched later
      if (p.asked && from !== this.#o.self) { n.owes = [...new Set([from, ...(n.owes ?? [])])]; await this.#save(n); }
      owed = !!n.owes?.length;
      return n;
    });
    // what is already on this computer is not sent again
    await this.#capture(c);
    // WHY before anything is asked: what was fetched ahead of a move must not wait behind what was not
    if (p.moving && p.asked) await this.#placeArrived(c, note, p);
    let result: SideResult = { ok: false, reason: 'offline', missing: note.missing };
    let answered = false;
    const ask = async (source: string): Promise<boolean> => {
      if (source === this.#o.self || !this.#o.online(source)) return false;
      const r = await this.#fetch(note, c, source, p);
      if (source === from) { result = r; answered = r.ok; }
      if (r.ok) { note.owes = note.owes?.filter((d) => d !== source); note.paid = [...new Set([...(note.paid ?? []), source])]; }
      return r.ok;
    };
    const asked = new Set<string>();
    // nothing to ask `from` for: what was fetched ahead of the move is, byte for byte, what it has now
    if (p.same && p.same === await contentMark((await this.#holds(chat, splitChatId(chat)!.runtime, from)).list, splitChatId(chat)!.runtime).catch(() => null /* benign: a file went while it was read: `from` is asked */)) {
      asked.add(from); answered = true; result = { ok: true, files: 0, bytes: 0 };
      note.owes = note.owes?.filter((d) => d !== from); note.paid = [...new Set([...(note.paid ?? []), from])];
      if (note.from === from) note.missing = { ...nothing };
      await this.#withChat(chat, () => this.#save(note));
    }
    for (const source of [from, ...(note.owes ?? [])]) if (!asked.has(source) && !p.signal.aborted) { asked.add(source); await ask(source); }
    // the one named could not give everything: the device that runs the chat or the super-host may have it (they pay off no one else's debt)
    for (const source of [c.host, this.#o.superHost(), ...(c.before ?? [])]) if (!answered && source && !asked.has(source) && !p.signal.aborted) { asked.add(source); await ask(source); }
    // A move's files may come after its program has started: new ones are added under it, changed ones wait for the next open.
    if (owed && !this.#stop.signal.aborted && !(p.moving && p.signal.aborted)) {
      await this.#withChat(chat, async () => {
        try {
          // WHY who ran it last: a move's own step comes from the device that just ran it; otherwise the control log says which device the chat is on
          // the move's own step is part of the start, so the "about to start" mark is not against it
          const left = await this.#place(note, !p.moving && c.host === this.#o.self, () => this.#o.running(chat) || (!p.moving && (this.#starting.get(chat) ?? 0) > this.#now()), p.moving ? () => false : undefined, this.#helperGuard(c, p));
          if (left && result.ok) result = { ok: false, reason: 'incomplete', missing: { files: left, bytes: 0 } };
          // not all in place: the same devices are asked again, which fetches nothing already here and places the rest
          if (left) note.owes = [...new Set([from, ...(note.owes ?? [])])].filter((d) => d !== this.#o.self);
        } catch (e) {
          this.#failed('side-place-failed', e);
          result = { ok: false, reason: 'error', missing: note.missing };
        }
        await this.#save(note);
      });
    }
    return result;
  }
  async #fetch(note: Note, c: SideChat, from: string, p: Pull): Promise<SideResult> {
    const chat = c.chat; const id = splitChatId(chat)!;
    const fail = (reason: Extract<SideResult, { ok: false }>['reason']): SideResult => ({ ok: false, reason, missing: note.missing });
    const here = this.#chat(chat);
    try {
      const incoming = path.join(this.#o.dir, 'in');
      // WHY: received files leave the same room free as our own copies, except for a move the person asked for, which only has to fit. The list itself is tiny.
      const floor = p.moving ? undefined : await this.#keepFree();
      const ask = (want?: SideWant[], onProgress?: (d: number, t: number) => void) => fetchBundle({ client: this.#client, dir: incoming, from, chat, want, signal: p.signal, onProgress, freeBytes: this.#o.freeBytes, floor: want ? floor : undefined });
      const listed = await ask();
      if (!listed.ok) return fail(listed.reason);
      const listing = await readListing(listed.file); await fsp.rm(listed.file, { force: true });
      const items = listing.items.filter((i) => validKey(id.runtime, i.key) && !(i.key.startsWith('att/') && isPrivateCopyName(i.key.split('/')[3])));
      const local: SideList = await mirrorList(here.mirror, id.runtime);
      this.#seenThere(note, items);
      // up to date: taken before, unchanged there since, and still here
      const has = (i: Listed): boolean => { const s = note.seen[i.key]; return !!s && s[0] === i.size && s[1] === i.mtimeMs && local.has(i.key); };
      const needed = items.filter((i) => !has(i));
      const lack = (): { files: number; bytes: number } => {
        const left = needed.filter((i) => (p.level === 'look' ? local.get(i.key)?.size !== i.size : !has(i) || i.size > FILE_MAX));
        return { files: left.length, bytes: left.reduce((n, i) => n + Math.max(0, i.size - (local.get(i.key)?.size ?? 0)), 0) };
      };
      note.from = from; note.missing = lack(); await this.#save(note);
      if (p.level !== 'look') {
        const plan = needed.filter((i) => i.size <= FILE_MAX).map((i) => { const l = local.get(i.key); return { item: i, local: l, bytes: l && l.size <= i.size && !isRewritable(i.key) ? i.size - l.size : i.size }; });
        // helpers' work first, what names the helpers before all, then the newest used
        const rank = (k: string): number => (k === 'own/delegations.json' ? 0 : isHelperWork(k) ? 1 : 2);
        plan.sort((a, b) => rank(a.item.key) - rank(b.item.key) || (rank(a.item.key) < 2 ? b.item.mtimeMs - a.item.mtimeMs : 0));
        const total = plan.reduce((n, x) => n + x.bytes, 0); let done = 0;
        p.onProgress?.(0, total);
        for (let at = 0; at < plan.length;) {
          if (p.signal.aborted) return fail('cancelled');
          const batch = [plan[at++]]; let size = batch[0].bytes;
          const cap = p.moving && isHelperWork(batch[0].item.key) ? HELPER_BATCH_BYTES : BATCH_BYTES;
          while (at < plan.length && batch.length < MAX_SIDE_WANTS && size + plan[at].bytes <= cap && isHelperWork(plan[at].item.key) === isHelperWork(batch[0].item.key)) { size += plan[at].bytes; batch.push(plan[at++]); }
          const want: SideWant[] = [];
          for (const x of batch) {
            const tail = x.local && !isRewritable(x.item.key) ? x.local : null;   // a rewritten file is always sent whole
            want.push({ key: x.item.key, have: tail?.size ?? 0, sha: tail ? await shaOf(tail.file, tail.size) : '' });
          }
          const got = await ask(want, (d) => p.onProgress?.(done + Math.min(d, size), total));
          if (!got.ok) return fail(got.reason);
          const win: Winner = p.moving || from === c.host ? 'incoming' : c.host === this.#o.self ? 'ours' : null;
          let aside = 0;
          await this.#withChat(chat, async () => {
            const taken = new Set<string>();
            await unpackEach(got.file, async (e) => {
              // one file that cannot be written must not stop the others; it is asked for again later
              const r = await arrive(here, id.runtime, id.id, e, win).catch(() => 'failed' as const);
              if (r === 'aside') aside++;
              if (r !== 'failed') taken.add(e.key);
              await new Promise<void>((next) => setImmediate(next));
            });
            for (const x of batch) if (taken.has(x.item.key)) { note.seen[x.item.key] = [x.item.size, x.item.mtimeMs]; local.set(x.item.key, { file: '', size: x.item.size, mtimeMs: 0 }); }
            await this.#lineage.flush();
            note.missing = lack(); await this.#save(note);
          });
          await fsp.rm(got.file, { force: true });
          if (aside) this.#o.log?.('side-set-aside', { files: aside });
          // WHY as each batch lands, not at the end: the chat is running here by now, and the rest may be hours
          if (batch.some((x) => isHelperWork(x.item.key))) await this.#placeArrived(c, note, p);
          done += size; p.onProgress?.(done, total);
        }
      }
      // the holder says it is missing some itself: this device is not complete either
      const heard = listing.partial && note.missing.files === 0;
      note.hearsay = [...(note.hearsay ?? []).filter((d) => d !== from), ...(heard ? [from] : [])];
      if (heard) note.missing = { files: 1, bytes: 0 };
      const whole = note.missing.files === 0;
      // WHY only from the chat's own device: another one (the super-host) may be behind it, so the question stays open
      if (from === c.host && (whole || p.level === 'look')) note.done = { stamp: c.stamp, level: p.level };
      await this.#save(note);
      return whole ? { ok: true, files: needed.length, bytes: needed.reduce((n, i) => n + i.size, 0) } : fail('incomplete');
    } catch (e) {
      this.#o.log?.('side-fetch-failed', { err: String((e as Error).message).slice(0, 80) });
      return fail('error');
    }
  }

  async #pack(b: SideBody, file: string, signal: AbortSignal, asker: string): Promise<'no-such-chat' | 'no-room' | null> {
    const id = splitChatId(b.chat);
    const [c] = id ? await this.#o.chats([b.chat]) : [];
    if (!id || !c) return 'no-such-chat';        // only chats that are in the Mesh and not deleted
    await this.#capture(c);                      // whatever this device has of it by now
    const { list, lacks } = await this.#holds(b.chat, id.runtime, asker);
    if (b.want) {
      const need = b.want.reduce((n, w) => n + Math.max(0, (list.get(w.key)?.size ?? 0) - w.have), 0);
      const free = await (this.#o.freeBytes ?? freeBytesNear)(path.dirname(file)).catch(() => Number.POSITIVE_INFINITY /* benign: unreadable: a full disk still fails the write */);
      if (free < need + DISK_MARGIN) return 'no-room';
    }
    await packBundle(list, b.want, file, signal, lacks, async (key, f) => this.#lineage.observe(b.chat, key, await versionOfFile(key, f)));
    await this.#lineage.flush();
    return null;
  }

  /** This device's copy of what is beside a chat, as it would be sent to `asker`, and whether some of it is missing here. */
  async #holds(chat: string, runtime: RuntimeKind, asker: string): Promise<{ list: SideList; lacks: boolean; note: Note | null }> {
    const note = await this.#note(chat);
    const list = await mirrorList(this.#mirror(chat), runtime);
    if (this.#o.phone) {
      const own = await listSide({ chat, roots: this.#o.roots, file: await this.#o.fileFor(chat), plans: (await entries(path.join(this.#mirror(chat), 'plan'))).map((e) => e.name) });
      for (const [key, f] of own.list) if (!list.has(key)) list.set(key, f);
    }
    for (const [key, rec] of Object.entries(note?.recs ?? {})) { const f = list.get(key); if (f && rec.del && rec.v === await versionOfFile(key, f.file)) list.delete(key); }
    // says it lacks something, unless only a device not heard from for a month could supply it
    // WHY not what the asker owes us, nor what we only have on another's word: passed on, two devices told each other "a file is missing" for ever with nothing to give
    const unsure = (d: string): boolean => d !== asker && !note?.hearsay?.includes(d);
    const lacks = !!note && (!!note.owes?.some(unsure) || (note.missing.files > 0 && (!note.from || unsure(note.from)))) && !(note.since && this.#now() - note.since > GIVE_UP_MS && ![note.from, ...(note.owes ?? [])].some((d) => !!d && this.#o.online(d)));
    return { list, lacks: lacks || !!note?.diskLow || !!note?.unread, note };
  }

  async #where(chat: string): Promise<Where | null> {
    const p = splitChatId(chat); if (!p) return null;
    const root = this.#o.roots.find((r) => r.runtime === p.runtime); if (!root) return null;
    const file = await this.#o.fileFor(chat);
    const folder = file ? path.basename(path.dirname(file)) : await this.#o.folderFor(chat);
    return folder && safeFolder(folder) ? { runtime: p.runtime, id: file ? path.basename(file, '.jsonl') : p.id, root: root.dir, folder } : null;
  }
  #mirror(chat: string): string { return path.join(this.#o.dir, 'files', sideChatDir(chat)); }
  #chat(chat: string): ChatPlace { return { cleaned: this.#cleaned, copiesOnly: this.#o.copiesOnly, chat, mirror: this.#mirror(chat), aside: path.join(this.#o.dir, 'aside', sideChatDir(chat)), lineage: this.#lineage }; }

  get #clock(): Clock { return this.#o.clock ?? realClock; }
  #now(): number { return this.#clock.now(); }
  #noteFile(chat: string): string { return path.join(this.#o.dir, 'notes', `${sideChatDir(chat)}.json`); }
  /** One object per chat, shared by everyone who changes it, so no change is written over by an older picture. */
  #fresh(chat: string): Note { const n: Note = { chat, from: null, seen: {}, missing: { files: 0, bytes: 0 }, recs: {} }; this.#notes.set(chat, n); return n; }
  async #note(chat: string): Promise<Note | null> {
    // WHY filtered on every read: a device removed from the set never answers, and would be owed for ever
    const have = this.#notes.get(chat); if (have !== undefined) return this.#stillMembers(have);
    const read = await fsp.readFile(this.#noteFile(chat), 'utf8').then((s) => JSON.parse(s) as Note).catch(() => null /* benign: none, or unreadable: asked again from the start */);
    const now = this.#notes.get(chat); if (now) return now;
    const note = read && read.chat === chat && read.seen && read.missing ? { ...read, recs: read.recs ?? {} } : null;
    this.#notes.set(chat, note);
    return this.#stillMembers(note);
  }
  #stillMembers(note: Note | null): Note | null {
    if (note?.owes) note.owes = note.owes.filter((d) => this.#o.isMember(d));
    if (note?.from && !this.#o.isMember(note.from)) { note.from = null; note.missing = { ...nothing }; }
    return note;
  }
  /** test seam: what this device has noted about a chat */
  noted(chat: string): Promise<Readonly<Note> | null> { return this.#note(chat); }
  #saving: Promise<unknown> = Promise.resolve();
  #save(note: Note): Promise<void> {
    if (note.owes?.length || note.missing.files > 0) note.since ??= this.#now(); else delete note.since;
    const run = this.#saving.then(async () => {
      await fsp.mkdir(path.dirname(this.#noteFile(note.chat)), { recursive: true, mode: 0o700 });
      await writeFileDurable(this.#noteFile(note.chat), Buffer.from(JSON.stringify(note)));
    });
    this.#saving = run.catch(() => undefined /* benign: the caller gets the failure */);
    return run;
  }
}
