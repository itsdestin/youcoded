// The Mesh audit (read only): what one device holds, as ids, counts and hashes, NEVER content, so two devices' audits can be compared line for line.
// Purpose: prove, after a rehearsal on two computers, "no lost messages, no quiet wrong answers": every chat and every shared project is on both devices, equal.
//
// WHAT IT READS (nothing else): <meshDir>/store/** (the chat store's folders, copied to a temp snapshot, see below), <meshDir>/roster.log (its FIRST record only),
//   <meshDir>/files/project-ids.json (through ProjectIds, which only reads), and for each project the working folder (through git `ls-files`, then each file's bytes) and
//   <folder>/.youcoded/sync.git (one `rev-parse`). It OPENS NOTHING FOR WRITING anywhere under the given folders: all writes are to its own temp folder, removed at the end.
// WHY a snapshot of the chat store and not ChatStore.open on the live folder: open() takes the store's exclusive lock (the running app holds it) and also repairs, creates folders and
//   sweeps temp files. None of that may happen to the real data, and the app must keep running. So each version folder is COPIED (lock files left out) into a temp folder and the store's
//   own read API (listVersions / head) runs on the copy: the numbers are the store's, never a hand-written parser's. A copy that raced the app (the folder changed while it was copied)
//   is retried; if it never holds still it is reported with `unstable: true`, never as a quiet wrong number. COST: temp disk equal to the chat store's size.
// WHY the private keys are never touched: keys.bin is not read. The room id comes from the public roster (the first record names the first device, and the set id is a hash of its public
//   signing key). The device's OWN id lives only inside the sealed keys, so it is given with --device-id, else left null.
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { DEFAULT_IGNORES, MAX_SYNC_FILE_BYTES } from '../../sync-spaces/guards';
import { asBytes, asMap } from '../crypto/cbor';
import { setIdFor } from '../crypto/identity';
import { parseEntry } from '../crypto/roster';
import { sha256 } from '../crypto/bytes';
import { CarrierGit } from '../files/git-run';
import { neverSyncRule } from '../files/inbound';
import { ProjectIds } from '../files/project-ids';
import { ChatStore } from '../store/store';
import { messageLinesOf, queuedPromptsInStore, repeatedPromptsOf } from '../store/file-messages';

export interface AuditVersion { version: string; lines: number; convLines: number; head: string; convHead: string; parent: string | null; damaged: string | null; unstable?: true }
/** What the app's own transcript FILES for one chat hold on this device, against the chat's main version in the store. Only present when the audit was given the app's chat folders. */
interface AuditDisk { /** transcript files found for the chat (its own id, and any file the chat was placed under as a fresh id) */ files: number; /** whole lines in the longest of them */ lines: number; /** lines in the store's main version (the most lines; ties: lowest version id) */ mainLines: number; /** messages (people's and Claude's, not bookkeeping lines) in the file with the most */ messages: number; /** messages in the store's version with the most */ mainMessages: number; /** prompts the file holds more than once (same line id, or same words after the same earlier line); absent or 0 when none */ repeated?: number }
export interface AuditChat { /** messages typed while Claude was working in the chat's fullest version (only when the audit looks at transcript files) */ queued?: number; chat: string; runtime: string | null; versions: AuditVersion[]; disk?: AuditDisk; /** one hash over every version's id, line count and head: equal on two devices means the same history */ chain: string; unstable?: true }
export interface AuditProject {
  project: string;
  /** The hidden history's current tip (refs/heads/main of .youcoded/sync.git), or null when there is none yet. */
  tip: string | null;
  /** One hash over every synced file's relative path and content hash; null when the folder could not be read (see `error`). */
  tree: string | null;
  files: number; bytes: number;
  /** Files left out on purpose, by the same rules sync uses: secrets, over the size cap, links or folders that are repositories of their own. */
  left: { secrets: number; overCap: number; links: number };
  unstable?: true;
  error?: string;
}
export interface Audit { format: 1; device: string | null; room: string | null; chats: AuditChat[]; projects: AuditProject[]; notes: string[] }
export interface AuditOptions {
  /** The profile's mesh folder (`<userData>/mesh`), absolute. */
  meshDir: string;
  /** Folder overrides by project id (the other computer keeps the same project somewhere else). Anything not listed uses the folder in project-ids.json. */
  projectFolders?: Record<string, string>;
  /** This device's public id, if known (it is sealed inside the keys, so it cannot be read here). */
  deviceId?: string;
  /** Test knobs. */
  maxFileBytes?: number; attempts?: number; tmpDir?: string;
  /** The app's chat folders (Claude Code's `projects` folder: one folder per project holding `<chat id>.jsonl`). Given: each chat's transcript files are checked against the store (see AuditDisk). */
  chatRoots?: string[];
}

const ATTEMPTS = 3;
const isGone = (e: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException)?.code ?? '');
const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

async function lstatOrNull(p: string): Promise<import('node:fs').Stats | null> {
  try { return await fsp.lstat(p); } catch (e) { if (isGone(e)) return null; throw e; }
}

/** Every file under `dir` as "relative|size|mtimeMs", sorted. A change between two calls means the folder moved while it was being looked at. */
async function manifest(dir: string, rel = ''): Promise<string[]> {
  let names: string[];
  try { names = await fsp.readdir(nodePath.join(dir, rel)); } catch (e) { if (isGone(e)) return []; throw e; }
  const out: string[] = [];
  for (const n of names.sort()) {
    const r = rel ? `${rel}/${n}` : n;
    const st = await lstatOrNull(nodePath.join(dir, r));
    if (!st) continue;   // it vanished between the listing and now: the second manifest will disagree with the first, which is what retries on
    if (st.isDirectory()) out.push(...(await manifest(dir, r))); else out.push(`${r}|${st.size}|${st.mtimeMs}`);
  }
  return out;
}

/** Copy a folder tree with read-only opens of the source. Throws ENOENT when something moved away mid-copy (the caller retries). */
async function copyTree(src: string, dst: string, skip: (name: string, top: boolean) => boolean = () => false, top = true): Promise<void> {
  await fsp.mkdir(dst, { recursive: true });
  for (const e of await fsp.readdir(src, { withFileTypes: true })) {
    if (skip(e.name, top)) continue;
    const s = nodePath.join(src, e.name); const d = nodePath.join(dst, e.name);
    if (e.isDirectory()) await copyTree(s, d, skip, false);
    else if (e.isFile()) await fsp.copyFile(s, d);
  }
}

/** Copy one folder until two looks at the source (before and after the copy) agree. Returns false when it never held still. */
async function stableCopy(src: string, dst: string, attempts: number): Promise<boolean> {
  for (let a = 0; a < attempts; a++) {
    await fsp.rm(dst, { recursive: true, force: true });
    const before = await manifest(src);
    try { await copyTree(src, dst); } catch (e) { if (isGone(e)) continue; throw e; }
    const after = await manifest(src);
    if (before.length === after.length && before.every((x, i) => x === after[i])) return true;
  }
  // WHY one last best-effort copy: a folder that never held still is still LISTED (marked unstable by the caller), never dropped from the audit
  await fsp.rm(dst, { recursive: true, force: true });
  try { await copyTree(src, dst); } catch (e) { if (!isGone(e)) throw e; await fsp.rm(dst, { recursive: true, force: true }); }
  return false;
}

/** Whole lines of a file (read only); 0 when it is gone. */
async function wholeLines(file: string): Promise<number> {
  let n = 0;
  try { const fh = await fsp.open(file, 'r'); try { for await (const chunk of fh.createReadStream({ autoClose: false })) for (const b of chunk as Buffer) if (b === 10) n++; } finally { await fh.close(); } } catch (e) { if (isGone(e)) return 0; throw e; }
  return n;
}
/**
 * The chat's REAL main version, as the running app last noted it (`<mesh>/main-versions.json`: chat -> version id, written by the service). WHY (review round 2): the audit reads only the store and cannot run the control rules, so it
 * used to call the version with the most lines "main", which can be a version the chat moved away from. Absent, unreadable or naming a version this store lacks: the longest version, as before.
 */
async function readMains(meshDir: string): Promise<Map<string, string>> {
  try { const j = JSON.parse(await fsp.readFile(nodePath.join(meshDir, 'main-versions.json'), 'utf8')) as { chats?: Record<string, unknown> }; return new Map(Object.entries(j.chats ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string')); }
  catch { return new Map(); /* benign: no note yet (the app never ran this build, or it is mid-write): the older rule applies */ }
}
const mainOf = (c: AuditChat, mains: Map<string, string>): AuditVersion => { const named = c.versions.find((v) => v.version === mains.get(c.chat)); if (named) return named; let m = c.versions[0]; for (const v of c.versions) if (v.lines > m.lines || (v.lines === m.lines && v.version < m.version)) m = v; return m; };

/** Every transcript file of `chat` on this device: `<root>/<project folder>/<id>.jsonl`, plus the file a placement put it under as a fresh id (placed/*.json names it). Read only. */
async function chatFiles(meshDir: string, roots: string[], chat: string, placed: Array<{ chat: string; dest: string }>): Promise<string[]> {
  const out = new Set<string>(); const i = chat.indexOf(':'); const id = i > 0 ? chat.slice(i + 1) : '';
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes('..')) {
    for (const r of roots) for (const sub of await fsp.readdir(r).catch((e: unknown) => { if (isGone(e)) return [] as string[]; throw e; })) { const f = nodePath.join(r, sub, `${id}.jsonl`); if (await lstatOrNull(f)) out.add(f); }
  }
  for (const p of placed) if (p.chat === chat && nodePath.isAbsolute(p.dest) && (await lstatOrNull(p.dest))) out.add(p.dest);
  return [...out];
}
/** WHY (two-computer run 10: a chat resumed under a fresh id held its new turns in a file the device's other copy never showed, and the audit said "match"): the store's numbers alone cannot see a transcript FILE that is behind the store. */
async function addDisk(meshDir: string, roots: string[], chats: AuditChat[]): Promise<void> {
  const placed: Array<{ chat: string; dest: string }> = [];
  for (const n of await fsp.readdir(nodePath.join(meshDir, 'placed')).catch((e: unknown) => { if (isGone(e)) return [] as string[]; throw e; })) {
    if (!n.endsWith('.json')) continue;
    try { const j = JSON.parse(await fsp.readFile(nodePath.join(meshDir, 'placed', n), 'utf8')) as { chat?: unknown; dest?: unknown }; if (typeof j.chat === 'string' && typeof j.dest === 'string') placed.push({ chat: j.chat, dest: j.dest }); }
    catch { /* benign: an unreadable placement note only means one file is not looked at; the chat's own file still is */ }
  }
  const mains = await readMains(meshDir);
  for (const c of chats) {
    const files = await chatFiles(meshDir, roots, c.chat, placed);
    if (files.length === 0) continue;   // this device holds no transcript file for the chat (a device that only watches it): nothing to compare
    let lines = 0; for (const f of files) lines = Math.max(lines, await wholeLines(f));
    const main = mainOf(c, mains);
    // WHY messages, not lines (run 14): one trailing bookkeeping line (cost-state, last-prompt) differed between devices and flipped sides after a restart, though no message was missing
    let messages = 0; for (const f of files) messages = Math.max(messages, await messageLinesOf(f));
    // WHY the main line's messages, not the most any version holds (run 18): a stopped prompt's cut-off turn is kept in the store as an older version with more messages and fewer lines; the app's file (the main line, whole) was reported behind it
    const mainMessages = main.convLines + (c.queued ?? 0);
    // WHY (run 19): a prompt written twice on ONE device is invisible to a two-device comparison; look inside each file
    let repeated = 0; for (const f of files) repeated = Math.max(repeated, await repeatedPromptsOf(f));
    c.disk = { files: files.length, lines, mainLines: main.lines, messages, mainMessages, ...(repeated ? { repeated } : {}) };
  }
}

async function auditChats(meshDir: string, tmp: string, attempts: number, notes: string[], withQueued = false): Promise<AuditChat[]> {
  const live = nodePath.join(meshDir, 'store');
  if (!(await lstatOrNull(live))) { notes.push('no chat store in this mesh folder'); return []; }
  const snap = nodePath.join(tmp, 'store');
  await fsp.mkdir(snap, { recursive: true });
  // the small store-wide records (format number, high-water marks, retirement records); never the lock, the extras or the asides (not needed for counts and can be large)
  for (const d of ['FORMAT', 'highwater', 'retired']) {
    const s = nodePath.join(live, d); const st = await lstatOrNull(s);
    if (!st) continue;
    if (st.isDirectory()) await copyTree(s, nodePath.join(snap, d)); else await fsp.copyFile(s, nodePath.join(snap, d));
  }
  const unstable = new Set<string>();
  const vroot = nodePath.join(live, 'versions');
  for (const key of (await fsp.readdir(vroot).catch((e: unknown) => { if (isGone(e)) return [] as string[]; throw e; })).sort()) {
    if (!/^[0-9a-f]{2,128}$/.test(key) || key.length % 2) continue;   // quarantine and scratch folders are not versions
    if (!(await stableCopy(nodePath.join(vroot, key), nodePath.join(snap, 'versions', key), attempts))) unstable.add(key);
  }
  const store = await ChatStore.open(snap);
  try {
    const byChat = new Map<string, AuditChat>();
    for (const v of await store.listVersions()) {
      const key = v.version.toString('hex');
      // a version whose own meta cannot be read has no chat id: it is listed under its version id so it can never be silently left out
      const chat = v.chatId ?? `unknown:${key}`;
      let c = byChat.get(chat);
      if (!c) { c = { chat, runtime: v.runtime, versions: [], chain: '' }; byChat.set(chat, c); }
      const row: AuditVersion = { version: key, lines: v.head?.lines ?? 0, convLines: v.head?.conversationLines ?? 0, head: v.head?.hash ?? '', convHead: v.head?.conversationHash ?? '', parent: v.parent ? v.parent.toString('hex') : null, damaged: v.damaged };
      if (unstable.has(key)) { row.unstable = true; c.unstable = true; }
      c.versions.push(row);
    }
    const out = [...byChat.values()].sort((a, b) => (a.chat < b.chat ? -1 : a.chat > b.chat ? 1 : 0));
    // WHY (review of run 14): a message typed while Claude was working is stored as an attachment line the conversation count leaves out; the file side counts it, so the store side must too, or the audit cries wolf the other way
    if (withQueued) { const mains = await readMains(meshDir); for (const c of out) { const main = mainOf(c, mains); if (main && !main.unstable) c.queued = await queuedPromptsInStore(store, Buffer.from(main.version, 'hex'), main.lines).catch(() => 0 /* benign: unreadable lines claim nothing */); } }
    for (const c of out) { c.versions.sort((a, b) => (a.version < b.version ? -1 : 1)); c.chain = sha(c.versions.map((v) => `${v.version}:${v.lines}:${v.head}:${v.damaged ?? ''}`).join('\n')); }
    return out;
  } finally { await store.close(); }
}

/** The relay room of this device's set: the hash of the FIRST roster entry's public signing key. Null when there is no roster or its first record cannot be read. */
async function roomFromRoster(meshDir: string): Promise<string | null> {
  let fh: import('node:fs/promises').FileHandle;
  try { fh = await fsp.open(nodePath.join(meshDir, 'roster.log'), 'r'); } catch (e) { if (isGone(e)) return null; throw e; }
  try {
    const len = Buffer.alloc(4);
    if ((await fh.read(len, 0, 4, 0)).bytesRead < 4) return null;
    const n = len.readUInt32BE(0);
    if (n === 0 || n > (1 << 20)) return null;
    const rest = Buffer.alloc(n + 4);
    if ((await fh.read(rest, 0, n + 4, 4)).bytesRead < n + 4) return null;
    const body = rest.subarray(0, n);
    if (!sha256(len, body).subarray(0, 4).equals(rest.subarray(n))) return null;   // same check the roster file writes
    const e = parseEntry(body);
    return setIdFor(asBytes(asMap(e.body, 'add body').signKey, 'signKey')).toString('hex');
  } finally { await fh.close(); }
}

/** Hash one file's bytes; null when it changed while being read (size or time before and after differ), so the caller can retry it. */
async function stableFileHash(file: string): Promise<{ hash: string; size: number } | null | 'gone'> {
  const before = await lstatOrNull(file);
  if (!before) return 'gone';
  const h = createHash('sha256');
  try {
    const fh = await fsp.open(file, 'r');
    try { for await (const chunk of fh.createReadStream({ autoClose: false })) h.update(chunk as Buffer); } finally { await fh.close(); }
  } catch (e) { if (isGone(e)) return 'gone'; throw e; }
  const after = await lstatOrNull(file);
  if (!after) return 'gone';
  return after.size === before.size && after.mtimeMs === before.mtimeMs ? { hash: h.digest('hex'), size: before.size } : null;
}

async function auditProject(id: string, root: string, tmp: string, o: { maxFileBytes: number; attempts: number }): Promise<AuditProject> {
  const row: AuditProject = { project: id, tip: null, tree: null, files: 0, bytes: 0, left: { secrets: 0, overCap: 0, links: 0 } };
  if (!(await lstatOrNull(root))) { row.error = 'folder-missing'; return row; }
  // history tip: one read of one reference (GIT_OPTIONAL_LOCKS=0 in the carrier's environment: git takes no lock and writes nothing)
  const hist = nodePath.join(root, '.youcoded', 'sync.git');
  if (await lstatOrNull(hist)) {
    const r = await new CarrierGit({ gitDir: hist, cwd: root }).run(['rev-parse', '-q', '--verify', 'refs/heads/main'], { ok: true });
    row.tip = r.code === 0 && r.out.trim() ? r.out.trim() : null;
  }
  // the files sync would send: git answers "what is not ignored" with the SAME ignore list sync uses plus the project's own .gitignore files (as survey.ts does),
  // in a throwaway git folder in the temp area, never inside the project
  const gd = await fsp.mkdtemp(nodePath.join(tmp, 'tree-'));
  const git = new CarrierGit({ gitDir: gd, cwd: tmp, timeoutMs: 5 * 60 * 1000 });
  await git.run(['init', '--bare', '-q']);
  await fsp.mkdir(nodePath.join(gd, 'info'), { recursive: true });
  await fsp.writeFile(nodePath.join(gd, 'info', 'exclude'), DEFAULT_IGNORES.join('\n') + '\n');
  const listed = await git.bytes(['ls-files', '--others', '--exclude-standard', '-z'], { workTree: root, ok: true });
  if (listed.code !== 0) { row.error = 'folder-unreadable'; return row; }
  const lines: string[] = [];
  for (const rel of listed.out.toString('utf8').split('\0').filter(Boolean).sort()) {
    const st = await lstatOrNull(nodePath.join(root, rel));
    if (!st) continue;   // gone since the listing: it is not part of the tree
    if (!st.isFile()) { row.left.links++; continue; }   // a link, or a folder that is a repository of its own: sync refuses both
    if (neverSyncRule(rel)) { row.left.secrets++; continue; }
    if (st.size > o.maxFileBytes) { row.left.overCap++; continue; }
    let got: Awaited<ReturnType<typeof stableFileHash>> = null;
    for (let a = 0; a < o.attempts && got === null; a++) got = await stableFileHash(nodePath.join(root, rel));
    if (got === 'gone') continue;
    if (got === null) { row.unstable = true; lines.push(`${rel}\0unstable`); continue; }   // never hashed twice the same: counted in the tree as "unstable" so two devices cannot match by accident
    row.files++; row.bytes += got.size; lines.push(`${rel}\0${got.hash}`);
  }
  row.tree = sha(lines.join('\n'));
  return row;
}

export async function takeAudit(o: AuditOptions): Promise<Audit> {
  if (!nodePath.isAbsolute(o.meshDir)) throw new Error('the mesh folder must be an absolute path');
  const attempts = o.attempts ?? ATTEMPTS;
  const notes: string[] = [];
  const tmp = await fsp.mkdtemp(nodePath.join(o.tmpDir ?? os.tmpdir(), 'mesh-audit-'));
  try {
    const chats = await auditChats(o.meshDir, tmp, attempts, notes, !!o.chatRoots?.length);
    if (o.chatRoots?.length) await addDisk(o.meshDir, o.chatRoots, chats);
    const room = await roomFromRoster(o.meshDir);
    if (!room) notes.push('no relay room: the roster is missing or its first record is unreadable');
    const projects: AuditProject[] = [];
    const known = new Map<string, string>((await new ProjectIds(nodePath.join(o.meshDir, 'files', 'project-ids.json')).all()));
    for (const [id, folder] of Object.entries(o.projectFolders ?? {})) known.set(id, folder);
    for (const id of [...known.keys()].sort()) {
      const folder = known.get(id) as string;
      if (!nodePath.isAbsolute(folder)) { projects.push({ project: id, tip: null, tree: null, files: 0, bytes: 0, left: { secrets: 0, overCap: 0, links: 0 }, error: 'folder-not-absolute' }); continue; }
      projects.push(await auditProject(id, folder, tmp, { maxFileBytes: o.maxFileBytes ?? MAX_SYNC_FILE_BYTES, attempts }));
    }
    if (!o.deviceId) notes.push('device id not given: it is sealed inside the keys, pass --device-id');
    return { format: 1, device: o.deviceId ?? null, room, chats, projects, notes };
  } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}
