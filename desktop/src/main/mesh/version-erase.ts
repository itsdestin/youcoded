// "Delete this version", everywhere. One synced flag per press says which version and how long it was then; every device applies it on its own, repeatably.
//
//   erase:<version>:<line>  delete that version (and what only it holds) up to here
//   kept:<version>:<line>   a device that had not heard of the delete holds newer words by a person or assistant: the version is kept, whole, everywhere
//
// A whole-chat delete can reuse this: the same pass with every version a target and nothing surviving.
//
// ORDER (crash safety): the note of what is deleted (keyed fingerprints, never text) is saved BEFORE anything is removed, and the store copy goes LAST,
// since it is where the fingerprints come from. Nothing is ever removed that a surviving version of this chat also holds.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { analyseLine } from './store/classify';
import type { RuntimeKind } from './store/chain';
import { countsForCombine } from './control/combine-chain';
import { writeFileDurable, readFileIfExists } from './fs-durable';
import { incarnationId, MAX_INCARNATIONS } from './replicator/idmap';
import { sideChatDir } from './old-chats-size';
import type { ChatStore } from './store';
import type { Replicator } from './replicator';

const ERASE = 'erase:'; const KEPT = 'kept:';
export const eraseFlag = (version: string, line: number): string => `${ERASE}${version}:${line}`;
export const keptFlag = (version: string, line: number): string => `${KEPT}${version}:${line}`;
const furthest = (flags: Record<string, boolean>, prefix: string): number | null => {
  let top: number | null = null;
  for (const [name, on] of Object.entries(flags ?? {})) {
    if (!on || !name.startsWith(prefix)) continue;
    const n = Number(name.slice(prefix.length));
    if (Number.isSafeInteger(n) && n >= 0 && (top === null || n > top)) top = n;
  }
  return top;
};
/** The line a version is deleted up to; null when it is not deleted (never was, or was written on since). */
export function erasedUpTo(flags: Record<string, boolean>, version: string): number | null {
  const e = furthest(flags, `${ERASE}${version}:`); const k = furthest(flags, `${KEPT}${version}:`);
  return e !== null && (k === null || e >= k) ? e : null;
}

/** Words a person or the assistant wrote. WHY so narrow: a program's own closing lines must not bring a deleted version back. */
export function hasWords(runtime: RuntimeKind, line: Uint8Array): boolean {
  const i = analyseLine(runtime, line);
  if (!i.conversation || i.nativeEnd || i.interrupt || i.apiError || i.type === 'context-clear') return false;
  try {
    const o = JSON.parse(Buffer.from(line).toString('utf8')) as { isMeta?: boolean; message?: { content?: unknown } };
    const c = o.message?.content;
    return !o.isMeta && !(typeof c === 'string' && /^<(command-|local-command)/.test(c));
  } catch { return true; /* benign: a line that cannot be read counts, so it is kept */ }
}

interface Note { v: 1; chat: string; lines: string[]; keys: string[]; versions: string[]; /** files that could not be removed safely: `size:mtime` while unchanged they are not read back */ left: Record<string, string> }

export interface EraseDeps {
  /** `<mesh>/erased` */
  dir: string;
  seal: { seal(b: Buffer): Buffer; open(b: Buffer): Buffer };
  store: ChatStore;
  rep: Replicator;
  sideDir: string;
  flags(chat: string): Promise<Record<string, boolean>>;
  setFlag(chat: string, name: string): Promise<void>;
  /** The chat's own copy, when it is all here; null: wait (nothing is removed on a guess about which lines are shared). */
  mainVersion(chat: string): Promise<string | null>;
  /** This device's chat files of the chat, under any of its names. */
  chatFiles(chat: string): Promise<string[]>;
  /** Helper and result files in the runtime's folders: key -> file. */
  sideFiles(chat: string, file: string | null): Promise<Map<string, string>>;
  inUse(chat: string): boolean;
  /** Read what the chat files hold into the store first. */
  catchUp(): Promise<void>;
  /** The feed must look up which copy it writes again. */
  refollow(chat: string): void;
  log?: (event: string, fields?: Record<string, string | number>) => void;
  /** Test seam: a kill at a named step. */
  step?: (name: string) => void;
}

interface Copy { wire: string; lines: Buffer[] }

export class Eraser {
  readonly #d: EraseDeps;
  #secret: Buffer | null = null;
  readonly #left = new Map<string, string>();
  readonly #seen = new Map<string, string>();
  readonly #queue = new Map<string, Promise<void>>();
  constructor(d: EraseDeps) { this.#d = d; }

  #noteFile(chat: string): string { return path.join(this.#d.dir, `${sideChatDir(chat)}.json`); }
  async #note(chat: string): Promise<Note | null> {
    const raw = await readFileIfExists(this.#noteFile(chat));
    return raw ? JSON.parse(raw.toString('utf8')) as Note : null;
  }
  /** Before the chat feed first looks: the files it must not read back. */
  async load(): Promise<void> {
    for (const n of await fsp.readdir(this.#d.dir).catch(() => [] as string[] /* benign: nothing was ever deleted */)) {
      if (!n.endsWith('.json')) continue;
      const note = JSON.parse(await fsp.readFile(path.join(this.#d.dir, n), 'utf8')) as Note;
      for (const [f, sig] of Object.entries(note.left)) this.#left.set(f, sig);
    }
  }
  /** A file left in place that still holds deleted lines, unchanged since. */
  ignores(file: string, size: number, mtimeMs: number): boolean { return this.#left.get(file) === `${size}:${mtimeMs}`; }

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

  async #read(local: Buffer): Promise<Buffer[]> {
    const { lines } = await this.#d.store.head(local); const out: Buffer[] = [];
    for (let from = 0; from < lines; from += 500) {
      const got = await this.#d.store.read(local, 0, from, Math.min(lines, from + 500));
      if (got === 'evicted') break;
      out.push(...got);
    }
    return out;
  }

  async #apply(chat: string): Promise<void> {
    const d = this.#d; const step = d.step ?? (() => undefined);
    let flags = await d.flags(chat);
    const named = new Set(Object.keys(flags).filter((n) => n.startsWith(ERASE)).map((n) => n.split(':')[1]));
    const had = await this.#note(chat);
    if (!named.size && !had) return;
    const chatWires = (): Buffer[] => d.rep.versions().filter((w) => d.rep.describe(w)?.chatId === chat);
    // WHY a signature: this runs on every tick; reading the chat files again is only worth it when a flag, a copy, a file or "is it open" changed
    const signature = async (): Promise<string> => JSON.stringify([Object.keys(flags).filter((n) => n.startsWith(ERASE) || n.startsWith(KEPT)).sort(), d.inUse(chat),
      await Promise.all(chatWires().map((w) => d.rep.localId(w).then((l) => d.store.head(l)).then((h) => h.hash, () => '-'))),
      await Promise.all([...await d.chatFiles(chat), ...await walk(path.join(d.sideDir, 'files', sideChatDir(chat)))].map((f) => fsp.stat(f).then((s) => `${f}:${s.size}:${s.mtimeMs}`, () => f)))]);
    const seen = await signature();
    if (this.#seen.get(chat) === seen) return;
    await d.catchUp();
    flags = await d.flags(chat);
    const wires = chatWires();
    const runtime = d.rep.describe(wires[0] ?? Buffer.alloc(0))?.runtime ?? 'claude-code';

    // a version written on since it was deleted comes back
    const note: Note = had ?? { v: 1, chat, lines: [], keys: [], versions: [], left: {} };
    const revived = note.versions.filter((v) => erasedUpTo(flags, v) === null);
    if (revived.length) {
      for (const v of revived) await d.rep.unerase(Buffer.from(v, 'hex'));
      // (the fingerprints are dropped whole: the pass below rebuilds them from whatever is still deleted)
      note.versions = note.versions.filter((v) => !revived.includes(v)); note.lines = []; note.keys = []; note.left = {};
      await this.#save(note);
    }

    const copies = new Map<string, Copy>();
    for (const w of wires) {
      const local = await d.rep.localId(w).catch(() => null /* benign: announced but not here, or deleted */);
      if (local) copies.set(w.toString('hex'), { wire: w.toString('hex'), lines: await this.#read(local) });
    }
    const targets = new Set([...named].filter((v) => erasedUpTo(flags, v) !== null));
    if (!targets.size) return;
    // newer words than the delete had seen: keep the version (another device may not know yet)
    for (const v of targets) {
      const c = copies.get(v); const upTo = erasedUpTo(flags, v)!;
      if (c && c.lines.slice(upTo).some((l) => hasWords(runtime, l))) { await d.setFlag(chat, keptFlag(v, c.lines.length)); return this.#apply(chat); }
    }
        // a copy this device never had is marked at once, so it is never fetched
    const absent = [...targets].filter((v) => !copies.has(v) && d.rep.erased(Buffer.from(v, 'hex')) === null);
    if (absent.length) {
      note.versions = [...new Set([...note.versions, ...absent])]; await this.#save(note);
      for (const v of absent) await d.rep.erase(Buffer.from(v, 'hex'), this.#keep(v, targets, wires));
    }
    const main = await d.mainVersion(chat);
    if (!main || !copies.has(main)) return;
    targets.delete(main);   // a version that became the chat again is never removed
    if (!targets.size) return;

    const key = await this.#key();
    const mark = (l: Uint8Array | string): string => createHmac('sha256', key).update(l).digest('hex').slice(0, 32);
    const counting = (lines: Buffer[]): Buffer[] => lines.filter((l) => countsForCombine(l));
    const mainMarks = new Set(counting(copies.get(main)!.lines).map(mark));
    const gone = new Set(note.lines);
    for (const v of targets) for (const l of counting(copies.get(v)?.lines ?? [])) if (!mainMarks.has(mark(l))) gone.add(mark(l));
    // other copies that hold deleted lines and nothing of their own are pieces of the deleted version (an older copy, a device's file read again)
    for (const c of copies.values()) {
      if (c.wire === main || targets.has(c.wire)) continue;
      const own = counting(c.lines).map(mark).filter((m) => !mainMarks.has(m));
      if (own.length && own.every((m) => gone.has(m))) { targets.add(c.wire); await d.setFlag(chat, eraseFlag(c.wire, c.lines.length)); }
    }
    const survivors = [...copies.values()].filter((c) => !targets.has(c.wire));
    const kept = new Set(survivors.flatMap((c) => counting(c.lines).map(mark)));
    for (const m of kept) gone.delete(m);

    // text of what goes and of what stays, to tell which helper files and attachments belong only to what goes
    const goneText: string[] = []; const keptText: string[] = [];
    for (const c of copies.values()) for (const l of c.lines) (gone.has(mark(l)) ? goneText : keptText).push(l.toString('utf8'));

    const files: Array<{ file: string; sig: string; remove: boolean }> = [];
    const chatFiles = await d.chatFiles(chat);
    for (const file of chatFiles) {
      const before = await fsp.stat(file).catch(() => null /* benign: already gone */); if (!before) continue;
      const raw = await fsp.readFile(file).catch(() => null /* benign: unreadable: left, below */);
      const lines: Buffer[] = [];
      for (let at = 0; raw && at < raw.length;) { const nl = raw.indexOf(10, at); const end = nl < 0 ? raw.length : nl + 1; lines.push(raw.subarray(at, end)); at = end; }
      if (!raw) { files.push({ file, sig: `${before.size}:${before.mtimeMs}`, remove: false }); continue; }
      if (!lines.some((l) => gone.has(mark(l)))) { keptText.push(raw.toString('utf8')); continue; }
      // words nobody has seen, after deleted ones: someone carried on in this file without knowing, so what it came from is kept
      if (lines.some((l) => !gone.has(mark(l)) && !kept.has(mark(l)) && hasWords(runtime, l))) {
        const from = [...targets].filter((v) => counting(copies.get(v)?.lines ?? []).some((l) => lines.some((x) => x.equals(l))));
        if (from.length) { for (const v of from) await d.setFlag(chat, keptFlag(v, Math.max(lines.length, erasedUpTo(flags, v)! + 1))); return this.#apply(chat); }
      }
      // the one file of the person's runtime this removes: only when every line in it is known, whole and readable, and nothing has it open
      const sure = lines.every((l) => l[l.length - 1] === 10 && isObject(l) && (!countsForCombine(l) || gone.has(mark(l)) || mainMarks.has(mark(l)))) && !d.inUse(chat);
      // (a line only some OTHER copy holds also leaves the file: it may be newer words than were compared)
      if (!sure) keptText.push(...lines.filter((l) => !gone.has(mark(l))).map((l) => l.toString('utf8')));
      files.push({ file, sig: `${before.size}:${before.mtimeMs}`, remove: sure });
    }

    const mirror = path.join(d.sideDir, 'files', sideChatDir(chat));
    const sides = new Map<string, string[]>();
    const add = (k: string, f: string): void => { sides.set(k, [...(sides.get(k) ?? []), f]); };
    for (const f of await walk(mirror)) add(path.relative(mirror, f).split(path.sep).join('/'), f);
    for (const file of [null, ...chatFiles]) for (const [k, f] of await d.sideFiles(chat, file)) if (!sides.get(k)?.includes(f)) add(k, f);
    const theirs = goneText.join('\n'); const ours = keptText.join('\n');
    const noteKeys = new Set(note.keys);
    const onlyGone = (token: string): boolean => token.length >= 6 && theirs.includes(token) && !ours.includes(token);
    const attached = attachmentsNamed(sides, goneText, keptText);
    for (const k of sides.keys()) {
      const base = k.split('/').pop()!;
      if (k.startsWith('att/') ? attached.has(k.split('/')[1]) : onlyGone(base.replace(/^agent-/, '').split('.')[0])) noteKeys.add(mark(k));
    }

    // ---- remember first, then remove ----
    note.lines = [...gone]; note.keys = [...noteKeys]; note.versions = [...new Set([...note.versions, ...targets])];
    for (const f of files) if (!f.remove) { note.left[f.file] = f.sig; this.#left.set(f.file, f.sig); }
    step('before-note'); await this.#save(note); step('noted');
    for (const f of files) {
      if (!f.remove) { d.log?.('erase-file-left'); continue; }
      const now = await fsp.stat(f.file).catch(() => null /* benign: gone */);
      if (!now) continue;
      if (`${now.size}:${now.mtimeMs}` !== f.sig) { note.left[f.file] = f.sig; continue; }
      await fsp.rm(f.file, { force: true }); // DESTRUCTIVE-OK(erase): a chat file holding deleted lines and nothing that stays
      delete note.left[f.file]; this.#left.delete(f.file); step('file-removed');
    }
    for (const [k, at] of sides) {
      if (noteKeys.has(mark(k))) {
        for (const f of at) await fsp.rm(f, { force: true }); // DESTRUCTIVE-OK(erase): a helper's, result or attachment copy only deleted lines refer to
        await removeAsideCopies(path.join(d.sideDir, 'aside', sideChatDir(chat)), k);
        step('side-removed');
      } else if (k.endsWith('delegations.json')) for (const f of at) await dropHelpers(f, onlyGone);
    }
    // prepared transfers are made again when asked for
    await fsp.rm(path.join(d.sideDir, 'out'), { recursive: true, force: true }); // DESTRUCTIVE-OK(erase): temporary bundles
    await d.store.eraseAsides((l) => gone.has(mark(l)));
    step('sides-done');
    await this.#save(note);
    await this.#eraseCopies(chat, targets, wires, gone, mark, step);
    d.refollow(chat);
    step('done');
    this.#seen.set(chat, seen);   // (what this pass changed makes the next one look once more)
  }

  async #eraseCopies(chat: string, targets: Set<string>, wires: Buffer[], gone: Set<string>, mark: (l: Uint8Array) => string, step: (n: string) => void): Promise<void> {
    const d = this.#d;
    for (const v of targets) { await d.rep.erase(Buffer.from(v, 'hex'), this.#keep(v, targets, wires)); step('copy-erased'); }
    // copies the sync no longer lists (a "start this chat over" leftover)
    const listed = new Set(wires.flatMap((w) => Array.from({ length: MAX_INCARNATIONS + 1 }, (_, n) => incarnationId(w, n).toString('hex'))));
    for (const x of await d.store.listVersions()) {
      if (x.chatId !== chat || listed.has(x.version.toString('hex')) || x.damaged) continue;
      if ((await this.#read(x.version)).some((l) => gone.has(mark(l)))) await d.store.eraseVersion(x.version, 0);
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
/** The attachment folders (hash of the path a message named) that only deleted lines name. A path may hold spaces, so every start and end is tried. */
function attachmentsNamed(sides: Map<string, string[]>, gone: string[], kept: string[]): Set<string> {
  const want = new Set([...sides.keys()].filter((k) => k.startsWith('att/')).map((k) => k.split('/')[1]));
  if (!want.size) return want;
  const named = (lines: string[]): Set<string> => {
    const found = new Set<string>();
    const look = (s: string): void => {
      for (const piece of s.split(/[\n\r"'<>|]/)) {
        const starts = [...piece.matchAll(/(?:^|[\s=(\[:])((?:[A-Za-z]:)?[\\/])/g)].map((m) => m.index + m[0].length - m[1].length).slice(0, 16);
        for (const from of starts) {
          const rest = piece.slice(from, from + 1024);
          const ends = [...rest.matchAll(/[\s)\]},;]|\.(?=\s|$)/g)].map((m) => m.index).slice(0, 32);
          for (const to of [...ends, rest.length]) { const h = createHash('sha256').update(rest.slice(0, to)).digest('hex').slice(0, 16); if (want.has(h)) found.add(h); }
        }
      }
    };
    const strings = (v: unknown): void => { if (typeof v === 'string') look(v); else if (v && typeof v === 'object') Object.values(v).forEach(strings); };
    for (const l of lines) for (const part of l.split('\n')) { try { strings(JSON.parse(part)); } catch { look(part); /* benign: not a whole line: read as text */ } }
    return found;
  };
  const stay = named(kept);
  return new Set([...named(gone)].filter((h) => !stay.has(h)));
}
async function removeAsideCopies(dir: string, key: string): Promise<void> {
  const of = createHash('sha256').update(key).digest('hex').slice(0, 12);
  for (const n of await fsp.readdir(dir).catch(() => [] as string[] /* benign: none */)) if (n.startsWith(`${of}.`)) await fsp.rm(path.join(dir, n), { force: true }); // DESTRUCTIVE-OK(erase): set-aside copies of a removed file
}
/** A helper notes file names each helper and what it was asked: drop the ones only deleted lines refer to. */
async function dropHelpers(file: string, onlyGone: (token: string) => boolean): Promise<void> {
  try {
    const j = JSON.parse(await fsp.readFile(file, 'utf8')) as { delegations?: Array<{ childId?: string }> };
    const stay = j.delegations?.filter((x) => !(typeof x.childId === 'string' && onlyGone(x.childId)));
    if (stay && stay.length !== j.delegations!.length) await writeFileDurable(file, Buffer.from(JSON.stringify({ ...j, delegations: stay })));
  } catch { /* benign: not the shape we know, or gone: left as it is */ }
}
