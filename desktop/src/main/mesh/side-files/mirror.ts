// THE MESH'S OWN COPY of a chat's side files: `<side>/files/<chat>/`, laid out like the runtimes' folders. Everything that arrives from another device goes here first, where no runtime's
// clean-up reaches; it is copied into the runtime's folders when the chat is opened, moved or continued on this device (`place`). Nothing here is ever deleted.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { ChatRoot } from '../chat-feed';
import { splitChatId } from '../transcript-place';
import { freeBytesNear } from '../files/fetch-place';
import { MAX_SIDE_WANTS, type SideWant } from '../files/fetch-wire';
import { listSide, isRewritable, type SideFile, type SideList } from './list';
import { packBundle, readRange } from './bundle';
import { applyBundle, type Placing, type Where } from './apply';
import { versionOf, type Lineage } from './lineage';
import { DISK_MARGIN } from './transfer';

const BATCH_BYTES = 256 * 1024 * 1024;
export const chatDir = (chat: string): string => createHash('sha256').update(chat).digest('hex').slice(0, 40);

export function mirrorBase(dir: string, chat: string): string { return path.join(dir, 'files', chatDir(chat)); }
export function mirrorRoots(dir: string, chat: string): ChatRoot[] {
  const base = mirrorBase(dir, chat);
  return [{ runtime: 'claude-code', dir: path.join(base, 'claude', 'projects') }, { runtime: 'native', dir: path.join(base, 'native') }];
}
export function mirrorWhere(dir: string, chat: string): Where | null {
  const p = splitChatId(chat); if (!p) return null;
  const root = mirrorRoots(dir, chat).find((r) => r.runtime === p.runtime); if (!root) return null;
  return { runtime: p.runtime, id: p.id, root: root.dir, folder: 'chat' };
}
export const mirrorList = (dir: string, chat: string, known: string[]): Promise<SideList> => listSide({ chat, roots: mirrorRoots(dir, chat), file: null, known });

export async function shaOf(file: string, length: number): Promise<string> {
  const h = createHash('sha256'); const fh = await fsp.open(file, 'r');
  try { await readRange(fh, 0, length, (b) => h.update(b)); } finally { await fh.close(); }
  return h.digest('hex');
}

/** What this device hands to another: the runtime's copy and the Mesh's own, taking whichever is newer where both have a file. */
export async function newest(runtime: SideList, mirror: SideList, chat: string, lineage: { runtime: Lineage; mirror: Lineage }, runsHere: boolean): Promise<SideList> {
  const out: SideList = new Map(mirror);
  for (const [key, ours] of runtime) {
    const kept = mirror.get(key);
    if (!kept) { out.set(key, ours); continue; }
    if (!isRewritable(key)) { out.set(key, kept.size > ours.size ? kept : ours); continue; }       // a file that only grows: the longer one
    const [a, b] = await Promise.all([versionOfFile(key, ours), versionOfFile(key, kept)]);
    if (a === null || b === null || a === b) { out.set(key, ours); continue; }
    const [oursPast, keptPast] = [await lineage.runtime.observe(chat, key, a), await lineage.mirror.observe(chat, key, b)];
    const oursNewer = oursPast.includes(b) && !keptPast.includes(a); const keptNewer = keptPast.includes(a) && !oursPast.includes(b);
    out.set(key, keptNewer || (!oursNewer && !runsHere) ? kept : ours);
  }
  return out;
}
const versionOfFile = (key: string, f: SideFile): Promise<string | null> => fsp.readFile(f.file).then((b) => versionOf(key, b), () => null /* benign: gone since it was listed */);

export interface Place {
  dir: string; chat: string; where: Where;
  /** What the Mesh keeps, and what the runtime's folders have now. */
  kept: SideList; here: SideList;
  /** key -> [size, time] of the Mesh's copy when it was last put in place: unchanged and still there, it is not looked at again. */
  placed: Record<string, [number, number]>;
  placing: Placing; mirrorLineage: Lineage; signal: AbortSignal;
  freeBytes?: (near: string) => Promise<number>;
}
/** Copy what the runtime's folders lack, or have an older version of, from the Mesh's own copy, under the same rules as anything from another device (apply.ts). Answers how many could not be. */
export async function place(p: Place): Promise<number> {
  const todo = [...p.kept].filter(([key, f]) => { const done = p.placed[key]; return !(p.here.has(key) && done && done[0] === f.size && done[1] === f.mtimeMs); });
  if (!todo.length) return 0;
  const bytes = todo.reduce((n, [key, f]) => n + Math.max(0, f.size - (p.here.get(key)?.size ?? 0)), 0);
  const work = path.join(p.dir, 'place');
  await fsp.mkdir(work, { recursive: true, mode: 0o700 });
  if ((await (p.freeBytes ?? freeBytesNear)(p.where.root).catch(() => Number.POSITIVE_INFINITY /* benign: unreadable: a full disk still fails the write */)) < 2 * bytes + DISK_MARGIN) return todo.length;
  let left = 0;
  for (let at = 0; at < todo.length;) {
    const batch = [todo[at++]]; let size = batch[0][1].size;
    while (at < todo.length && batch.length < MAX_SIDE_WANTS && size + todo[at][1].size <= BATCH_BYTES) { size += todo[at][1].size; batch.push(todo[at++]); }
    const want: SideWant[] = [];
    for (const [key, f] of batch) {
      const have = p.here.get(key); const tail = have && !isRewritable(key) && have.size <= f.size ? have : null;
      want.push({ key, have: tail?.size ?? 0, sha: tail ? await shaOf(tail.file, tail.size) : '' });
    }
    const bundle = path.join(work, `${chatDir(p.chat)}.${randomBytes(4).toString('hex')}`);
    try {
      await packBundle(p.kept, want, bundle, p.signal, false, (key, b) => p.mirrorLineage.observe(p.chat, key, versionOf(key, b)));
      const done = await applyBundle(bundle, p.where, p.placing);
      const taken = new Set([...done.placed, ...done.same, ...done.aside]);
      for (const [key, f] of batch) if (taken.has(key)) p.placed[key] = [f.size, f.mtimeMs]; else left++;
    } finally { await fsp.rm(bundle, { force: true }); }
  }
  return left;
}
