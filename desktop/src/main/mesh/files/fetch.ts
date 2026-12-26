// "Copy this chat's project to this device": the two ends of the conversation between devices (the frames are in fetch-wire.ts). The job around it (where the copy
// goes, space, temp folder, import, publishing) is fetcher.ts.
//
// THE HOLDER (the device that has the project) answers three things, each for a CURRENT member of the set only:
//   probe  "do you have this chat's project, how big is it, what stays behind?"  Computed asynchronously, bounded in time and entries, and stopped by `end` (cancel) or by a timer.
//   begin  "send it": the project's whole history is cut into ONE file on this device, its SHA-256 taken, and its size and hash handed back.
//   get    "piece N": read from that file and sent. The file is deleted at `end` (the downloader finished or a person pressed Stop), and is otherwise KEPT (with a small index) for the same device to continue from:
//          after an idle time, when this device stops, or when the downloader's link was cut. A kept file expires after `retainMs` (12 hours), is handed out again only to the same device for the same head
//          (its SHA-256 is checked first), and leftovers nobody can claim are removed at start and at the next `begin`.
// THE CLIENT (the device that wants it) asks, then pulls the pieces itself in a small window, asks again for one that did not come, and says `end` when done or stopped on purpose. After a CUT it says nothing,
// keeps the pieces that arrived and, when the holder is back, asks again and pulls only the missing pieces (fetcher.ts).
//
// NOTHING IS STORED BY THE RELAY: every frame here is live (link.sendLive); see fetch-wire.ts. The downloader's own SHA-256 check of the whole file is what makes continuing safe: a wrong guess can only waste time.
import { sideChatDir } from '../old-chats-size';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { createHash, randomBytes } from 'crypto';
import type { CborValue } from '../crypto/cbor';
import { writeFileDurable } from '../fs-durable';
import { PIECE_SIZES, type BulkPace, type PaceTicket } from '../bulk-pace';
import type { MeshProject } from './project';
import { findStays, freeBytesNear } from './fetch-place';
import { surveyFolder, type Survey } from './survey';
import { CarrierGit } from './git-run';
import {
  FETCH_CHUNK_BYTES, FETCH_CHUNK_MAX, FETCH_MAX_BYTES, MAX_PARTS, KIND_FETCH_BEGIN, KIND_FETCH_CHUNK, KIND_FETCH_END, KIND_FETCH_GET, KIND_FETCH_HEAD, KIND_FETCH_WORKING, KIND_FETCH_INFO, KIND_FETCH_PROBE, GROUP_FETCH,
  beginBody, chunkBody, endBody, getBody, headBody, infoBody, parseBeginBody, parseChunkBody, parseEndBody, parseGetBody, parseHeadBody, parseInfoBody, parseProbeBody, parseWorkingBody, probeBody, workingBody,
  type HeadBody, type HolderRefusal, type InfoBody, type CannotShareWhy,
  KIND_FETCH_LIST, KIND_FETCH_LISTED, listBody, listedBody, parseListBody, parseListedBody, type ListedProject,
  KIND_FETCH_SIDE, parseSideBody, sideBody, type SideBody, type SideWant,
} from './fetch-wire';

export interface FetchLink {
  sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer; bulk?: boolean }): boolean;
  /** Milliseconds until the link has room for more bulk pieces (0: now). Absent: no limit. */
  roomInMs?(to?: string): number;
  /** Is this device on a live same-wifi link right now? Absent: no. */
  directTo?(deviceHex: string): boolean;
  /** How many file bytes may be under way to or from that device (bulk-pace.ts). Absent: no limit. */
  pace?(way: 'in' | 'out', deviceHex: string): BulkPace;
}
export interface FetchFrame { header: { kind: string; from: Buffer }; body: unknown }
const HEX32 = /^[0-9a-f]{32}$/;
const newId = (): string => randomBytes(12).toString('hex');
const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((res) => {
  if (signal?.aborted) return res();
  const t = setTimeout(() => { signal?.removeEventListener('abort', done); res(); }, ms);
  const done = (): void => { clearTimeout(t); res(); };
  signal?.addEventListener('abort', done, { once: true });
});

// ================================================================== THE HOLDER ===========================================================

export interface HeldProject { id: string; project: MeshProject; folder: string; name: string }
export interface HolderPort {
  /** The project of `chat` on this device when it is shared with the other devices; else the named reason. */
  projectOfChat(chat: string): Promise<HeldProject | 'no-such-chat' | 'no-project' | 'not-shared'>;
  projectById(id: string): HeldProject | null;
  /** Every project this device shares (a kept copy is looked for in each). */
  allProjects(): HeldProject[];
  /** When the person last used this folder here (ms), if known. */
  usedAt?(folder: string): number | undefined;
  /** The numbers on that folder's row here; undefined when not counted yet. */
  counts?(folder: string): Promise<{ files: number; more?: true; chats: number } | undefined>;
  /** The chat's project on THIS device when it is NOT shared yet and may be: its REAL folder, name and the id it would get (nothing is written or registered); or why not (`cannot-share`: this device will not share that folder). */
  /** For a project that IS shared here: would the share guard still allow sharing it for this chat? Null when yes; else why not (the same answer the later request gets). Writes nothing. */
  heldRefusal?(chat: string, held: HeldProject): Promise<CannotShareWhy | null>;
  unsharedOfChat(chat: string): Promise<{ id: string; folder: string; name: string } | HolderRefusal | { refusal: 'cannot-share'; why: CannotShareWhy }>;
  /** Register that folder for sharing under `id` (the same step as sharing it any other way: hidden history, first snapshot) and hand back the project. The id is NOT remembered yet (`keep`); registering twice gives the same project. */
  share(folder: string, id: string): Promise<HeldProject>;
  /** Remember the id for good (the first copy was prepared, so the sharing is real and is registered again at every start). */
  keep(folder: string, id: string): Promise<void>;
  /** Undo `share` completely (no longer registered, not remembered): used when the first copy could not be prepared. */
  unshare(folder: string): Promise<void>;
}
export interface HolderOptions {
  link: FetchLink; isMember(deviceHex: string): boolean; port: HolderPort;
  /** Is that device connected right now? Absent: assumed yes. A piece waits for room only while it is. */
  online?(deviceHex: string): boolean;
  /** This device's home folder (told to the other device so it can place the copy at the same place relative to its own home). */
  home: string;
  /** How long a prepared copy waits with nobody asking for pieces before it is removed. */
  idleMs?: number;
  /** How long a prepared copy is kept for the same device to continue (default 12 hours). */
  retainMs?: number;
  now?: () => number;
  /** Test seam: the limits of the look at a folder that is not shared yet (default 200,000 entries, 15 seconds). */
  survey?: { maxVisited?: number; budgetMs?: number; largeBytes?: number };
  /** A folder of this app's own where the throw-away git folder of a look is made (never inside a project). Default: the system's temporary folder. */
  workDir?: string;
  /** Test seam: the room free near a path. Default: the real, async statfs. */
  freeBytes?: (near: string) => Promise<number>;
  log?: (event: string, fields?: Record<string, string | number>) => void;
  /** Set ONLY for the holder of a chat's side files (mesh/side-files): it then answers `side`, `get` and `end` and nothing else (the project holder answers the rest). `pack` writes one bundle to `file`. */
  side?: { dir: string; pack(body: SideBody, file: string, signal: AbortSignal, asker: string): Promise<HolderRefusal | null> };
}
interface Transfer { sender: string; req: string; /** null: a side-files bundle, never kept after a transfer (it is made again, byte for byte, from the files) */ project: MeshProject | null; file: string; total: number; sha: Buffer; tip: string; count: number; timer: ReturnType<typeof setTimeout> | null; ctl: AbortController }

// WHY a prepared copy is KEPT for a while after the other device stops asking for pieces (instead of deleted at once): "turn off the phone half way" must continue, and the pieces already received only
// fit the SAME file. A fresh cut of the same history is not guaranteed to be byte-identical, so the file itself is kept (one per project, with a small index beside it) and handed out again
// when the same device asks again for the same head. The receiver verifies the whole file's SHA-256 at the end either way, so a wrong guess here can only waste time, never publish a wrong copy.
const KEPT_INDEX = 'fetch-kept.json';
interface Kept { id: string; /** the request id of the transfer that was kept: a person's Stop names this one */ req: string; tip: string; count: number; total: number; sha: string; sender: string; at: number }
async function readKept(dir: string): Promise<Kept | null> {
  let raw: string;
  try { raw = await fs.promises.readFile(path.join(dir, KEPT_INDEX), 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
  try {
    const k = JSON.parse(raw) as Kept;
    return typeof k.id === 'string' && /^[A-Za-z0-9]+$/.test(k.id) && typeof k.req === 'string' && typeof k.tip === 'string' && typeof k.sha === 'string' && typeof k.sender === 'string' && Number.isSafeInteger(k.total) && Number.isSafeInteger(k.at) && Number.isSafeInteger(k.count) ? k : null;
  } catch { /* benign: an unreadable index means nothing is kept; the leftovers are swept */ return null; }
}
/** Remove `p` only when it is an ordinary file (never a link, never a folder): a name that looks like ours but is not our file is left exactly as it is. */
async function removeIfPlainFile(p: string): Promise<boolean> {
  const st = await fs.promises.lstat(p).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
  if (!st || !st.isFile()) return false;
  await fs.promises.unlink(p); return true;
}
async function dropKept(dir: string, k: Kept | null): Promise<void> {
  if (k) await removeIfPlainFile(path.join(dir, `fetch-${k.id}.bundle`));
  await removeIfPlainFile(path.join(dir, KEPT_INDEX));
}

/**
 * WHY a lookup is bounded (review round 2): the holder asks the app which project a chat belongs to, and an answer that never comes left the request counted as running for ever, until the holder answered "busy" to
 * everyone. The wait ends when the request is cancelled, or after `ms` (the request's own time limit); the caller's cleanup then runs as for any other failure. The lookup itself is not stopped (it cannot be); only the wait is.
 */
function bounded<T>(work: Promise<T>, signal: AbortSignal, ms = 60_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); };
    const onAbort = (): void => { stop(); reject(new Error('lookup-cancelled')); };
    const timer = setTimeout(() => { stop(); reject(new Error('lookup-timed-out')); }, ms);
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then((v) => { stop(); resolve(v); }, (e) => { stop(); reject(e); });
  });
}
export class FetchHolder {
  readonly #o: HolderOptions;
  readonly #answers = new Map<string, { body: CborValue; kind: string; at: number }>();
  readonly #running = new Map<string, AbortController>();   // key: `${sender}:${id}` of a probe or a begin that is being worked on
  readonly #keptTimers = new Map<string, ReturnType<typeof setTimeout>>();   // per project folder: when its kept copy expires
  readonly #transfers = new Map<string, Transfer>();          // key: `${sender}:${id}`
  readonly #preparing = new Set<string>();                    // folders being shared for the first time right now
  readonly #claims = new Map<string, number>();               // per project folder: how many requests are using it right now (a registration is undone only when the last one lets go)
  constructor(o: HolderOptions) { this.#o = o; }
  /** Work in progress right now (a probe is computing or a copy is prepared). Tests and shutdown read it. */
  active(): number { return this.#running.size + this.#transfers.size; }

  private send(to: string, kind: string, body: CborValue): boolean { return this.#o.link.sendLive({ group: GROUP_FETCH, kind, body, to: Buffer.from(to, 'hex') }); }

  async onFrame(f: FetchFrame): Promise<void> {
    const sender = f.header.from.toString('hex');
    if (!HEX32.test(sender) || !this.#o.isMember(sender)) return;       // WHY silent: a removed or unknown device gets nothing, not even a refusal to learn from
    const kind = f.header.kind;
    if (kind === KIND_FETCH_SIDE) return this.#o.side ? this.side(sender, parseSideBody(f.body)) : undefined;
    if (this.#o.side && kind !== KIND_FETCH_GET && kind !== KIND_FETCH_END) return;
    if (kind === KIND_FETCH_LIST) {
      const b = parseListBody(f.body);
      // WHY every paired device (they are all the person's own): a shared project is listed everywhere and can be turned on from any of them
      return this.listFor(sender, b.id);
    }
    if (kind === KIND_FETCH_PROBE) { const b = parseProbeBody(f.body); return this.probe(sender, b); }
    if (kind === KIND_FETCH_BEGIN) { const b = parseBeginBody(f.body); return this.begin(sender, b); }
    if (kind === KIND_FETCH_GET) return this.get(sender, parseGetBody(f.body));
    if (kind === KIND_FETCH_END) { this.end(sender, parseEndBody(f.body).id); return; }
    // info / head / chunk are answers: a holder ignores them
  }

  private async listFor(sender: string, id: string): Promise<void> {
    const projects = await Promise.all(this.#o.port.allProjects().map(async (h) => ({ id: h.id, name: h.name, folder: h.folder, used: this.#o.port.usedAt?.(h.folder), ...(await this.#o.port.counts?.(h.folder)) })));
    this.send(sender, KIND_FETCH_LISTED, listedBody({ id, projects }));
  }

  /** A repeated request (the asker did not get the answer) is answered from memory, never worked out twice. */
  private repeat(sender: string, id: string, kind: string): boolean {
    const k = `${sender}:${id}`; const a = this.#answers.get(k);
    if (a && a.kind === kind) { this.send(sender, a.kind, a.body); return true; }
    return this.#running.has(k) || this.#transfers.has(k);
  }
  private remember(sender: string, id: string, kind: string, body: CborValue): void {
    this.#answers.set(`${sender}:${id}`, { kind, body, at: Date.now() });
    if (this.#answers.size > 50) this.#answers.delete(this.#answers.keys().next().value as string);
    this.send(sender, kind, body);
  }

  /** WHY (slow holder): a repeat of a question that is still being worked out (no answer in memory yet) is answered with "still working", so the asker keeps waiting instead of giving up on a slow computer. Sent only while the work is really running. */
  private stillWorking(sender: string, id: string): void {
    if (this.#answers.has(`${sender}:${id}`)) return;
    this.send(sender, KIND_FETCH_WORKING, workingBody({ id }));
  }
  private async probe(sender: string, b: { id: string; chat: string }): Promise<void> {
    if (this.repeat(sender, b.id, KIND_FETCH_INFO)) { this.stillWorking(sender, b.id); return; }
    // WHY joined (fourth live run, E3): a person's popup asks again every few seconds with a NEW id while the holder, just started and busy, is still working out the first answer; each ask started the same slow work again (up to the limit of four, then "busy"). A repeat ask for the same chat from the same device now waits for the work in flight and is answered by it.
    const ck = `${sender}:${b.chat}`; const flying = this.#probing.get(ck);
    if (flying) { flying.ids.add(b.id); this.stillWorking(sender, b.id); return; }
    const k = `${sender}:${b.id}`; const ctl = new AbortController();
    if (this.#running.size >= 4) { this.remember(sender, b.id, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'busy' })); return; }
    this.#probing.set(ck, { orig: b.id, ids: new Set() });
    this.#running.set(k, ctl);
    // WHY a time limit of its own: the answer is only useful while the person watches the confirmation. Two looks through the folder fit in it (LOOK_MAX_MS), and it ends before the asker gives up (ask: 120 s)
    const timer = setTimeout(() => ctl.abort(), 110_000);
    try {
      const r = await bounded(this.#o.port.projectOfChat(b.chat), ctl.signal);
      if (r === 'not-shared') return await this.probeUnshared(sender, b, ctl.signal);
      if (typeof r === 'string') return this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: r }));
      // WHY the share guard is asked here too (live run 9): a project that is already shared on this device, but that no chat ever really ran in (here), was offered with a size; the refusal only came after the person pressed the button. The later check stays.
      const refused = await this.#o.port.heldRefusal?.(b.chat, r);
      if (refused) return this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'cannot-share', why: refused }));
      const offer = await r.project.offer(ctl.signal);
      if (!offer.head) return this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'no-project' }));
      if (offer.issues.length) return this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'unsafe-files' }));
      const stays = await findStays(r.folder, { oversize: offer.oversize, signal: ctl.signal });
      this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: true, project: r.id, name: r.name, folder: r.folder, home: this.#o.home, tip: offer.head, files: offer.files, bytes: offer.bytes, largeBytes: offer.largeBytes, historyBytes: offer.historyBytes, stays: stays.stays, staysTotal: stays.total, staysCut: stays.cut, shared: true }));
    } catch (e) {
      // a cancel (end) or the time limit: nothing is answered, the asker's own wait ends; anything else is named `error`
      if (!ctl.signal.aborted) { this.#o.log?.('fetch-probe-failed', { err: String((e as Error).message).slice(0, 80) }); this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'error' })); }
    } finally { clearTimeout(timer); this.#running.delete(k); this.#probing.delete(ck); }
  }
  readonly #probing = new Map<string, { orig: string; ids: Set<string> }>();   // `${sender}:${chat}` -> the ids of repeat asks that wait for the work in flight
  /** Answer a probe, and every repeat ask that joined it meanwhile (the same answer under its own id). */
  private reply(sender: string, b: { id: string; chat: string }, kind: string, body: CborValue): void {
    this.remember(sender, b.id, kind, body);
    for (const id of this.#probing.get(`${sender}:${b.chat}`)?.ids ?? []) this.remember(sender, id, kind, { ...(body as Record<string, CborValue>), id });
  }

  /**
   * The project is on this device but not shared yet (the person turns sync on from the OTHER device, so nothing was shared here beforehand). The facts come from a look at the folder by the rules the first
   * snapshot will use (survey.ts): nothing is registered and nothing is written into the person's project. The history size is a guess (as large as the files, an upper bound), so the answer says `approx`.
   * A project that could not be copied (too large to look at, files that are refused) is answered as such HERE, so the confirmation never says "fine" for it.
   */
  private async probeUnshared(sender: string, b: { id: string; chat: string }, signal: AbortSignal): Promise<void> {
    const u = await this.#o.port.unsharedOfChat(b.chat);
    if (typeof u === 'string') { this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: u })); return; }
    if ('refusal' in u) { this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: u.refusal, why: u.why })); return; }
    const refusal = await this.surveyRefusal(u.folder, signal);
    if (refusal.reason) { this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: refusal.reason })); return; }
    const look = refusal.look!;
    // WHY the same two checks as the real start (live run 10: "Enable sync for this project" was offered and pressing it did nothing): a project the start would refuse for room on this disk, or for size, is refused here, so the confirmation never says "fine" for it
    if (look.bytes > FETCH_MAX_BYTES) { this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'too-large' })); return; }
    const free = await (this.#o.freeBytes ?? freeBytesNear)(u.folder).catch(() => Number.POSITIVE_INFINITY /* benign: free space cannot be read, so the start's own check decides */);
    if (free < Math.ceil(look.bytes * 1.1) + 1_000_000) { this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'no-room' })); return; }
    // what stays behind: secrets and generated folders by the cheap walk, over-size files from the look
    const walk = await findStays(u.folder, { oversize: [], signal, ...this.#o.survey });
    const over = look.stays.filter((s) => s.why === 'over-cap');
    this.reply(sender, b, KIND_FETCH_INFO, infoBody({ id: b.id, ok: true, project: u.id, name: u.name, folder: u.folder, home: this.#o.home, tip: '0'.repeat(40), files: look.files, bytes: look.bytes, largeBytes: look.largeBytes, historyBytes: look.bytes, stays: [...walk.stays, ...over].slice(0, 100), staysTotal: walk.total + over.length, staysCut: walk.cut, approx: true }));
  }
  /** The look at a folder that is not shared yet, as a refusal when the first snapshot of it would not be copied (too large to look at, files that are refused, nothing to copy). */
  private async surveyRefusal(folder: string, signal: AbortSignal): Promise<{ reason: HolderRefusal | null; look?: Survey }> {
    const look = await surveyFolder(folder, { workDir: this.#o.workDir ?? path.join(os.tmpdir(), 'yc-survey'), signal, ...this.#o.survey });
    // WHY too-large when the look was cut: the same limits as every probe (LOOK_MAX_ENTRIES, LOOK_MAX_MS); a project that does not fit them is not copied
    if (look.cut) return { reason: 'too-large' };
    if (look.issues.length) return { reason: 'unsafe-files' };
    if (look.files === 0) return { reason: 'no-project' };
    return { reason: null, look };
  }

  private async begin(sender: string, b: { id: string; project: string; chat: string; repo?: boolean; have?: string }): Promise<void> {
    if (this.repeat(sender, b.id, KIND_FETCH_HEAD)) return;
    const k = `${sender}:${b.id}`; const ctl = new AbortController();
    const refuse = (reason: HolderRefusal, nums: { need?: number; free?: number; why?: CannotShareWhy } = {}): void => this.remember(sender, b.id, KIND_FETCH_HEAD, headBody({ id: b.id, ok: false, reason, ...nums }));
    // WHY the limit and the claim come FIRST (before anything is shared): two requests that arrive together must not both start sharing the same folder, and a busy device shares nothing new
    if (this.#running.size >= 4) return refuse('busy');
    this.#running.set(k, ctl);
    // WHY a separate, simpler path: the second step of a first copy carries the project's OWN git repository (commits, branches), which the carrier never moves (git's folder is never synced). The folder is already shared here.
    if (b.repo) { try { await this.beginRepo(sender, b, k, ctl, refuse); } finally { this.#running.delete(k); } return; }
    let file: string | null = null; let sharedHere: HeldProject | null = null; let sharedId = ''; let kept = false; let preparing: string | null = null; let claimed: string | null = null;
    try {
      // WHY the chat must name this very project: a request for a project by its id alone would hand any shared project to any paired device that guessed an id; the chat is what the person is continuing
      let held = this.#o.port.projectById(b.project);
      const named = await bounded(this.#o.port.projectOfChat(b.chat), ctl.signal);
      if (!held && named === 'not-shared') {
        // WHY it is shared HERE, now: the person pressed "turn on sync" on another of their devices, and that is the whole opt-in; nothing has to be done on this one first. Only the project the named chat belongs to, only
        // when it is a folder this device is willing to share, and only if the id the other device asked for is the one this folder has.
        const u = await this.#o.port.unsharedOfChat(b.chat);
        if (typeof u === 'string') return refuse(u);
        if ('refusal' in u) return refuse(u.refusal, { why: u.why });
        if (u.id !== b.project) return refuse('not-shared');
        // one first-time sharing of a folder at a time (a second asker waits as for any busy project)
        if (this.#preparing.has(u.folder)) return refuse('busy');
        this.#preparing.add(u.folder); preparing = u.folder;
        // WHY the whole look BEFORE anything is registered: sharing writes a hidden history into the person's folder; a project that would only be refused afterwards must not get one
        const r = await this.surveyRefusal(u.folder, ctl.signal);
        if (r.reason) return refuse(r.reason);
        try { held = await this.#o.port.share(u.folder, u.id); sharedHere = held; sharedId = u.id; }
        catch (e) { this.#o.log?.('fetch-share-failed', { err: String((e as Error).message).slice(0, 80) }); return refuse('error'); }
        // WHY checked again after the (slow) sharing: the other device may have been removed from the set meanwhile, and nothing more is told to a removed device (the sharing is undone below)
        if (!this.#o.isMember(sender)) return;
      } else if (typeof named === 'string' && named !== 'not-shared') return refuse(named);   // WHY by name: a chat this device does not know is not "not shared"
      else if (!held || typeof named === 'string' || named.id !== b.project) return refuse('not-shared');
      // WHY a folder that another request is still sharing for the first time is busy, and every request that uses a folder counts as a claim: undoing a registration must never pull it out from under a request that is using it
      if (this.#preparing.has(held.folder) && preparing !== held.folder) return refuse('busy');
      this.#claims.set(held.folder, (this.#claims.get(held.folder) ?? 0) + 1); claimed = held.folder;
      // WHY the SAME device asking again takes over its own earlier transfer (it was cut and the asker came back before the idle drop): that transfer is kept, not refused as busy
      for (const [ok2, t] of [...this.#transfers]) if (t.project === held.project && t.sender === sender) await this.drop(ok2, true);
      // WHY one copy per project at a time: each is a whole copy of the history on this disk
      if ([...this.#transfers.values()].some((t) => t.project === held.project)) return refuse('busy');
      file = path.join(held.project.outDir, `fetch-${b.id}.bundle`); this.#beingMade.add(file);   // named before it exists, kept until this request is over
      await fs.promises.mkdir(held.project.outDir, { recursive: true, mode: 0o700 });
      await this.sweepLeftovers(held.project.outDir, held.project.liveOutFiles());
      // the same checks as the probe, again: the project may have changed since it was asked about
      const offer = await held.project.offer(ctl.signal);
      if (!offer.head) return refuse('no-project');
      if (offer.issues.length) return refuse('unsafe-files');
      // WHY the sharing becomes permanent only now: the first snapshot is whole and clean, so this really is a project that can be copied (a failure before this point leaves no trace to register again at the next start)
      if (sharedHere && !kept) {
        await this.#o.port.keep(sharedHere.folder, sharedId); kept = true;
        // WHY open to other askers from here: the sharing is real now, so another request may use it (and its claim keeps it alive if this one is cancelled); until now it was busy
        if (preparing) { this.#preparing.delete(preparing); preparing = null; }
      }
      // a copy kept for this very device and this very head is handed out again, byte for byte (checked against its recorded SHA-256 first)
      const kept0 = await readKept(held.project.outDir);
      if (kept0 && kept0.sender === sender && kept0.tip === offer.head) {
        const keptFile = path.join(held.project.outDir, `fetch-${kept0.id}.bundle`);
        const same = await fs.promises.stat(keptFile).then((s) => s.size === kept0.total, () => false /* benign: the file is gone, so nothing is reused */)
          && (await sha256OfFile(keptFile, ctl.signal)).toString('hex') === kept0.sha;
        if (same) {
          await fs.promises.rm(path.join(held.project.outDir, KEPT_INDEX), { force: true });
          const sha = Buffer.from(kept0.sha, 'hex');
          // the file keeps its old name; this transfer is keyed by the NEW request id
          const t: Transfer = { sender, req: b.id, project: held.project, file: keptFile, total: kept0.total, sha, tip: kept0.tip, count: kept0.count, timer: null, ctl };
          this.#transfers.set(k, t); this.touch(k);
          this.remember(sender, b.id, KIND_FETCH_HEAD, headBody({ id: b.id, ok: true, total: kept0.total, sha, tip: kept0.tip, count: kept0.count }));
          return;
        }
      }
      if (kept0) await dropKept(held.project.outDir, kept0);      // another device, another head, or damaged: it is of no use any more
      // WHY the room is checked before the bundle is written: the bundle is about as large as the history, and a disk that fills up under the owner's own work is worse than a refusal with numbers
      const need = Math.ceil(offer.historyBytes * 1.1) + 1_000_000; const free = await (this.#o.freeBytes ?? freeBytesNear)(held.project.outDir);
      if (free < need) return refuse('no-room', { need, free });
      const cut = await held.project.cutWholeBundle(file, ctl.signal);
      const total = (await fs.promises.stat(file)).size;
      if (total === 0 || total > FETCH_MAX_BYTES) { await fs.promises.rm(file, { force: true }); return refuse('too-large'); }
      const sha = await sha256OfFile(file, ctl.signal);
      const t: Transfer = { sender, req: b.id, project: held.project, file, total, sha, tip: cut.tip, count: cut.count, timer: null, ctl };
      this.#transfers.set(k, t); this.touch(k);
      this.remember(sender, b.id, KIND_FETCH_HEAD, headBody({ id: b.id, ok: true, total, sha, tip: cut.tip, count: cut.count }));
    } catch (e) {
      if (file) await fs.promises.rm(file, { force: true });
      if (!ctl.signal.aborted) { this.#o.log?.('fetch-begin-failed', { err: String((e as Error).message).slice(0, 80) }); refuse('error'); }
    } finally {
      if (file) this.#beingMade.delete(file);
      this.#running.delete(k);
      if (claimed) { const n = (this.#claims.get(claimed) ?? 1) - 1; if (n > 0) this.#claims.set(claimed, n); else this.#claims.delete(claimed); }
      // WHY undone completely: a sharing that was started for this request and never became real (refused, failed, the asker left) must not be registered again at the next start
      // and also when the asker CANCELLED before a single piece was prepared for it (the registration was made solely for this request, so nothing else depends on it)
      const cancelledEarly = sharedHere !== null && kept && ctl.signal.aborted && ![...this.#transfers.values()].some((t) => t.project === sharedHere!.project);
      // (and only when no OTHER request uses the folder: its claim keeps the registration)
      const usedByOthers = sharedHere !== null && (this.#claims.get(sharedHere.folder) ?? 0) > 0;
      if (sharedHere && (!kept || cancelledEarly) && !usedByOthers) await this.#o.port.unshare(sharedHere.folder).catch((e) => this.#o.log?.('fetch-unshare-failed', { err: String((e as Error).message).slice(0, 80) }));
      // WHY released only now: while the sharing is being undone, another request for the same folder must wait (busy), not find a project that is going away
      if (preparing) this.#preparing.delete(preparing);
    }
  }

  private async side(sender: string, b: SideBody): Promise<void> {
    if (this.repeat(sender, b.id, KIND_FETCH_HEAD)) { this.stillWorking(sender, b.id); return; }
    const k = `${sender}:${b.id}`; const ctl = new AbortController();
    const refuse = (reason: HolderRefusal): void => this.remember(sender, b.id, KIND_FETCH_HEAD, headBody({ id: b.id, ok: false, reason }));
    // WHY one bundle per asking device: each is up to 256 MB of this disk, and an asker only ever wants one at a time
    if (this.#running.size >= 4 || [...this.#running.keys()].some((r) => r.startsWith(`${sender}:`))) return refuse('busy');
    this.#running.set(k, ctl);
    // WHY a folder per chat: deleting from one chat removes what was prepared for it, and nothing of another chat's
    const dir = path.join(this.#o.side!.dir, sideChatDir(b.chat));
    const file = path.join(dir, `fetch-${b.id}.bundle`);
    try {
      for (const [other, t] of [...this.#transfers]) if (t.sender === sender) await this.drop(other);
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      const no = await this.#o.side!.pack(b, file, ctl.signal, sender);
      if (no) { await fs.promises.rm(file, { force: true }); return refuse(no); }
      const total = (await fs.promises.stat(file)).size;
      const sha = await sha256OfFile(file, ctl.signal);
      this.#transfers.set(k, { sender, req: b.id, project: null, file, total, sha, tip: '0'.repeat(40), count: 1, timer: null, ctl }); this.touch(k);
      this.remember(sender, b.id, KIND_FETCH_HEAD, headBody({ id: b.id, ok: true, total, sha, tip: '0'.repeat(40), count: 1 }));
    } catch (e) {
      await fs.promises.rm(file, { force: true });
      if (!ctl.signal.aborted) { this.#o.log?.('fetch-side-failed', { err: String((e as Error).message).slice(0, 80) }); refuse('error'); }
    } finally { this.#running.delete(k); }
  }

  /**
   * The project's own git repository, cut once as a bundle (`git bundle create --all`). It only READS the repository (git's own bundle command writes the new file, never the repository), and the bundle
   * goes through the same pieces, checksum and cleanup as a first copy. Nothing arrives in the receiver's folder until the receiver has checked it (fetcher.ts). Refused as `no-project` when there is no ordinary
   * `.git` folder or it has no commit yet, which the receiver takes as "nothing to copy".
   */
  private async beginRepo(sender: string, b: { id: string; project: string; chat: string; have?: string }, k: string, ctl: AbortController, refuse: (r: HolderRefusal) => void): Promise<void> {
    const held = this.#o.port.projectById(b.project);
    const named = await bounded(this.#o.port.projectOfChat(b.chat), ctl.signal);
    // WHY the same rule as a file copy: the chat must name this very project
    if (!held || typeof named === 'string' || named.id !== b.project) return refuse('not-shared');
    const gitDir = path.join(held.folder, '.git');
    const st = await fs.promises.lstat(gitDir).catch(() => null /* benign: no .git here = nothing to copy */);
    if (!st || !st.isDirectory() || st.isSymbolicLink()) return refuse('no-project');
    if ([...this.#transfers.values()].some((t) => t.project === held.project)) return refuse('busy');
    await fs.promises.mkdir(held.project.outDir, { recursive: true, mode: 0o700 });
    const file = path.join(held.project.outDir, `fetch-${b.id}.bundle`); this.#beingMade.add(file);
    try {
      const git = new CarrierGit({ gitDir, cwd: held.folder, timeoutMs: 6 * 60 * 60 * 1000 });
      const head = (await git.run(['rev-parse', '-q', '--verify', 'HEAD'], { ok: true, signal: ctl.signal })).out.trim();
      if (!/^[0-9a-f]{40}$/.test(head)) return refuse('no-project');
      // WHY the content is sent once (owner: "halve the first copy"): the files already arrived in the first copy, and git history repeats them. Everything reachable from the tip the asker holds is left out of
      // this pack; the asker has those objects and reads them from where they are (fetcher.ts). Any trouble here and the whole bundle is sent instead (slower, never wrong).
      let thin = false;
      if (b.have) { try { thin = await this.makeThinBundle(git, held.project, b.have, file, ctl.signal); } catch (e) { this.#o.log?.('fetch-repo-thin-failed', { err: String((e as Error).message).slice(0, 80) }); await fs.promises.rm(file, { force: true }); } }
      // WHY named refs and not --all: --all also packs stashes and private refs, which the other device never takes in and should never receive
      if (!thin) await git.run(['bundle', 'create', '--quiet', file, 'HEAD', '--branches', '--tags'], { signal: ctl.signal });
      const total = (await fs.promises.stat(file)).size;
      if (total === 0 || total > FETCH_MAX_BYTES) { await fs.promises.rm(file, { force: true }); return refuse('too-large'); }
      const sha = await sha256OfFile(file, ctl.signal);
      const t: Transfer = { sender, req: b.id, project: held.project, file, total, sha, tip: head, count: 1, timer: null, ctl };
      this.#transfers.set(k, t); this.touch(k);
      this.remember(sender, b.id, KIND_FETCH_HEAD, headBody({ id: b.id, ok: true, total, sha, tip: head, count: 1 }));
    } catch (e) {
      await fs.promises.rm(file, { force: true });
      if (!ctl.signal.aborted) { this.#o.log?.('fetch-repo-failed', { err: String((e as Error).message).slice(0, 80) }); refuse('error'); }
    } finally { this.#beingMade.delete(file); }
  }

  /** A git bundle (header of references + one pack) holding every object of the repository's branches, tags and HEAD EXCEPT those reachable from `have` in the project's files history. False: nothing to leave out (the whole bundle is used). */
  private async makeThinBundle(git: CarrierGit, project: MeshProject, have: string, file: string, signal: AbortSignal): Promise<boolean> {
    const held = await project.objectIdsAt(have);
    if (!held || held.size === 0) return false;
    const listed = (await git.run(['rev-list', '--objects', 'HEAD', '--branches', '--tags'], { signal })).out.split('\n').filter(Boolean).map((l) => l.slice(0, 40));
    const send = listed.filter((id) => !held.has(id));
    if (send.length === 0 || send.length === listed.length) return false;   // nothing saved: the ordinary bundle
    const dir = `${file}.pk`; await fs.promises.rm(dir, { recursive: true, force: true }); await fs.promises.mkdir(dir, { recursive: true });
    try {
      const hash = (await git.run(['pack-objects', '--quiet', '--delta-base-offset', path.join(dir, 'p')], { input: `${send.join('\n')}\n`, signal })).out.trim();
      if (!/^[0-9a-f]{40,64}$/.test(hash)) return false;
      const refs = (await git.run(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags'], { signal })).out.split('\n').filter(Boolean);
      const headId = (await git.run(['rev-parse', '--verify', 'HEAD'], { signal })).out.trim();
      const header = `# v2 git bundle\n${headId} HEAD\n${refs.join('\n')}${refs.length ? '\n' : ''}\n`;
      await fs.promises.writeFile(file, header);
      await pipeline(fs.createReadStream(path.join(dir, `p-${hash}.pack`)), fs.createWriteStream(file, { flags: 'a' }));
      return true;
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  }

  /** Leftover copies from a crash of this device: none of them can still be wanted (no transfer of this process uses them). */
  /** Prepared-copy files this device is making right now (from the moment they are named, before they exist, to the end of the request). */
  readonly #beingMade = new Set<string>();
  private async sweepLeftovers(dir: string, live: string[] = []): Promise<void> {
    // WHY the files being cut right now count as in use too (review note): a cut of a whole project takes minutes and has no transfer yet; its half-written file must not be removed under it
    const mine = new Set([...this.#transfers.values()].map((t) => t.file).concat(live, [...this.#beingMade]));
    const kept = await readKept(dir);
    // WHY expired or unreadable kept copies go here: the index is the only thing that makes a leftover file wanted
    if (kept && (this.now() - kept.at < (this.#o.retainMs ?? 12 * 3600_000))) mine.add(path.join(dir, `fetch-${kept.id}.bundle`)); else if (kept) await dropKept(dir, kept);
    // WHY plain files only: this folder is ours, but a link or a folder that happens to be named like a prepared copy is never touched
    for (const n of await fs.promises.readdir(dir)) if (/^fetch-[A-Za-z0-9]+\.bundle$/.test(n) && !mine.has(path.join(dir, n))) await removeIfPlainFile(path.join(dir, n));
    // WHY also the cuts nobody uses (live run 10: the disk line kept saying "prepared 270 MB" for files two days old): a cut made for a device (`<device>-….bundle`, `self-….bundle`) that no transfer is using, and git's half-written `….bundle.lock` of a cut that was killed. A quarter of an hour of age keeps one that was just started by another part of the app.
    const inUse = new Set([...live, ...mine]);
    for (const n of await fs.promises.readdir(dir)) {
      if (!/\.bundle(\.lock)?$/.test(n)) continue;
      const f = path.join(dir, n); if (inUse.has(f) || inUse.has(f.replace(/\.lock$/, ''))) continue;
      const st = await fs.promises.lstat(f).catch(() => null /* benign: gone already */);
      if (st?.isFile() && this.now() - st.mtimeMs > 15 * 60_000) await removeIfPlainFile(f);
    }
  }
  private touch(k: string): void {
    const t = this.#transfers.get(k); if (!t) return;
    if (t.timer) clearTimeout(t.timer);
    // WHY the idle drop KEEPS the file: the asker may be a phone that went to sleep; it continues from where it stopped when it is back
    t.timer = setTimeout(() => { void this.drop(k, true).catch((e) => this.#o.log?.('fetch-drop-failed', { err: String((e as Error).message).slice(0, 80) })); }, this.#o.idleMs ?? 90_000);
    t.timer.unref?.();
  }
  private now(): number { return (this.#o.now ?? Date.now)(); }
  /** Delete a kept copy when its time is up (`since` = when it was kept). WHY a timer and not only a check at the next request: nobody may ask again, and the file is a whole copy of a project's history. */
  private armKept(dir: string, since: number): void {
    const old = this.#keptTimers.get(dir); if (old) clearTimeout(old);
    const retain = this.#o.retainMs ?? 12 * 3600_000;
    const t = setTimeout(() => {
      this.#keptTimers.delete(dir);
      // WHY re-armed when not yet due: the index and the timer are stamped separately by different callers; a timer that fires a moment early must try again for the time that is left, never give up
      void readKept(dir).then((k) => { if (!k) return; if (this.now() - k.at >= retain) return dropKept(dir, k); this.armKept(dir, k.at); }).catch((e) => this.#o.log?.('fetch-expire-failed', { err: String((e as Error).message).slice(0, 80) }));
    }, Math.max(0, retain - (this.now() - since)));
    t.unref?.(); this.#keptTimers.set(dir, t);
  }
  /** At start: look through the shared projects for copies kept by an earlier run: expired or unrecognised ones go now, the rest get their expiry timer. */
  async sweepHeld(projects: Iterable<HeldProject>): Promise<void> {
    for (const p of projects) {
      const dir = p.project.outDir;
      try {
        if (!(await fs.promises.stat(dir).then((st) => st.isDirectory(), () => false /* benign: nothing was ever prepared here */))) continue;
        await this.sweepLeftovers(dir, p.project.liveOutFiles());
        const k = await readKept(dir);
        // WHY dropped as soon as the device that asked has the project (live run 8: a prepared copy of a whole project sat next to the history for up to 12 hours when the asker's "done" message was lost): it is a second copy of everything and nobody can still need it
        if (k && ![...this.#transfers.values()].some((t) => t.file.endsWith(`fetch-${k.id}.bundle`)) && (await p.project.peerHolds(k.sender, k.tip))) { await dropKept(dir, k); continue; }
        if (k) this.armKept(dir, k.at);
      } catch (cause) { this.#o.log?.('fetch-sweep-held-failed', { err: String((cause as Error).message).slice(0, 80) }); }
    }
  }
  /** A person's Stop reached the holder for a copy that was not being served any more: its kept file goes. */
  private async releaseKept(sender: string, req: string): Promise<void> {
    for (const p of this.#o.port.allProjects()) {
      const dir = p.project.outDir; const k = await readKept(dir);
      if (k && k.sender === sender && k.req === req) { const tm = this.#keptTimers.get(dir); if (tm) { clearTimeout(tm); this.#keptTimers.delete(dir); } await dropKept(dir, k); }
    }
  }
  /** Stop serving a transfer. `keep`: the file stays for the same device to continue (idle, shutdown); otherwise (the asker finished or gave up on purpose) it is removed. */
  private async drop(k: string, keep = false): Promise<void> {
    const t = this.#transfers.get(k); if (!t) return;
    this.#transfers.delete(k); if (t.timer) clearTimeout(t.timer);
    const dir = path.dirname(t.file);
    if (!keep || !t.project) { await removeIfPlainFile(t.file); const kp = await readKept(dir); if (kp && t.file.endsWith(`fetch-${kp.id}.bundle`)) await dropKept(dir, kp); return; }
    // one kept copy per project: an older one is replaced
    const old = await readKept(dir);
    if (old && !t.file.endsWith(`fetch-${old.id}.bundle`)) await dropKept(dir, old);
    const id = /^fetch-([A-Za-z0-9]+)\.bundle$/.exec(path.basename(t.file))?.[1];
    if (!id) { await fs.promises.rm(t.file, { force: true }); return; }
    // WHY one stamp for both: the timer and the index must agree on when the copy was kept
    const at = this.now();
    this.armKept(dir, at);
    await writeFileDurable(path.join(dir, KEPT_INDEX), Buffer.from(JSON.stringify({ id, req: t.req, tip: t.tip, count: t.count, total: t.total, sha: t.sha.toString('hex'), sender: t.sender, at } satisfies Kept)));
  }

  private async get(sender: string, g: { id: string; index: number; size: number }): Promise<void> {
    const k = `${sender}:${g.id}`; const t = this.#transfers.get(k);
    if (!t) return;                                               // not ours, or already finished: the asker's wait ends in its own time
    this.touch(k);
    // WHY the asker's size, clamped: the asker counts pieces in its own size; more than FETCH_CHUNK_MAX is never sent, so a sealed frame stays inside the relay's limit
    const size = Math.max(1, Math.min(g.size, FETCH_CHUNK_MAX));
    const start = g.index * size;
    if (start >= t.total) return;
    const len = Math.min(size, t.total - start);
    const buf = Buffer.alloc(len);
    const fh = await fs.promises.open(t.file, 'r');
    try { const r = await fh.read(buf, 0, len, start); if (r.bytesRead !== len) throw new Error('the prepared copy is shorter than it should be'); } finally { await fh.close(); }
    // WHY paced (live run 8: the relay closed the connection every ~12 s during a 400 MB copy, 4008 "too many messages"): a piece is bulk traffic and waits for room under the connection's share of the relay's allowance, shared with everything else this device sends.
    // It waits here (the asker re-asks only after seconds), but not for ever: a piece still unsent after the waits is left for the asker's own re-ask.
    for (let tries = 0; tries < 200; tries++) {
      if (!this.#transfers.has(k)) return;
      // WHY (review): a device that went away must not keep this loop (up to 200 s a piece) alive; the transfer is kept for it to continue (as for any idle drop)
      if (this.#o.online && !this.#o.online(sender)) { void this.drop(k, true).catch((e) => this.#o.log?.('fetch-drop-failed', { err: String((e as Error).message).slice(0, 80) })); return; }
      if (this.#o.link.sendLive({ group: GROUP_FETCH, kind: KIND_FETCH_CHUNK, body: chunkBody({ id: g.id, index: g.index, bytes: buf }), to: Buffer.from(sender, 'hex'), bulk: true })) return;
      const ms = this.#o.link.roomInMs?.(sender) ?? 0; if (ms <= 0) return;   // not for lack of room (offline): the asker re-asks
      await new Promise<void>((r) => { const t = setTimeout(r, Math.min(ms, 1000)); t.unref?.(); });
    }
  }

  /** The asker is done or gives up: stop work for that request and remove its file. */
  end(sender: string, id: string): void {
    const k = `${sender}:${id}`;
    // WHY not stopped while another ask waits on it: the first asker gave up, a later ask for the same chat still wants the answer
    const joined = [...this.#probing.entries()].some(([ck, v]) => ck.startsWith(`${sender}:`) && v.orig === id && v.ids.size > 0);
    if (!joined) this.#running.get(k)?.abort();
    const was = this.#transfers.has(k);
    void (was ? this.drop(k) : this.releaseKept(sender, id)).catch((e) => this.#o.log?.('fetch-drop-failed', { err: String((e as Error).message).slice(0, 80) }));
  }
  /** This device is stopping: prepared copies being served are KEPT on disk (with their index) so the downloader can continue later; they expire on their own. */
  async shutdown(): Promise<void> {
    for (const c of this.#running.values()) c.abort();
    // WHY kept, not removed: this device is stopping, and whoever was downloading continues from the same file when it is back (it expires on its own)
    for (const k of [...this.#transfers.keys()]) await this.drop(k, true);
  }
}

export async function sha256OfFile(file: string, signal?: AbortSignal): Promise<Buffer> {
  const h = createHash('sha256');
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024); let pos = 0;
    for (;;) {
      if (signal?.aborted) throw new Error('stopped');
      const r = await fh.read(buf, 0, buf.length, pos);
      if (r.bytesRead === 0) break;
      h.update(buf.subarray(0, r.bytesRead)); pos += r.bytesRead;
    }
  } finally { await fh.close(); }
  return h.digest();
}

// ================================================================== THE CLIENT ===========================================================

export type AskResult = { ok: true; info: InfoBody } | { ok: false; reason: HolderRefusal | 'offline' | 'no-answer' | 'cancelled'; why?: CannotShareWhy };
export type BeginResult = { ok: true; id: string; head: HeadBody } | { ok: false; reason: HolderRefusal | 'offline' | 'no-answer' | 'cancelled'; need?: number; free?: number; why?: CannotShareWhy };
export interface ClientOptions {
  /** When each device was last heard. Passed in by a caller that keeps that record anyway, so there is only one. */
  heard?: Map<string, number>;
  link: FetchLink;
  /** How long one ask waits for its answer, and how many times it asks (with the SAME id). */
  /** The piece size a new copy asks for (default FETCH_CHUNK_BYTES, 768 KiB). Tests that count pieces in the earlier size set 256 KiB. */
  chunkBytes?: number;
  askWaitMs?: number; askTries?: number;
  /** The most an ask keeps waiting while the holder says it is still working (default 2 minutes; the holder's own limit for a question is 60 s). */
  askMaxMs?: number;
  /** The most time a holder gets to prepare a copy (the whole history is cut into one file). */
  prepareMs?: number;
  /** How long a piece may be missing before it is asked for again, and how many times; and how many pieces are asked for at once. */
  pieceWaitMs?: number; pieceTries?: number; window?: number; /** pieces in flight on a same-wifi link (default 32) */ directWindow?: number;
  /** Is that device on right now (the presence the relay reports)? Asked when a piece is late: a device that is known to be off ends the wait at once instead of after every retry. Absent: only retries decide. */
  isOnline?: (deviceHex: string) => Promise<boolean>;
  log?: (event: string, fields?: Record<string, string | number>) => void;
}
/** Pieces already on disk from an earlier try at the SAME file (same SHA-256), and where to record the ones that arrive. */
/** `chunk`: the unit `have` counts in. `save` gets the unit in use (a paced copy counts in small units). */
export interface ResumeState { have: Set<number>; chunk?: number; save(have: ReadonlySet<number>, chunk: number): Promise<void> }
export type DownloadResult = { ok: true } | { ok: false; reason: 'cut' | 'cancelled' | 'verify-failed' | 'disk'; };

const UNPACED_BYTES = 4096;
export class FetchClient {
  readonly #o: ClientOptions;
  readonly #infos = new Map<string, (b: InfoBody) => void>();
  readonly #alive = new Set<string>();   // `${holder}:${id}` of questions the holder said it is still working on, since the last look
  readonly #heads = new Map<string, (b: HeadBody) => void>();
  readonly #chunks = new Map<string, (index: number, bytes: Buffer) => void>();
  constructor(o: ClientOptions) { this.#o = o; this.#heard = o.heard ?? new Map(); }

  readonly #heard: Map<string, number>;
  /** Did `from` send anything here lately? WHY 30 s when unsaid: nothing is heard while one big piece is on its way, and on a slow link that takes this long. */
  sendingUs(from: string, within = 30_000): boolean { const at = this.#heard.get(from); return at !== undefined && Date.now() - at < within; }

  readonly #lists = new Map<string, (p: ListedProject[]) => void>();
  /** Which projects does `to` share? Null when it does not answer (off, or an older app). */
  async list(to: string): Promise<ListedProject[] | null> {
    const id = newId(); const key = `${to}:${id}`; let answer: ListedProject[] | null = null;
    this.#lists.set(key, (p) => { answer = p; });
    try {
      if (!this.send(to, KIND_FETCH_LIST, listBody({ id }))) return null;
      const until = Date.now() + (this.#o.askWaitMs ?? 6000);
      while (!answer && Date.now() < until) await sleep(25);
      return answer;
    } finally { this.#lists.delete(key); }
  }

  onFrame(f: FetchFrame): void {
    const kind = f.header.kind; const from = f.header.from.toString('hex');
    this.#heard.set(from, Date.now());
    // WHY the answer is matched on the sender as well as the id: a different device must not be able to answer for the one that was asked
    if (kind === KIND_FETCH_LISTED) { const b = parseListedBody(f.body); this.#lists.get(`${from}:${b.id}`)?.(b.projects); return; }
    if (kind === KIND_FETCH_INFO) { const b = parseInfoBody(f.body); this.#infos.get(`${from}:${b.id}`)?.(b); }
    else if (kind === KIND_FETCH_WORKING) { const b = parseWorkingBody(f.body); if (this.#infos.has(`${from}:${b.id}`) || this.#heads.has(`${from}:${b.id}`)) this.#alive.add(`${from}:${b.id}`); }
    else if (kind === KIND_FETCH_HEAD) { const b = parseHeadBody(f.body); this.#heads.get(`${from}:${b.id}`)?.(b); }
    else if (kind === KIND_FETCH_CHUNK) { const b = parseChunkBody(f.body); this.#chunks.get(`${from}:${b.id}`)?.(b.index, b.bytes); }
  }
  private send(to: string, kind: string, body: CborValue): boolean { return this.#o.link.sendLive({ group: GROUP_FETCH, kind, body, to: Buffer.from(to, 'hex') }); }
  private sendBulk(to: string, kind: string, body: CborValue): boolean { return this.#o.link.sendLive({ group: GROUP_FETCH, kind, body, to: Buffer.from(to, 'hex'), bulk: true }); }

  /** Ask `to` (hex) about the chat's project. Repeats the same question when no answer comes; "offline" when it cannot even be sent. */
  async ask(to: string, chat: string, signal?: AbortSignal): Promise<AskResult & { id?: string }> {
    const id = newId(); const key = `${to}:${id}`;
    const wait = this.#o.askWaitMs ?? 6000; const tries = this.#o.askTries ?? 4;
    let answer: InfoBody | null = null;
    this.#infos.set(key, (b) => { answer = b; });
    try {
      let unsent = 0; const started = Date.now(); const cap = this.#o.askMaxMs ?? 120_000;
      for (let i = 0; i < tries && !answer; i++) {
        if (signal?.aborted) break;
        if (!this.send(to, KIND_FETCH_PROBE, probeBody({ id, chat }))) { if (++unsent >= 2) return { ok: false, reason: 'offline' }; }
        const until = Date.now() + wait;
        while (!answer && Date.now() < until && !signal?.aborted) await sleep(Math.min(25, until - Date.now()), signal);
        // WHY (slow holder, a phone or a big project): "still working" during this wait proves the holder is alive, so this try does not count toward giving up, up to the cap.
        // Nobody answering still ends after the usual number of tries.
        // The same when it is sending us something (a copy under way): the answer is in line behind that, so the person's press keeps waiting.
        if (!answer && (this.#alive.delete(key) || this.sendingUs(to)) && Date.now() - started < cap) i--;
      }
      if (signal?.aborted) { this.send(to, KIND_FETCH_END, endBody({ id })); return { ok: false, reason: 'cancelled' }; }
      const a = answer as InfoBody | null;
      if (!a) { this.send(to, KIND_FETCH_END, endBody({ id })); return { ok: false, reason: 'no-answer' }; }
      return a.ok ? { ok: true, info: a } : { ok: false, reason: a.reason ?? 'error', ...(a.why ? { why: a.why } : {}) };
    } finally { this.#infos.delete(key); this.#alive.delete(key); }
  }

  /** The piece size a new copy asks for. */
  get chunkBytes(): number { return this.#o.chunkBytes ?? FETCH_CHUNK_BYTES; }

  /** Ask `to` to prepare the copy. The holder may need minutes for a big project; the same request is repeated every few seconds (a repeat is answered from memory, never worked twice). */
  async begin(to: string, project: string, chat: string, signal?: AbortSignal, repo = false, have?: string): Promise<BeginResult> {
    return this.prepare(to, KIND_FETCH_BEGIN, (id) => beginBody({ id, project, chat, ...(repo ? { repo: true } : {}), ...(repo && have ? { have } : {}) }), signal);
  }
  /** Ask `to` for a bundle of a chat's side files (no `want`: the list of what there is). */
  async side(to: string, chat: string, want: SideWant[] | undefined, signal?: AbortSignal): Promise<BeginResult> {
    return this.prepare(to, KIND_FETCH_SIDE, (id) => sideBody({ id, chat, ...(want ? { want } : {}) }), signal);
  }
  private async prepare(to: string, kind: string, body: (id: string) => CborValue, signal?: AbortSignal): Promise<BeginResult> {
    const id = newId(); const key = `${to}:${id}`;
    let answer: HeadBody | null = null;
    this.#heads.set(key, (b) => { answer = b; });
    try {
      const deadline = Date.now() + (this.#o.prepareMs ?? 30 * 60_000); let unsent = 0;
      // WHY a side-files question gives up on silence: its holder says "still working" while it works, so one that says nothing is stuck or too old, and must not hold the queue for half an hour
      let silent = kind === KIND_FETCH_SIDE ? this.#o.askTries ?? 4 : Number.POSITIVE_INFINITY;
      while (!answer && silent > 0 && Date.now() < deadline && !signal?.aborted) {
        if (!this.send(to, kind, body(id))) { if (++unsent >= 3) return { ok: false, reason: 'offline' }; } else unsent = 0;
        const until = Date.now() + (this.#o.askWaitMs ?? 6000);
        while (!answer && Date.now() < until && !signal?.aborted) await sleep(Math.min(25, until - Date.now()), signal);
        silent = this.#alive.delete(key) || this.sendingUs(to) ? this.#o.askTries ?? 4 : silent - 1;
      }
      if (signal?.aborted) { this.send(to, KIND_FETCH_END, endBody({ id })); return { ok: false, reason: 'cancelled' }; }
      const a = answer as HeadBody | null;
      if (!a) { this.send(to, KIND_FETCH_END, endBody({ id })); return { ok: false, reason: 'no-answer' }; }
      return a.ok ? { ok: true, id, head: a } : { ok: false, reason: a.reason ?? 'error', need: a.need, free: a.free, ...(a.why ? { why: a.why } : {}) };
    } finally { this.#heads.delete(key); }
  }

  /** Tell the holder this copy will not be continued (a person's Stop): it may delete the prepared file it kept. Best effort: the holder may be off. */
  release(to: string, id: string): void { this.send(to, KIND_FETCH_END, endBody({ id })); }

  /** Pull every piece of the prepared copy into `dest` (a new file), check it against the holder's SHA-256, and say `end`. `onProgress` gets the real bytes received so far. On any failure `dest` is removed. */
  async download(to: string, id: string, head: HeadBody, dest: string, onProgress: (done: number, total: number) => void, signal?: AbortSignal, resume?: ResumeState): Promise<DownloadResult> {
    const total = head.total!;
    const key = `${to}:${id}`; const wait = this.#o.pieceWaitMs ?? 8000; const tries = this.#o.pieceTries ?? 5;
    // WHY read again every turn: the window follows the path. About 32 pieces in flight on a same-wifi link (the relay's allowance does not apply there); the moment the link is gone the next turn asks for no more than 6, so nothing new is asked beyond what the relay can pace. Pieces already asked still arrive (or are asked again after their wait); `got` never lets one count twice.
    const winNow = (): number => this.#o.link.directTo?.(to) === true ? (this.#o.directWindow ?? 32) : (this.#o.window ?? 6);
    // PROTOCOL.md "Files and live messages": how many bytes are under way follows the link's speed, so how big a piece is follows it too
    // WHY not a tiny one: pacing limits the bytes queued on the way. A few dozen bytes queue nothing, but waited seconds for room behind other copies (a moving chat's empty file list)
    const pace = total > UNPACED_BYTES ? this.#o.link.pace?.('in', to) : undefined;
    // Progress is counted in units. Without a pace a piece is always one unit (the size a half-finished copy started with); with one, a piece is 1 or more units.
    const before = resume?.chunk ?? this.chunkBytes; const largest = pace ? this.chunkBytes : before;
    const unit = pace ? Math.min(largest, PIECE_SIZES.find((u) => total / u <= MAX_PARTS) ?? largest) : before;
    const units = Math.max(1, Math.ceil(total / unit));
    const lengthAt = (offset: number, size: number): number => Math.min(size, total - offset);
    // the units wholly inside the pieces of size `was` that are already on disk
    const inUnits = (old: ReadonlySet<number>, was: number): Set<number> => {
      const out = new Set<number>(); const sorted = [...old].sort((x, y) => x - y);
      for (let k = 0; k < sorted.length;) {
        const from = sorted[k]; let to = from; while (sorted[++k] === to + 1) to++;   // a run of neighbouring pieces
        const end = Math.min(total, (to + 1) * was);
        for (let u = Math.ceil((from * was) / unit); u < units && Math.min(total, (u + 1) * unit) <= end; u++) out.add(u);
      }
      return out;
    };
    const got = inUnits(resume?.have ?? new Set(), before);
    interface Asked { at: number; n: number; size: number; len: number; ticket: PaceTicket | null }
    const asked = new Map<number, Asked>();   // by the unit the piece starts at
    let done = 0; for (const u of got) done += lengthAt(u * unit, unit);
    const had = done; const began = Date.now(); let again = 0;
    let next = 0;
    let failed: DownloadResult | null = null; let writes: Promise<void> = Promise.resolve();
    // WHY r+ when continuing: the pieces already in the file are kept; a new file is created exclusively (never over something else)
    const fh = await fs.promises.open(dest, resume ? 'r+' : 'wx', 0o600);
    // pieces whose bytes are certainly on disk (written, then synced): only these are ever recorded as received
    const stored = new Set<number>(got); let lastSave = Date.now();
    const fail = (r: DownloadResult): void => { failed ??= r; };
    const forget = (): void => { for (const a of asked.values()) a.ticket?.done(); asked.clear(); };
    const ask = (u: number, size: number): boolean => this.sendBulk(to, KIND_FETCH_GET, getBody({ id, index: (u * unit) / size, size }));
    const covered = (u: number): boolean => got.has(u) || [...asked].some(([at, a]) => u >= at && u < at + a.size / unit);
    // the biggest piece the pace allows that starts on its own boundary and overlaps nothing held or asked for
    const sizeFrom = (u: number): number => {
      if (!pace) return unit;
      const want = Math.min(pace.pieceBytes(), largest);
      for (const size of [...PIECE_SIZES].reverse()) {
        if (size > want || size <= unit || (u * unit) % size !== 0) continue;
        let free = true; for (let k = u + 1; free && k < u + size / unit && k < units; k++) free = !covered(k);
        if (free) return size;
      }
      return unit;
    };
    const take = (index: number, bytes: Buffer): void => {
      // WHY exact sizes: a piece of the wrong size would shift everything after it; it is dropped and asked for again like a lost one
      let found: [number, Asked] | undefined;
      for (const e of asked) if ((e[0] * unit) / e[1].size === index && bytes.length === e[1].len) { found = e; break; }
      if (!found) return;
      const [u, a] = found; asked.delete(u); a.ticket?.arrived();
      keep(u, a.size, bytes);
    };
    const keep = (u: number, size: number, bytes: Buffer): void => {
      const these: number[] = []; for (let k = u; k < u + size / unit && k < units; k++) if (!got.has(k)) { got.add(k); these.push(k); done += lengthAt(k * unit, unit); }
      if (!these.length) return;
      const mine = stored; const at = u * unit;
      writes = writes.then(() => fh.write(bytes, 0, bytes.length, at).then(() => { for (const k of these) mine.add(k); })).catch((e) => { this.#o.log?.('fetch-write-failed', { code: String((e as { code?: string }).code ?? 'error') }); fail({ ok: false, reason: 'disk' }); });
      onProgress(done, total);
    };
    this.#chunks.set(key, take);
    try {
      onProgress(done, total);
      while (got.size < units && !failed) {
        if (signal?.aborted) { fail({ ok: false, reason: 'cancelled' }); break; }
        // keep `win` pieces in flight: ask for new ones, and again for any that waited too long
        const now = Date.now();
        // WHY asked once, at the FIRST late piece: five retries of 8 s each took ~40 s to notice a device that had simply been switched off; presence knows within moments
        if (this.#o.isOnline && [...asked.values()].some((a) => a.n === 1 && now - a.at > wait) && (await this.#o.isOnline(to).catch(() => true /* benign: presence unknown, so the retries decide */)) === false) { fail({ ok: false, reason: 'cut' }); break; }
        for (const [u, a] of asked) { if (now - a.at > wait) { if (a.n >= tries) { fail({ ok: false, reason: 'cut' }); break; } a.n++; again++; a.at = now; a.ticket?.late(); if (!ask(u, a.size)) { a.n--; a.at = now - wait + 500; } } }
        while (!failed && asked.size < winNow() && next < units) {
          if (covered(next)) { next++; continue; }
          const size = sizeFrom(next); const len = lengthAt(next * unit, size);
          const ticket = pace ? pace.take(len, false, 'copy') : null;
          if (pace && !ticket) break;
          // WHY not marked asked when there is no room: it is asked again at the next turn (an ask is bulk traffic: one message per piece)
          if (!ask(next, size)) { ticket?.done(); break; }
          asked.set(next, { at: now, n: 1, size, len, ticket }); next += size / unit;
        }
        await sleep(10, signal);
        // every two seconds what is certainly on disk is recorded, so a crash of this app loses at most a couple of seconds of pieces
        if (resume && Date.now() - lastSave > 2000) { lastSave = Date.now(); await writes; const snap = new Set(stored); await fh.sync(); await resume.save(snap, unit); }   // WHY the snapshot BEFORE the sync: a piece that lands during the sync is not yet synced and must not be recorded
      }
      await writes;
      const snap = new Set(stored);
      await fh.sync();
      if (resume) await resume.save(snap, unit);
    } finally {
      forget(); this.#chunks.delete(key); await fh.close();
      // WHY one line per copy: how fast a move's files really came (and whether a cut or a re-ask cost time) can only be read on the two real computers
      this.#o.log?.('fetch-copy', { bytes: done - had, had, ms: Date.now() - began, again, ok: got.size === units && !failed ? 'yes' : 'no' });
      // WHY no `end` after a cut or a suspend: the holder then keeps the prepared file, which is what lets the next try continue; a finished or stopped copy says `end` so the holder deletes it
      const f2 = failed as DownloadResult | null; const keepsHolderFile = (f2 !== null && !f2.ok && f2.reason === 'cut') || signal?.reason === 'suspend';
      if (!keepsHolderFile) this.send(to, KIND_FETCH_END, endBody({ id }));
    }
    // WHY a cut or cancelled download keeps its file (the caller decides): pieces already received are what the next try continues from; any other failure removes it
    if (failed) { const r = failed as { ok: false; reason: string }; if (r.reason !== 'cut' && r.reason !== 'cancelled') await fs.promises.rm(dest, { force: true }); return r as DownloadResult; }
    const same = (await sha256OfFile(dest)).equals(head.sha!);
    if (!same) { await fs.promises.rm(dest, { force: true }); return { ok: false, reason: 'verify-failed' }; }
    return { ok: true };
  }
}
