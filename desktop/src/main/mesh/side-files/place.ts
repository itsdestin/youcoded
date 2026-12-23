// PUTTING one side file in place, whichever way it goes: from another device into the Mesh's own folder, from the runtime's folders into it (`capture`), or from it into the
// runtime's folders (`place`). The safety rules, all held here:
//  * a destination is built from this device's own folders and a key of an allowed shape (list.ts); a path is never taken from another device;
//  * nothing is written through a link;
//  * a file is written beside its place, checked, then renamed;
//  * a file that only grows is replaced only when the new one begins with all of it; otherwise ours stays and theirs is set aside;
//  * a file that is rewritten whole is replaced when ours is untouched since the two matched, or, when both changed, when the newcomer wins; the copy replaced is kept aside first;
//  * a runtime file is never written while the chat's program is running or starting, and that is looked at in the same tick as the rename;
//  * nothing is ever deleted because another copy lacks it.
// A placed file gets today's date, so the runtime's own clean-up of old files does not take it at once.
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { readRange, type Entry } from './bundle';
import { safeName, safeFolder, validKey, isRewritable, exists, entries, type SideList } from './list';
import { keepAside } from './aside';
import { versionOfFile, type Lineage } from './lineage';
import { isHelperHeader } from './helper-header';
import { nativeStoreSlug } from '../../slug-encoding';
import type { RuntimeKind } from '../store/chain';

/** Where one chat's files go in the runtime's folders on THIS device. `id`: the id of this device's own file for the chat; `folder`: the project folder that file is (or will be) in. */
export interface Where { runtime: RuntimeKind; id: string; root: string; folder: string }
export type Outcome = 'placed' | 'same' | 'aside' | 'failed' | 'busy';
/** Who wins when both copies of a rewritten file changed. Null: not known, so ours stays and the question stays open. */
export type Winner = 'incoming' | 'ours' | null;
/** What this device's runtime folders last agreed on with the Mesh's copy: `m` the Mesh file's [size, time], `r` the runtime file's, `v` the runtime file's version.
 *  `del`: the person or the program deleted it here on purpose. */
interface Rec { m?: [number, number]; r?: [number, number]; v?: string; del?: boolean }
export type Recs = Record<string, Rec>;

/** Everything about one chat that putting a file needs. */
export interface ChatPlace {
  chat: string;
  /** the Mesh's own folder for this chat: a key is a path below it */
  mirror: string; aside: string; lineage: Lineage;
}
/** Looked at around every write into the runtime's folders. */
export interface Guard {
  /** the chat's program runs or is starting, or the time allowed is over. Synchronous: asked in the same tick as the rename. */
  blocked(): boolean;
  /** a program this app did not start has the chat open */
  elsewhere?(): Promise<boolean>;
  /** test seam: before each write */
  before?: (dest: string) => unknown;
}

type Pair = [number, number];
const pair = (s: { size: number; mtimeMs: number }): Pair => [s.size, s.mtimeMs];
const equal = (a: Pair | undefined, s: { size: number; mtimeMs: number }): boolean => !!a && a[0] === s.size && a[1] === s.mtimeMs;
export const statOrNull = (f: string): Promise<fs.Stats | null> => fsp.lstat(f).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
export async function shaOf(file: string, length: number): Promise<string> {
  const h = createHash('sha256'); const fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try { await readRange(fh, 0, length, (b) => h.update(b)); } finally { await fh.close(); }
  return h.digest('hex');
}
/** Does `long` begin with all `n` bytes of `short`? */
const startsWith = async (long: string, short: string, n: number): Promise<boolean> => (await shaOf(long, n)) === (await shaOf(short, n));
const tag = (chat: string): string => createHash('sha256').update(chat).digest('hex').slice(0, 8);

/** The name to write `dest` under first. WHY a leading dot and no ordinary ending: nothing lists, feeds or reads it. A leftover of THIS chat for the same file (the app died while writing) goes first. */
async function tempFor(c: ChatPlace, dest: string): Promise<string> {
  const head = `.${path.basename(dest)}.yc-${tag(c.chat)}-`;
  for (const e of await entries(path.dirname(dest))) {
    // DESTRUCTIVE-OK(scratch): a half-written temporary file that only this code, for this chat, names like this; writes for one chat take turns, so none is in use
    if (e.name.startsWith(head) && /^[0-9a-f]{12}$/.test(e.name.slice(head.length))) await fsp.rm(path.join(path.dirname(dest), e.name), { force: true });
  }
  return path.join(path.dirname(dest), `${head}${randomBytes(6).toString('hex')}`);
}

/** WHY clone first: where the disk can (btrfs, APFS, ReFS) the copy takes no space until one of the two changes. Node copies in full where it cannot. Never a hard link: the runtime writes into its files. */
const clone = (from: string, to: string): Promise<void> => fsp.copyFile(from, to, fs.constants.COPYFILE_FICLONE);

/** Make the folders down to `dir`, refusing a link or a file anywhere on the way below `base`. */
async function realFolders(base: string, dir: string): Promise<boolean> {
  await fsp.mkdir(base, { recursive: true });
  let at = base;
  for (const part of path.relative(base, dir).split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    const st = await fsp.lstat(at).catch(() => null /* benign: not there yet */);
    if (st) { if (!st.isDirectory()) return false; continue; }
    await fsp.mkdir(at).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
  }
  return true;
}

/** Rename `temp` over `to`, if our file is still what it was when it was compared. */
async function swap(to: string, temp: string, have: fs.Stats | null, guard?: Guard): Promise<'placed' | 'failed' | 'busy'> {
  if (!guard) { await fsp.rename(temp, to); return 'placed'; }
  await guard.before?.(to);
  if (await guard.elsewhere?.()) return 'busy';
  // WHY synchronous from the last question to the rename: a program is started by this same thread, so nothing can start between them. Each is one small disk call.
  if (guard.blocked()) return 'busy';
  let now: fs.Stats | null = null;
  try { now = fs.lstatSync(to); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  if (now?.size !== have?.size || now?.mtimeMs !== have?.mtimeMs) return 'failed';
  // DESTRUCTIVE-OK(kept-aside-replace): our copy was just copied aside, or the new file begins with all of it; the rename swaps the file in one step
  fs.renameSync(temp, to);
  return 'placed';
}

interface Put { outcome: Outcome; /** the newcomer's version, and what ours was (rewritten files only) */ theirs: string; ours: string | null; /** same because ours had moved on */ newer?: boolean }
/** THE ONE DECISION. `temp` is the newcomer, complete, beside `to`. `past` / `ourPast`: the versions each grew from. */
async function put(c: ChatPlace, key: string, temp: string, to: string, past: string[], ourPast: (ours: string) => Promise<string[]> | string[], win: Winner, guard?: Guard): Promise<Put> {
  const have = await statOrNull(to);
  if (have && !have.isFile()) return { outcome: 'failed', theirs: '', ours: null };
  const rewrite = isRewritable(key);
  const theirs = rewrite ? await versionOfFile(key, temp) : '';
  const ours = rewrite && have ? await versionOfFile(key, to) : null;
  const out = (outcome: Outcome, newer?: boolean): Put => ({ outcome, theirs, ours, newer });
  const setAside = async (): Promise<Put> => { await keepAside(temp, c.aside, key, path.basename(to), theirs || (await shaOf(temp, (await fsp.stat(temp)).size)).slice(0, 16)); return out('aside'); };
  if (!have) return out(await swap(to, temp, null, guard));
  if (!rewrite) {
    const size = (await fsp.stat(temp)).size;
    // theirs is ours, or only the first part of ours: nothing of theirs would be lost
    if (size <= have.size && (await startsWith(to, temp, size))) return out('same');
    if (have.size === 0 || (size > have.size && (await startsWith(temp, to, have.size)))) return out(await swap(to, temp, have, guard));
    return setAside();
  }
  if (ours === theirs) return out('same');
  const mine = await ourPast(ours!);
  const weAreOlder = past.includes(ours!); const theyAreOlder = mine.includes(theirs);
  // ours moved on from theirs: nothing of theirs is new, so nothing is kept
  if (theyAreOlder && !weAreOlder) return out('same', true);
  // both changed (or a file went back and forth so that neither is clearly newer): the winner decides
  if (!(weAreOlder && !theyAreOlder) && win !== 'incoming') return setAside();
  await keepAside(to, c.aside, key, path.basename(to), ours!);
  return out(await swap(to, temp, have, guard));
}

/** Put into the Mesh's own copy, and keep its history of versions. */
async function intoMirror(c: ChatPlace, key: string, temp: string, past: string[], win: Winner): Promise<Put> {
  const to = path.join(c.mirror, key);
  const r = await put(c, key, temp, to, past, (ours) => c.lineage.observe(c.chat, key, ours), win);
  if (!isRewritable(key)) return r;
  if (r.outcome === 'placed') await c.lineage.adopt(c.chat, key, r.theirs, r.ours ? [r.ours, ...past] : past);
  else if (r.outcome === 'same' && !r.newer) await c.lineage.adopt(c.chat, key, r.theirs, past);
  else if ((r.outcome === 'same' || (r.outcome === 'aside' && win === 'ours')) && r.ours) await c.lineage.settle(c.chat, key, r.ours, [r.theirs, ...past]);
  return r;
}

/** One file of a bundle from another device, into the Mesh's copy. A part that starts past zero continues the copy already here. */
export async function arrive(c: ChatPlace, runtime: RuntimeKind, id: string, e: Entry, win: Winner): Promise<Outcome> {
  if (!validKey(runtime, e.key) || (e.from > 0 && isRewritable(e.key))) return 'failed';
  const to = path.join(c.mirror, e.key);
  if (!(await realFolders(c.mirror, path.dirname(to))) || (e.from > ((await statOrNull(to))?.size ?? 0))) return 'failed';
  const temp = await tempFor(c, to);
  try {
    if (e.from > 0) { await clone(to, temp); await fsp.truncate(temp, e.from); }
    const out = await fsp.open(temp, e.from > 0 ? 'r+' : 'wx', 0o600);
    try {
      let at = e.from;
      await e.data(async (b) => { await out.write(b, 0, b.length, at); at += b.length; });
      await out.sync();
      if (at !== e.from + e.len) return 'failed';
    } finally { await out.close(); }
    if ((await shaOf(temp, e.from + e.len)) !== await e.sha()) return 'failed';
    // WHY always, a continued file too: a helper's conversation must be a helper's, and never the chat's own file
    const child = /^helper\/([^/]+)\.jsonl$/.exec(e.key)?.[1];
    if (child !== undefined && (child === id || !isHelperHeader(await firstLine(temp)))) return 'failed';
    return (await intoMirror(c, e.key, temp, e.past, win)).outcome;
  } finally { await fsp.rm(temp, { force: true }); }
}

async function firstLine(file: string): Promise<Buffer> {
  const fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try { const buf = Buffer.alloc(64 * 1024); const { bytesRead } = await fh.read(buf, 0, buf.length, 0); const nl = buf.subarray(0, bytesRead).indexOf(0x0a); return buf.subarray(0, nl < 0 ? bytesRead : nl); } finally { await fh.close(); }
}

/** This device's runtime folders -> the Mesh's copy. Answers how many files were looked at because they had changed. `runsHere`: the chat is this device's, so its own file wins a disagreement. */
export async function capture(c: ChatPlace, list: SideList, recs: Recs, runsHere: boolean, tasks: string | null): Promise<number> {
  let n = 0;
  for (const [key, f] of list) {
    const to = path.join(c.mirror, key); const rec = recs[key]; const kept = await statOrNull(to);
    if (kept && equal(rec?.r, f)) continue;
    n++;
    if (!(await realFolders(c.mirror, path.dirname(to)))) continue;
    const temp = await tempFor(c, to);
    try {
      // WHY the clone is asked for by force first: where the disk cannot, a file that only grew gets just its new part added, not a second full copy made to replace the first
      const cloned = await fsp.copyFile(f.file, temp, fs.constants.COPYFILE_FICLONE_FORCE).then(() => true, () => false /* benign: this disk cannot clone */);
      if (!cloned) {
        if (kept && !isRewritable(key) && f.size > kept.size && (await startsWith(f.file, to, kept.size))) {
          const src = await fsp.open(f.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); const out = await fsp.open(to, 'r+');
          try { let at = kept.size; await readRange(src, kept.size, f.size, async (b) => { await out.write(b, 0, b.length, at); at += b.length; }); } finally { await out.close(); await src.close(); }
          recs[key] = { r: pair(f), m: pair(await fsp.stat(to)) };
          continue;
        }
        await clone(f.file, temp);
      }
      const v = isRewritable(key) ? await versionOfFile(key, temp) : undefined;
      if (kept && v !== undefined && rec?.v === v) { recs[key] = { ...rec, r: pair(f) }; continue; }      // only touched since the two agreed
      const agreed = rec?.v !== undefined && !!kept && (await versionOfFile(key, to)) === rec.v;
      const r = await intoMirror(c, key, temp, agreed ? [rec.v!] : [], runsHere ? 'incoming' : 'ours');
      // WHY `m` only when the two now hold the same: otherwise the Mesh's copy is still to be placed
      const same = r.outcome === 'placed' || (r.outcome === 'same' && !r.newer && (v !== undefined || (await fsp.stat(to)).size === f.size));
      if (r.outcome !== 'failed') recs[key] = { r: pair(f), ...(v !== undefined ? { v } : {}), ...(same ? { m: pair(await fsp.stat(to)) } : {}) };
    } finally { await fsp.rm(temp, { force: true }); }
    await new Promise<void>((done) => setImmediate(done));
  }
  // WHY only while the to-do folder is there: Claude Code's clean-up removes a chat's whole to-do folder and never single files in it, so one missing file in a standing folder was deleted on purpose
  if (tasks && (await exists(tasks))) for (const [key, rec] of Object.entries(recs)) if (key.startsWith('task/') && !list.has(key)) rec.del = true;
  return n;
}

/** Keep a copy of a file attached to a message: written once, never changed. False: not a plain file, too large, or no real folder to put it in. */
export async function keepCopy(c: ChatPlace, key: string, source: string, maxBytes: number): Promise<boolean> {
  const to = path.join(c.mirror, key);
  if (await exists(to)) return true;
  const st = await fsp.stat(source).catch(() => null /* benign: already gone */);
  if (!st?.isFile() || st.size > maxBytes || !(await realFolders(c.mirror, path.dirname(to)))) return false;
  const temp = await tempFor(c, to);
  try { await clone(source, temp); await fsp.rename(temp, to); } finally { await fsp.rm(temp, { force: true }); }
  return true;
}

/** The folder a helper's files are in: where its own conversation file already is. */
async function helperFolder(w: Where, child: string): Promise<string> {
  for (const d of await entries(w.root)) if (d.isDirectory() && (await exists(path.join(w.root, d.name, `${child}.jsonl`)))) return path.join(w.root, d.name);
  return path.join(w.root, w.folder);
}
/** A side file's place: where this device already has it (some are under another project folder than the chat's file), else beside the chat's file. */
async function sidePlace(w: Where, rest: string[]): Promise<string> {
  const usual = path.join(w.root, w.folder, w.id, ...rest);
  if (await exists(usual)) return usual;
  for (const d of await entries(w.root)) {
    const other = path.join(w.root, d.name, w.id, ...rest);
    if (d.isDirectory() && (await exists(other))) return other;
  }
  return usual;
}
/** The file a key names here, and the folder below which every part of the way must be a real folder (never a link). Null: not a name this device takes. */
async function placeOf(w: Where, key: string, source: string): Promise<{ file: string; base: string } | null> {
  if (!validKey(w.runtime, key) || !safeName(w.id) || !safeFolder(w.folder)) return null;
  const [area, ...rest] = key.split('/'); const name = rest[0];
  const project = path.join(w.root, w.folder);
  if (w.runtime === 'claude-code') {
    const claude = path.dirname(w.root);
    if (area === 'side') return { file: await sidePlace(w, rest), base: w.root };
    if (area === 'task') return { file: path.join(claude, 'tasks', w.id, name), base: claude };
    return { file: path.join(claude, 'plans', name), base: claude };
  }
  if (area === 'own') return { file: path.join(project, `${w.id}.${name}`), base: w.root };
  if (area === 'report') return { file: path.join(project, 'specialist-reports', name), base: w.root };
  const child = name.slice(0, name.indexOf('.'));
  if (name !== `${child}.jsonl`) return { file: path.join(await helperFolder(w, child), name), base: w.root };
  // WHY the helper's own first line decides the folder: the app looks for a helper in the folder named after where it worked. The name is reduced to one plain folder name by the app's own rule.
  const cwd = (JSON.parse((await firstLine(source)).toString()) as { cwd?: unknown }).cwd;
  const slug = typeof cwd === 'string' ? nativeStoreSlug(cwd) : '';
  return { file: path.join(w.root, safeFolder(slug) ? slug : w.folder, name), base: w.root };
}
/** The app's own notes name a helper's report by its full path on the computer that wrote it: point it at this device's copy. */
async function localReports(file: string, project: string): Promise<void> {
  try {
    const j = JSON.parse(await fsp.readFile(file, 'utf8')) as { delegations?: Array<{ reportPath?: unknown }> };
    for (const d of j.delegations ?? []) {
      if (typeof d.reportPath !== 'string') continue;
      const name = d.reportPath.split(/[/\\]/).pop() ?? '';
      if (safeName(name)) d.reportPath = path.join(project, 'specialist-reports', name); else delete d.reportPath;
    }
    await fsp.writeFile(file, JSON.stringify(j));
  } catch { /* benign: not the shape we know: placed as it is */ }
}

/** The Mesh's copy -> the runtime's folders. Answers how many files could not be put there now. `runsHere`: the runtime's own file wins a disagreement. */
export async function place(c: ChatPlace, w: Where, keys: string[], recs: Recs, runsHere: boolean, guard: Guard): Promise<number> {
  const tasks = path.join(path.dirname(w.root), 'tasks', w.id);
  const hadTasks = w.runtime === 'claude-code' && (await exists(tasks));
  // the whole to-do folder is gone (the clean-up): nothing is remembered as having been there, so all of it comes back
  if (!hadTasks) for (const [key, rec] of Object.entries(recs)) if (key.startsWith('task/') && !rec.del) delete recs[key];
  let left = 0;
  // helpers' own conversations first: the other files of a helper go where its conversation is
  for (const key of [...keys].sort((a, b) => Number(b.endsWith('.jsonl')) - Number(a.endsWith('.jsonl')))) {
    try {
      const source = path.join(c.mirror, key); const kept = await fsp.stat(source);
      const to = await placeOf(w, key, source);
      if (!to) { left++; continue; }
      const here = await statOrNull(to.file); const rec = recs[key];
      if (hadTasks && key.startsWith('task/') && rec && !here) rec.del = true;
      // WHY a deletion is remembered with the version deleted: a later change made on another device is new work, and comes
      if (rec?.del && rec.v === await versionOfFile(key, source)) continue;
      if (here && equal(rec?.m, kept)) continue;
      if (guard.blocked() || !(await realFolders(to.base, path.dirname(to.file)))) { left++; continue; }
      const temp = await tempFor(c, to.file);
      try {
        await clone(source, temp);
        if (/(^own\/|^helper\/[^/]+\.)delegations\.json$/.test(key)) await localReports(temp, path.join(w.root, w.folder));
        const past = isRewritable(key) ? await c.lineage.observe(c.chat, key, await versionOfFile(key, source)) : [];
        const r = await put(c, key, temp, to.file, past, (ours) => (rec?.v && rec.v !== ours ? [rec.v] : []), runsHere ? 'ours' : 'incoming', guard);
        if (r.outcome === 'busy' || r.outcome === 'failed') { left++; continue; }
        const took = r.outcome === 'placed' || (r.outcome === 'same' && !r.newer);
        const now = await fsp.lstat(to.file);
        recs[key] = { m: pair(kept), ...(took ? { r: pair(now), ...(isRewritable(key) ? { v: await versionOfFile(key, to.file) } : {}) } : { r: rec?.r, v: rec?.v }) };
      } finally { await fsp.rm(temp, { force: true }); }
    } catch { left++; /* benign: one file that cannot be written must not stop the others; it is tried again at the next open */ }
    await new Promise<void>((done) => setImmediate(done));
  }
  return left;
}

/** The Mesh's copy of a chat as a list: what this device hands to another. */
export async function mirrorList(mirror: string, runtime: RuntimeKind): Promise<SideList> {
  const out: SideList = new Map();
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const e of await entries(dir)) {
      const key = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), key);
      else if (validKey(runtime, key)) { const st = await fsp.lstat(path.join(dir, e.name)); out.set(key, { file: path.join(dir, e.name), size: st.size, mtimeMs: st.mtimeMs }); }
    }
  };
  await walk(mirror, '');
  return out;
}
