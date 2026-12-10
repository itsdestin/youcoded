// "Copy this chat's project to this device": the two ends of the conversation between devices (the frames are in fetch-wire.ts). The job around it (where the copy
// goes, space, temp folder, import, publishing) is fetcher.ts.
//
// THE HOLDER (the device that has the project) answers three things, each for a CURRENT member of the set only:
//   probe  "do you have this chat's project, how big is it, what stays behind?"  Computed asynchronously, bounded in time and entries, and stopped by `end` (cancel) or by a timer.
//   begin  "send it": the project's whole history is cut into ONE file on this device, its SHA-256 taken, and its size and hash handed back.
//   get    "piece N": read from that file and sent. The file is deleted at `end`, after an idle time, on shutdown, and (leftovers of a crash) at the next `begin`.
// THE CLIENT (the device that wants it) asks, then pulls the pieces itself in a small window, asks again for one that did not come, and says `end` when done or cancelled.
//
// NOTHING IS STORED BY THE RELAY: every frame here is live (link.sendLive); see fetch-wire.ts. A transfer that is cut (the holder goes off, too many pieces lost) FAILS and the downloading
// device removes what it had: there is no resume across a failure, a retry starts from the beginning and leaves no parts behind.
import fs from 'fs';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import type { CborValue } from '../crypto/cbor';
import type { MeshProject } from './project';
import { findStays, freeBytesNear } from './fetch-place';
import {
  FETCH_CHUNK_BYTES, FETCH_MAX_BYTES, KIND_FETCH_BEGIN, KIND_FETCH_CHUNK, KIND_FETCH_END, KIND_FETCH_GET, KIND_FETCH_HEAD, KIND_FETCH_INFO, KIND_FETCH_PROBE, GROUP_FETCH,
  beginBody, chunkBody, endBody, getBody, headBody, infoBody, parseBeginBody, parseChunkBody, parseEndBody, parseGetBody, parseHeadBody, parseInfoBody, parseProbeBody, probeBody,
  type HeadBody, type HolderRefusal, type InfoBody,
} from './fetch-wire';

export interface FetchLink { sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer }): boolean }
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
}
export interface HolderOptions {
  link: FetchLink; isMember(deviceHex: string): boolean; port: HolderPort;
  /** This device's home folder (told to the other device so it can place the copy at the same place relative to its own home). */
  home: string;
  /** How long a prepared copy waits with nobody asking for pieces before it is removed. */
  idleMs?: number;
  /** Test seam: the room free near a path. Default: the real, async statfs. */
  freeBytes?: (near: string) => Promise<number>;
  log?: (event: string, fields?: Record<string, string | number>) => void;
}
interface Transfer { sender: string; project: MeshProject; file: string; total: number; sha: Buffer; timer: ReturnType<typeof setTimeout> | null; ctl: AbortController }

export class FetchHolder {
  readonly #o: HolderOptions;
  readonly #answers = new Map<string, { body: CborValue; kind: string; at: number }>();
  readonly #running = new Map<string, AbortController>();   // key: `${sender}:${id}` of a probe or a begin that is being worked on
  readonly #transfers = new Map<string, Transfer>();          // key: `${sender}:${id}`
  constructor(o: HolderOptions) { this.#o = o; }
  /** Work in progress right now (a probe is computing or a copy is prepared). Tests and shutdown read it. */
  active(): number { return this.#running.size + this.#transfers.size; }

  private send(to: string, kind: string, body: CborValue): boolean { return this.#o.link.sendLive({ group: GROUP_FETCH, kind, body, to: Buffer.from(to, 'hex') }); }

  async onFrame(f: FetchFrame): Promise<void> {
    const sender = f.header.from.toString('hex');
    if (!HEX32.test(sender) || !this.#o.isMember(sender)) return;       // WHY silent: a removed or unknown device gets nothing, not even a refusal to learn from
    const kind = f.header.kind;
    if (kind === KIND_FETCH_PROBE) return this.probe(sender, parseProbeBody(f.body));
    if (kind === KIND_FETCH_BEGIN) return this.begin(sender, parseBeginBody(f.body));
    if (kind === KIND_FETCH_GET) return this.get(sender, parseGetBody(f.body));
    if (kind === KIND_FETCH_END) { this.end(sender, parseEndBody(f.body).id); return; }
    // info / head / chunk are answers: a holder ignores them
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

  private async probe(sender: string, b: { id: string; chat: string }): Promise<void> {
    if (this.repeat(sender, b.id, KIND_FETCH_INFO)) return;
    const k = `${sender}:${b.id}`; const ctl = new AbortController();
    if (this.#running.size >= 4) { this.remember(sender, b.id, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'busy' })); return; }
    this.#running.set(k, ctl);
    // WHY a time limit of its own: the answer is only useful while the person watches the confirmation; the search for what stays behind has its own, shorter budget
    const timer = setTimeout(() => ctl.abort(), 60_000);
    try {
      const r = await this.#o.port.projectOfChat(b.chat);
      if (typeof r === 'string') return this.remember(sender, b.id, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: r }));
      const offer = await r.project.offer(ctl.signal);
      if (!offer.head) return this.remember(sender, b.id, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'no-project' }));
      if (offer.issues.length) return this.remember(sender, b.id, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'unsafe-files' }));
      if (offer.secretsInHistory.length) return this.remember(sender, b.id, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'secret-in-history' }));
      const stays = await findStays(r.folder, { oversize: offer.oversize, signal: ctl.signal });
      this.remember(sender, b.id, KIND_FETCH_INFO, infoBody({ id: b.id, ok: true, project: r.id, name: r.name, folder: r.folder, home: this.#o.home, tip: offer.head, files: offer.files, bytes: offer.bytes, historyBytes: offer.historyBytes, stays: stays.stays, staysTotal: stays.total, staysCut: stays.cut }));
    } catch (e) {
      // a cancel (end) or the time limit: nothing is answered, the asker's own wait ends; anything else is named `error`
      if (!ctl.signal.aborted) { this.#o.log?.('fetch-probe-failed', { err: String((e as Error).message).slice(0, 80) }); this.remember(sender, b.id, KIND_FETCH_INFO, infoBody({ id: b.id, ok: false, reason: 'error' })); }
    } finally { clearTimeout(timer); this.#running.delete(k); }
  }

  private async begin(sender: string, b: { id: string; project: string; chat: string }): Promise<void> {
    if (this.repeat(sender, b.id, KIND_FETCH_HEAD)) return;
    const k = `${sender}:${b.id}`; const ctl = new AbortController();
    const refuse = (reason: HolderRefusal, nums: { need?: number; free?: number } = {}): void => this.remember(sender, b.id, KIND_FETCH_HEAD, headBody({ id: b.id, ok: false, reason, ...nums }));
    // WHY the chat must name this very project: a request for a project by its id alone would hand any shared project to any paired device that guessed an id; the chat is what the person is continuing
    const held = this.#o.port.projectById(b.project);
    const named = await this.#o.port.projectOfChat(b.chat);
    if (!held || typeof named === 'string' || named.id !== b.project) return refuse('not-shared');
    // WHY one copy per project at a time: each is a whole copy of the history on this disk
    if ([...this.#transfers.values()].some((t) => t.project === held.project) || this.#running.size >= 4) return refuse('busy');
    this.#running.set(k, ctl);
    const file = path.join(held.project.outDir, `fetch-${b.id}.bundle`);
    try {
      await fs.promises.mkdir(held.project.outDir, { recursive: true, mode: 0o700 });
      await this.sweepLeftovers(held.project.outDir);
      // the same checks as the probe, again: the project may have changed since it was asked about
      const offer = await held.project.offer(ctl.signal);
      if (!offer.head) return refuse('no-project');
      if (offer.issues.length) return refuse('unsafe-files');
      if (offer.secretsInHistory.length) return refuse('secret-in-history');
      // WHY the room is checked before the bundle is written: the bundle is about as large as the history, and a disk that fills up under the owner's own work is worse than a refusal with numbers
      const need = Math.ceil(offer.historyBytes * 1.1) + 1_000_000; const free = await (this.#o.freeBytes ?? freeBytesNear)(held.project.outDir);
      if (free < need) return refuse('no-room', { need, free });
      const cut = await held.project.cutWholeBundle(file, ctl.signal);
      const total = (await fs.promises.stat(file)).size;
      if (total === 0 || total > FETCH_MAX_BYTES) { await fs.promises.rm(file, { force: true }); return refuse('too-large'); }
      const sha = await sha256OfFile(file, ctl.signal);
      const t: Transfer = { sender, project: held.project, file, total, sha, timer: null, ctl };
      this.#transfers.set(k, t); this.touch(k);
      this.remember(sender, b.id, KIND_FETCH_HEAD, headBody({ id: b.id, ok: true, total, sha, tip: cut.tip, count: cut.count }));
    } catch (e) {
      await fs.promises.rm(file, { force: true });
      if (!ctl.signal.aborted) { this.#o.log?.('fetch-begin-failed', { err: String((e as Error).message).slice(0, 80) }); refuse('error'); }
    } finally { this.#running.delete(k); }
  }

  /** Leftover copies from a crash of this device: none of them can still be wanted (no transfer of this process uses them). */
  private async sweepLeftovers(dir: string): Promise<void> {
    const mine = new Set([...this.#transfers.values()].map((t) => t.file));
    for (const n of await fs.promises.readdir(dir)) if (/^fetch-[A-Za-z0-9]+\.bundle$/.test(n) && !mine.has(path.join(dir, n))) await fs.promises.rm(path.join(dir, n), { force: true });
  }
  private touch(k: string): void {
    const t = this.#transfers.get(k); if (!t) return;
    if (t.timer) clearTimeout(t.timer);
    t.timer = setTimeout(() => { void this.drop(k); }, this.#o.idleMs ?? 90_000);
    t.timer.unref?.();
  }
  private async drop(k: string): Promise<void> {
    const t = this.#transfers.get(k); if (!t) return;
    this.#transfers.delete(k); if (t.timer) clearTimeout(t.timer);
    await fs.promises.rm(t.file, { force: true });
  }

  private async get(sender: string, g: { id: string; index: number }): Promise<void> {
    const k = `${sender}:${g.id}`; const t = this.#transfers.get(k);
    if (!t) return;                                               // not ours, or already finished: the asker's wait ends in its own time
    this.touch(k);
    const start = g.index * FETCH_CHUNK_BYTES;
    if (start >= t.total) return;
    const len = Math.min(FETCH_CHUNK_BYTES, t.total - start);
    const buf = Buffer.alloc(len);
    const fh = await fs.promises.open(t.file, 'r');
    try { const r = await fh.read(buf, 0, len, start); if (r.bytesRead !== len) throw new Error('the prepared copy is shorter than it should be'); } finally { await fh.close(); }
    this.send(sender, KIND_FETCH_CHUNK, chunkBody({ id: g.id, index: g.index, bytes: buf }));
  }

  /** The asker is done or gives up: stop work for that request and remove its file. */
  end(sender: string, id: string): void {
    const k = `${sender}:${id}`;
    this.#running.get(k)?.abort();
    void this.drop(k).catch((e) => this.#o.log?.('fetch-drop-failed', { err: String((e as Error).message).slice(0, 80) }));
  }
  /** This device is stopping: nothing is left on disk. */
  async shutdown(): Promise<void> {
    for (const c of this.#running.values()) c.abort();
    for (const k of [...this.#transfers.keys()]) await this.drop(k);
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

export type AskResult = { ok: true; info: InfoBody } | { ok: false; reason: HolderRefusal | 'offline' | 'no-answer' | 'cancelled' };
export type BeginResult = { ok: true; id: string; head: HeadBody } | { ok: false; reason: HolderRefusal | 'offline' | 'no-answer' | 'cancelled'; need?: number; free?: number };
export interface ClientOptions {
  link: FetchLink;
  /** How long one ask waits for its answer, and how many times it asks (with the SAME id). */
  askWaitMs?: number; askTries?: number;
  /** The most time a holder gets to prepare a copy (the whole history is cut into one file). */
  prepareMs?: number;
  /** How long a piece may be missing before it is asked for again, and how many times; and how many pieces are asked for at once. */
  pieceWaitMs?: number; pieceTries?: number; window?: number;
  log?: (event: string, fields?: Record<string, string | number>) => void;
}
export type DownloadResult = { ok: true } | { ok: false; reason: 'cut' | 'cancelled' | 'verify-failed' | 'disk'; };

export class FetchClient {
  readonly #o: ClientOptions;
  readonly #infos = new Map<string, (b: InfoBody) => void>();
  readonly #heads = new Map<string, (b: HeadBody) => void>();
  readonly #chunks = new Map<string, (index: number, bytes: Buffer) => void>();
  constructor(o: ClientOptions) { this.#o = o; }

  onFrame(f: FetchFrame): void {
    const kind = f.header.kind; const from = f.header.from.toString('hex');
    // WHY the answer is matched on the sender as well as the id: a different device must not be able to answer for the one that was asked
    if (kind === KIND_FETCH_INFO) { const b = parseInfoBody(f.body); this.#infos.get(`${from}:${b.id}`)?.(b); }
    else if (kind === KIND_FETCH_HEAD) { const b = parseHeadBody(f.body); this.#heads.get(`${from}:${b.id}`)?.(b); }
    else if (kind === KIND_FETCH_CHUNK) { const b = parseChunkBody(f.body); this.#chunks.get(`${from}:${b.id}`)?.(b.index, b.bytes); }
  }
  private send(to: string, kind: string, body: CborValue): boolean { return this.#o.link.sendLive({ group: GROUP_FETCH, kind, body, to: Buffer.from(to, 'hex') }); }

  /** Ask `to` (hex) about the chat's project. Repeats the same question when no answer comes; "offline" when it cannot even be sent. */
  async ask(to: string, chat: string, signal?: AbortSignal): Promise<AskResult & { id?: string }> {
    const id = newId(); const key = `${to}:${id}`;
    const wait = this.#o.askWaitMs ?? 6000; const tries = this.#o.askTries ?? 4;
    let answer: InfoBody | null = null;
    this.#infos.set(key, (b) => { answer = b; });
    try {
      let unsent = 0;
      for (let i = 0; i < tries && !answer; i++) {
        if (signal?.aborted) break;
        if (!this.send(to, KIND_FETCH_PROBE, probeBody({ id, chat }))) { if (++unsent >= 2) return { ok: false, reason: 'offline' }; }
        const until = Date.now() + wait;
        while (!answer && Date.now() < until && !signal?.aborted) await sleep(Math.min(25, until - Date.now()), signal);
      }
      if (signal?.aborted) { this.send(to, KIND_FETCH_END, endBody({ id })); return { ok: false, reason: 'cancelled' }; }
      const a = answer as InfoBody | null;
      if (!a) { this.send(to, KIND_FETCH_END, endBody({ id })); return { ok: false, reason: 'no-answer' }; }
      return a.ok ? { ok: true, info: a } : { ok: false, reason: a.reason ?? 'error' };
    } finally { this.#infos.delete(key); }
  }

  /** Ask `to` to prepare the copy. The holder may need minutes for a big project; the same request is repeated every few seconds (a repeat is answered from memory, never worked twice). */
  async begin(to: string, project: string, chat: string, signal?: AbortSignal): Promise<BeginResult> {
    const id = newId(); const key = `${to}:${id}`;
    let answer: HeadBody | null = null;
    this.#heads.set(key, (b) => { answer = b; });
    try {
      const deadline = Date.now() + (this.#o.prepareMs ?? 30 * 60_000); let unsent = 0;
      while (!answer && Date.now() < deadline && !signal?.aborted) {
        if (!this.send(to, KIND_FETCH_BEGIN, beginBody({ id, project, chat }))) { if (++unsent >= 3) return { ok: false, reason: 'offline' }; } else unsent = 0;
        const until = Date.now() + (this.#o.askWaitMs ?? 6000);
        while (!answer && Date.now() < until && !signal?.aborted) await sleep(Math.min(25, until - Date.now()), signal);
      }
      if (signal?.aborted) { this.send(to, KIND_FETCH_END, endBody({ id })); return { ok: false, reason: 'cancelled' }; }
      const a = answer as HeadBody | null;
      if (!a) { this.send(to, KIND_FETCH_END, endBody({ id })); return { ok: false, reason: 'no-answer' }; }
      return a.ok ? { ok: true, id, head: a } : { ok: false, reason: a.reason ?? 'error', need: a.need, free: a.free };
    } finally { this.#heads.delete(key); }
  }

  /** Pull every piece of the prepared copy into `dest` (a new file), check it against the holder's SHA-256, and say `end`. `onProgress` gets the real bytes received so far. On any failure `dest` is removed. */
  async download(to: string, id: string, head: HeadBody, dest: string, onProgress: (done: number, total: number) => void, signal?: AbortSignal): Promise<DownloadResult> {
    const total = head.total!; const parts = Math.max(1, Math.ceil(total / FETCH_CHUNK_BYTES));
    const key = `${to}:${id}`; const wait = this.#o.pieceWaitMs ?? 8000; const tries = this.#o.pieceTries ?? 5; const win = this.#o.window ?? 6;
    const got = new Set<number>(); const asked = new Map<number, { at: number; n: number }>();
    let done = 0; let failed: DownloadResult | null = null; let writes: Promise<void> = Promise.resolve();
    const fh = await fs.promises.open(dest, 'wx', 0o600);
    const fail = (r: DownloadResult): void => { failed ??= r; };
    this.#chunks.set(key, (index, bytes) => {
      const want = index === parts - 1 ? total - index * FETCH_CHUNK_BYTES : FETCH_CHUNK_BYTES;
      // WHY exact sizes: a piece of the wrong size would shift everything after it; it is dropped and asked for again like a lost one
      if (index >= parts || got.has(index) || bytes.length !== want) return;
      got.add(index); done += bytes.length;
      writes = writes.then(() => fh.write(bytes, 0, bytes.length, index * FETCH_CHUNK_BYTES).then(() => undefined)).catch((e) => { this.#o.log?.('fetch-write-failed', { code: String((e as { code?: string }).code ?? 'error') }); fail({ ok: false, reason: 'disk' }); });
      onProgress(done, total);
    });
    try {
      onProgress(0, total);
      let next = 0;
      while (got.size < parts && !failed) {
        if (signal?.aborted) { fail({ ok: false, reason: 'cancelled' }); break; }
        // keep `win` pieces in flight: ask for new ones, and again for any that waited too long
        const now = Date.now(); let inFlight = 0;
        for (const [i, a] of asked) { if (got.has(i)) continue; inFlight++; if (now - a.at > wait) { if (a.n >= tries) { fail({ ok: false, reason: 'cut' }); break; } a.n++; a.at = now; if (!this.send(to, KIND_FETCH_GET, getBody({ id, index: i }))) a.at = now - wait + 500; } }
        while (!failed && inFlight < win && next < parts) { asked.set(next, { at: now, n: 1 }); this.send(to, KIND_FETCH_GET, getBody({ id, index: next })); next++; inFlight++; }
        await sleep(10, signal);
      }
      await writes;
      if (!failed) await fh.sync();
    } finally { this.#chunks.delete(key); await fh.close(); this.send(to, KIND_FETCH_END, endBody({ id })); }
    // WHY the file goes on every failure: a half-downloaded copy is never kept (nothing resumes it)
    if (failed) { await fs.promises.rm(dest, { force: true }); return failed; }
    const same = (await sha256OfFile(dest)).equals(head.sha!);
    if (!same) { await fs.promises.rm(dest, { force: true }); return { ok: false, reason: 'verify-failed' }; }
    return { ok: true };
  }
}
