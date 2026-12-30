// "Delete this version", everywhere. One synced flag per press says which version and how long it was then; every device applies it on its own, repeatably.
//
//   erase:<version>:<line>  delete that version (and what only it holds) up to here
//   side:<version>:<hash>   a side file that went with it, for a device that never had the lines
//   kept:<version>:<line>   the version stays after all (newer words, a reply running on it, or it turned out to be the chat): its `erase:` flags are switched off
//
// A whole-chat delete can reuse this: the same pass with every version a target and nothing surviving.
//
// ORDER (crash safety): the note of what is deleted (keyed fingerprints, never text) is saved BEFORE anything is removed, and the store copy goes LAST,
// since it is where the fingerprints come from. Nothing is ever removed that a surviving version of this chat also holds.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { analyseLine } from './store/classify';
import { extractCcReplies, extractCcUserTurns, extractNativeReplies, extractNativeUserTurns } from '../chatsearch-index/index-core';
import type { RuntimeKind } from './store/chain';
import { countsForCombine } from './control/combine-chain';
import { writeFileDurable, readFileIfExists } from './fs-durable';
import { incarnationId, MAX_INCARNATIONS } from './replicator/idmap';
import { sideChatDir } from './old-chats-size';
import type { ChatStore } from './store';
import type { Replicator } from './replicator';
import { Refs, copyLines, fileLines, slicer } from './version-erase-text';
import { doomed, dropHelpers, groupsOf, noteKey, sideHash, type Sides } from './version-erase-sides';

const ERASE = 'erase:'; const KEPT = 'kept:'; const SIDE = 'side:';
export const eraseFlag = (version: string, line: number): string => `${ERASE}${version}:${line}`;
const keptFlag = (version: string, line: number): string => `${KEPT}${version}:${line}`;
const furthest = (flags: Record<string, boolean>, prefix: string): number | null => {
  let top: number | null = null;
  for (const [name, on] of Object.entries(flags ?? {})) {
    if (!on || !name.startsWith(prefix)) continue;
    const n = Number(name.slice(prefix.length));
    if (Number.isSafeInteger(n) && n >= 0 && (top === null || n > top)) top = n;
  }
  return top;
};
/** The line a version is deleted up to; null when it is not (never was, or it was kept after all and not deleted again). */
export const erasedUpTo = (flags: Record<string, boolean>, version: string): number | null => furthest(flags, `${ERASE}${version}:`);

/** Words a person or the assistant wrote. WHY so narrow: a program's own closing lines must not bring a deleted version back. */
function hasWords(runtime: RuntimeKind, line: Uint8Array): boolean {
  const i = analyseLine(runtime, line);
  if (!i.conversation || i.nativeEnd || i.interrupt || i.apiError || i.type === 'context-clear') return false;
  try {
    const o = JSON.parse(Buffer.from(line).toString('utf8')) as { isMeta?: boolean; message?: { content?: unknown } };
    const c = o.message?.content;
    return !o.isMeta && !(typeof c === 'string' && /^<(command-|local-command)/.test(c));
  } catch { return true; /* benign: a line that cannot be read counts, so it is kept */ }
}

interface Note { v: 1; chat: string; lines: string[]; /** fingerprints of the ids the deleted lines refer to; every removal is judged again against what stays */ refs: string[]; versions: string[]; /** files that could not be removed safely: `size:mtime` while unchanged they are not read back */ left: Record<string, string>; /** fingerprints of the helpers removed */ helpers?: string[]; /** which lines were whose: a file left on disk and written on brings that version back */ by?: Record<string, string[]> }

interface MainCopy {
  /** The control log has nothing waiting or undecided about who has the chat. */
  settled: boolean;
  /** The chat's copy, when it is all here. */
  version: string | null;
  /** Every listed copy is all here, so "which one is the chat" is not a guess. */
  complete: boolean;
  /** Is this version the one the log names as the chat (whatever has arrived of it)? */
  names(version: string): boolean;
  /** The line the chat stood at when the log last gave it to a device ("Continue here", a move): the chat has it. null: the log names none. */
  at: { lines: number; hash: string } | null;
}
interface OpenSession {
  /** It writes a copy the chat has moved on from: it takes no messages any more. */
  losing: boolean;
  file: string | null;
  /** A reply is running or a message is waiting. */
  working: boolean;
  end(): Promise<void>;
}
export interface EraseDeps {
  /** `<mesh>/erased` */
  dir: string;
  seal: { seal(b: Buffer): Buffer; open(b: Buffer): Buffer };
  store: ChatStore;
  rep: Replicator;
  sideDir: string;
  flags(chat: string): Promise<Record<string, boolean>>;
  setFlag(chat: string, name: string, on: boolean): Promise<void>;
  /** Which copy the chat is, as far as this device can be sure. */
  main(chat: string): Promise<MainCopy>;
  /** This device's chat files of the chat, under any of its names. */
  chatFiles(chat: string): Promise<string[]>;
  /** The app's own backup copies of those files (older sync). Never a reason to keep a version. */
  backupFiles(chat: string): Promise<string[]>;
  /** Drop these messages from what chat search indexed of the chat; `reread`: a chat file went. False: the index is busy. */
  forgetSearch(chat: string, texts: ReadonlySet<string>, reread: boolean): Promise<boolean>;
  /** Helper and result files in the runtime's folders: key -> file. */
  sideFiles(chat: string, file: string | null): Promise<Map<string, string>>;
  /** A helper's files in the runtime's folders, by its id: a device's own notes need not list one it was only given. */
  helperFiles(chat: string, ids: ReadonlySet<string>): Promise<Map<string, string>>;
  /** Forget what the side-file engine noted about these keys; false when it is not running (tried again). */
  forgetSide(chat: string, keys: ReadonlySet<string>, remove: () => Promise<void>): Promise<boolean>;
  /** The app's open session of the chat on this device, or null. */
  session(chat: string): Promise<OpenSession | null>;
  /** A file written this short a while ago may belong to a program the app did not start. */
  quietMs: number;
  /** Read what the chat files hold into the store first. */
  catchUp(): Promise<void>;
  /** The feed must look up which copy it writes again. */
  refollow(chat: string): void;
  log?: (event: string, fields?: Record<string, string | number>) => void;
  /** Test seam: a kill at a named step. */
  step?: (name: string) => void;
}

/** A stored copy as compared: per line its fingerprint, or null for a program's own bookkeeping. */
interface Copy { wire: string; marks: Array<string | null>; words: boolean }

export class Eraser {
  readonly #d: EraseDeps;
  #secret: Buffer | null = null;
  readonly #left = new Set<string>();
  readonly #seen = new Map<string, string>();
  /** When this device itself closed a chat's session: what it wrote until then is not an outside program's. */
  readonly #closed = new Map<string, number>();
  /** Helper notes files last seen, so a change to one is noticed. */
  readonly #notes = new Map<string, string[]>();
  readonly #queue = new Map<string, Promise<void>>();
  constructor(d: EraseDeps) { this.#d = d; }

  #noteFile(chat: string): string { return path.join(this.#d.dir, `${sideChatDir(chat)}.json`); }
  async #note(chat: string): Promise<Note | null> {
    const raw = await readFileIfExists(this.#noteFile(chat));
    return raw ? JSON.parse(raw.toString('utf8')) as Note : null;
  }
  /** The app ended its own session of the chat: what was written until now is not an outside program's, and is not waited for. */
  sessionClosed(chat: string): void { this.#closed.set(chat, Date.now()); }
  /** Before the chat feed first looks: the files it must not read back. */
  async load(): Promise<void> {
    for (const n of await fsp.readdir(this.#d.dir).catch(() => [] as string[] /* benign: nothing was ever deleted */)) {
      if (!n.endsWith('.json')) continue;
      const note = JSON.parse(await fsp.readFile(path.join(this.#d.dir, n), 'utf8')) as Note;
      for (const f of Object.keys(note.left)) this.#left.add(f);
    }
  }
  /** A file left in place that still holds deleted lines. WHY even after it changes: this judges it first, so words added
   *  to it bring the version back under its own id instead of the feed filing them as a new one. */
  ignores(file: string): boolean { return this.#left.has(file); }

  /** Apply whatever the chat's flags say. Safe to call at any time, any number of times. */
  run(chat: string): Promise<void> {
    const next = (this.#queue.get(chat) ?? Promise.resolve()).then(() => this.#apply(chat));
    this.#queue.set(chat, next.catch(() => undefined /* benign: the caller gets the failure; this copy only keeps the queue moving */));
    return next;
  }

  async #key(): Promise<Buffer> {
    if (this.#secret) return this.#secret;
    const file = path.join(this.#d.dir, 'key.bin');
    const raw = await readFileIfExists(file);
    if (raw) return (this.#secret = this.#d.seal.open(raw));
    const made = randomBytes(32);
    await fsp.mkdir(this.#d.dir, { recursive: true, mode: 0o700 });
    await writeFileDurable(file, this.#d.seal.seal(made));
    return (this.#secret = made);
  }

  async #apply(chat: string): Promise<void> {
    const d = this.#d; const step = d.step ?? (() => undefined); const turn = slicer();
    let flags = await d.flags(chat);
    const named = new Set(Object.keys(flags).filter((n) => n.startsWith(ERASE)).map((n) => n.split(':')[1]));
    const had = await this.#note(chat);
    if (!named.size && !had) return;
    const chatWires = (): Buffer[] => d.rep.versions().filter((w) => d.rep.describe(w)?.chatId === chat);
    const mirror = path.join(d.sideDir, 'files', sideChatDir(chat));
    const session = await d.session(chat);
    const recent = (mtimeMs: number): boolean => mtimeMs > (this.#closed.get(chat) ?? 0) && Date.now() - mtimeMs < d.quietMs;
    const main = await d.main(chat);
    // WHY a signature: this runs on every tick; reading the chat again is only worth it when a flag, a copy, a file or the open session changed
    const signature = async (): Promise<string> => JSON.stringify([Object.keys(flags).filter((n) => [ERASE, KEPT, SIDE].some((p) => n.startsWith(p)) && flags[n]).sort(),
      [!!session, session?.losing, session?.working], [main.settled, main.version, main.complete, main.at?.hash],
      await Promise.all(chatWires().map((w) => d.rep.localId(w).then((l) => d.store.head(l)).then((h) => h.hash, () => '-'))),
      await Promise.all([...await d.chatFiles(chat), ...await d.backupFiles(chat), ...this.#notes.get(chat) ?? [], ...await walk(mirror)].map((f) => fsp.stat(f).then((s) => `${f}:${s.size}:${s.mtimeMs}:${recent(s.mtimeMs)}`, () => f)))]);
    const seen = await signature();
    if (this.#seen.get(chat) === seen) return;
    await d.catchUp();
    flags = await d.flags(chat);
    const wires = chatWires();
    const runtime = d.rep.describe(wires[0] ?? Buffer.alloc(0))?.runtime ?? 'claude-code';

    // a version written on since it was deleted comes back
    const note: Note = had ?? { v: 1, chat, lines: [], refs: [], versions: [], left: {} };
    const revived = note.versions.filter((v) => erasedUpTo(flags, v) === null);
    if (revived.length) {
      for (const v of revived) await d.rep.unerase(Buffer.from(v, 'hex'));
      // (the fingerprints are dropped whole: the pass below rebuilds them from whatever is still deleted)
      for (const f of Object.keys(note.left)) this.#left.delete(f);
      for (const v of revived) delete note.by?.[v];
      note.versions = note.versions.filter((v) => !revived.includes(v)); note.lines = []; note.refs = []; note.helpers = []; note.left = {};
      await this.#save(note);
    }

    const targets = new Set([...named].filter((v) => erasedUpTo(flags, v) !== null));
    if (!targets.size) return;
    const key = await this.#key();
    const mark = (l: Uint8Array | string): string => createHmac('sha256', key).update(l).digest('hex').slice(0, 32);
    const locals = new Map<string, Buffer>();
    for (const w of wires) {
      const local = await d.rep.localId(w).catch(() => null /* benign: announced but not here, or deleted */);
      if (local) locals.set(w.toString('hex'), local);
    }
    const copies = new Map<string, Copy>();
    for (const [wire, local] of locals) {
      const c: Copy = { wire, marks: [], words: false };
      const upTo = targets.has(wire) ? erasedUpTo(flags, wire)! : Infinity;
      for await (const l of copyLines(d.store, local)) {
        if (c.marks.length >= upTo && !c.words && hasWords(runtime, l)) c.words = true;
        c.marks.push(countsForCombine(l) ? mark(l) : null);
        await turn();
      }
      copies.set(wire, c);
    }
    // The version stays after all: its delete is switched off (not outranked), so deleting it again later is an ordinary delete.
    const keep = async (versions: Iterable<string>): Promise<void> => {
      for (const v of versions) {
        const local = locals.get(v);
        await d.setFlag(chat, keptFlag(v, local ? (await d.store.head(local)).lines : 0), true);
        for (const [n, on] of Object.entries(flags)) if (on && n.startsWith(`${ERASE}${v}:`)) await d.setFlag(chat, n, false);
      }
    };
    // newer words than the delete had seen (another device may not know yet)
    const written = [...targets].filter((v) => copies.get(v)?.words);
    if (written.length) { await keep(written); return this.#apply(chat); }
    // WHY nothing happens before the log is settled and the chat's own copy is here: a delete that names the chat itself must lose, never remove it
    if (!main.settled) return;
    // WHY not the guess alone: "the longest copy by the chat's device" can be the deleted one itself, when that device's new copy has not arrived yet, and that
    // cancelled the delete. A copy without the line the log names is not shown to be the chat; one elsewhere that has it is. With none here: not known, wait.
    let current = main.version;
    if (current && targets.has(current) && !main.names(current) && main.at && !(await this.#has(locals.get(current), main.at))) {
      const holders: Array<{ wire: string; lines: number }> = [];
      for (const [wire, local] of locals) if (!targets.has(wire) && await this.#has(local, main.at)) holders.push({ wire, lines: copies.get(wire)!.marks.length });
      const holder = holders.sort((a, b) => b.lines - a.lines || (a.wire < b.wire ? -1 : 1))[0];
      // (a copy that is only the holder's first part may be the chat itself still arriving: nothing is decided on it)
      if (!holder || await this.#startOf(locals.get(current), locals.get(holder.wire)!)) return;
      current = holder.wire;
    }
    const isChat = [...targets].filter((v) => main.names(v) || (main.complete && v === current));
    if (isChat.length) { await keep(isChat); return this.#apply(chat); }
    if (!current || !copies.has(current)) return;
    // a copy this device never had is marked at once, so it is never fetched
    const absent = [...targets].filter((v) => !copies.has(v) && d.rep.erased(Buffer.from(v, 'hex')) === null);
    if (absent.length) {
      note.versions = [...new Set([...note.versions, ...absent])]; await this.#save(note);
      for (const v of absent) await d.rep.erase(Buffer.from(v, 'hex'), this.#keep(v, targets, wires));
    }

    const counting = (c: Copy | undefined): string[] => (c?.marks ?? []).filter((m): m is string => m !== null);
    const mainMarks = new Set(counting(copies.get(current)));
    const gone = new Set(note.lines);
    for (const v of targets) for (const m of counting(copies.get(v))) if (!mainMarks.has(m)) gone.add(m);
    // other copies that hold deleted lines and nothing of their own are pieces of the deleted version (an older copy, a device's file read again)
    for (const c of copies.values()) {
      if (c.wire === current || targets.has(c.wire)) continue;
      const own = counting(c).filter((m) => !mainMarks.has(m));
      if (own.length && own.every((m) => gone.has(m))) { targets.add(c.wire); await d.setFlag(chat, eraseFlag(c.wire, c.marks.length), true); }
    }
    const survivors = [...copies.values()].filter((c) => !targets.has(c.wire));
    const kept = new Set(survivors.flatMap(counting));
    for (const m of kept) gone.delete(m);

    // the side files there are, and what the lines that go and that stay refer to
    const chatFiles = await d.chatFiles(chat);
    const sides: Sides = new Map();
    const add = (k: string, f: string): void => { if (!sides.get(k)?.includes(f)) sides.set(k, [...(sides.get(k) ?? []), f]); };
    for (const f of await walk(mirror)) add(path.relative(mirror, f).split(path.sep).join('/'), f);
    for (const file of [null, ...chatFiles]) for (const [k, f] of await d.sideFiles(chat, file)) add(k, f);
    const helpers = new Set([...sides.keys()].filter((k) => /^(helper|report)\//.test(k)).map((k) => k.split('/')[1].split('.')[0]));
    if (helpers.size) for (const [k, f] of await d.helperFiles(chat, helpers)) add(k, f);
    const aside = path.join(d.sideDir, 'aside', sideChatDir(chat));
    const replaced = (await walk(aside)).filter((f) => f.endsWith('delegations.json'));
    const groups = await groupsOf(sides, replaced);
    const idsAt = (att: boolean): Set<string> => new Set([...groups].filter(([n]) => n.startsWith('att:') === att).flatMap(([, g]) => g.ids));
    const refs = new Refs(idsAt(false), idsAt(true));
    // what chat search may hold of the deleted lines, less anything a line that stays also says
    const said = { gone: new Set<string>(), kept: new Set<string>() };
    const heard = (l: Buffer | Uint8Array, isGone: boolean): void => { for (const t of wordsOf(runtime, l)) said[isGone ? 'gone' : 'kept'].add(t); };
    for (const [wire, local] of locals) {
      const marks = copies.get(wire)!.marks; let i = 0;
      for await (const l of copyLines(d.store, local)) { const m = marks[i++]; const isGone = m !== null && m !== undefined && gone.has(m); refs.feed(l, isGone); heard(l, isGone); await turn(); }
    }

    const files: Array<{ file: string; backup: boolean; sig: string; mtimeMs: number; deleted: boolean; remove: boolean; from: string[] }> = [];
    const backups = await d.backupFiles(chat);
    for (const file of [...chatFiles, ...backups]) {
      const before = await fsp.stat(file).catch(() => null /* benign: already gone */); if (!before) continue;
      const entry = { file, backup: backups.includes(file), sig: `${before.size}:${before.mtimeMs}`, mtimeMs: before.mtimeMs };
      let deleted = false; let sure = true; let stray = false; const seenMarks = new Set<string>();
      try {
        for await (const l of fileLines(file)) {
          const counts = countsForCombine(l); const m = mark(l);
          if (gone.has(m)) deleted = true;
          // one file of the person's runtime this removes: only when every line in it is known, whole and readable (a line only some OTHER copy holds also leaves it: it may be newer words)
          if (l[l.length - 1] !== 10 || !isObject(l) || (counts && !gone.has(m) && !mainMarks.has(m))) sure = false;
          if (!stray && !gone.has(m) && !kept.has(m) && hasWords(runtime, l)) stray = true;
          if (counts) seenMarks.add(m);
          refs.feed(l, gone.has(m)); heard(l, gone.has(m));
          await turn();
        }
      } catch { files.push({ ...entry, deleted: false, remove: false, from: [] }); continue; /* benign: unreadable: left */ }
      // no longer holds anything deleted (rewritten): the feed may read it again
      if (!deleted) { delete note.left[file]; this.#left.delete(file); continue; }
      const from = [...targets].filter((v) => [...counting(copies.get(v)), ...note.by?.[v] ?? []].some((m) => seenMarks.has(m) && gone.has(m)));
      // words nobody has seen, after deleted ones: someone carried on in this file without knowing, so what it came from is kept
      if (stray && !entry.backup) {
        if (from.length) { await keep(from); return this.#apply(chat); }
      }
      files.push({ ...entry, deleted, remove: sure, from });
    }

    // a session still open on this version: it takes no messages any more, so it is closed; if it is busy, nothing is deleted here and the version stays
    const held = files.filter((f) => f.deleted && !f.backup && (session?.file == null || f.file === session.file));
    if (held.length && session?.losing) {
      // only what the running reply is writing on comes back: an earlier delete of another version stays
      const busy = [...new Set(held.flatMap((f) => f.from))];
      if (session.working && busy.length) { await keep(busy); return this.#apply(chat); }
      if (session.working) return;
      await session.end();
      this.sessionClosed(chat);
      return this.#apply(chat);
    }
    // open some other way (in use, or an outside program just wrote it): wait, erasing nothing here, so that words added now land in the same version
    if (files.some((f) => f.deleted && !f.backup && (recent(f.mtimeMs) || session?.file === f.file))) return;

    const flagged = new Set(Object.keys(flags).filter((n) => n.startsWith(SIDE) && flags[n] && targets.has(n.split(':')[1])).map((n) => n.split(':')[2]));
    const before = new Set(note.refs);
    const judge = (): ReturnType<typeof doomed> => doomed(groups, refs, (id) => before.has(mark(id)), flagged);
    await this.#otherChats(chat, judge(), groups, sides, chatFiles, refs, turn);
    const { keys: sideGone, helpers: left } = judge();
    const removedHelpers = new Set([...note.helpers ?? [], ...left.map(mark)]);

    // ---- remember first, then remove ----
    note.lines = [...gone]; note.refs = [...new Set([...note.refs, ...[...refs.gone].map((id) => mark(id))])]; note.versions = [...new Set([...note.versions, ...targets])]; note.helpers = [...removedHelpers];
    note.by ??= {};
    for (const v of targets) note.by[v] = [...new Set([...note.by[v] ?? [], ...counting(copies.get(v)).filter((m) => gone.has(m))])];
    for (const f of files) if (!f.remove) { note.left[f.file] = f.sig; if (!f.backup) this.#left.add(f.file); }
    step('before-note'); await this.#save(note); step('noted');
    // tell a device that has these files but never had the lines
    for (const k of [...sideGone, ...left.map(noteKey)]) for (const v of targets) if (!flags[`${SIDE}${v}:${sideHash(k)}`] && !flagged.has(sideHash(k))) await d.setFlag(chat, `${SIDE}${v}:${sideHash(k)}`, true);
    let reread = false;
    for (const f of files) {
      if (!f.remove) { d.log?.('erase-file-left'); continue; }
      const now = await fsp.stat(f.file).catch(() => null /* benign: gone */);
      if (!now) continue;
      if (`${now.size}:${now.mtimeMs}` !== f.sig) { note.left[f.file] = f.sig; continue; }
      await fsp.rm(f.file, { force: true }); // DESTRUCTIVE-OK(erase): a chat file holding deleted lines and nothing that stays
      delete note.left[f.file]; this.#left.delete(f.file); reread ||= !f.backup; step('file-removed');
    }
    // a file outside the Mesh's own folder waits, like the chat file, while it may be in use
    let waiting = false;
    const busy = async (f: string): Promise<boolean> => {
      if (f.startsWith(d.sideDir + path.sep)) return false;
      const at = await fsp.stat(f).catch(() => null /* benign: gone */);
      const is = !!at && recent(at.mtimeMs); waiting ||= is; return is;
    };
    const removeSides = async (): Promise<void> => {
      for (const k of sideGone) {
        // (the Mesh's own copy goes last: after a kill it is what says the runtime's copy must go too)
        for (const f of [...sides.get(k) ?? []].reverse()) if (!(await busy(f))) await fsp.rm(f, { force: true }); // DESTRUCTIVE-OK(erase): a helper's, result or attachment copy only deleted lines refer to
        await removeAsideCopies(aside, k);
        step('side-removed');
      }
    };
    if (sideGone.length && !(await d.forgetSide(chat, new Set(sideGone), removeSides))) { waiting = true; await removeSides(); }
    // a removed helper's entry (its description and report) goes from the notes files that stay, and from their set-aside copies
    const notes = [...sides].filter(([k]) => k.endsWith('delegations.json') && !sideGone.includes(k));
    this.#notes.set(chat, notes.flatMap(([, f]) => f));
    if (removedHelpers.size) for (const file of [...notes.flatMap(([, f]) => f), ...replaced]) {
      // (a copy of a notes file that was just removed whole is gone, and stays gone)
      if (await fsp.stat(file).then(() => false, () => true)) continue;
      if (!(await dropHelpers(file, (id) => removedHelpers.has(mark(id))))) waiting = true;
      step('note-entry-removed');
    }
    // this chat's prepared transfers are made again when asked for
    await fsp.rm(path.join(d.sideDir, 'out', sideChatDir(chat)), { recursive: true, force: true }); // DESTRUCTIVE-OK(erase): temporary bundles
    await d.store.eraseAsides((l) => gone.has(mark(l)));
    // WHY before the copies go, and no further while the index is busy: they are where these words are read from again
    if (!(await d.forgetSearch(chat, new Set([...said.gone].filter((t) => !said.kept.has(t))), reread))) return;
    step('sides-done');
    await this.#save(note);
    await this.#eraseCopies(chat, targets, wires, gone, mark, step);
    d.refollow(chat);
    step('done');
    if (!waiting) this.#seen.set(chat, seen);   // (what this pass changed makes the next one look once more)
  }

  async #has(local: Buffer | undefined, at: { lines: number; hash: string }): Promise<boolean> {
    return !!local && (await this.#d.store.head(local)).lines >= at.lines && (at.lines === 0 || (await this.#d.store.hashAt(local, 0, at.lines)) === at.hash);
  }
  async #startOf(part: Buffer | undefined, whole: Buffer): Promise<boolean> {
    if (!part) return true;
    const head = await this.#d.store.head(part);
    return (await this.#d.store.head(whole)).lines >= head.lines && (head.lines === 0 || (await this.#d.store.hashAt(whole, 0, head.lines)) === head.hash);
  }

  /** Another chat beside this one (forked from it in a terminal) can still point into this chat's folder for a saved tool result: that keeps it.
   *  WHY by folder and name together: a resumed chat repeats the ids, but has its own copy of the file. */
  async #otherChats(chat: string, found: { keys: string[] }, groups: Awaited<ReturnType<typeof groupsOf>>, sides: Sides, own: string[], refs: Refs, turn: () => Promise<void> | void): Promise<void> {
    const inside = this.#d.sideDir + path.sep;
    const results = [...groups].filter(([n, g]) => n.startsWith('result:') && g.keys.some((k) => found.keys.includes(k)));
    if (!results.length) return;
    const ids = [chat.slice(chat.indexOf(':') + 1), ...own.map((c) => path.basename(c, '.jsonl'))];
    const folders = new Set(own.map((f) => path.dirname(f)));
    // (the chat's own file may be gone already: the chat's id says where its folder sits)
    for (const f of results.flatMap(([, g]) => g.keys.flatMap((k) => sides.get(k) ?? []))) if (!f.startsWith(inside)) {
      const at = ids.map((id) => f.indexOf(`${path.sep}${id}${path.sep}`)).find((i) => i > 0);
      if (at) folders.add(f.slice(0, at));
    }
    for (const dir of folders) for (const name of await fsp.readdir(dir).catch(() => [] as string[] /* benign: gone */)) {
      const file = path.join(dir, name);
      if (!name.endsWith('.jsonl') || own.includes(file)) continue;
      try {
        for await (const l of fileLines(file)) {
          if (ids.some((id) => l.includes(id))) for (const [, g] of results) if (g.ids.some((t) => l.includes(`tool-results/${t}`) || l.includes(`tool-results\\\\${t}`))) for (const t of g.ids) refs.kept.add(t);
          await turn();
        }
      } catch { for (const [, g] of results) for (const t of g.ids) refs.kept.add(t); /* benign: cannot be read, so it may point to any of them: kept */ }
    }
  }

  async #eraseCopies(chat: string, targets: Set<string>, wires: Buffer[], gone: Set<string>, mark: (l: Uint8Array) => string, step: (n: string) => void): Promise<void> {
    const d = this.#d;
    for (const v of targets) { await d.rep.erase(Buffer.from(v, 'hex'), this.#keep(v, targets, wires)); step('copy-erased'); }
    // copies the sync no longer lists (a leftover)
    const listed = new Set(wires.flatMap((w) => Array.from({ length: MAX_INCARNATIONS + 1 }, (_, n) => incarnationId(w, n).toString('hex'))));
    for (const x of await d.store.listVersions()) {
      if (x.chatId !== chat || listed.has(x.version.toString('hex')) || x.damaged) continue;
      for await (const l of copyLines(d.store, x.version)) if (gone.has(mark(l))) { await d.store.eraseVersion(x.version, 0); break; }
    }
  }

  /** Another device builds a surviving fork from the first lines of the version it was forked from: those are all that stays of it. */
  #keep(version: string, targets: Set<string>, wires: Buffer[]): number {
    let keep = 0;
    for (const w of wires) {
      if (targets.has(w.toString('hex'))) continue;
      for (let x = this.#d.rep.describe(w), hop = 0; x?.parent && hop < 64; x = this.#d.rep.describe(x.parent), hop++) if (x.parent.toString('hex') === version) keep = Math.max(keep, x.forkLine ?? 0);
    }
    return keep;
  }

  async #save(note: Note): Promise<void> {
    await fsp.mkdir(this.#d.dir, { recursive: true, mode: 0o700 });
    await writeFileDurable(this.#noteFile(note.chat), Buffer.from(JSON.stringify(note)));
  }
}

/** A person's message on this line, as chat search would index it. */
function wordsOf(runtime: RuntimeKind, line: Uint8Array): string[] {
  const text = `${Buffer.from(line).toString('utf8').replace(/\n$/, '')}\n`;
  // what was typed and what was answered: the search keeps each in a file of its own
  const read = runtime === 'claude-code' ? [extractCcUserTurns(text, '', 1), extractCcReplies(text, '', 1)] : [extractNativeUserTurns(text, '', 1, false), extractNativeReplies(text, '', 1, false)];
  return read.flatMap((r) => r.turns.map((t) => t.text));
}
function isObject(line: Buffer): boolean {
  try { const o: unknown = JSON.parse(line.toString('utf8')); return !!o && typeof o === 'object'; } catch { return false; /* benign: not known: the file is left */ }
}
async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] /* benign: none */)) {
    const at = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(at)); else if (e.isFile()) out.push(at);
  }
  return out;
}
async function removeAsideCopies(dir: string, key: string): Promise<void> {
  const of = sideHash(key).slice(0, 12);
  for (const n of await fsp.readdir(dir).catch(() => [] as string[] /* benign: none */)) if (n.startsWith(`${of}.`)) await fsp.rm(path.join(dir, n), { force: true }); // DESTRUCTIVE-OK(erase): set-aside copies of a removed file
}
