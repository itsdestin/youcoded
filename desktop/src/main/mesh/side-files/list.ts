// WHAT BELONGS TO A CHAT beside its own file (helpers' conversations, saved long results, to-do lists, plans), per chat type. Read only.
//
// Devices never send each other paths. A file is named by a KEY ("side/tool-results/x.txt", "task/3.json", "helper/<id>.jsonl"): a fixed first word and names of a safe shape
// (`validKey`), which each device turns into a path of its OWN (place.ts `placeOf`). The same check runs on both ends. Links are never followed or listed.
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import { isPhoneDeniedFile } from '../../phone-read-deny';
import { isPhoneDeniedPath } from '../../harness/tools/credential-paths';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { clampUploadName, originalFileName } from '../../../shared/upload-name';
import type { ChatRoot } from '../chat-feed';
import { splitChatId } from '../transcript-place';
import { nativeStoreSlug } from '../../slug-encoding';
import type { RuntimeKind } from '../store/chain';

interface SideFile { file: string; size: number; mtimeMs: number }
/** Key -> this device's file. */
export type SideList = Map<string, SideFile>;

/** One name inside a key: any language, spaces too; not hidden, no separator, nothing Windows refuses, and short enough to take a temporary suffix. */
export const safeName = (s: string): boolean => s !== '' && !s.startsWith('.') && !/[\u0000-\u001f/\\<>:"|?*]|[. ]$/.test(s) && Buffer.byteLength(s) <= 200;
/** A project folder name made from a folder path: one plain name, never a way up or down. */
export const safeFolder = (s: string): boolean => s !== '' && s !== '.' && s !== '..' && !/[/\\\0]/.test(s) && Buffer.byteLength(s) <= 255;
// The folders this run keeps attached files under, so the app's file viewers may read one (artifacts/read-service.ts).
const keptIn = new Set<string>();
export const keepsAttachmentsIn = (filesDir: string): void => { keptIn.add(filesDir); };
/** Is `real` (links resolved) one kept copy of an attached file, and nothing else under the Mesh's folder? */
export async function isKeptAttachment(real: string): Promise<boolean> {
  for (const dir of keptIn) {
    const base = await fsp.realpath(dir).catch(() => null /* benign: nothing kept yet */);
    const [chat, ...key] = base ? path.relative(base, real).split(path.sep) : [];
    if (chat && /^[0-9a-f]{40}$/.test(chat) && key[0] === 'att' && validKey('native', key.join('/'))) return true;
  }
  return false;
}
const DEPTH = 6;
const MAX_FILES = 50_000;
/** WHY not existsSync: the app has one thread, and these look through every project folder. */
export const exists = (f: string): Promise<boolean> => fsp.access(f).then(() => true, () => false /* benign: not there */);
const SIDECARS = ['delegations.json', 'plans.json', 'shells.json'];

// A file attached to a message: att/<the path the chat names>/<when>-<which computer>-<what content>/<name>. Every device makes the first part from the same chat text, so it
// looks its own copy up and the other computer's path is never asked for or written to. A path attached again with other content, or on another computer, is another version.
const ATT_VERSION = /^[0-9a-z]{1,12}-[0-9a-f]{8}-[0-9a-f]{12}$/;
/** In place of a version's content: an empty file saying "what was attached then is not kept here", so that an older version is never opened as if it were it. It travels like one. */
export const NOT_KEPT = '000000000000';
/** The folder of every version attached under the path `recorded`. */
export const attachmentFolder = (recorded: string): string => `att/${createHash('sha256').update(recorded).digest('hex').slice(0, 16)}`;
// WHY stripped and short: the name reaches the assistant in its instructions, and it may come from another device: no line breaks, control or invisible characters.
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]/gu;
/** Is the file attached under `recorded` one a phone is refused (keys, sign-ins, .env)? Such a file is never kept or handed out. WHY more than one home: the path may be another
 *  device's, and the rules about folders are relative to its owner's home. */
export async function isPrivateAttachment(recorded: string): Promise<boolean> {
  if (await isPhoneDeniedFile(recorded)) return true;
  const typed = recorded.replace(/\\/g, '/');
  const theirs = /^(?:[A-Za-z]:)?\/(?:home|Users)\/[^/]+|^\/root/.exec(typed)?.[0];
  return !!theirs && isPhoneDeniedPath(typed, theirs);
}
/** The same judged on a copy's name alone, which is all another device sends: its leading dot was made `_`. */
export const isPrivateCopyName = (name: string): boolean => isPhoneDeniedPath(`/h/${name}`, '/h') || (name.startsWith('_') && isPhoneDeniedPath(`/h/.${name.slice(1)}`, '/h'));
/** May a copy of `file` be given up for room, the file itself being enough? Only a file of the person's own in their home: temporary, upload, hidden and app folders are cleaned. */
export async function isLastingFile(file: string): Promise<boolean> {
  const real = await fsp.realpath(file).catch(() => null /* benign: gone */); if (!real) return false;
  const under = async (dir: string): Promise<string | null> => {
    const rel = path.relative(await fsp.realpath(dir).catch(() => dir /* benign: compared as named */), real);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : null;
  };
  const rel = await under(os.homedir());
  return !!rel && !(await under(os.tmpdir())) && !rel.split('/').some((seg) => seg.startsWith('.')) && !/^(?:AppData|Library)\//i.test(rel) && !/(?:^|\/)(?:image-cache|queue-files|tmp|temp|cache)(?:\/|$)/i.test(rel);
}
export function attachmentName(recorded: string): string {
  return clampUploadName(originalFileName(recorded).replace(UNPRINTABLE, ''), 100).replace(/^\./, '_').replace(/[. ]+$/, '') || 'file';
}

export function validKey(runtime: RuntimeKind, key: string): boolean {
  const [area, ...rest] = key.split('/'); const name = rest[0] ?? '';
  if (area === 'att') return rest.length === 3 && /^[0-9a-f]{16}$/.test(name) && ATT_VERSION.test(rest[1]) && safeName(rest[2]) && rest[2].length <= 100 && !rest[2].match(UNPRINTABLE);
  if (runtime === 'claude-code') {
    if (area === 'side') return rest.length >= 1 && rest.length <= DEPTH && rest.every(safeName);
    if (area === 'task') return rest.length === 1 && (name === '.highwatermark' || (safeName(name) && name.endsWith('.json')));
    return area === 'plan' && rest.length === 1 && safeName(name) && name.endsWith('.md');
  }
  if (rest.length !== 1) return false;
  if (area === 'own') return SIDECARS.includes(name);
  if (!safeName(name)) return false;
  if (area === 'report') return name.endsWith('.report.md');
  if (area !== 'helper') return false;
  return name.endsWith('.jsonl') || SIDECARS.some((s) => name.endsWith(`.${s}`));
}
/** Only a `.jsonl` file grows by being added to. Everything else may be rewritten in place, so whether ours may be replaced is decided by which versions theirs grew from (lineage.ts). */
export const isRewritable = (key: string): boolean => !key.endsWith('.jsonl');

/** A helper's own work: its conversation, its report and what names it. These travel before anything else, and are added under a running chat. */
export const isHelperWork = (key: string): boolean => /^(?:side\/(?:.*\/)?subagents\/|helper\/|report\/|own\/delegations\.json$)/.test(key);

interface Found { list: SideList; /** files that are part of the chat but cannot travel (name, depth, count) */ skipped: number; runtime: RuntimeKind }
async function add(out: Found, key: string, file: string): Promise<void> {
  if (out.list.has(key)) return;       // WHY the first one wins: the chat's own folder is looked at first
  const st = await fsp.lstat(file).catch(() => null /* benign: not there (any more) */);
  if (!st?.isFile()) return;
  if (out.list.size >= MAX_FILES || !validKey(out.runtime, key)) out.skipped++;
  else out.list.set(key, { file, size: st.size, mtimeMs: st.mtimeMs });
}
export async function entries(dir: string): Promise<fs.Dirent[]> {
  const st = await fsp.lstat(dir).catch(() => null /* benign: nothing there */);
  if (!st?.isDirectory()) return [];
  return fsp.readdir(dir, { withFileTypes: true }).catch(() => [] /* benign: cannot be read: listed as nothing, and nothing is ever deleted for being unlisted */);
}
// hidden files are never part of a chat
async function walk(out: Found, dir: string, prefix: string, depth: number): Promise<void> {
  for (const e of await entries(dir)) {
    if (e.name.startsWith('.')) continue;
    if (e.isDirectory()) { if (depth < DEPTH && safeName(e.name)) await walk(out, path.join(dir, e.name), `${prefix}/${e.name}`, depth + 1); else out.skipped++; }
    else if (e.isFile()) await add(out, `${prefix}/${e.name}`, path.join(dir, e.name));
  }
}

/** Plan files a Claude Code chat names. WHY the note per file: the chat file only grows, and a long one is read once, not after every reply. */
const planNotes = new Map<string, { read: number; names: Set<string> }>();
const PLAN = /\.claude(?:\\\\|\\|\/)+plans(?:\\\\|\\|\/)+([\p{L}\p{N}_][\p{L}\p{N}._-]{0,120}\.md)/gu;
async function plansNamedIn(file: string): Promise<Set<string>> {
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
      for (const m of buf.toString('utf8', 0, bytesRead).matchAll(PLAN)) note.names.add(m[1]);
      // WHY overlapping pieces: a name cut in two by a piece's edge is seen whole in the next one
      at += bytesRead < buf.length ? bytesRead : bytesRead - 512;
      note.read = at;
      await new Promise<void>((r) => setImmediate(r));
    }
    note.read = size;
  } catch { /* benign: no chat file to read: no plans are named */ } finally { await fh?.close(); }
  return note?.names ?? new Set();
}

/** `file`: this device's file of the chat (it may have another id than the chat's: a transcript placed beside an older one), or null when not known.
 *  `plans`: plan names already in the Mesh's copy. WHY: a device that holds them without the chat's own file must still notice when one changes. */
export async function listSide(i: { chat: string; roots: ChatRoot[]; file: string | null; plans?: string[] }): Promise<Omit<Found, 'runtime'>> {
  const p = splitChatId(i.chat); const root = p && i.roots.find((r) => r.runtime === p.runtime);
  if (!p || !root) return { list: new Map(), skipped: 0 };
  const out: Found = { list: new Map(), skipped: 0, runtime: p.runtime };
  const ids = [...new Set([i.file ? path.basename(i.file, '.jsonl') : p.id, p.id])].filter(safeName);
  const folders = (await entries(root.dir)).filter((e) => e.isDirectory()).map((e) => path.join(root.dir, e.name)).sort();
  if (i.file) folders.unshift(path.dirname(i.file));
  if (p.runtime === 'claude-code') {
    const claude = path.dirname(root.dir);
    let chatFile = i.file; let todos = false;
    for (const id of ids) {
      // WHY every project folder: a chat's side folder is sometimes under a different one than its file
      for (const f of folders) await walk(out, path.join(f, id), 'side', 1);
      // WHY one to-do folder, the first there is (this device's own id first): another id's folder is an older session's, and mixing them would bring back finished to-dos
      if (!todos && (await exists(path.join(claude, 'tasks', id)))) {
        todos = true;
        for (const e of await entries(path.join(claude, 'tasks', id))) if (e.isFile() && (e.name === '.highwatermark' || !e.name.startsWith('.'))) await add(out, `task/${e.name}`, path.join(claude, 'tasks', id, e.name));
      }
      if (!chatFile) for (const f of folders) if (await exists(path.join(f, `${id}.jsonl`))) { chatFile = path.join(f, `${id}.jsonl`); break; }
    }
    for (const n of new Set([...(i.plans ?? []), ...(chatFile ? await plansNamedIn(chatFile) : [])])) await add(out, `plan/${n}`, path.join(claude, 'plans', n));
    return out;
  }
  // YouCoded's own chats: the notes file of each conversation names its helpers and where each one worked
  let parent: { id: string; folder: string } | null = null;
  const names = (id: string): string[] => [`${id}.jsonl`, ...SIDECARS.map((s) => `${id}.${s}`)];
  search: for (const id of ids) for (const folder of folders) for (const n of names(id)) if (await exists(path.join(folder, n))) { parent = { id, folder }; break search; }
  if (!parent) return out;
  for (const s of SIDECARS) await add(out, `own/${s}`, path.join(parent.folder, `${parent.id}.${s}`));
  const queue = [parent]; const seen = new Set(ids);
  while (queue.length && out.list.size < MAX_FILES) {
    const at = queue.shift()!;
    for (const d of await delegationsIn(path.join(at.folder, `${at.id}.delegations.json`))) {
      if (!safeName(d.childId) || seen.has(d.childId)) continue;
      seen.add(d.childId);
      const slug = d.workDir ? nativeStoreSlug(d.workDir) : '';
      const folder = safeFolder(slug) ? path.join(root.dir, slug) : at.folder;
      await add(out, `helper/${d.childId}.jsonl`, path.join(folder, `${d.childId}.jsonl`));
      for (const s of SIDECARS) await add(out, `helper/${d.childId}.${s}`, path.join(folder, `${d.childId}.${s}`));
      await add(out, `report/${d.childId}.report.md`, path.join(at.folder, 'specialist-reports', `${d.childId}.report.md`));
      queue.push({ id: d.childId, folder });
    }
  }
  return out;
}
async function delegationsIn(file: string): Promise<Array<{ childId: string; workDir: string }>> {
  try {
    const st = await fsp.lstat(file); if (!st.isFile()) return [];
    const j = JSON.parse(await fsp.readFile(file, 'utf8')) as { delegations?: unknown };
    return Array.isArray(j.delegations) ? j.delegations.filter((d): d is { childId: string; workDir: string } => !!d && typeof d.childId === 'string').map((d) => ({ childId: d.childId, workDir: typeof d.workDir === 'string' ? d.workDir : '' })) : [];
  } catch { return []; /* benign: no notes file, or one being written: no helpers are named */ }
}
