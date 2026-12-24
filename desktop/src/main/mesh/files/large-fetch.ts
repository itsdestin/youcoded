// Fetching and serving large files (files/large.ts keeps them out of history). One file at a time, pulled piece by piece from a device that is on; the pieces travel as bulk traffic, so on the relay
// ordinary messages keep their share and on same-wifi they go straight across. A partial file is a plain prefix in `.youcoded/mesh-files/large/`, so it continues after anything that stops it.
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import type { CborValue } from '../crypto/cbor';
import { fingerprint, syncFile } from './large';
import { PIECE_SIZES, type PaceTicket } from '../bulk-pace';
import { GET_FILE } from './missing-words';
import { ensureDirOne } from '../fs-durable';
import { freeBytesNear } from './fetch-place';
import { KIND_LARGE_GET, KIND_LARGE_PIECE, LARGE_PIECE_BYTES, type LargeGetBody, type LargePieceBody } from './wire';
import type { FilesLink, MeshProject } from './project';
import { reportFailure } from '../../report-failure';

/** What a file that is not here shows. `not-here` can be asked for; `cant-now` (no device that has it is on, or it stopped part-way) continues by itself. */
type LargeState = 'not-here' | 'downloading' | 'cant-now' | 'no-room';
export interface LargeRow { path: string; size: number; state: LargeState; /** bytes here so far */ done: number; /** an older version of the file is here and still opens */ hasOld: boolean; /** with `no-room`: bytes still needed */ need?: number; /** with `no-room`: free bytes on the disk */ free?: number; /** with `cant-now`: this device's own drive would not take it, so no other device is waited for */ refused?: boolean }

/** `stopped`: a person said stop; it stays so until asked for, on computers too. `again`: a failed one is due another try (what it shows changes only when it gets somewhere). */
interface Item { project: string; sha: string; size: number; paths: string[]; hasOld: boolean; tapped: boolean; stopped: boolean; state: LargeState; done: number; need?: number; free?: number; blocked: boolean; refused?: boolean; again?: boolean; /** devices that said they have no such file, since they last came on */ no?: Set<string>; misses?: number; notBefore?: number }
interface Asked { at: number; len: number; ticket: PaceTicket | null }
/** `asked` and `got` are keyed by the byte a piece starts at. `whole`: this device's app is older and only sends whole LARGE_PIECE_BYTES pieces. `ask` / `write`: how far asked and written. */
interface Active { item: Item; peer: string; asked: Map<number, Asked>; got: Map<number, Buffer>; wake: () => void; gone: boolean; whole: boolean; ask: number; write: number }

export interface LargeOptions {
  link: FilesLink & { directTo?(deviceHex: string): boolean };
  auto: boolean;
  project(id: string): MeshProject | null;
  /** Devices that are on. */
  peers(): string[];
  /** Every other device in the group, on or off. */
  members(): string[];
  group(projectId: string): string;
  log?: (m: string) => void;
  /** Test seams. */
  freeBytes?: (near: string) => Promise<number>; pieceWaitMs?: number; retryMs?: number; asksMs?: number;
}

const key = (project: string, sha: string): string => `${project}:${sha}`;
/** Stop is remembered by the file's name as well as its content, so a new version of a stopped file is not fetched by itself either. */
const stopMark = (rel: string): string => `stop-${createHash('sha256').update(rel).digest('hex')}`;
/** Room left free on the disk beyond the file itself. */
const SPARE_BYTES = 200 * 1024 * 1024;

export class LargeTransfers {
  private readonly items = new Map<string, Item>();
  private active: Active | null = null;
  private busy: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private serving = new Map<string, Promise<void>>();
  private queued = 0;
  private stopped = false;
  constructor(private readonly o: LargeOptions) {}

  // ---- what is wanted ----------------------------------------------------------------------------------------------------------------
  private refreshing: Promise<void> = Promise.resolve();
  refresh(projectId: string): Promise<void> {
    this.refreshing = this.refreshing.then(() => this.refreshNow(projectId)).catch((cause) => reportFailure({ what: 'look at which large files a project is waiting for', cause, where: 'mesh.files' }));
    return this.refreshing;
  }
  private async refreshNow(projectId: string): Promise<void> {
    const p = this.o.project(projectId); if (!p) return;
    const wanted = await p.largeWanted();
    const names = await fs.promises.readdir(p.largeDir).catch(() => [] as string[] /* benign: nothing fetched or stopped yet */);
    const seen = new Set<string>();
    for (const w of wanted) {
      const k = key(projectId, w.sha);
      let it = this.items.get(k);
      if (!it) {
        const done = await sizeOf(path.join(p.largeDir, `${w.sha}.part`));
        it = { project: projectId, sha: w.sha, size: w.size, paths: [], hasOld: false, tapped: done !== null, stopped: false, state: 'not-here', done: done ?? 0, blocked: false };
        this.items.set(k, it);
      }
      if (!seen.has(k)) { it.paths = []; it.hasOld = false; it.blocked = true; seen.add(k); }
      it.paths.push(w.path); it.hasOld ||= w.hasOld; it.blocked &&= w.blocked;
    }
    for (const [k, it] of this.items) {
      if (it.project !== projectId) continue;
      if (!seen.has(k)) { this.items.delete(k); await fs.promises.rm(path.join(p.largeDir, `${it.sha}.part`), { force: true }); continue; }
      it.stopped = it.paths.every((rel) => names.includes(stopMark(rel)));
      if (it.stopped) { it.tapped = false; it.state = 'not-here'; }
    }
    // a mark for a file that is no longer waiting says nothing about a later one of that name
    const marks = new Set(wanted.map((w) => stopMark(w.path)));
    for (const n of names) if (n.startsWith('stop-') && !marks.has(n)) await fs.promises.rm(path.join(p.largeDir, n), { force: true });
    this.watchAsks();
    this.run();
  }
  /** Stop fetching this file (and do not start it again by itself) until it is asked for. What has arrived is kept. */
  async stopOne(projectId: string, rel: string): Promise<boolean> {
    await this.refresh(projectId);
    const it = [...this.items.values()].find((i) => i.project === projectId && i.paths.includes(rel));
    const p = this.o.project(projectId);
    if (!it || !p) return false;
    await fs.promises.mkdir(p.largeDir, { recursive: true });
    for (const at of it.paths) await fs.promises.writeFile(path.join(p.largeDir, stopMark(at)), '');
    it.stopped = true; it.tapped = false; it.state = 'not-here';
    this.active?.wake();
    return true;
  }
  /** WHY a file to ask by: an assistant with no tool of its own (Claude Code) can only write files. Looked at while something is waiting. */
  private asks: ReturnType<typeof setInterval> | null = null;
  private watchAsks(): void {
    if (this.items.size && !this.asks && !this.stopped) { this.asks = setInterval(() => void this.takeAsks().catch((cause) => reportFailure({ what: 'read which project files an assistant asked for', cause, where: 'mesh.files' })), this.o.asksMs ?? 3000); this.asks.unref?.(); }
    else if (!this.items.size && this.asks) { clearInterval(this.asks); this.asks = null; }
  }
  private async takeAsks(): Promise<void> {
    for (const id of new Set([...this.items.values()].map((i) => i.project))) {
      const p = this.o.project(id); if (!p) continue;
      const file = path.join(p.o.space.root, ...GET_FILE.split('/'));
      const text = await fs.promises.readFile(file, 'utf8').catch(() => null /* benign: nobody has asked */);
      if (text === null) continue;
      await fs.promises.rm(file, { force: true });
      for (const line of text.split('\n').slice(0, 100)) if (line.trim()) await this.get(id, line.trim().replace(/^\.\//, ''));
    }
  }
  drop(projectId: string): void { for (const [k, it] of this.items) if (it.project === projectId) this.items.delete(k); }

  /** The files of a project that are not (wholly) here. One that will be fetched and waits its turn reads as downloading. */
  rows(projectId: string): LargeRow[] {
    const rows: LargeRow[] = [];
    const on = new Set(this.o.peers());
    for (const it of this.items.values()) {
      // what a device said before it went off no longer counts: it may come back with the file
      for (const p of it.no ?? []) if (!on.has(p)) it.no!.delete(p);
      // WHY no row only while every other device is on and has said it has no such file (or there is no other device): waiting would be for ever. One that is off might have it. Nothing is deleted
      if (it.project !== projectId || (it.state === 'cant-now' && !it.blocked && !it.refused && this.o.members().every((p) => it.no?.has(p)))) continue;
      const state: LargeState = it.state === 'not-here' && !it.stopped && (this.o.auto || it.tapped) ? 'downloading' : it.state;
      for (const p of it.paths) rows.push({ path: p, size: it.size, state, done: it.done, hasOld: it.hasOld, ...(it.need !== undefined ? { need: it.need, free: it.free } : {}), ...(state === 'cant-now' && it.refused ? { refused: true } : {}) });
    }
    return rows.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /** A person (or an assistant) asked for this file. False: it is not one that is waiting. */
  async get(projectId: string, rel: string): Promise<boolean> {
    await this.refresh(projectId);
    const it = [...this.items.values()].find((i) => i.project === projectId && i.paths.includes(rel));
    const p = this.o.project(projectId);
    if (!it || !p) return false;
    it.tapped = true; it.stopped = false; it.again = true; delete it.misses; delete it.notBefore;
    p.forgetRefusals(it.sha);
    for (const at of it.paths) await fs.promises.rm(path.join(p.largeDir, stopMark(at)), { force: true });
    // WHY an empty partial now: it is what says "this one was asked for" after a restart
    await ensureDirOne(p.largeDir).catch(() => fs.promises.mkdir(p.largeDir, { recursive: true }));
    await (await fs.promises.open(path.join(p.largeDir, `${it.sha}.part`), 'a')).close();
    this.run();
    return true;
  }
  /** A device came on: try again what could not be had. */
  retry(device?: string): void {
    if (device) for (const it of this.items.values()) it.no?.delete(device);
    // WHY looked at first: what stood in the way (a drive away, a read-only folder) may be gone
    for (const id of new Set([...this.items.values()].map((i) => i.project))) void this.refresh(id);
    this.refreshing = this.refreshing.then(() => { for (const it of this.items.values()) if (it.state === 'cant-now' || it.state === 'no-room') it.again = true; this.run(); });
  }
  stop(): void { this.stopped = true; if (this.timer) clearTimeout(this.timer); if (this.asks) clearInterval(this.asks); this.active?.wake(); }
  /** Resolves when nothing is being fetched. */
  async idle(): Promise<void> { await this.refreshing; while (this.busy) { await this.busy; await this.refreshing; } }

  private run(): void {
    if (this.busy || this.stopped) return;
    const next = [...this.items.values()].filter((i) => (this.o.auto || i.tapped) && !i.stopped && (i.state === 'not-here' || i.state === 'downloading' || i.again) && (i.notBefore ?? 0) <= Date.now()).sort((a, b) => Number(b.tapped) - Number(a.tapped))[0];
    if (!next) return;
    this.busy = this.download(next).catch((cause) => { next.state = 'cant-now'; reportFailure({ what: 'fetch a large project file (it is tried again)', cause, where: 'mesh.files' }); })
      .finally(() => {
        this.busy = null;
        if ([...this.items.values()].some((i) => i.state === 'cant-now' || i.state === 'no-room') && !this.timer && !this.stopped) {
          this.timer = setTimeout(() => { this.timer = null; this.retry(); }, this.o.retryMs ?? 30_000); this.timer.unref?.();
        }
        this.run();
      });
  }

  // ---- receiving ---------------------------------------------------------------------------------------------------------------------
  private async download(it: Item): Promise<void> {
    const p = this.o.project(it.project); if (!p) { this.items.delete(key(it.project, it.sha)); return; }
    it.again = false;
    if (it.blocked) { it.state = 'cant-now'; return; }
    await fs.promises.mkdir(p.largeDir, { recursive: true });
    const part = path.join(p.largeDir, `${it.sha}.part`);
    // a name on another disk (a drive inside the project) needs the room there too
    const short = await p.largeRoomShort(it.sha);
    if (short) { it.state = 'no-room'; it.need = short.need; it.free = short.free; return; }
    // WHY before anything is read: a file the drive refused is not fetched or copied whole again until something has changed
    it.refused = await p.largeRefused(it.sha);
    if (it.refused) { it.state = 'cant-now'; delete it.need; delete it.free; return; }
    let have = (await sizeOf(part)) ?? 0;
    if (have !== it.size) {
      if (have > it.size) have = 0;
      have -= have % LARGE_PIECE_BYTES;
      const free = await (this.o.freeBytes ?? freeBytesNear)(p.largeDir);
      if (free < it.size - have + SPARE_BYTES) { it.state = 'no-room'; it.need = it.size - have + SPARE_BYTES - free; it.free = free; return; }
      // room was found: a row that said otherwise is downloading again
      if (it.state === 'no-room') it.state = 'downloading';
      delete it.need; delete it.free;
      if (await p.largeCopyHere(it.sha, part)) have = it.size;
      else {
        await (await fs.promises.open(part, 'a')).close();
        await fs.promises.truncate(part, have); it.done = have;
        for (const peer of this.o.peers()) { have = await this.pull(it, peer, part, have); if (have === it.size || this.stopped) break; }
      }
      if (have !== it.size) { it.state = it.stopped ? 'not-here' : 'cant-now'; return; }
    }
    it.done = it.size;
    const got = await fingerprint(part);
    if (got?.sha !== it.sha) {
      await fs.promises.rm(part, { force: true }); it.done = 0; it.state = 'cant-now'; this.o.log?.('a fetched large file did not match its fingerprint: thrown away');
      // WHY longer each time: a file that is wrong at its source would otherwise be fetched whole, over and over
      it.misses = (it.misses ?? 0) + 1; it.notBefore = Date.now() + Math.min((this.o.retryMs ?? 30_000) * 2 ** it.misses, 3_600_000);
      return;
    }
    await syncFile(part);
    await p.placeLarge(it.sha, part);
    await this.refresh(it.project);
    // still wanted: it could not be put in its place just now, and is tried again later
    if (this.items.get(key(it.project, it.sha)) !== it) return;
    const left = await p.largeRoomShort(it.sha);
    if (left) { it.state = 'no-room'; it.need = left.need; it.free = left.free; return; }
    it.refused = await p.largeRefused(it.sha); it.state = 'cant-now';
  }

  /** Pull from one device from `have` on; returns how far the file got. Pieces are written strictly in order. */
  private async pull(it: Item, peer: string, part: string, have: number): Promise<number> {
    const a: Active = { item: it, peer, asked: new Map(), got: new Map(), wake: () => undefined, gone: false, whole: false, ask: have, write: have };
    this.active = a;
    const fh = await fs.promises.open(part, 'r+');
    const wait = this.o.pieceWaitMs ?? 30_000;
    // PROTOCOL.md "Files and live messages": how much is under way, and so how big a piece is, follows the link's speed
    const pace = this.o.link.pace?.('in', peer);
    let heard = Date.now();
    const get = (at: number, len: number): CborValue => ({ project: it.project, sha: it.sha, index: Math.floor(at / LARGE_PIECE_BYTES), ...(pace && !a.whole ? { at, len } : {}) });
    // never across the end of a whole piece: an older app, and `index`, know only those
    const size = (at: number): number => {
      const rest = LARGE_PIECE_BYTES - (at % LARGE_PIECE_BYTES);
      const want = !pace || a.whole ? LARGE_PIECE_BYTES : pace.pieceBytes();
      return want >= PIECE_SIZES[PIECE_SIZES.length - 1] ? rest : Math.min(want, rest);
    };
    try {
      while (a.write < it.size && !a.gone && !this.stopped && this.items.get(key(it.project, it.sha)) === it && !it.stopped) {
        const window = this.o.link.directTo?.(peer) ? 16 : 6;
        while (a.ask < it.size && a.asked.size < window) {
          const at = a.ask; const len = Math.min(size(at), it.size - at);
          const ticket = pace ? pace.take(len) : null;
          if (pace && !ticket) break;
          if (!this.send(peer, it.project, KIND_LARGE_GET, get(at, len))) { ticket?.done(); break; }
          a.asked.set(at, { at: Date.now(), len, ticket }); a.ask += len;
        }
        const piece = a.got.get(a.write);
        if (piece) {
          await fh.write(piece, 0, piece.length, a.write);
          a.got.delete(a.write); a.asked.delete(a.write); a.write += piece.length; heard = Date.now();
          it.done = Math.min(it.size, a.write); it.state = 'downloading';
          continue;
        }
        if (Date.now() - heard > wait * 3 || !this.o.peers().includes(peer)) break;
        const now = Date.now();
        for (const [at, q] of a.asked) if (!a.got.has(at) && now - q.at > wait && this.send(peer, it.project, KIND_LARGE_GET, get(at, q.len))) { q.at = now; q.ticket?.late(); }
        await new Promise<void>((resolve) => { const t = setTimeout(resolve, Math.min(wait, pace && a.asked.size === 0 ? 20 : 250)); a.wake = () => { clearTimeout(t); resolve(); }; });
      }
    } finally { for (const q of a.asked.values()) q.ticket?.done(); this.active = null; await fh.close(); }
    return Math.min(it.size, a.write);
  }

  onPiece(sender: string, b: LargePieceBody): void {
    const a = this.active;
    if (!a || a.peer !== sender || a.item.sha !== b.sha || a.item.project !== b.project) return;
    const start = b.at ?? b.index * LARGE_PIECE_BYTES;
    let q = a.asked.get(start);
    const whole = Math.min(LARGE_PIECE_BYTES, a.item.size - b.index * LARGE_PIECE_BYTES);
    // WHY: a whole piece with no `at` answering a smaller ask is an older app. What was asked for is forgotten and it is asked for whole pieces, keeping this one.
    if (b.bytes && b.at === undefined && !a.whole && b.bytes.length === whole && q?.len !== whole) {
      if (start < a.write) return;
      a.whole = true;
      for (const x of a.asked.values()) x.ticket?.done();
      a.asked.clear(); a.got.clear(); a.ask = a.write;
      if (start === a.write) { q = { at: Date.now(), len: whole, ticket: null }; a.asked.set(start, q); a.ask = start + whole; }
    }
    // (an older app says "no" for the whole piece, whatever part of it was asked for)
    if (!q && !b.bytes && [...a.asked.keys()].some((k) => Math.floor(k / LARGE_PIECE_BYTES) === b.index)) q = { at: 0, len: 0, ticket: null };
    if (!q) return;
    // a piece must be exactly as long as was asked for at its place in the file
    if (!b.bytes) { if (b.later) a.item.no?.delete(sender); else (a.item.no ??= new Set()).add(sender); a.gone = true; }
    else if (b.bytes.length !== q.len) a.gone = true;
    else { a.item.no?.delete(sender); q.ticket?.arrived(); q.ticket = null; a.got.set(start, b.bytes); }
    a.wake();
  }

  // ---- serving -----------------------------------------------------------------------------------------------------------------------
  /** WHY one at a time per device and a bounded queue: a piece is read only when it can be sent, so memory never follows the number of requests. */
  onGet(sender: string, b: LargeGetBody): void {
    if (this.queued >= 64) return;   // the asker asks again
    this.queued++;
    const run = (this.serving.get(sender) ?? Promise.resolve()).then(() => this.answer(sender, b))
      .catch((cause) => reportFailure({ what: 'send a piece of a large file to another device', cause, where: 'mesh.files' }))
      .finally(() => { this.queued--; });
    this.serving.set(sender, run);
  }
  private async answer(sender: string, b: LargeGetBody): Promise<void> {
    const p = this.o.project(b.project);
    const from = b.index * LARGE_PIECE_BYTES; const at = b.at ?? from; const len = b.len ?? LARGE_PIECE_BYTES;
    if (at < from || at + len > from + LARGE_PIECE_BYTES) return;
    const bytes = p ? await p.largePiece(b.sha, at, len) : null;
    // WHY "later" and not "no": a file being changed, or on a drive that is out, is still this device's to send; "no" would take its row off the others' lists
    const body = { project: b.project, sha: b.sha, index: b.index, ...(b.at !== undefined ? { at } : {}), ...(bytes?.length ? { bytes } : p && await p.largeKept(b.sha) ? { later: true } : {}) };
    for (let tries = 0; tries < 600 && !this.stopped; tries++) {
      if (this.send(sender, b.project, KIND_LARGE_PIECE, body)) return;
      const ms = this.o.link.roomInMs?.() ?? 0; if (ms <= 0) return;   // not for lack of room (offline): the asker asks again
      await new Promise((r) => setTimeout(r, Math.min(ms, 1000)));
    }
  }
  private send(to: string, project: string, kind: string, body: CborValue): boolean { return this.o.link.sendLive({ group: this.o.group(project), kind, body, to: Buffer.from(to, 'hex'), bulk: true }); }
}

async function sizeOf(file: string): Promise<number | null> {
  try { return (await fs.promises.stat(file)).size; } catch { /* benign: not there */ return null; }
}
