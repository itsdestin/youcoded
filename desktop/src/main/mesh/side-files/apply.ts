// PLACING side files that arrived from another of the person's devices into the folders the app reads. The safety rules, all held here:
//  * a destination is built from this device's own folders and a key of an allowed shape (list.ts); a path is never taken from the other device;
//  * nothing is written through a link;
//  * a file is checked, written beside its place, then renamed;
//  * a file that only grows is replaced only when the new one begins with all of it; otherwise ours stays and theirs is set aside;
//  * a file that is rewritten whole is replaced when ours is untouched since the two matched (lineage.ts), or, when both changed, when theirs is from the device that ran the chat last;
//    the copy replaced is kept aside first;
//  * nothing of ours is replaced while this device's own program for the chat is running;
//  * nothing is ever deleted because the other device lacks it.
// A placed file gets today's date, so the runtime's own clean-up of old files does not take it at once.
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { unpackEach, readRange, type Entry } from './bundle';
import { SAFE_NAME, SAFE_SLUG, validKey, isRewritable, exists } from './list';
import { keepAside } from './aside';
import { versionOf, type Lineage } from './lineage';
import { isHelperHeader } from './helper-header';
import { nativeStoreSlug } from '../../slug-encoding';
import type { RuntimeKind } from '../store/chain';

/** Where one chat's files go on THIS device. `id`: the id of this device's own file for the chat; `folder`: the project folder that file is (or will be) in. */
export interface Where { runtime: RuntimeKind; id: string; root: string; folder: string }
export interface Applied { placed: string[]; same: string[]; aside: string[]; failed: string[]; busy: string[] }
export interface Placing {
  chat: string; aside: string; lineage: Lineage;
  /** Who ran the chat last, when the two copies of a rewritten file were both changed. Neither: not known, so ours stays and the question stays open. */
  theirsWins: boolean; oursWins: boolean;
  /** Is this device's own program for the chat running right now? */
  running(): boolean;
  /** The runtime's own copy of a file, when placing into the Mesh's folder: a sent tail is joined to it, so what is already on this computer is never sent again. */
  base?(key: string): string | undefined;
  /** Test seam: between keeping our copy aside and replacing it. */
  beforeReplace?: () => void;
}

/** The folder a helper's files are in: where its own conversation file already is. */
async function helperFolder(w: Where, child: string, made: Map<string, string>): Promise<string> {
  const known = made.get(child); if (known) return known;
  for (const d of await fsp.readdir(w.root, { withFileTypes: true }).catch(() => [] as fs.Dirent[] /* benign: none yet */)) {
    if (d.isDirectory() && (await exists(path.join(w.root, d.name, `${child}.jsonl`)))) return path.join(w.root, d.name);
  }
  return path.join(w.root, w.folder);
}

/** A side file's place: where this device already has it (some are under another project folder than the chat's file), else beside the chat's file. */
async function sidePlace(w: Where, rest: string[]): Promise<string> {
  const usual = path.join(w.root, w.folder, w.id, ...rest);
  if (await exists(usual)) return usual;
  for (const d of await fsp.readdir(w.root, { withFileTypes: true }).catch(() => [] as fs.Dirent[] /* benign: none yet */)) {
    const other = path.join(w.root, d.name, w.id, ...rest);
    if (d.isDirectory() && (await exists(other))) return other;
  }
  return usual;
}

/** The file a key names here, and the folder below which every part of the way must be a real folder (never a link). Null: not a name this device takes. */
async function placeOf(w: Where, key: string, head: () => Promise<Buffer>, made: Map<string, string>): Promise<{ file: string; base: string } | null> {
  if (!validKey(w.runtime, key) || !SAFE_NAME.test(w.id) || !SAFE_SLUG(w.folder)) return null;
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
  if (child === w.id) return null;
  if (name !== `${child}.jsonl`) return { file: path.join(await helperFolder(w, child, made), name), base: w.root };
  // WHY the helper's own first line decides the folder: the app looks for a helper in the folder named after where it worked. The name is reduced to one plain folder name by the app's own rule.
  const first = await head();
  if (!isHelperHeader(first)) return null;
  const cwd = (JSON.parse(first.toString()) as { cwd?: unknown }).cwd;
  const slug = typeof cwd === 'string' ? nativeStoreSlug(cwd) : '';
  const dir = path.join(w.root, SAFE_SLUG(slug) ? slug : w.folder);
  made.set(child, dir);
  return { file: path.join(dir, name), base: w.root };
}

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

/** The app's own notes name a helper's report by its full path on the computer that wrote it: point it at this device's copy. */
function localReports(bytes: Buffer, project: string): Buffer {
  try {
    const j = JSON.parse(bytes.toString('utf8')) as { delegations?: Array<{ reportPath?: unknown }> };
    for (const d of j.delegations ?? []) {
      if (typeof d.reportPath !== 'string') continue;
      const name = d.reportPath.split(/[/\\]/).pop() ?? '';
      if (SAFE_NAME.test(name)) d.reportPath = path.join(project, 'specialist-reports', name); else delete d.reportPath;
    }
    return Buffer.from(JSON.stringify(j));
  } catch { return bytes; /* benign: not the shape we know: placed as it is */ }
}

const statOrNull = (f: string): Promise<fs.Stats | null> => fsp.lstat(f).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
async function shaOfFile(file: string, length: number): Promise<string> {
  const h = createHash('sha256'); const fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try { await readRange(fh, 0, length, (b) => h.update(b)); } finally { await fh.close(); }
  return h.digest('hex');
}

/** Put `temp` in our file's place, keeping ours aside first when asked (a file that only grows needs no copy: the new one holds all of it). `have`: what ours was when it was compared. */
async function replace(to: string, temp: string, have: fs.Stats, o: Placing, keep?: { key: string; version: string }): Promise<'placed' | 'failed' | 'busy'> {
  if (o.running()) return 'busy';
  if (keep) { await keepAside(to, o.aside, keep.key, path.basename(to), keep.version); o.beforeReplace?.(); }
  // WHY looked at again right before the swap: a session may have started, or written to our file, while theirs was being copied
  const now = await statOrNull(to);
  if (o.running()) return 'busy';
  if (now?.size !== have.size || now.mtimeMs !== have.mtimeMs) return 'failed';
  // DESTRUCTIVE-OK(kept-aside-replace): our copy was just copied aside, or the new file begins with all of it; the rename swaps the file in one step
  await fsp.rename(temp, to);
  return 'placed';
}

/** Is theirs (complete, checked, in `temp`) to take the place of our rewritten file? */
async function rewritten(to: string, temp: string, have: fs.Stats | null, e: Entry, o: Placing): Promise<'placed' | 'same' | 'aside' | 'failed' | 'busy'> {
  const theirs = versionOf(e.key, await fsp.readFile(temp));
  if (!have) {
    await fsp.rename(temp, to);
    await o.lineage.adopt(o.chat, e.key, theirs, e.past);
    return 'placed';
  }
  const ours = versionOf(e.key, await fsp.readFile(to));
  const mine = await o.lineage.observe(o.chat, e.key, ours);
  if (ours === theirs) { await o.lineage.adopt(o.chat, e.key, ours, e.past); return 'same'; }
  const weAreOlder = e.past.includes(ours); const theyAreOlder = mine.includes(theirs);
  // ours moved on from theirs: nothing of theirs is new, so nothing is kept
  if (theyAreOlder && !weAreOlder) { await o.lineage.settle(o.chat, e.key, ours, [theirs, ...e.past]); return 'same'; }
  // both changed (or a file went back and forth so that neither is clearly newer): the device that ran the chat last decides
  if (!(weAreOlder && !theyAreOlder) && !o.theirsWins) {
    await keepAside(temp, o.aside, e.key, path.basename(to), theirs);
    if (o.oursWins) await o.lineage.settle(o.chat, e.key, ours, [theirs, ...e.past]);
    return 'aside';
  }
  const done = await replace(to, temp, have, o, { key: e.key, version: ours });
  if (done === 'placed') await o.lineage.adopt(o.chat, e.key, theirs, [ours, ...e.past]);
  return done;
}

async function one(w: Where, e: Entry, o: Placing, made: Map<string, string>): Promise<'placed' | 'same' | 'aside' | 'failed' | 'busy'> {
  const head = async (): Promise<Buffer> => {
    const parts: Buffer[] = []; let size = 0; let done = false;
    const take = (b: Buffer): void => { if (done || size > 64 * 1024) return; const nl = b.indexOf(0x0a); parts.push(Buffer.from(nl < 0 ? b : b.subarray(0, nl))); size += b.length; done = nl >= 0; };
    if (e.from > 0) {       // (a tail has no header: it is in the copy the tail continues, or the helper's folder is the one it is already in)
      const under = o.base?.(e.key); if (!under) return Buffer.alloc(0);
      const fh = await fsp.open(under, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); try { await readRange(fh, 0, Math.min(e.from, 64 * 1024), take); } finally { await fh.close(); }
    } else await e.data(take);
    return Buffer.concat(parts);
  };
  const child = /^helper\/([^.]+)\.jsonl$/.exec(e.key)?.[1];
  const to = child && e.from > 0 && !o.base?.(e.key) && validKey(w.runtime, e.key) && w.runtime === 'native' ? { file: path.join(await helperFolder(w, child, made), `${child}.jsonl`), base: w.root } : await placeOf(w, e.key, head, made);
  if (!to || !(await realFolders(to.base, path.dirname(to.file)))) return 'failed';
  const have = await statOrNull(to.file);
  if (have && !have.isFile()) return 'failed';
  // the file the sent tail continues: ours, or (into the Mesh's folder) the runtime's copy
  const under = e.from <= (have?.size ?? 0) ? to.file : o.base?.(e.key);
  if (!under) return 'failed';
  const theirs = await e.sha();
  const rewrite = isRewritable(e.key);
  if (rewrite && e.from !== 0) return 'failed';
  const ours = have && !rewrite ? await shaOfFile(to.file, have.size) : null;
  // nothing new: not even copied
  if (!rewrite && have && e.len === 0 && e.from === have.size && ours === theirs) return 'same';
  // WHY a leading dot and no ordinary ending: nothing lists, feeds or reads it while it is being written
  const temp = path.join(path.dirname(to.file), `.${path.basename(to.file)}.yc-${randomBytes(6).toString('hex')}`);
  try {
    const out = await fsp.open(temp, 'wx', 0o600);
    const all = createHash('sha256'); let size = 0; let upToOurs: string | null = null;
    const write = async (b: Buffer): Promise<void> => {
      await out.write(b, 0, b.length, size);
      // the new file's fingerprint at exactly our file's length: does it begin with all of ours?
      if (have && upToOurs === null && size + b.length >= have.size) { const cut = have.size - size; all.update(b.subarray(0, cut)); upToOurs = all.copy().digest('hex'); all.update(b.subarray(cut)); } else all.update(b);
      size += b.length;
    };
    try {
      if (e.from > 0) { const src = await fsp.open(under, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); try { await readRange(src, 0, e.from, write); } finally { await src.close(); } }
      await e.data(write);
      await out.sync();
    } finally { await out.close(); }
    if (size !== e.from + e.len || all.digest('hex') !== theirs) return 'failed';
    let digest = theirs;
    if (e.key === 'own/delegations.json' || /^helper\/[^.]+\.delegations\.json$/.test(e.key)) {
      const bytes = localReports(await fsp.readFile(temp), path.join(w.root, w.folder));
      await fsp.writeFile(temp, bytes); digest = createHash('sha256').update(bytes).digest('hex');
      upToOurs = have && bytes.length >= have.size ? createHash('sha256').update(bytes.subarray(0, have.size)).digest('hex') : null; size = bytes.length;
    }
    if (rewrite) return await rewritten(to.file, temp, have, e, o);
    // theirs is ours, or only the first part of ours: nothing of theirs would be lost, so nothing is kept
    if (have && size <= have.size && (size === have.size ? ours : await shaOfFile(to.file, size)) === digest) return 'same';
    if (have && !(size >= have.size && upToOurs === ours) && have.size !== 0) { await keepAside(temp, o.aside, e.key, path.basename(to.file), digest.slice(0, 16)); return 'aside'; }
    if (have) return await replace(to.file, temp, have, o);
    await fsp.rename(temp, to.file);
    return 'placed';
  } finally { await fsp.rm(temp, { force: true }); }
}

export async function applyBundle(bundle: string, where: Where, o: Placing): Promise<Applied> {
  const out: Applied = { placed: [], same: [], aside: [], failed: [], busy: [] };
  const made = new Map<string, string>();
  await unpackEach(bundle, async (e) => {
    // one file that cannot be written must not stop the others; it is asked for again later
    const r = await one(where, e, o, made).catch(() => 'failed' as const);
    out[r].push(e.key);
    await new Promise<void>((done) => setImmediate(done));
  });
  return out;
}
