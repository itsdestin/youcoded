// "Resume conversation" on a chat's other version: its lines become a chat of its own, with its own id, chat file, helper files and attached
// files, so nothing of it reads the old version afterwards (which may then be erased). The id is made from the version, so pressing on two
// devices makes one chat. Nothing that exists is ever written over, so a press cut off half way finishes when pressed again.
import { byKind } from '../../shared/mesh-chat-kind';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { ChatRoot } from './chat-feed';
import { sideChatDir } from './old-chats-size';
import { entries, listSide, validKey } from './side-files/list';
import { writeFileDurable } from './fs-durable';
import type { RuntimeKind } from './store/chain';
import { AGY_SET, olderLine1 } from '../agy/lane-file';

const SIDECARS = ['delegations.json', 'plans.json', 'shells.json'];

/** An id shaped like the ones the runtimes make, the same on every device for the same input. */
export function derivedId(...from: string[]): string {
  const h = createHash('sha256').update(['youcoded resumed version', ...from].join('\0')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface ResumedChat {
  runtime: RuntimeKind;
  /** The original chat, every conversation id it has had here, and its chat file here (null = none). */
  oldChat: string; oldIds: string[]; oldFile: string | null;
  newId: string; title: string | null;
  lines: Buffer[];
  root: ChatRoot; folder: string;
  /** The project folder the lines name, and the one it is on this device. */
  cwd: { from: string | null; to: string };
  /** The Mesh's side-file folder (`files/<chat>/` under it). */
  sideDir: string;
}

const exists = (f: string): Promise<boolean> => fsp.access(f).then(() => true, () => false /* benign: not there */);
async function writeNew(dest: string, bytes: Buffer): Promise<void> {
  if (await exists(dest)) return;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await writeFileDurable(dest, bytes);
}
async function walk(dir: string, prefix: string, out: Array<{ key: string; file: string }>): Promise<void> {
  for (const e of await entries(dir)) {
    const key = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) await walk(path.join(dir, e.name), key, out);
    else if (e.isFile()) out.push({ key, file: path.join(dir, e.name) });
  }
}

/** Writes the new chat. Resolves with its chat file; the file is written last, so it only appears once everything it needs is there. */
export async function writeResumedChat(c: ResumedChat): Promise<string> {
  const mirror = path.join(c.sideDir, 'files', sideChatDir(c.oldChat));
  const own = await listSide({ chat: c.oldChat, roots: [c.root], file: c.oldFile });
  const kept: Array<{ key: string; file: string }> = []; await walk(mirror, '', kept);
  const side = new Map<string, { file: string; here: boolean }>();
  for (const k of kept) if (validKey(c.runtime, k.key)) side.set(k.key, { file: k.file, here: false });
  for (const [key, f] of own.list) side.set(key, { file: f.file, here: true });   // what the runtime has here is newer than the Mesh's copy of it

  const ids = new Map<string, string>(c.oldIds.map((id) => [id, c.newId]));
  // helpers get ids of their own too: a helper belongs to the chat its file names
  for (const key of side.keys()) { const m = /^helper\/([^./]+)\./.exec(key); if (m && m[1].length >= 8) ids.set(m[1], derivedId(c.newId, m[1])); }
  const renamed = (s: string): string => { let out = s; for (const [a, b] of ids) if (a.length >= 8) out = out.replaceAll(a, b); return out; };
  const text = (s: string): string => {
    const out = renamed(s);
    return c.cwd.from && c.cwd.from !== c.cwd.to ? out.replaceAll(`"cwd":${JSON.stringify(c.cwd.from)}`, `"cwd":${JSON.stringify(c.cwd.to)}`) : out;
  };
  const dir = path.join(c.root.dir, c.folder);
  const claude = path.dirname(c.root.dir);
  const newChat = `${c.runtime}:${c.newId}`;
  for (const [key, f] of side) {
    const [area, ...rest] = key.split('/');
    const bytes = await fsp.readFile(f.file);
    // a file the person attached is theirs: copied as it is, under the new chat
    if (area === 'att') { await writeNew(path.join(c.sideDir, 'files', sideChatDir(newChat), ...key.split('/')), bytes); continue; }
    const body = /\.jsonl?$/.test(key) ? Buffer.from(text(bytes.toString('utf8'))) : bytes;
    const name = renamed(rest[rest.length - 1]);
    let dest: string | null = null;
    if (area === 'side') dest = path.join(dir, c.newId, ...rest);
    else if (area === 'task') dest = path.join(claude, 'tasks', c.newId, name);
    else if (area === 'own' && SIDECARS.includes(rest[0])) dest = path.join(dir, `${c.newId}.${rest[0]}`);
    // a helper that worked in another folder keeps its file there (that is where the app looks for it)
    else if (area === 'helper') dest = path.join(f.here ? path.dirname(f.file) : dir, name);
    else if (area === 'report') dest = path.join(dir, 'specialist-reports', name);
    if (dest) await writeNew(dest, body);   // (plans are shared by name: the new chat names the same ones)
  }

  const file = path.join(dir, `${c.newId}.jsonl`);
  const out = c.lines.map((l) => text(l.toString('utf8')));
  // YouCoded keeps a chat's title in its first line
  if (byKind(c.runtime, { 'claude-code': false, native: true, antigravity: false }) && c.title !== null && out.length) {
    const head = JSON.parse(out[0]) as Record<string, unknown>;
    out[0] = `${JSON.stringify({ ...head, title: c.title })}\n`;
  }
  // (an Antigravity file's later change lines win over line 1, and no timestamp: two devices must write the same bytes)
  if (c.runtime === 'antigravity' && c.title !== null && out.length) {
    const from = olderLine1(JSON.parse(out[0]));
    out.push(`${JSON.stringify({ type: AGY_SET, set: { title: c.title }, ...(from ? { from } : {}) })}\n`);
  }
  await writeNew(file, Buffer.from(out.join('')));
  return file;
}

/** The original's name with the next free number: "(version 2)", then "(version 3)". */
export function versionName(title: string, others: Array<string | null>): string {
  const base = title.replace(/ \(version \d+\)$/, '');
  let top = 1;
  for (const t of others) {
    const m = t?.startsWith(`${base} (version `) ? /^\(version (\d+)\)$/.exec(t.slice(base.length + 1)) : null;
    if (m) top = Math.max(top, Number(m[1]));
  }
  return `${base} (version ${top + 1})`;
}
