// WHAT BELONGS TO A CHAT beside its own file (helpers' conversations, saved long results, to-do lists, plans), per chat type. Read only.
//
// Devices never send each other paths. A file is named by a KEY ("side/tool-results/x.txt", "task/3.json", "helper/<id>.jsonl"): a fixed first word and names from a closed set of shapes
// (`validKey`), which each device turns into a path of its OWN (apply.ts `placeOf`). The same check runs on both ends. Links are never followed or listed.
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { ChatRoot } from '../chat-feed';
import { splitChatId } from '../transcript-place';
import { nativeStoreSlug } from '../../slug-encoding';
import type { RuntimeKind } from '../store/chain';

export interface SideFile { file: string; size: number; mtimeMs: number }
/** Key -> this device's file. */
export type SideList = Map<string, SideFile>;

/** One name inside a key: no leading dot, no trailing dot, no separator, colon or space. */
export const SAFE_NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9_-])?$/;
const DEPTH = 6;
export const MAX_FILES = 50_000;
/** WHY not existsSync: the app has one thread, and these look through every project folder. */
export const exists = (f: string): Promise<boolean> => fsp.access(f).then(() => true, () => false /* benign: not there */);
const SIDECARS = ['delegations.json', 'plans.json', 'shells.json'];

export function validKey(runtime: RuntimeKind, key: string): boolean {
  const [area, ...rest] = key.split('/'); const name = rest[0] ?? '';
  if (runtime === 'claude-code') {
    if (area === 'side') return rest.length >= 1 && rest.length <= DEPTH && rest.every((s) => SAFE_NAME.test(s));
    if (area === 'task') return rest.length === 1 && (name === '.highwatermark' || (SAFE_NAME.test(name) && name.endsWith('.json')));
    return area === 'plan' && rest.length === 1 && SAFE_NAME.test(name) && name.endsWith('.md');
  }
  if (rest.length !== 1) return false;
  if (area === 'own') return SIDECARS.includes(name);
  if (!SAFE_NAME.test(name)) return false;
  if (area === 'report') return name.endsWith('.report.md');
  if (area !== 'helper') return false;
  return name.endsWith('.jsonl') || SIDECARS.some((s) => name.endsWith(`.${s}`));
}

async function add(out: SideList, runtime: RuntimeKind, key: string, file: string): Promise<void> {
  // WHY the first one wins: the chat's own folder is looked at first
  if (out.has(key) || out.size >= MAX_FILES || !validKey(runtime, key)) return;
  const st = await fsp.lstat(file).catch(() => null /* benign: not there (any more) */);
  if (st?.isFile()) out.set(key, { file, size: st.size, mtimeMs: st.mtimeMs });
}
async function entries(dir: string): Promise<fs.Dirent[]> {
  const st = await fsp.lstat(dir).catch(() => null /* benign: nothing there */);
  if (!st?.isDirectory()) return [];
  return fsp.readdir(dir, { withFileTypes: true }).catch(() => [] /* benign: cannot be read: listed as nothing, and nothing is ever deleted for being unlisted */);
}
async function walk(out: SideList, dir: string, prefix: string, depth: number): Promise<void> {
  for (const e of await entries(dir)) {
    if (!SAFE_NAME.test(e.name)) continue;
    if (e.isDirectory() && depth < DEPTH) await walk(out, path.join(dir, e.name), `${prefix}/${e.name}`, depth + 1);
    else if (e.isFile()) await add(out, 'claude-code', `${prefix}/${e.name}`, path.join(dir, e.name));
  }
}

/** Plan files a Claude Code chat names. WHY the note per file: the chat file only grows, and a long one is read once, not after every reply. */
const planNotes = new Map<string, { read: number; names: Set<string> }>();
const PLAN = /\.claude(?:\\\\|\\|\/)+plans(?:\\\\|\\|\/)+([A-Za-z0-9_][A-Za-z0-9._-]{0,120}\.md)/g;
export async function plansNamedIn(file: string): Promise<Set<string>> {
  let note = planNotes.get(file);
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const { size } = await fh.stat();
    if (!note || size < note.read) planNotes.set(file, note = { read: 0, names: new Set() });
    const buf = Buffer.alloc(512 * 1024);
    for (let at = Math.max(0, note.read - 512); at < size;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, at);
      if (bytesRead <= 0) break;
      for (const m of buf.toString('latin1', 0, bytesRead).matchAll(PLAN)) note.names.add(m[1]);
      // WHY overlapping pieces: a name cut in two by a piece's edge is seen whole in the next one
      at += bytesRead < buf.length ? bytesRead : bytesRead - 512;
      note.read = at;
      await new Promise<void>((r) => setImmediate(r));
    }
    note.read = size;
  } catch { /* benign: no chat file to read: no plans are named */ } finally { await fh?.close(); }
  return note?.names ?? new Set();
}

export interface ListInput {
  chat: string; roots: ChatRoot[];
  /** This device's file of the chat (it may have another id than the chat's: a transcript placed beside an older one), or null when not known. */
  file: string | null;
  /** Helper, report and plan keys this device has taken before. WHY: the notes file that names a YouCoded chat's helpers is only taken when the chat is opened or moved here, and a device that only keeps the files must still be able to list them. */
  known?: Iterable<string>;
}

export async function listSide(i: ListInput): Promise<SideList> {
  const out: SideList = new Map();
  const p = splitChatId(i.chat); if (!p) return out;
  const root = i.roots.find((r) => r.runtime === p.runtime); if (!root) return out;
  const ids = [...new Set([i.file ? path.basename(i.file, '.jsonl') : p.id, p.id])].filter((x) => SAFE_NAME.test(x));
  const folders = (await entries(root.dir)).filter((e) => e.isDirectory()).map((e) => path.join(root.dir, e.name)).sort();
  if (i.file) folders.unshift(path.dirname(i.file));
  if (p.runtime === 'claude-code') {
    const claude = path.dirname(root.dir);
    let chatFile = i.file;
    for (const id of ids) {
      // WHY every project folder: a chat's side folder is sometimes under a different one than its file
      for (const f of folders) await walk(out, path.join(f, id), 'side', 1);
      for (const e of await entries(path.join(claude, 'tasks', id))) if (e.isFile()) await add(out, p.runtime, `task/${e.name}`, path.join(claude, 'tasks', id, e.name));
      if (!chatFile) for (const f of folders) if (await exists(path.join(f, `${id}.jsonl`))) { chatFile = path.join(f, `${id}.jsonl`); break; }
    }
    const plans = new Set(chatFile ? await plansNamedIn(chatFile) : []);
    // a device that kept the files without the chat's own file still hands the plans on
    for (const key of i.known ?? []) if (key.startsWith('plan/') && validKey(p.runtime, key)) plans.add(key.slice(5));
    for (const n of plans) await add(out, p.runtime, `plan/${n}`, path.join(claude, 'plans', n));
    return out;
  }
  // YouCoded's own chats: the notes file of each conversation names its helpers and where each one worked
  let parent: { id: string; folder: string } | null = null;
  const names = (id: string): string[] => [`${id}.jsonl`, ...SIDECARS.map((s) => `${id}.${s}`)];
  search: for (const id of ids) for (const folder of folders) for (const n of names(id)) if (await exists(path.join(folder, n))) { parent = { id, folder }; break search; }
  for (const key of i.known ?? []) {
    if (!validKey(p.runtime, key)) continue;
    const [area, name] = key.split('/');
    if (area !== 'helper' && area !== 'report') continue;
    for (const f of folders) { await add(out, p.runtime, key, area === 'report' ? path.join(f, 'specialist-reports', name) : path.join(f, name)); if (out.has(key)) break; }
  }
  if (!parent) return out;
  for (const s of SIDECARS) await add(out, p.runtime, `own/${s}`, path.join(parent.folder, `${parent.id}.${s}`));
  const queue = [parent]; const seen = new Set(ids);
  while (queue.length && out.size < MAX_FILES) {
    const at = queue.shift()!;
    for (const d of await delegationsIn(path.join(at.folder, `${at.id}.delegations.json`))) {
      if (!SAFE_NAME.test(d.childId) || seen.has(d.childId)) continue;
      seen.add(d.childId);
      const slug = d.workDir ? nativeStoreSlug(d.workDir) : '';
      const folder = SAFE_SLUG(slug) ? path.join(root.dir, slug) : at.folder;
      await add(out, p.runtime, `helper/${d.childId}.jsonl`, path.join(folder, `${d.childId}.jsonl`));
      for (const s of SIDECARS) await add(out, p.runtime, `helper/${d.childId}.${s}`, path.join(folder, `${d.childId}.${s}`));
      await add(out, p.runtime, `report/${d.childId}.report.md`, path.join(at.folder, 'specialist-reports', `${d.childId}.report.md`));
      queue.push({ id: d.childId, folder });
    }
  }
  return out;
}
/** A file that is rewritten as a whole (to-do lists, plans, a YouCoded chat's notes files and helper records, a workflow's summary), not only added to. Whether ours may be replaced is then
 *  decided by which versions theirs grew from (lineage.ts), not by whether it begins with ours. */
export function isRewritable(key: string): boolean {
  return key.startsWith('task/') || key.startsWith('plan/') || key.startsWith('own/') || key.startsWith('side/workflows/') || (key.startsWith('helper/') && key.endsWith('.json'));
}
/** A project folder name made from a folder path: one plain name, never a way up or down. */
export const SAFE_SLUG = (s: string): boolean => s !== '' && s !== '.' && s !== '..' && !/[/\\\0]/.test(s) && Buffer.byteLength(s) <= 255;
async function delegationsIn(file: string): Promise<Array<{ childId: string; workDir: string }>> {
  try {
    const st = await fsp.lstat(file); if (!st.isFile()) return [];
    const j = JSON.parse(await fsp.readFile(file, 'utf8')) as { delegations?: unknown };
    return Array.isArray(j.delegations) ? j.delegations.filter((d): d is { childId: string; workDir: string } => !!d && typeof d.childId === 'string').map((d) => ({ childId: d.childId, workDir: typeof d.workDir === 'string' ? d.workDir : '' })) : [];
  } catch { return []; /* benign: no notes file, or one being written: no helpers are named */ }
}
